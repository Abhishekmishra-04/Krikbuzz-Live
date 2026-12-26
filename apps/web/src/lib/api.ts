import type {
  LeaderboardRow,
  PredictionBucket,
  ScoreboardSnapshot,
  UserPublic,
} from "@krikbuzz/shared";

export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") ?? "http://localhost:4000";

export const WS_BASE_URL =
  process.env.NEXT_PUBLIC_WS_URL?.replace(/\/$/, "") ??
  API_BASE_URL.replace(/^http/, "ws");

export interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: "scheduled" | "live" | "completed";
  oversPerInnings: number;
  cycle: number;
  openCycle: number;
  openInnings: 1 | 2;
  openOver: number;
  lastSeq: number;
  lastBallAt: string | null;
  scoreboard: ScoreboardSnapshot;
}

export interface FeedBall {
  type: "ball";
  matchId: string;
  seq: number;
  cycle: number;
  innings: 1 | 2;
  over: number;
  deliveryIndex: number;
  legalBallInOver: number;
  batter?: { id: string; name: string };
  nonStriker?: { id: string; name: string };
  bowler?: { id: string; name: string };
  batterId?: string;
  bowlerId?: string;
  batRuns: number;
  extraType: string;
  extraRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketKind: string | null;
  fielderName?: string | null;
  shotNote?: string | null;
  token: string;
  commentary?: string | null;
  commentarySource?: "llm" | "template" | null;
  scoreboard?: ScoreboardSnapshot;
  openCycle?: number;
  openInnings?: 1 | 2;
  openOver?: number;
  ts: string;
}

export interface ChatItem {
  id: string;
  userId: string;
  userName: string;
  text: string;
  ts: string;
}

export interface MyPredictionItem {
  id: string;
  cycle: number;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  status: "pending" | "scored" | "voided";
  actualRuns: number | null;
  pointsAwarded: number | null;
  createdAt: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

async function requestJson<T>(
  path: string,
  init?: RequestInit & { token?: string | null },
): Promise<T> {
  const headers: Record<string, string> = {
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
    ...(init?.token ? { Authorization: `Bearer ${init.token}` } : {}),
  };
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const retryHeader = res.headers.get("retry-after");
    throw new ApiError(
      res.status,
      typeof data.error === "string" ? data.error : `Request failed (${res.status})`,
      retryHeader ? Number(retryHeader) : undefined,
    );
  }
  return data as T;
}

export async function fetchMatches(): Promise<MatchSummary[]> {
  const res = await requestJson<{ matches: MatchSummary[] }>("/api/matches");
  return res.matches;
}

export async function fetchBallsSince(matchId: string, since: number): Promise<FeedBall[]> {
  const res = await requestJson<{ balls: FeedBall[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`,
  );
  return res.balls;
}

export async function fetchLeaderboard(matchId: string): Promise<LeaderboardRow[]> {
  const res = await requestJson<{ leaderboard: LeaderboardRow[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/leaderboard`,
  );
  return res.leaderboard;
}

export async function fetchChatHistory(matchId: string): Promise<ChatItem[]> {
  const res = await requestJson<{ messages: ChatItem[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat?limit=60`,
  );
  return res.messages;
}

export async function fetchMyPredictions(
  matchId: string,
  token: string,
): Promise<MyPredictionItem[]> {
  const res = await requestJson<{ predictions: MyPredictionItem[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions/me`,
    { token },
  );
  return res.predictions;
}

export async function signupApi(input: {
  email: string;
  password: string;
  name: string;
}): Promise<{ token: string; user: UserPublic }> {
  return requestJson("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function loginApi(input: {
  email: string;
  password: string;
}): Promise<{ token: string; user: UserPublic }> {
  return requestJson("/api/auth/login", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function placePredictionApi(
  matchId: string,
  token: string,
  input: { innings: 1 | 2; over: number; bucket: PredictionBucket },
): Promise<MyPredictionItem> {
  const res = await requestJson<{ prediction: MyPredictionItem }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions`,
    {
      method: "POST",
      token,
      body: JSON.stringify(input),
    },
  );
  return res.prediction;
}

export async function sendChatApi(
  matchId: string,
  token: string,
  text: string,
): Promise<ChatItem> {
  const res = await requestJson<{ message: ChatItem }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat`,
    {
      method: "POST",
      token,
      body: JSON.stringify({ text }),
    },
  );
  return res.message;
}

export async function askMatchApi(
  matchId: string,
  question: string,
): Promise<{ answer: string; intent?: string; source?: string; refused?: boolean }> {
  return requestJson(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: "POST",
    body: JSON.stringify({ question }),
  });
}
