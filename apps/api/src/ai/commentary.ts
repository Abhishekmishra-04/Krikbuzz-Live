import type { BallWsMessage, CommentaryWsMessage } from "@krikbuzz/shared";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";
import { verifyGroundedText } from "./grounding.js";
import type { LlmClient } from "./llm-client.js";

function humanizeShotNote(note: string | null): string | null {
  if (!note) return null;
  return note.replace(/_/g, " ");
}

/**
 * Generates a crisp, single-line deterministic cricket commentary strictly from that ball's data.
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
    1,
    2,
    4,
    6,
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

  // Gather any known roster names so mentioning an uninvolved player is caught
  const rosterNames: string[] = [];
  if (inn) {
    for (const b of inn.batters) rosterNames.push(b.name);
    for (const bw of inn.bowlers) rosterNames.push(bw.name);
  }

  return { allowedNumbers, allowedNames, rosterNames };
}

export async function generateGroundedCommentary(
  ball: BallWsMessage,
  llm: LlmClient,
  options?: { timeoutMs?: number; prioritizeKeyEventsOnly?: boolean },
): Promise<{ text: string; source: "llm" | "template"; fallbackReason: string | null }> {
  const template = buildTemplateCommentary(ball);
  if (!llm.enabled) {
    return { text: template, source: "template", fallbackReason: "llm_disabled" };
  }

  const isKeyEvent =
    ball.isWicket ||
    ball.batRuns >= 4 ||
    (ball.isLegal && ball.legalBallInOver === 6);

  if (options?.prioritizeKeyEventsOnly && !isKeyEvent) {
    return { text: template, source: "template", fallbackReason: "budget_reserved_for_key_events" };
  }

  const inn = ball.innings === 1 ? ball.scoreboard.innings1 : ball.scoreboard.innings2;
  const ballFact = {
    over: ball.over,
    legalBallInOver: ball.legalBallInOver,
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

  const res = await llm.generate({
    system:
      "You are a concise cricket commentator. Write EXACTLY ONE lively commentary sentence using ONLY the facts provided in <ball_data>. Do NOT invent any players, numbers, venues, or past match facts.",
    user: `<ball_data>\n${JSON.stringify(ballFact)}\n</ball_data>`,
    timeoutMs: options?.timeoutMs ?? 2_500,
    maxTokens: 70,
  });

  if (!res.ok || !res.text) {
    return {
      text: template,
      source: "template",
      fallbackReason: res.reason ?? "llm_unavailable",
    };
  }

  // Enforce single line
  const singleLine = res.text.replace(/\s+/g, " ").trim();
  const facts = extractBallAllowedFacts(ball);
  const check = verifyGroundedText({
    candidate: singleLine,
    allowedNumbers: facts.allowedNumbers,
    allowedNames: facts.allowedNames,
    rosterNames: facts.rosterNames,
  });

  if (!check.ok) {
    return {
      text: template,
      source: "template",
      fallbackReason: `hallucination_rejected:${check.reason ?? "unknown"}`,
    };
  }

  return { text: singleLine, source: "llm", fallbackReason: null };
}

export interface CommentaryQueueOptions {
  pool: pg.Pool;
  eventBus: EventBus;
  llm: LlmClient;
  maxPending?: number;
  timeoutMs?: number;
  onLog?: (data: Record<string, unknown>) => void;
}

/**
 * Bounded async FIFO queue for ball-by-ball commentary.
 * Never delays or blocks the live ball feed.
 * Persists every commentary line in `commentaries` and broadcasts separately as "type": "commentary".
 */
export class CommentaryQueue {
  private readonly queue: BallWsMessage[] = [];
  private processing = false;
  private readonly maxPending: number;
  private readonly timeoutMs: number;
  private closed = false;

  constructor(private readonly opts: CommentaryQueueOptions) {
    this.maxPending = opts.maxPending ?? 50;
    this.timeoutMs = opts.timeoutMs ?? 2_500;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  enqueue(ball: BallWsMessage): void {
    if (this.closed) return;
    if (this.queue.length >= this.maxPending) {
      // Drop oldest pending item to template fast-path so queue stays bounded
      const dropped = this.queue.shift();
      if (dropped) {
        void this.persistAndPublish(dropped, buildTemplateCommentary(dropped), "template", "queue_saturated");
      }
    }
    this.queue.push(ball);
    if (!this.processing) {
      void this.drain();
    }
  }

  private async drain(): Promise<void> {
    this.processing = true;
    try {
      while (this.queue.length > 0 && !this.closed) {
        const ball = this.queue.shift()!;
        const result = await generateGroundedCommentary(ball, this.opts.llm, {
          timeoutMs: this.timeoutMs,
          prioritizeKeyEventsOnly: this.opts.llm.enabled,
        });
        await this.persistAndPublish(
          ball,
          result.text,
          result.source,
          result.fallbackReason,
        );
      }
    } catch (err) {
      this.opts.onLog?.({
        event: "commentary_queue_error",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.processing = false;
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
    const deadline = Date.now() + timeoutMs;
    while ((this.processing || this.queue.length > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
  }
}
