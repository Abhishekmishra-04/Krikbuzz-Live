import {
  type BallWsMessage,
  type CommentaryWsMessage,
  computeScorecard,
  formatBallToken,
} from "@krikbuzz/shared";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";
import { getCycleBalls, getMatchRow, rowToBallRecord, type StoredBallRow } from "../db/queries.js";
import { verifyGroundedText } from "./grounding.js";
import type { LlmClient } from "./llm-client.js";

function humanizeShotNote(note: string | null): string | null {
  if (!note) return null;
  return note.replace(/_/g, " ");
}

/**
 * Generates a crisp, single-line deterministic cricket commentary strictly from that ball's data.
 * Used ONLY as fallback on failure (disabled LLM, timeout, rate limit/429, invalid JSON, or
 * failed grounding check).
 */
export function buildTemplateCommentary(ball: BallWsMessage): string {
  const inn = ball.innings === 1 ? ball.scoreboard.innings1 : ball.scoreboard.innings2;
  const scoreTag = inn ? `${inn.runs}/${inn.wickets} (${inn.overs})` : "";
  const batter = ball.batter.name;
  const bowler = ball.bowler.name;
  const shot = humanizeShotNote(ball.shotNote);

  if (ball.isWicket) {
    const outName = ball.dismissedBatter?.name ?? batter;
    const kind = ball.wicketKind ?? "bowled";
    if (kind === "caught" && ball.fielderName) {
      return `WICKET! ${outName} caught by ${ball.fielderName} off ${bowler}. ${scoreTag}`.trim();
    }
    if (kind === "run_out") {
      const by = ball.fielderName ? ` (${ball.fielderName})` : "";
      return `WICKET! ${outName} run out${by}. ${scoreTag}`.trim();
    }
    if (kind === "stumped" && ball.fielderName) {
      return `WICKET! ${outName} stumped by ${ball.fielderName} off ${bowler}. ${scoreTag}`.trim();
    }
    return `WICKET! ${outName} ${kind} by ${bowler}. ${scoreTag}`.trim();
  }

  if (ball.extraType === "wide") {
    return `${ball.extraRuns} wide${ball.extraRuns === 1 ? "" : "s"} from ${bowler} to ${batter}. ${scoreTag}`.trim();
  }
  if (ball.extraType === "no_ball") {
    const tail =
      ball.batRuns > 0 ? ` and ${batter} strikes ${ball.batRuns} off it` : "";
    return `No-ball by ${bowler}${tail}. ${scoreTag}`.trim();
  }
  if (ball.extraType === "bye") {
    return `${ball.extraRuns} bye${ball.extraRuns === 1 ? "" : "s"} as ${batter} plays and misses ${bowler}. ${scoreTag}`.trim();
  }
  if (ball.extraType === "leg_bye") {
    return `${ball.extraRuns} leg bye${ball.extraRuns === 1 ? "" : "s"} off ${batter}'s pads from ${bowler}. ${scoreTag}`.trim();
  }

  if (ball.batRuns === 6) {
    return `SIX! ${batter} clears the ropes off ${bowler}${shot ? ` (${shot})` : ""}. ${scoreTag}`.trim();
  }
  if (ball.batRuns === 4) {
    return `FOUR! ${batter} finds the boundary off ${bowler}${shot ? ` (${shot})` : ""}. ${scoreTag}`.trim();
  }
  if (ball.batRuns === 0) {
    return `Dot ball — ${bowler} keeps ${batter} quiet${shot ? ` (${shot})` : ""}. ${scoreTag}`.trim();
  }
  return `${ball.batRuns} run${ball.batRuns === 1 ? "" : "s"} — ${batter} works ${bowler}${shot ? ` (${shot})` : ""}. ${scoreTag}`.trim();
}

function serializeBallFact(ball: BallWsMessage) {
  const inn = ball.innings === 1 ? ball.scoreboard.innings1 : ball.scoreboard.innings2;
  return {
    seq: ball.seq,
    over: ball.over,
    ballInOver: ball.legalBallInOver,
    batter: ball.batter.name,
    bowler: ball.bowler.name,
    batRuns: ball.batRuns,
    extraType: ball.extraType,
    extraRuns: ball.extraRuns,
    totalRuns: ball.totalRuns,
    isWicket: ball.isWicket,
    wicketKind: ball.wicketKind,
    dismissedBatter: ball.dismissedBatter?.name ?? null,
    fielder: ball.fielderName,
    shot: humanizeShotNote(ball.shotNote),
    scoreAfter: inn ? `${inn.runs}/${inn.wickets} (${inn.overs})` : null,
  };
}

export function extractBallAllowedFacts(ball: BallWsMessage): {
  allowedNumbers: (number | string)[];
  allowedNames: string[];
  rosterNames: string[];
} {
  const inn = ball.innings === 1 ? ball.scoreboard.innings1 : ball.scoreboard.innings2;
  const allowedNumbers: (number | string)[] = [
    ball.batRuns,
    ball.extraRuns,
    ball.totalRuns,
    ball.over,
    ball.over - 1,
    ball.legalBallInOver,
    ball.innings,
  ];
  if (inn) {
    allowedNumbers.push(inn.runs, inn.wickets, inn.overs, inn.runRate);
    if (inn.target !== null) allowedNumbers.push(inn.target);
    if (inn.requiredRunRate !== null) allowedNumbers.push(inn.requiredRunRate);
  }

  const allowedNames: string[] = [
    ball.batter.name,
    ball.nonStriker.name,
    ball.bowler.name,
  ];
  if (ball.dismissedBatter) allowedNames.push(ball.dismissedBatter.name);
  if (ball.fielderName) allowedNames.push(ball.fielderName);
  if (inn) {
    allowedNames.push(inn.battingTeamName, inn.battingTeamShort, inn.bowlingTeamName, inn.bowlingTeamShort);
  }

  const rosterNames: string[] = [];
  if (inn) {
    for (const b of inn.batters) rosterNames.push(b.name);
    for (const bw of inn.bowlers) rosterNames.push(bw.name);
  }

  return { allowedNumbers, allowedNames, rosterNames };
}

export interface CommentaryLineResult {
  seq: number;
  text: string;
  source: "llm" | "template";
  fallbackReason: string | null;
}

/**
 * Generates an LLM commentary line for a single ball.
 * Template is used ONLY on failure (disabled, timeout, rate limit, or failed grounding).
 */
export async function generateGroundedCommentary(
  ball: BallWsMessage,
  llm: LlmClient,
  options?: { timeoutMs?: number },
): Promise<CommentaryLineResult> {
  const [one] = await generateBatchedGroundedCommentary([ball], llm, options);
  return one!;
}

/**
 * Generates ONE LLM-written commentary line for EVERY ball in the batch in a SINGLE LLM call.
 * Each line is strictly grounded and verified against ONLY its own ball's data (no cross-ball
 * leakage). Only balls whose LLM line fails or is missing fall back to a deterministic template.
 */
export async function generateBatchedGroundedCommentary(
  balls: readonly BallWsMessage[],
  llm: LlmClient,
  options?: { timeoutMs?: number },
): Promise<CommentaryLineResult[]> {
  if (balls.length === 0) return [];

  if (!llm.enabled) {
    return balls.map((ball) => ({
      seq: ball.seq,
      text: buildTemplateCommentary(ball),
      source: "template",
      fallbackReason: "llm_disabled",
    }));
  }

  const factsPayload = balls.map(serializeBallFact);
  const res = await llm.generate({
    system: [
      "You are a crisp cricket commentator.",
      "For EACH delivery in the JSON array inside <balls_data>, write EXACTLY ONE lively commentary sentence grounded STRICTLY in THAT delivery's own object only.",
      "Do NOT cross-reference other balls in the batch. Do NOT invent any player, number, venue, or past match fact.",
      'Respond ONLY with strict JSON: {"lines":[{"seq":<number>,"text":"<one sentence>"}]}',
    ].join(" "),
    user: `<balls_data>\n${JSON.stringify(factsPayload)}\n</balls_data>`,
    timeoutMs: options?.timeoutMs ?? 4_500,
    maxTokens: Math.min(800, 65 * balls.length + 40),
    jsonMode: true,
  });

  if (!res.ok || !res.text) {
    return balls.map((ball) => ({
      seq: ball.seq,
      text: buildTemplateCommentary(ball),
      source: "template",
      fallbackReason: res.reason ?? "llm_unavailable",
    }));
  }

  const lineBySeq = new Map<number, string>();
  try {
    const parsed = JSON.parse(res.text) as { lines?: unknown };
    if (!Array.isArray(parsed.lines)) {
      throw new Error("missing lines array");
    }
    for (const item of parsed.lines) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { seq?: unknown }).seq === "number" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        lineBySeq.set(
          (item as { seq: number }).seq,
          (item as { text: string }).text.replace(/\s+/g, " ").trim(),
        );
      }
    }
  } catch {
    return balls.map((ball) => ({
      seq: ball.seq,
      text: buildTemplateCommentary(ball),
      source: "template",
      fallbackReason: "invalid_batch_json",
    }));
  }

  // Verify EACH ball independently against ONLY its own allowed facts
  return balls.map((ball) => {
    const candidate = lineBySeq.get(ball.seq);
    if (!candidate) {
      return {
        seq: ball.seq,
        text: buildTemplateCommentary(ball),
        source: "template" as const,
        fallbackReason: "missing_seq_in_batch",
      };
    }

    const facts = extractBallAllowedFacts(ball);
    const check = verifyGroundedText({
      candidate,
      allowedNumbers: facts.allowedNumbers,
      allowedNames: facts.allowedNames,
      rosterNames: facts.rosterNames,
    });
    if (!check.ok) {
      return {
        seq: ball.seq,
        text: buildTemplateCommentary(ball),
        source: "template" as const,
        fallbackReason: `hallucination_rejected:${check.reason ?? "unknown"}`,
      };
    }

    return {
      seq: ball.seq,
      text: candidate,
      source: "llm" as const,
      fallbackReason: null,
    };
  });
}

export interface CommentaryQueueOptions {
  pool: pg.Pool;
  eventBus: EventBus;
  llm: LlmClient;
  /** Number of balls batched per LLM request. Default: 5 (every ball goes to LLM). */
  batchSize?: number;
  /** Max time to wait before flushing a partial batch. Default: 6000ms. */
  batchWaitMs?: number;
  maxPending?: number;
  timeoutMs?: number;
  /** Optional predicate: skip LLM calls and store template when no viewers are connected. */
  hasConnectedClients?: () => boolean;
  onLog?: (data: Record<string, unknown>) => void;
}

/**
 * Bounded async batching FIFO queue for ball-by-ball commentary.
 * - Never delays or blocks the live ball feed.
 * - Every ball goes through the LLM (batched up to `batchSize` per call to save RPM/RPD).
 * - Templates are used ONLY on failure (disabled, timeout, 429, invalid JSON, or failed grounding).
 */
export class CommentaryQueue {
  private readonly queue: BallWsMessage[] = [];
  private processing = false;
  private drainPromise: Promise<void> | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly batchSize: number;
  private readonly batchWaitMs: number;
  private readonly maxPending: number;
  private readonly timeoutMs: number;
  private closed = false;

  constructor(private readonly opts: CommentaryQueueOptions) {
    this.batchSize = Math.max(1, opts.batchSize ?? 5);
    this.batchWaitMs = Math.max(50, opts.batchWaitMs ?? 6_000);
    this.maxPending = opts.maxPending ?? 60;
    this.timeoutMs = opts.timeoutMs ?? 8_000;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleFlush(): void {
    if (this.closed || this.processing || this.flushTimer || this.queue.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.processing && !this.closed && this.queue.length > 0) {
        this.startDrain();
      }
    }, this.batchWaitMs);
    this.flushTimer.unref?.();
  }

  private startDrain(): void {
    if (this.processing) return;
    const p = this.drain().finally(() => {
      if (this.drainPromise === p) this.drainPromise = null;
    });
    this.drainPromise = p;
  }

  enqueue(ball: BallWsMessage): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxPending) {
      const dropped = this.queue.shift();
      if (dropped) {
        void this.persistAndPublish(
          dropped,
          buildTemplateCommentary(dropped),
          "template",
          "queue_saturated",
        );
      }
    }
    this.queue.push(ball);

    const clientsConnected = this.opts.hasConnectedClients ? this.opts.hasConnectedClients() : true;
    if (!this.opts.llm.enabled || !clientsConnected || this.queue.length >= this.batchSize) {
      this.clearFlushTimer();
      this.startDrain();
      return;
    }

    this.scheduleFlush();
  }

  private async drain(): Promise<void> {
    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const batch = this.queue.splice(0, this.batchSize);
        const clientsConnected = this.opts.hasConnectedClients
          ? this.opts.hasConnectedClients()
          : true;

        // Save LLM quota: when zero clients are watching, emit templates without calling the LLM
        if (!clientsConnected) {
          for (const ball of batch) {
            await this.persistAndPublish(
              ball,
              buildTemplateCommentary(ball),
              "template",
              "no_connected_clients",
            );
          }
          continue;
        }

        const results = await generateBatchedGroundedCommentary(batch, this.opts.llm, {
          timeoutMs: this.timeoutMs,
        });
        for (let i = 0; i < batch.length; i++) {
          const ball = batch[i]!;
          const result = results[i]!;
          await this.persistAndPublish(
            ball,
            result.text,
            result.source,
            result.fallbackReason,
          );
        }
      }
    } catch (err) {
      this.opts.onLog?.({
        event: "commentary_queue_error",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.processing = false;
      if (!this.closed && this.queue.length > 0) {
        if (this.queue.length >= this.batchSize) {
          this.startDrain();
        } else {
          this.scheduleFlush();
        }
      }
    }
  }

  private async persistAndPublish(
    ball: BallWsMessage,
    text: string,
    source: "llm" | "template",
    fallbackReason: string | null,
  ): Promise<void> {
    const now = new Date();
    try {
      await this.opts.pool.query(
        `INSERT INTO commentaries (match_id, seq, text, source, fallback_reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (match_id, seq) DO NOTHING`,
        [ball.matchId, ball.seq, text, source, fallbackReason, now],
      );
      const msg: CommentaryWsMessage = {
        type: "commentary",
        matchId: ball.matchId,
        seq: ball.seq,
        text,
        source,
        ts: now.toISOString(),
      };
      await this.opts.eventBus.publish(
        matchEventsChannel(ball.matchId),
        JSON.stringify(msg),
      );
    } catch (err) {
      this.opts.onLog?.({
        event: "commentary_persist_error",
        matchId: ball.matchId,
        seq: ball.seq,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async flushForTest(timeoutMs = 5_000): Promise<void> {
    this.clearFlushTimer();
    if (!this.processing && this.queue.length > 0) {
      this.startDrain();
    }
    const deadline = Date.now() + timeoutMs;
    while ((this.processing || this.queue.length > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * Flushes any queued balls as grounded template commentary before shutdown so
   * restarts/deploys never leave deliveries permanently missing a commentary row.
   */
  async close(flushTimeoutMs = 3_000): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearFlushTimer();

    const remaining = this.queue.splice(0, this.queue.length);
    const flushWork = (async () => {
      await Promise.all(
        remaining.map((ball) =>
          this.persistAndPublish(
            ball,
            buildTemplateCommentary(ball),
            "template",
            "shutdown_flush",
          ),
        ),
      );
      if (this.drainPromise) {
        await this.drainPromise;
      }
    })();

    await Promise.race([
      flushWork,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, flushTimeoutMs);
        t.unref?.();
      }),
    ]);
  }
}

/**
 * Idempotently backfills deterministic template commentary for any stored deliveries
 * that lack a row in `commentaries` (for example after an abrupt process crash or deploy).
 */
export async function backfillMissingCommentaries(
  pool: pg.Pool,
  matchId: string,
  limit = 200,
): Promise<number> {
  const missingRes = await pool.query<StoredBallRow>(
    `SELECT b.*
     FROM balls b
     LEFT JOIN commentaries c ON c.match_id = b.match_id AND c.seq = b.seq
     WHERE b.match_id = $1 AND c.seq IS NULL
     ORDER BY b.seq ASC
     LIMIT $2`,
    [matchId, limit],
  );
  if (missingRes.rows.length === 0) return 0;

  const matchRow = await getMatchRow(pool, matchId);
  if (!matchRow) return 0;

  const playerMap = new Map<string, string>();
  for (const p of [...matchRow.config_json.teamA.players, ...matchRow.config_json.teamB.players]) {
    playerMap.set(p.id, p.name);
  }

  // Group missing balls by cycle so we load each cycle's history at most once
  const byCycle = new Map<number, StoredBallRow[]>();
  for (const row of missingRes.rows) {
    const list = byCycle.get(row.cycle) ?? [];
    list.push(row);
    byCycle.set(row.cycle, list);
  }

  let inserted = 0;
  for (const [cycle, rows] of byCycle.entries()) {
    const cycleRows = await getCycleBalls(pool, matchId, cycle);
    const records = cycleRows.map(rowToBallRecord);
    for (const row of rows) {
      const upToSeq = records.filter((r) => r.seq <= row.seq);
      const scoreboard = computeScorecard(upToSeq, matchRow.config_json, cycle);
      const ballMsg: BallWsMessage = {
        type: "ball",
        matchId,
        seq: row.seq,
        cycle: row.cycle,
        innings: row.innings,
        over: row.over_number,
        deliveryIndex: row.delivery_index,
        legalBallInOver: row.legal_ball_number,
        batter: { id: row.batter_id, name: playerMap.get(row.batter_id) ?? row.batter_id },
        nonStriker: {
          id: row.non_striker_id,
          name: playerMap.get(row.non_striker_id) ?? row.non_striker_id,
        },
        bowler: { id: row.bowler_id, name: playerMap.get(row.bowler_id) ?? row.bowler_id },
        batRuns: row.bat_runs,
        extraType: row.extra_type,
        extraRuns: row.extra_runs,
        totalRuns: row.total_runs,
        isLegal: row.is_legal,
        isWicket: row.is_wicket,
        wicketKind: row.wicket_kind,
        dismissedBatter: row.dismissed_batter_id
          ? {
              id: row.dismissed_batter_id,
              name: playerMap.get(row.dismissed_batter_id) ?? row.dismissed_batter_id,
            }
          : null,
        fielderName: row.fielder_name,
        shotNote: row.shot_note,
        token: formatBallToken({
          batRuns: row.bat_runs,
          extraType: row.extra_type,
          extraRuns: row.extra_runs,
          isWicket: row.is_wicket,
        }),
        scoreboard,
        openCycle: matchRow.open_cycle,
        openInnings: matchRow.open_innings,
        openOver: matchRow.open_over,
        ts: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      };
      const text = buildTemplateCommentary(ballMsg);
      const res = await pool.query(
        `INSERT INTO commentaries (match_id, seq, text, source, fallback_reason)
         VALUES ($1, $2, $3, 'template', 'startup_backfill')
         ON CONFLICT (match_id, seq) DO NOTHING`,
        [matchId, row.seq, text],
      );
      inserted += res.rowCount ?? 0;
    }
  }
  return inserted;
}
