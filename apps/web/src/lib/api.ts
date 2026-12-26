import type {
  LeaderboardRow,
  PredictionBucket,
  ScoreboardSnapshot,
  UserPublic,
} from "@krikbuzz/shared";

const EXPLICIT_API_URL = process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "");
const EXPLICIT_WS_URL = process.env.NEXT_PUBLIC_WS_URL?.replace(/\/$/, "");

/**
 * Resolves the API base URL cleanly at runtime so both http://localhost:3000
 * and http://127.0.0.1:3000 talk to the matching local API origin seamlessly.
 */
export function getApiBaseUrl(): string {
  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      if (!EXPLICIT_API_URL || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(EXPLICIT_API_URL)) {
        const port = EXPLICIT_API_URL ? new URL(EXPLICIT_API_URL).port || "4000" : "4000";
        return `${window.location.protocol}//${host}:${port}`;
      }
    }
  }
  return EXPLICIT_API_URL ?? "http://localhost:4000";
}

export function getWsBaseUrl(): string {
  if (EXPLICIT_WS_URL && typeof window === "undefined") return EXPLICIT_WS_URL;
  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const port = EXPLICIT_WS_URL ? new URL(EXPLICIT_WS_URL).port || "4000" : "4000";
      return `${wsProto}//${host}:${port}`;
    }
  }
  return EXPLICIT_WS_URL ?? getApiBaseUrl().replace(/^http/, "ws");
}

export const API_BASE_URL = EXPLICIT_API_URL ?? "http://localhost:4000";
export const WS_BASE_URL = EXPLICIT_WS_URL ?? API_BASE_URL.replace(/^http/, "ws");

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
  const baseUrl = getApiBaseUrl();
  const headers: Record<string, string> = {
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
    ...(init?.token ? { Authorization: `Bearer ${init.token}` } : {}),
  };
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
  } catch {
    throw new ApiError(
      0,
      `Cannot reach the API at ${baseUrl}. Make sure the API server is running and CORS allows this page.`,
    );
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const retryHeader = res.headers.get("retry-after");
    let message =
      typeof data.error === "string" ? data.error : `Request failed (${res.status})`;
    if (data.details && typeof data.details === "object") {
      const fieldMsgs: string[] = [];
      for (const [field, errs] of Object.entries(data.details as Record<string, unknown>)) {
        if (Array.isArray(errs) && errs.length > 0 && typeof errs[0] === "string") {
          fieldMsgs.push(`${field}: ${errs[0]}`);
        }
      }
      if (fieldMsgs.length > 0) {
        message = fieldMsgs.join(" · ");
      }
    }
    throw new ApiError(res.status, message, retryHeader ? Number(retryHeader) : undefined);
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
