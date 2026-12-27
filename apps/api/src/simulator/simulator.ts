import {
  computeScorecard,
  type BallWsMessage,
  type LeaderboardWsMessage,
} from "@krikbuzz/shared";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";
import { commitBall } from "../db/ball-writer.js";
import { LeaderLock, type LeaderLockOptions } from "../db/locks.js";
import { getCycleBalls, getMatchRow, rowToBallRecord } from "../db/queries.js";
import { generateNextDelivery } from "./generator.js";

export interface MatchSimulatorOptions {
  pool: pg.Pool;
  directDatabaseUrl: string;
  eventBus: EventBus;
  matchId: string;
  tickMs?: number;
  retainCompletedCycles?: number;
  leaderLockOptions?: LeaderLockOptions;
  onBallCommitted?: (event: BallWsMessage) => void;
  onLeaderboardUpdated?: (event: LeaderboardWsMessage) => void;
  onLog?: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * Single-leader live cricket match simulator.
 * - Acquires a session-level Postgres advisory lock on a DIRECT (non-pooled) connection.
 * - Stops ticking & publishing immediately if the leader lock drops or its heartbeat times out.
 * - Emits one ball every `tickMs` (default 2000ms), looping forever with NO gap > 3s even
 *   across innings breaks and cycle rollovers.
 * - Resumes cleanly from Postgres state after any restart (seq never resets).
 */
export class MatchSimulator {
  private readonly leaderLock: LeaderLock;
  private readonly tickMs: number;
  private readonly retainCompletedCycles: number;
  private timer: NodeJS.Timeout | null = null;
  private reacquireTimer: NodeJS.Timeout | null = null;
  private running = false;
  private explicitlyStopped = false;
  private ticking = false;
  private reacquireAttempt = 0;
  private lastPruneAt = 0;

  constructor(private readonly opts: MatchSimulatorOptions) {
    this.tickMs = opts.tickMs ?? 2_000;
    this.retainCompletedCycles = opts.retainCompletedCycles ?? 5;
    this.leaderLock = new LeaderLock(
      opts.directDatabaseUrl,
      opts.matchId,
      (reason) => {
        this.running = false;
        this.clearTimer();
        this.opts.onLog?.("simulator_leadership_lost", {
          matchId: this.opts.matchId,
          reason,
        });
        // Automatically retry acquiring leadership unless stop() was called explicitly
        if (!this.explicitlyStopped) {
          this.scheduleReacquire();
        }
      },
      opts.leaderLockOptions,
    );
  }

  get isRunning(): boolean {
    return this.running && this.leaderLock.isLeader;
  }

  get isLeader(): boolean {
    return this.leaderLock.isLeader;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearReacquireTimer(): void {
    if (this.reacquireTimer) {
      clearTimeout(this.reacquireTimer);
      this.reacquireTimer = null;
    }
  }

  private scheduleReacquire(): void {
    if (this.explicitlyStopped || this.reacquireTimer) return;
    const delay = Math.min(10_000, 2_000 * 2 ** this.reacquireAttempt);
    this.reacquireAttempt += 1;
    this.reacquireTimer = setTimeout(() => {
      this.reacquireTimer = null;
      if (this.explicitlyStopped || this.isRunning) return;
      this.start()
        .then((ok) => {
          if (!ok && !this.explicitlyStopped) {
            this.scheduleReacquire();
          }
        })
        .catch(() => {
          if (!this.explicitlyStopped) {
            this.scheduleReacquire();
          }
        });
    }, delay);
    this.reacquireTimer.unref?.();
  }

  async start(): Promise<boolean> {
    if (this.isRunning) return true;
    this.explicitlyStopped = false;
    this.clearReacquireTimer();
    const acquired = await this.leaderLock.tryAcquire();
    if (!acquired) {
      this.opts.onLog?.("simulator_standby", { matchId: this.opts.matchId });
      return false;
    }

    this.running = true;
    this.reacquireAttempt = 0;
    // Align first tick cleanly on restart to avoid double-tick or > 3s gaps
    const match = await getMatchRow(this.opts.pool, this.opts.matchId);
    const elapsed = match?.last_ball_at ? Date.now() - match.last_ball_at.getTime() : this.tickMs;
    const initialDelay = Math.max(0, Math.min(this.tickMs, this.tickMs - elapsed));
    this.scheduleNext(initialDelay);
    this.opts.onLog?.("simulator_started", {
      matchId: this.opts.matchId,
      initialDelayMs: initialDelay,
      lastSeq: match?.last_seq ?? 0,
    });
    return true;
  }

  async stop(): Promise<void> {
    this.explicitlyStopped = true;
    this.running = false;
    this.clearTimer();
    this.clearReacquireTimer();
    await this.leaderLock.release();
    this.opts.onLog?.("simulator_stopped", { matchId: this.opts.matchId });
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running || !this.leaderLock.isLeader) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      void this.runTick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async runTick(): Promise<void> {
    if (!this.running || !this.leaderLock.isLeader || this.ticking) return;
    this.ticking = true;
    const startedAt = Date.now();
    try {
      await this.stepOnce({ requireLeader: true });
      await this.maybePruneOldCycles();
    } catch (err) {
      this.opts.onLog?.("simulator_tick_error", {
        matchId: this.opts.matchId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.ticking = false;
      if (this.running && this.leaderLock.isLeader) {
        const took = Date.now() - startedAt;
        const nextDelay = Math.max(50, this.tickMs - took);
        this.scheduleNext(nextDelay);
      }
    }
  }

  /**
   * Commits a single generated delivery and publishes strictly AFTER commit.
   * When `requireLeader` is true, refuses to publish if leadership was lost mid-flight.
   */
  async stepOnce(options?: { requireLeader?: boolean }): Promise<BallWsMessage | null> {
    if (options?.requireLeader && !this.leaderLock.isLeader) {
      return null;
    }

    const match = await getMatchRow(this.opts.pool, this.opts.matchId);
    if (!match) {
      throw new Error(`Match not found: ${this.opts.matchId}`);
    }

    const cycleRows = await getCycleBalls(this.opts.pool, this.opts.matchId, match.current_cycle);
    const scoreboard = computeScorecard(
      cycleRows.map(rowToBallRecord),
      match.config_json,
      match.current_cycle,
    );

    const seed =
      (match.last_seq + 1) * 2654435761 +
      match.current_cycle * 40503 +
      this.opts.matchId.length * 97;
    const draft = generateNextDelivery(scoreboard, match.config_json, seed);

    const result = await commitBall(this.opts.pool, this.opts.matchId, draft);

    // If leadership dropped during the DB commit, do NOT publish (the DB write itself is safe & unique)
    if (options?.requireLeader && !this.leaderLock.isLeader) {
      this.opts.onLog?.("simulator_publish_suppressed_lost_leader", {
        matchId: this.opts.matchId,
        seq: result.ballEvent.seq,
      });
      return result.ballEvent;
    }

    const channel = matchEventsChannel(this.opts.matchId);
    await this.opts.eventBus.publish(channel, JSON.stringify(result.ballEvent));
    if (result.leaderboardEvent) {
      await this.opts.eventBus.publish(channel, JSON.stringify(result.leaderboardEvent));
      this.opts.onLeaderboardUpdated?.(result.leaderboardEvent);
    }

    this.opts.onBallCommitted?.(result.ballEvent);
    return result.ballEvent;
  }

  /**
   * Keeps the active cycle plus the last N completed cycles of ball history (never resets last_seq).
   * Runs at most once every 10 minutes on the leader only.
   */
  private async maybePruneOldCycles(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAt < 10 * 60_000) return;
    this.lastPruneAt = now;
    const match = await getMatchRow(this.opts.pool, this.opts.matchId);
    if (!match) return;
    const cutoffCycle = match.current_cycle - this.retainCompletedCycles;
    if (cutoffCycle <= 1) return;
    await this.opts.pool.query(
      `DELETE FROM balls WHERE match_id = $1 AND cycle < $2`,
      [this.opts.matchId, cutoffCycle],
    );
  }

  async status(): Promise<{
    ok: boolean;
    status: string;
    lastSeq: number;
    cycle: number;
    isLeader: boolean;
    isRunning: boolean;
  }> {
    const match = await getMatchRow(this.opts.pool, this.opts.matchId);
    return {
      ok: true,
      status: match?.status ?? "unknown",
      lastSeq: match?.last_seq ?? 0,
      cycle: match?.current_cycle ?? 1,
      isLeader: this.leaderLock.isLeader,
      isRunning: this.isRunning,
    };
  }
}
