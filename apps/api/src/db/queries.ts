import {
  type BallRecord,
  type ExtraType,
  type InningsNumber,
  type LeaderboardRow,
  type MatchConfig,
  type ScoreboardSnapshot,
  type WicketKind,
  computeScorecard,
  formatBallToken,
} from "@krikbuzz/shared";
import type pg from "pg";

export interface MatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  status: "scheduled" | "live" | "completed";
  overs_per_innings: number;
  current_cycle: number;
  current_innings: InningsNumber;
  open_cycle: number;
  open_innings: InningsNumber;
  open_over: number;
  last_seq: number;
  config_json: MatchConfig;
  last_ball_at: Date | null;
}

export interface StoredBallRow {
  match_id: string;
  seq: number;
  cycle: number;
  innings: InningsNumber;
  over_number: number;
  delivery_index: number;
  legal_ball_number: number;
  batter_id: string;
  non_striker_id: string;
  bowler_id: string;
  bat_runs: number;
  extra_type: ExtraType;
  extra_runs: number;
  total_runs: number;
  is_legal: boolean;
  is_wicket: boolean;
  wicket_kind: WicketKind | null;
  dismissed_batter_id: string | null;
  fielder_name: string | null;
  shot_note: string | null;
  created_at: Date;
  commentary_text?: string | null;
  commentary_source?: "llm" | "template" | null;
}

export function rowToBallRecord(row: StoredBallRow): BallRecord {
  return {
    matchId: row.match_id,
    seq: row.seq,
    cycle: row.cycle,
    innings: row.innings,
    overNumber: row.over_number,
    deliveryIndex: row.delivery_index,
    batterId: row.batter_id,
    nonStrikerId: row.non_striker_id,
    bowlerId: row.bowler_id,
    batRuns: row.bat_runs,
    extraType: row.extra_type,
    extraRuns: row.extra_runs,
    isWicket: row.is_wicket,
    wicketKind: row.wicket_kind,
    dismissedBatterId: row.dismissed_batter_id,
    fielderName: row.fielder_name,
    shotNote: row.shot_note,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export interface ApiBallItem {
  type: "ball";
  matchId: string;
  seq: number;
  cycle: number;
  innings: InningsNumber;
  over: number;
  deliveryIndex: number;
  legalBallInOver: number;
  batterId: string;
  nonStrikerId: string;
  bowlerId: string;
  batRuns: number;
  extraType: ExtraType;
  extraRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketKind: WicketKind | null;
  dismissedBatterId: string | null;
  fielderName: string | null;
  shotNote: string | null;
  token: string;
  commentary: string | null;
  commentarySource: "llm" | "template" | null;
  ts: string;
}

export function rowToApiBall(row: StoredBallRow): ApiBallItem {
  return {
    type: "ball",
    matchId: row.match_id,
    seq: row.seq,
    cycle: row.cycle,
    innings: row.innings,
    over: row.over_number,
    deliveryIndex: row.delivery_index,
    legalBallInOver: row.legal_ball_number,
    batterId: row.batter_id,
    nonStrikerId: row.non_striker_id,
    bowlerId: row.bowler_id,
    batRuns: row.bat_runs,
    extraType: row.extra_type,
    extraRuns: row.extra_runs,
    totalRuns: row.total_runs,
    isLegal: row.is_legal,
    isWicket: row.is_wicket,
    wicketKind: row.wicket_kind,
    dismissedBatterId: row.dismissed_batter_id,
    fielderName: row.fielder_name,
    shotNote: row.shot_note,
    token: formatBallToken({
      batRuns: row.bat_runs,
      extraType: row.extra_type,
      extraRuns: row.extra_runs,
      isWicket: row.is_wicket,
    }),
    commentary: row.commentary_text ?? null,
    commentarySource: row.commentary_source ?? null,
    ts: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function getMatchRow(
  db: pg.Pool | pg.PoolClient,
  matchId: string,
): Promise<MatchRow | null> {
  const res = await db.query<MatchRow>(
    `SELECT id, title, team_a, team_b, status, overs_per_innings,
            current_cycle, current_innings, open_cycle, open_innings, open_over,
            last_seq, config_json, last_ball_at
     FROM matches
     WHERE id = $1`,
    [matchId],
  );
  return res.rows[0] ?? null;
}

export async function getCycleBalls(
  db: pg.Pool | pg.PoolClient,
  matchId: string,
  cycle: number,
): Promise<StoredBallRow[]> {
  const res = await db.query<StoredBallRow>(
    `SELECT match_id, seq, cycle, innings, over_number, delivery_index, legal_ball_number,
            batter_id, non_striker_id, bowler_id, bat_runs, extra_type, extra_runs, total_runs,
            is_legal, is_wicket, wicket_kind, dismissed_batter_id, fielder_name, shot_note,
            created_at
     FROM balls
     WHERE match_id = $1 AND cycle = $2
     ORDER BY seq ASC`,
    [matchId, cycle],
  );
  return res.rows;
}

export async function getBallsSince(
  db: pg.Pool | pg.PoolClient,
  matchId: string,
  sinceSeq: number,
  limit = 200,
): Promise<StoredBallRow[]> {
  const res = await db.query<StoredBallRow>(
    `SELECT b.match_id, b.seq, b.cycle, b.innings, b.over_number, b.delivery_index,
            b.legal_ball_number, b.batter_id, b.non_striker_id, b.bowler_id, b.bat_runs,
            b.extra_type, b.extra_runs, b.total_runs, b.is_legal, b.is_wicket,
            b.wicket_kind, b.dismissed_batter_id, b.fielder_name, b.shot_note, b.created_at,
            c.text AS commentary_text, c.source AS commentary_source
     FROM balls b
     LEFT JOIN commentaries c ON c.match_id = b.match_id AND c.seq = b.seq
     WHERE b.match_id = $1 AND b.seq > $2
     ORDER BY b.seq ASC
     LIMIT $3`,
    [matchId, sinceSeq, limit],
  );
  return res.rows;
}

export async function getLeaderboardRows(
  db: pg.Pool | pg.PoolClient,
  matchId: string,
  limit = 50,
): Promise<LeaderboardRow[]> {
  const res = await db.query<{
    user_id: string;
    user_name: string;
    points: number;
    exact_hits: number;
    adjacent_hits: number;
    total_scored: number;
  }>(
    `SELECT lt.user_id, u.name AS user_name, lt.points, lt.exact_hits, lt.adjacent_hits, lt.total_scored
     FROM leaderboard_totals lt
     JOIN users u ON u.id = lt.user_id
     WHERE lt.match_id = $1
     ORDER BY lt.points DESC, lt.exact_hits DESC, lt.updated_at ASC
     LIMIT $2`,
    [matchId, limit],
  );
  return res.rows.map((r, idx) => ({
    rank: idx + 1,
    userId: r.user_id,
    userName: r.user_name,
    points: r.points,
    exactHits: r.exact_hits,
    adjacentHits: r.adjacent_hits,
    totalScored: r.total_scored,
  }));
}

export interface MatchSummaryResponse {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: "scheduled" | "live" | "completed";
  oversPerInnings: number;
  cycle: number;
  openCycle: number;
  openInnings: InningsNumber;
  openOver: number;
  lastSeq: number;
  lastBallAt: string | null;
  scoreboard: ScoreboardSnapshot;
}

export async function listMatchSummaries(pool: pg.Pool): Promise<MatchSummaryResponse[]> {
  const matches = await pool.query<MatchRow>(
    `SELECT id, title, team_a, team_b, status, overs_per_innings,
            current_cycle, current_innings, open_cycle, open_innings, open_over,
            last_seq, config_json, last_ball_at
     FROM matches
     ORDER BY id ASC`,
  );

  const results: MatchSummaryResponse[] = [];
  for (const row of matches.rows) {
    const cycleRows = await getCycleBalls(pool, row.id, row.current_cycle);
    const scoreboard = computeScorecard(
      cycleRows.map(rowToBallRecord),
      row.config_json,
      row.current_cycle,
    );
    results.push({
      id: row.id,
      title: row.title,
      teamA: row.team_a,
      teamB: row.team_b,
      status: row.status,
      oversPerInnings: row.overs_per_innings,
      cycle: row.current_cycle,
      openCycle: row.open_cycle,
      openInnings: row.open_innings,
      openOver: row.open_over,
      lastSeq: row.last_seq,
      lastBallAt: row.last_ball_at ? row.last_ball_at.toISOString() : null,
      scoreboard: {
        ...scoreboard,
        lastSeq: row.last_seq,
      },
    });
  }
  return results;
}
