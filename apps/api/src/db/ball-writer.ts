import {
  type BallWsMessage,
  type ExtraType,
  type InningsNumber,
  type LeaderboardWsMessage,
  type MatchConfig,
  type PredictionBucket,
  type PredictionTarget,
  type WicketKind,
  ballTotalRuns,
  computeScorecard,
  formatBallToken,
  isLegalDelivery,
  scorePrediction,
} from "@krikbuzz/shared";
import type pg from "pg";
import { acquireExclusiveMatchLock } from "./locks.js";
import { withTransaction } from "./pool.js";
import { getCycleBalls, getLeaderboardRows, getMatchRow, rowToBallRecord } from "./queries.js";

export interface DeliveryDraft {
  cycle?: number; // server computes if omitted
  innings: InningsNumber;
  overNumber: number; // 1-based
  deliveryIndex: number; // 1..n within over
  batterId: string;
  nonStrikerId: string;
  bowlerId: string;
  batRuns: number;
  extraType: ExtraType;
  extraRuns: number;
  isWicket: boolean;
  wicketKind: WicketKind | null;
  dismissedBatterId: string | null;
  fielderName: string | null;
  shotNote: string | null;
}

export interface CommitBallResult {
  ballEvent: BallWsMessage;
  leaderboardEvent: LeaderboardWsMessage | null;
  voidedCount: number;
}

function findPlayerName(config: MatchConfig, playerId: string): string {
  const found =
    config.teamA.players.find((p) => p.id === playerId) ??
    config.teamB.players.find((p) => p.id === playerId);
  return found?.name ?? playerId;
}

/**
 * Atomically persists a delivery under the per-match EXCLUSIVE transaction advisory lock.
 *
 * Guarantees:
 * 1. `seq` is allocated inside the transaction from `matches.last_seq` (monotonic, never resets).
 * 2. Predictions using `pg_advisory_xact_lock_shared` strictly serialize against this commit,
 *    so an over locks on its very FIRST delivery (even a wide or no-ball) with zero race.
 * 3. Completed overs score pending predictions idempotently and accumulate `leaderboard_totals`
 *    across cycles. Early innings endings void predictions for never-bowled overs.
 * 4. Nothing is published inside this function — caller publishes to EventBus ONLY after return.
 */
export async function commitBall(
  pool: pg.Pool,
  matchId: string,
  draft: DeliveryDraft,
  hooks?: {
    beforeInsert?: () => Promise<void>; // optional deterministic barrier hook for race tests
  },
): Promise<CommitBallResult> {
  return withTransaction(pool, async (client) => {
    await acquireExclusiveMatchLock(client, matchId);

    if (hooks?.beforeInsert) {
      await hooks.beforeInsert();
    }

    const match = await getMatchRow(client, matchId);
    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }
    const config = match.config_json;
    const targetCycle = draft.cycle ?? match.current_cycle;

    // Allocate seq strictly inside the transaction from the per-match counter
    const seqRes = await client.query<{ last_seq: number }>(
      `UPDATE matches
       SET last_seq = last_seq + 1
       WHERE id = $1
       RETURNING last_seq`,
      [matchId],
    );
    const seq = seqRes.rows[0]!.last_seq;

    const existingRows = await getCycleBalls(client, matchId, targetCycle);
    const legal = isLegalDelivery(draft.extraType);
    const totalRuns = ballTotalRuns(draft);

    const priorLegalInOver = existingRows.filter(
      (r) =>
        r.innings === draft.innings &&
        r.over_number === draft.overNumber &&
        r.is_legal,
    ).length;
    const legalBallInOver = legal ? priorLegalInOver + 1 : priorLegalInOver;

    const now = new Date();
    const insertedRes = await client.query<{ created_at: Date }>(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over_number, delivery_index, legal_ball_number,
         batter_id, non_striker_id, bowler_id, bat_runs, extra_type, extra_runs, total_runs,
         is_legal, is_wicket, wicket_kind, dismissed_batter_id, fielder_name, shot_note, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, $14,
         $15, $16, $17, $18, $19, $20, $21
       )
       RETURNING created_at`,
      [
        matchId,
        seq,
        targetCycle,
        draft.innings,
        draft.overNumber,
        draft.deliveryIndex,
        legalBallInOver,
        draft.batterId,
        draft.nonStrikerId,
        draft.bowlerId,
        draft.batRuns,
        draft.extraType,
        draft.extraRuns,
        totalRuns,
        legal,
        draft.isWicket,
        draft.wicketKind,
        draft.dismissedBatterId,
        draft.fielderName,
        draft.shotNote,
        now,
      ],
    );
    const createdAt = insertedRes.rows[0]!.created_at.toISOString();

    const allCycleRecords = [
      ...existingRows.map(rowToBallRecord),
      {
        matchId,
        seq,
        cycle: targetCycle,
        innings: draft.innings,
        overNumber: draft.overNumber,
        deliveryIndex: draft.deliveryIndex,
        batterId: draft.batterId,
        nonStrikerId: draft.nonStrikerId,
        bowlerId: draft.bowlerId,
        batRuns: draft.batRuns,
        extraType: draft.extraType,
        extraRuns: draft.extraRuns,
        isWicket: draft.isWicket,
        wicketKind: draft.wicketKind,
        dismissedBatterId: draft.dismissedBatterId,
        fielderName: draft.fielderName,
        shotNote: draft.shotNote,
        createdAt,
      },
    ];

    const scoreboard = computeScorecard(allCycleRecords, config, targetCycle);
    const activeInn = draft.innings === 1 ? scoreboard.innings1 : scoreboard.innings2;
    const overSummary = activeInn?.oversSummary.find((o) => o.overNumber === draft.overNumber);

    // Update match pointers (open target updates immediately on delivery 1 of an over!)
    await client.query(
      `UPDATE matches
       SET status = $2,
           current_cycle = $3,
           current_innings = $4,
           open_cycle = $5,
           open_innings = $6,
           open_over = $7,
           last_ball_at = $8,
           updated_at = now()
       WHERE id = $1`,
      [
        matchId,
        scoreboard.status,
        targetCycle,
        scoreboard.currentInnings,
        scoreboard.openTarget.cycle,
        scoreboard.openTarget.innings,
        scoreboard.openTarget.over,
        now,
      ],
    );

    // Idempotent prediction scoring when the over completes (6 legal balls or innings ended)
    let leaderboardEvent: LeaderboardWsMessage | null = null;
    if (overSummary?.isComplete) {
      const scoredCount = await scoreOverPredictionsTx(
        client,
        matchId,
        targetCycle,
        draft.innings,
        draft.overNumber,
        overSummary.runs,
      );
      if (scoredCount > 0) {
        const rows = await getLeaderboardRows(client, matchId);
        leaderboardEvent = {
          type: "leaderboard",
          matchId,
          cycle: targetCycle,
          innings: draft.innings,
          scoredOver: draft.overNumber,
          leaderboard: rows,
          ts: createdAt,
        };
      }
    }

    // Void pending predictions for overs that will never be bowled (early innings end)
    let voidedCount = 0;
    if (scoreboard.voidedOvers.length > 0) {
      voidedCount = await voidUnbowledOversTx(client, matchId, scoreboard.voidedOvers);
    }

    const ballEvent: BallWsMessage = {
      type: "ball",
      matchId,
      seq,
      cycle: targetCycle,
      innings: draft.innings,
      over: draft.overNumber,
      deliveryIndex: draft.deliveryIndex,
      legalBallInOver,
      batter: { id: draft.batterId, name: findPlayerName(config, draft.batterId) },
      nonStriker: { id: draft.nonStrikerId, name: findPlayerName(config, draft.nonStrikerId) },
      bowler: { id: draft.bowlerId, name: findPlayerName(config, draft.bowlerId) },
      batRuns: draft.batRuns,
      extraType: draft.extraType,
      extraRuns: draft.extraRuns,
      totalRuns,
      isLegal: legal,
      isWicket: draft.isWicket,
      wicketKind: draft.wicketKind,
      dismissedBatter: draft.dismissedBatterId
        ? { id: draft.dismissedBatterId, name: findPlayerName(config, draft.dismissedBatterId) }
        : null,
      fielderName: draft.fielderName,
      shotNote: draft.shotNote,
      token: formatBallToken({
        batRuns: draft.batRuns,
        extraType: draft.extraType,
        extraRuns: draft.extraRuns,
        isWicket: draft.isWicket,
      }),
      scoreboard: {
        ...scoreboard,
        lastSeq: seq,
      },
      openCycle: scoreboard.openTarget.cycle,
      openInnings: scoreboard.openTarget.innings,
      openOver: scoreboard.openTarget.over,
      ts: createdAt,
    };

    return { ballEvent, leaderboardEvent, voidedCount };
  });
}

/**
 * Scores all pending predictions for an over idempotently (`WHERE status = 'pending'`)
 * and accumulates points in `leaderboard_totals` across cycles.
 */
export async function scoreOverPredictionsTx(
  client: pg.PoolClient,
  matchId: string,
  cycle: number,
  innings: InningsNumber,
  overNumber: number,
  actualRuns: number,
): Promise<number> {
  const pending = await client.query<{
    id: string;
    user_id: string;
    bucket: PredictionBucket;
  }>(
    `SELECT id, user_id, bucket
     FROM predictions
     WHERE match_id = $1
       AND cycle = $2
       AND innings = $3
       AND over_number = $4
       AND status = 'pending'
     FOR UPDATE`,
    [matchId, cycle, innings, overNumber],
  );

  for (const row of pending.rows) {
    const { points, outcome } = scorePrediction(row.bucket, actualRuns);
    const updated = await client.query(
      `UPDATE predictions
       SET status = 'scored',
           actual_runs = $2,
           points_awarded = $3,
           scored_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [row.id, actualRuns, points],
    );
    if (updated.rowCount === 1) {
      await client.query(
        `INSERT INTO leaderboard_totals (match_id, user_id, points, exact_hits, adjacent_hits, total_scored, updated_at)
         VALUES ($1, $2, $3, $4, $5, 1, now())
         ON CONFLICT (match_id, user_id)
         DO UPDATE SET
           points = leaderboard_totals.points + EXCLUDED.points,
           exact_hits = leaderboard_totals.exact_hits + EXCLUDED.exact_hits,
           adjacent_hits = leaderboard_totals.adjacent_hits + EXCLUDED.adjacent_hits,
           total_scored = leaderboard_totals.total_scored + 1,
           updated_at = now()`,
        [
          matchId,
          row.user_id,
          points,
          outcome === "exact" ? 1 : 0,
          outcome === "adjacent" ? 1 : 0,
        ],
      );
    }
  }
  return pending.rowCount ?? 0;
}

export async function voidUnbowledOversTx(
  client: pg.PoolClient,
  matchId: string,
  voidedOvers: readonly PredictionTarget[],
): Promise<number> {
  let total = 0;
  for (const target of voidedOvers) {
    const res = await client.query(
      `UPDATE predictions
       SET status = 'voided',
           actual_runs = NULL,
           points_awarded = NULL,
           scored_at = now()
       WHERE match_id = $1
         AND cycle = $2
         AND innings = $3
         AND over_number = $4
         AND status = 'pending'`,
      [matchId, target.cycle, target.innings, target.over],
    );
    total += res.rowCount ?? 0;
  }
  return total;
}
