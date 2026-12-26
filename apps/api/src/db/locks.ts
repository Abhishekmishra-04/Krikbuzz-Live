import crypto from "node:crypto";
import type pg from "pg";
import { createDirectClient } from "./pool.js";

/**
 * Derives a deterministic signed 64-bit Postgres advisory lock key from a namespace + id.
 * Returning decimal string avoids JS Number precision loss (pg accepts bigint as string).
 */
export function advisoryLockKey(namespace: string, id: string): string {
  const digest = crypto.createHash("sha256").update(`${namespace}:${id}`).digest();
  return digest.readBigInt64BE(0).toString();
}

export const MATCH_WRITE_LOCK_NS = "krikbuzz:match-write";
export const SIM_LEADER_LOCK_NS = "krikbuzz:sim-leader";

/**
 * Shared transaction-level advisory lock for predictions.
 * Concurrent fan predictions run in parallel while blocking ONLY against ball writes.
 * Predictions never take FOR UPDATE on the matches row.
 */
export async function acquireSharedMatchLock(
  client: pg.PoolClient,
  matchId: string,
): Promise<void> {
  const key = advisoryLockKey(MATCH_WRITE_LOCK_NS, matchId);
  await client.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [key]);
}

/**
 * Exclusive transaction-level advisory lock for the ball writer.
 * Serializes seq allocation, ball insert, over-start locking, scoring, and voiding.
 */
export async function acquireExclusiveMatchLock(
  client: pg.PoolClient,
  matchId: string,
): Promise<void> {
  const key = advisoryLockKey(MATCH_WRITE_LOCK_NS, matchId);
  await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
}

export interface LeaderLockOptions {
  /** How often to send a heartbeat query on the dedicated leader connection. Default: 5000ms. */
  heartbeatIntervalMs?: number;
  /** Max time to wait for the heartbeat query before assuming a silently dead socket. Default: 2500ms. */
  heartbeatTimeoutMs?: number;
  /** Optional custom heartbeat probe (used in tests to simulate a silently stalled socket). */
  heartbeatProbe?: (client: pg.Client) => Promise<void>;
}

/**
 * Holds a session-level Postgres advisory lock on a dedicated DIRECT (non-pooled) connection.
 *
 * Guarantees:
 * - Refuses `-pooler` URLs explicitly.
 * - Listens for socket `error` and `end` events.
 * - Runs a periodic heartbeat query with a strict timeout to detect silently dead / half-open
 *   sockets that never emit an error event promptly.
 * - On drop, error, or heartbeat timeout, immediately sets `isLeader = false`, tears down the
 *   connection, stops the timer, and invokes `onLost(reason)` so the simulator stops publishing.
 */
export class LeaderLock {
  private client: pg.Client | null = null;
  private held = false;
  private released = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private heartbeatInFlight = false;
  private readonly key: string;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly heartbeatProbe: (client: pg.Client) => Promise<void>;

  constructor(
    private readonly directConnectionString: string,
    private readonly matchId: string,
    private readonly onLost?: (reason: string) => void,
    options?: LeaderLockOptions,
  ) {
    this.key = advisoryLockKey(SIM_LEADER_LOCK_NS, matchId);
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 5_000;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 2_500;
    this.heartbeatProbe =
      options?.heartbeatProbe ??
      (async (c: pg.Client) => {
        await c.query("SELECT 1");
      });
  }

  get isLeader(): boolean {
    return this.held && !this.released;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatInFlight = false;
  }

  private revoke(targetClient: pg.Client, reason: string, destroySocket: boolean): void {
    if (this.client !== targetClient) return;
    const wasLeader = this.held;
    this.held = false;
    this.client = null;
    this.stopHeartbeat();

    if (destroySocket) {
      const stream = (
        targetClient as unknown as { connection?: { stream?: { destroy?: () => void } } }
      ).connection?.stream;
      if (stream?.destroy) {
        stream.destroy();
      } else {
        void targetClient.end().catch(() => {});
      }
    }

    if (wasLeader && !this.released) {
      this.onLost?.(reason);
    }
  }

  private startHeartbeat(client: pg.Client): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isLeader || this.client !== client || this.heartbeatInFlight) {
        return;
      }
      this.heartbeatInFlight = true;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        this.heartbeatInFlight = false;
        this.revoke(
          client,
          `leader heartbeat timed out after ${this.heartbeatTimeoutMs}ms`,
          true,
        );
      }, this.heartbeatTimeoutMs);
      timeout.unref?.();

      this.heartbeatProbe(client)
        .then(() => {
          if (timedOut) return;
          clearTimeout(timeout);
          this.heartbeatInFlight = false;
        })
        .catch((err) => {
          if (timedOut) return;
          clearTimeout(timeout);
          this.heartbeatInFlight = false;
          const msg = err instanceof Error ? err.message : String(err);
          this.revoke(client, `leader heartbeat failed: ${msg}`, true);
        });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  async tryAcquire(): Promise<boolean> {
    if (this.isLeader) return true;
    this.released = false;
    const client = createDirectClient(this.directConnectionString);

    client.on("error", (err) => {
      this.revoke(client, `leader connection error: ${err.message}`, false);
    });
    client.on("end", () => {
      this.revoke(client, "leader connection ended", false);
    });

    await client.connect();
    try {
      const res = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [this.key],
      );
      const locked = res.rows[0]?.locked === true;
      if (!locked) {
        await client.end().catch(() => {});
        return false;
      }
      this.client = client;
      this.held = true;
      this.startHeartbeat(client);
      return true;
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
  }

  async release(): Promise<void> {
    this.released = true;
    this.stopHeartbeat();
    const wasHeld = this.held;
    this.held = false;
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      if (wasHeld) {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [this.key]);
      }
    } catch {
      // connection may already be closed
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** Helper for tests: forcibly terminates the underlying direct socket to simulate a drop. */
  forceDropForTest(): void {
    const client = this.client;
    if (!client) return;
    const stream = (client as unknown as { connection?: { stream?: { destroy?: () => void } } })
      .connection?.stream;
    if (stream?.destroy) {
      stream.destroy();
    } else {
      void client.end();
    }
  }
}
