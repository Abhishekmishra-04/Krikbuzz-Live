import type {
  BallWsMessage,
  InningsNumber,
  InningsSummaryWsMessage,
  ScoreboardSnapshot,
} from "@krikbuzz/shared";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";

export interface BuiltInningsSummary {
  cycle: number;
  innings: InningsNumber;
  summary: string;
  highlights: [string, string, string];
  source: "template";
}

/**
 * Generates a strictly grounded innings summary with EXACTLY 3 highlights
 * derived purely from the completed innings scoreboard snapshot.
 */
export function buildInningsSummary(
  scoreboard: ScoreboardSnapshot,
  innings: InningsNumber,
): BuiltInningsSummary | null {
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

  return {
    cycle: scoreboard.cycle,
    innings,
    summary,
    highlights: [h1, h2, h3],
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
}): Promise<InningsSummaryWsMessage | null> {
  const { ballEvent } = params;
  const inn =
    ballEvent.innings === 1
      ? ballEvent.scoreboard.innings1
      : ballEvent.scoreboard.innings2;
  if (!inn || !inn.isComplete) return null;

  const built = buildInningsSummary(ballEvent.scoreboard, ballEvent.innings);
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

  // Only broadcast the first time this (cycle, innings) summary is inserted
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
