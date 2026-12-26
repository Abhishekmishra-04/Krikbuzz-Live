import { z } from "zod";

export const DEFAULT_OVERS_PER_INNINGS = 6;
export const DEFAULT_MAX_WICKETS = 10;
export const BALLS_PER_OVER = 6;

export const ROLES = ["fan", "admin"] as const;
export const EXTRA_TYPES = ["none", "wide", "no_ball", "bye", "leg_bye"] as const;
export const WICKET_KINDS = [
  "bowled",
  "caught",
  "lbw",
  "run_out",
  "stumped",
  "hit_wicket",
] as const;
export const PREDICTION_BUCKETS = ["0-5", "6-10", "11+"] as const;
export const PREDICTION_STATUSES = ["pending", "scored", "voided"] as const;

export type Role = (typeof ROLES)[number];
export type ExtraType = (typeof EXTRA_TYPES)[number];
export type WicketKind = (typeof WICKET_KINDS)[number];
export type PredictionBucket = (typeof PREDICTION_BUCKETS)[number];
export type PredictionStatus = (typeof PREDICTION_STATUSES)[number];
export type InningsNumber = 1 | 2;

export const playerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  shortName: z.string().min(1),
  role: z.enum(["batter", "bowler", "all_rounder", "keeper"]),
});
export type Player = z.infer<typeof playerSchema>;

export const teamConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  shortName: z.string().min(2).max(5),
  players: z.array(playerSchema).min(2),
});
export type TeamConfig = z.infer<typeof teamConfigSchema>;

export const matchConfigSchema = z.object({
  matchId: z.string().min(1),
  title: z.string().min(1),
  venue: z.string().min(1),
  oversPerInnings: z.number().int().min(1).max(50).default(DEFAULT_OVERS_PER_INNINGS),
  maxWickets: z.number().int().min(1).max(10).default(DEFAULT_MAX_WICKETS),
  teamA: teamConfigSchema, // bats first in innings 1
  teamB: teamConfigSchema, // bats second in innings 2
});
export type MatchConfig = z.infer<typeof matchConfigSchema>;

export const ballRecordSchema = z.object({
  matchId: z.string().min(1),
  seq: z.number().int().min(1),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  overNumber: z.number().int().min(1), // 1-based over number
  deliveryIndex: z.number().int().min(1), // 1..n within over (incl. extras)
  batterId: z.string().min(1),
  nonStrikerId: z.string().min(1),
  bowlerId: z.string().min(1),
  batRuns: z.number().int().min(0).max(6),
  extraType: z.enum(EXTRA_TYPES),
  extraRuns: z.number().int().min(0).max(7),
  isWicket: z.boolean(),
  wicketKind: z.enum(WICKET_KINDS).nullable(),
  dismissedBatterId: z.string().min(1).nullable(),
  fielderName: z.string().min(1).nullable(),
  shotNote: z.string().max(60).nullable(),
  createdAt: z.string().datetime({ offset: true }).or(z.string().min(1)),
});
export type BallRecord = z.infer<typeof ballRecordSchema>;

// ─── REST Contract Schemas ───────────────────────────────────────────────────

// Signup NEVER accepts a role; unknown fields (like role: "admin") are stripped.
export const signupRequestSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(80),
});
export type SignupRequest = z.infer<typeof signupRequestSchema>;

export const loginRequestSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const userPublicSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string(),
  role: z.enum(ROLES),
});
export type UserPublic = z.infer<typeof userPublicSchema>;

export const ballsQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

// Server, NOT client, decides the cycle.
export const predictionRequestSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(1),
  bucket: z.enum(PREDICTION_BUCKETS),
});
export type PredictionRequest = z.infer<typeof predictionRequestSchema>;

export const chatRequestSchema = z.object({
  text: z.string().trim().min(1).max(500),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const askRequestSchema = z.object({
  question: z.string().trim().min(1).max(300),
});
export type AskRequest = z.infer<typeof askRequestSchema>;

export const simulateRequestSchema = z
  .object({
    action: z.enum(["start", "pause", "step", "status"]).default("step"),
  })
  .default({ action: "step" });
export type SimulateRequest = z.infer<typeof simulateRequestSchema>;

// ─── Prediction Scoring Helpers ──────────────────────────────────────────────

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

export function scorePrediction(
  predicted: PredictionBucket,
  actualRuns: number,
): { points: 10 | 3 | 0; outcome: "exact" | "adjacent" | "miss" } {
  const actualBucket = bucketForRuns(actualRuns);
  if (predicted === actualBucket) {
    return { points: 10, outcome: "exact" };
  }
  const predIdx = PREDICTION_BUCKETS.indexOf(predicted);
  const actualIdx = PREDICTION_BUCKETS.indexOf(actualBucket);
  if (Math.abs(predIdx - actualIdx) === 1) {
    return { points: 3, outcome: "adjacent" };
  }
  return { points: 0, outcome: "miss" };
}

// ─── Scoreboard Snapshot Types ───────────────────────────────────────────────

export interface PredictionTarget {
  cycle: number;
  innings: InningsNumber;
  over: number; // 1-based over number
}

export interface BatterStats {
  playerId: string;
  name: string;
  shortName: string;
  runs: number;
  ballsFaced: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  isOut: boolean;
  dismissal: string | null;
  battingPosition: number;
}

export interface BowlerStats {
  playerId: string;
  name: string;
  shortName: string;
  legalBalls: number;
  overs: string;
  maidens: number;
  runsConceded: number;
  wickets: number;
  wides: number;
  noBalls: number;
  economy: number;
}

export interface ExtrasBreakdown {
  wides: number;
  noBalls: number;
  byes: number;
  legByes: number;
  total: number;
}

export interface FallOfWicket {
  wicketNumber: number;
  score: number;
  overs: string;
  batterId: string;
  batterName: string;
  kind: WicketKind;
  bowlerName: string;
  fielderName: string | null;
}

export interface Partnership {
  runs: number;
  balls: number;
  batter1Id: string;
  batter1Name: string;
  batter2Id: string;
  batter2Name: string;
}

export interface OverSummary {
  overNumber: number; // 1-based
  bowlerId: string;
  bowlerName: string;
  runs: number; // includes ALL extras
  wickets: number;
  legalBalls: number;
  isComplete: boolean;
  deliveries: string[]; // short tokens e.g. "0", "4", "W", "1wd", "2nb"
}

export interface InningsSnapshot {
  innings: InningsNumber;
  battingTeamId: string;
  battingTeamName: string;
  battingTeamShort: string;
  bowlingTeamId: string;
  bowlingTeamName: string;
  bowlingTeamShort: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string; // e.g. "3.4"
  runRate: number;
  target: number | null;
  requiredRunRate: number | null;
  extras: ExtrasBreakdown;
  isComplete: boolean;
  completionReason: "overs_complete" | "all_out" | "target_chased" | null;
  currentOverNumber: number; // 1-based over currently in play (or next to be bowled)
  currentOverStarted: boolean; // true once first delivery (even wide/no-ball) is bowled
  strikerId: string | null;
  nonStrikerId: string | null;
  currentBowlerId: string | null;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  fallOfWickets: FallOfWicket[];
  currentPartnership: Partnership | null;
  highestPartnership: Partnership | null;
  oversSummary: OverSummary[];
}

export interface ScoreboardSnapshot {
  matchId: string;
  cycle: number;
  oversPerInnings: number;
  maxWickets: number;
  currentInnings: InningsNumber;
  status: "scheduled" | "live" | "completed";
  resultText: string | null;
  winnerTeamId: string | null;
  innings1: InningsSnapshot;
  innings2: InningsSnapshot | null;
  openTarget: PredictionTarget;
  voidedOvers: PredictionTarget[];
  lastSeq: number;
}

// ─── WebSocket Message Schemas ───────────────────────────────────────────────

export const leaderboardRowSchema = z.object({
  rank: z.number().int().min(1),
  userId: z.string(),
  userName: z.string(),
  points: z.number().int().min(0),
  exactHits: z.number().int().min(0),
  adjacentHits: z.number().int().min(0),
  totalScored: z.number().int().min(0),
});
export type LeaderboardRow = z.infer<typeof leaderboardRowSchema>;

export const ballWsMessageSchema = z.object({
  type: z.literal("ball"),
  matchId: z.string(),
  seq: z.number().int().min(1),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(1),
  deliveryIndex: z.number().int().min(1),
  legalBallInOver: z.number().int().min(0).max(6),
  batter: z.object({ id: z.string(), name: z.string() }),
  nonStriker: z.object({ id: z.string(), name: z.string() }),
  bowler: z.object({ id: z.string(), name: z.string() }),
  batRuns: z.number().int().min(0).max(6),
  extraType: z.enum(EXTRA_TYPES),
  extraRuns: z.number().int().min(0).max(7),
  totalRuns: z.number().int().min(0),
  isLegal: z.boolean(),
  isWicket: z.boolean(),
  wicketKind: z.enum(WICKET_KINDS).nullable(),
  dismissedBatter: z.object({ id: z.string(), name: z.string() }).nullable(),
  fielderName: z.string().nullable(),
  shotNote: z.string().nullable(),
  token: z.string(),
  scoreboard: z.any(),
  openCycle: z.number().int().min(1),
  openInnings: z.union([z.literal(1), z.literal(2)]),
  openOver: z.number().int().min(1),
  ts: z.string(),
});
export type BallWsMessage = Omit<z.infer<typeof ballWsMessageSchema>, "scoreboard"> & {
  scoreboard: ScoreboardSnapshot;
};

export const commentaryWsMessageSchema = z.object({
  type: z.literal("commentary"),
  matchId: z.string(),
  seq: z.number().int().min(1),
  text: z.string(),
  source: z.enum(["llm", "template"]),
  ts: z.string(),
});
export type CommentaryWsMessage = z.infer<typeof commentaryWsMessageSchema>;

export const chatWsMessageSchema = z.object({
  type: z.literal("chat"),
  matchId: z.string(),
  id: z.string(),
  userId: z.string(),
  userName: z.string(),
  text: z.string(),
  ts: z.string(),
});
export type ChatWsMessage = z.infer<typeof chatWsMessageSchema>;

export const leaderboardWsMessageSchema = z.object({
  type: z.literal("leaderboard"),
  matchId: z.string(),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  scoredOver: z.number().int().min(1),
  leaderboard: z.array(leaderboardRowSchema),
  ts: z.string(),
});
export type LeaderboardWsMessage = z.infer<typeof leaderboardWsMessageSchema>;

export const inningsSummaryWsMessageSchema = z.object({
  type: z.literal("innings_summary"),
  matchId: z.string(),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  summary: z.string(),
  highlights: z.tuple([z.string(), z.string(), z.string()]),
  source: z.enum(["llm", "template"]),
  ts: z.string(),
});
export type InningsSummaryWsMessage = z.infer<typeof inningsSummaryWsMessageSchema>;

export const errorWsMessageSchema = z.object({
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
});
export type ErrorWsMessage = z.infer<typeof errorWsMessageSchema>;

export const serverWsMessageSchema = z.discriminatedUnion("type", [
  ballWsMessageSchema,
  commentaryWsMessageSchema,
  chatWsMessageSchema,
  leaderboardWsMessageSchema,
  inningsSummaryWsMessageSchema,
  errorWsMessageSchema,
]);
export type ServerWsMessage =
  | BallWsMessage
  | CommentaryWsMessage
  | ChatWsMessage
  | LeaderboardWsMessage
  | InningsSummaryWsMessage
  | ErrorWsMessage;
