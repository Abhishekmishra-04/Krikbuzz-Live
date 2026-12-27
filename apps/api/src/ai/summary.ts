import type {
  BallWsMessage,
  InningsNumber,
  InningsSummaryWsMessage,
  ScoreboardSnapshot,
} from "@krikbuzz/shared";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";
import { verifyGroundedText } from "./grounding.js";
import type { LlmClient } from "./llm-client.js";

export interface BuiltInningsSummary {
  cycle: number;
  innings: InningsNumber;
  summary: string;
  highlights: [string, string, string];
  source: "llm" | "template";
}

/**
 * Generates a strictly grounded innings summary with EXACTLY 3 highlights
 * derived purely from the completed innings scoreboard snapshot.
 */
export function buildInningsSummary(
  scoreboard: ScoreboardSnapshot,
  innings: InningsNumber,
): BuiltInningsSummary & { allowedNumbers: (number | string)[]; allowedNames: string[] } | null {
  const inn = innings === 1 ? scoreboard.innings1 : scoreboard.innings2;
  if (!inn || !inn.isComplete) return null;

  const topBatter = [...inn.batters].sort(
    (a, b) => b.runs - a.runs || a.ballsFaced - b.ballsFaced,
  )[0];
  const bestBowler = [...inn.bowlers].sort(
    (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded,
  )[0];
  const topPartnership = inn.highestPartnership;

  const reasonLabel =
    inn.completionReason === "all_out"
      ? "all out"
      : inn.completionReason === "target_chased"
        ? "chased down the target"
        : "innings complete";

  const summary =
    innings === 1
      ? `${inn.battingTeamName} posted ${inn.runs}/${inn.wickets} in ${inn.overs} overs (RR ${inn.runRate}, ${reasonLabel}). Target set: ${inn.runs + 1}.`
      : `${inn.battingTeamName} finished ${inn.runs}/${inn.wickets} in ${inn.overs} overs (${reasonLabel}). ${scoreboard.resultText ?? ""}`.trim();

  const h1 = topBatter
    ? `Top scorer: ${topBatter.name} — ${topBatter.runs} (${topBatter.ballsFaced}b, ${topBatter.fours}×4, ${topBatter.sixes}×6)`
    : `Batting total: ${inn.runs}/${inn.wickets} at RR ${inn.runRate}`;

  const h2 = bestBowler
    ? `Best bowler: ${bestBowler.name} — ${bestBowler.wickets}/${bestBowler.runsConceded} (${bestBowler.overs} ov, eco ${bestBowler.economy})`
    : `Extras conceded: ${inn.extras.total} (w ${inn.extras.wides}, nb ${inn.extras.noBalls}, b ${inn.extras.byes}, lb ${inn.extras.legByes})`;

  const h3 = topPartnership
    ? `Key stand: ${topPartnership.runs} (${topPartnership.balls}b) between ${topPartnership.batter1Name} & ${topPartnership.batter2Name}`
    : `Extras breakdown: ${inn.extras.total} total (${inn.extras.wides} wd, ${inn.extras.noBalls} nb)`;

  const allowedNumbers: (number | string)[] = [
    inn.runs,
    inn.wickets,
    inn.overs,
    inn.runRate,
    inn.runs + 1,
    inn.extras.total,
    inn.extras.wides,
    inn.extras.noBalls,
    inn.extras.byes,
    inn.extras.legByes,
    4,
    6,
  ];
  const allowedNames: string[] = [
    inn.battingTeamName,
    inn.battingTeamShort,
    inn.bowlingTeamName,
    inn.bowlingTeamShort,
  ];
  if (topBatter) {
    allowedNumbers.push(topBatter.runs, topBatter.ballsFaced, topBatter.fours, topBatter.sixes);
    allowedNames.push(topBatter.name);
  }
  if (bestBowler) {
    allowedNumbers.push(bestBowler.wickets, bestBowler.runsConceded, bestBowler.overs, bestBowler.economy);
    allowedNames.push(bestBowler.name);
  }
  if (topPartnership) {
    allowedNumbers.push(topPartnership.runs, topPartnership.balls);
    allowedNames.push(topPartnership.batter1Name, topPartnership.batter2Name);
  }

  return {
    cycle: scoreboard.cycle,
    innings,
    summary,
    highlights: [h1, h2, h3],
    source: "template",
    allowedNumbers,
    allowedNames,
  };
}

/**
 * Generates an innings summary optionally polished by the configured LLM,
 * strictly verified against the grounded snapshot numbers and player names.
 */
export async function generateInningsSummary(
  scoreboard: ScoreboardSnapshot,
  innings: InningsNumber,
  llm?: LlmClient,
): Promise<BuiltInningsSummary | null> {
  const base = buildInningsSummary(scoreboard, innings);
  if (!base) return null;

  if (llm?.enabled) {
    const res = await llm.generate({
      system:
        'Rewrite this verified cricket innings summary and its 3 highlights in crisp broadcast style without changing, adding, or omitting any numbers or player names. Respond ONLY with strict JSON: {"summary":"...","highlights":["...","...","..."]}',
      user: JSON.stringify({ summary: base.summary, highlights: base.highlights }),
      timeoutMs: 3_000,
      maxTokens: 200,
      jsonMode: true,
    });
    if (res.ok && res.text) {
      try {
        const parsed = JSON.parse(res.text) as { summary?: unknown; highlights?: unknown };
        if (
          typeof parsed.summary === "string" &&
          Array.isArray(parsed.highlights) &&
          parsed.highlights.length === 3 &&
          parsed.highlights.every((h) => typeof h === "string")
        ) {
          // Verify summary and each highlight independently so highlight openers aren't misread as mid-sentence proper nouns
          const itemsToCheck = [parsed.summary, ...(parsed.highlights as string[])];
          const allOk = itemsToCheck.every(
            (candidate) =>
              verifyGroundedText({
                candidate,
                allowedNumbers: base.allowedNumbers,
                allowedNames: base.allowedNames,
              }).ok,
          );
          if (allOk) {
            return {
              cycle: base.cycle,
              innings: base.innings,
              summary: parsed.summary.trim(),
              highlights: [
                parsed.highlights[0] as string,
                parsed.highlights[1] as string,
                parsed.highlights[2] as string,
              ],
              source: "llm",
            };
          }
        }
      } catch {
        // fall through to template
      }
    }
  }

  return {
    cycle: base.cycle,
    innings: base.innings,
    summary: base.summary,
    highlights: base.highlights,
    source: "template",
  };
}

/**
 * Idempotently persists an innings summary when an innings completes and publishes it on EventBus.
 */
export async function maybePublishInningsSummary(params: {
  pool: pg.Pool;
  eventBus: EventBus;
  ballEvent: BallWsMessage;
  llm?: LlmClient;
}): Promise<InningsSummaryWsMessage | null> {
  const { ballEvent } = params;
  const inn =
    ballEvent.innings === 1
      ? ballEvent.scoreboard.innings1
      : ballEvent.scoreboard.innings2;
  if (!inn || !inn.isComplete) return null;

  const built = await generateInningsSummary(ballEvent.scoreboard, ballEvent.innings, params.llm);
  if (!built) return null;

  const inserted = await params.pool.query<{ created_at: Date }>(
    `INSERT INTO innings_summaries (match_id, cycle, innings, summary_text, highlights, source)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
     ON CONFLICT (match_id, cycle, innings) DO NOTHING
     RETURNING created_at`,
    [
      ballEvent.matchId,
      built.cycle,
      built.innings,
      built.summary,
      JSON.stringify(built.highlights),
      built.source,
    ],
  );

  if ((inserted.rowCount ?? 0) === 0) {
    return null;
  }

  const msg: InningsSummaryWsMessage = {
    type: "innings_summary",
    matchId: ballEvent.matchId,
    cycle: built.cycle,
    innings: built.innings,
    summary: built.summary,
    highlights: built.highlights,
    source: built.source,
    ts: inserted.rows[0]!.created_at.toISOString(),
  };

  await params.eventBus.publish(
    matchEventsChannel(ballEvent.matchId),
    JSON.stringify(msg),
  );
  return msg;
}
