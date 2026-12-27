import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import {
  askRequestSchema,
  ballsQuerySchema,
  chatRequestSchema,
  computeScorecard,
  loginRequestSchema,
  predictionRequestSchema,
  signupRequestSchema,
  simulateRequestSchema,
  type ChatWsMessage,
  type Role,
  type UserPublic,
} from "@krikbuzz/shared";
import type pg from "pg";
import { answerMatchQuestion } from "./ai/ask.js";
import { createLlmClient, type LlmClient } from "./ai/llm-client.js";
import { JwtService, type TokenPayload } from "./auth/jwt.js";
import { hashPassword, verifyPassword } from "./auth/password.js";
import { type EventBus, matchEventsChannel } from "./bus/types.js";
import { moderateChatMessage } from "./chat/moderation.js";
import { InMemoryRateLimiter, type RateLimiter } from "./chat/rate-limit.js";
import { type DeliveryDraft, commitBall } from "./db/ball-writer.js";
import { acquireSharedMatchLock } from "./db/locks.js";
import { withTransaction } from "./db/pool.js";
import {
  getBallsSince,
  getCycleBalls,
  getLeaderboardRows,
  getMatchRow,
  listMatchSummaries,
  rowToApiBall,
  rowToBallRecord,
} from "./db/queries.js";

export interface AppDependencies {
  pool: pg.Pool;
  eventBus: EventBus;
  jwt: JwtService;
  corsOrigin: string;
  /** Optional chat rate limiter override (default: 5 messages / 10s per user). */
  chatRateLimiter?: RateLimiter;
  /** Optional LLM client override (default: disabled / fallback mode). */
  llmClient?: LlmClient;
  /** Optional structured log callback. */
  onLog?: (data: Record<string, unknown>) => void;
  /** Optional step handler injected by simulator (Phase 4). */
  onSimulateAction?: (
    matchId: string,
    action: "start" | "pause" | "step" | "status",
  ) => Promise<{ ok: boolean; status: string; lastSeq: number; cycle: number }>;
  /** Optional test hook to deterministically align prediction vs ball-1 race tests. */
  predictionBeforeLockCheckHook?: () => Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: TokenPayload;
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "23505"
  );
}

// Dummy argon2id hash computed lazily once for login timing equalization
let dummyHashPromise: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword("krikbuzz-dummy-constant-time-secret");
  }
  return dummyHashPromise;
}

export function buildApp(deps: AppDependencies): FastifyInstance {
  const app = Fastify({
    logger: false,
  });

  const chatRateLimiter = deps.chatRateLimiter ?? new InMemoryRateLimiter(5, 10_000);
  const askRateLimiter = new InMemoryRateLimiter(20, 60_000);
  const llmClient =
    deps.llmClient ??
    createLlmClient({
      provider: "none",
      geminiModel: "gemini-3.5-flash-lite",
      groqModel: "openai/gpt-oss-20b",
    });
  const log = deps.onLog ?? ((data) => console.warn(JSON.stringify(data)));

  const rawOrigins = deps.corsOrigin
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  // Automatically treat http://localhost:<port> and http://127.0.0.1:<port> as paired local origins
  const expandedOrigins = new Set<string>(rawOrigins);
  for (const origin of rawOrigins) {
    if (origin.startsWith("http://localhost:")) {
      expandedOrigins.add(origin.replace("http://localhost:", "http://127.0.0.1:"));
    } else if (origin.startsWith("http://127.0.0.1:")) {
      expandedOrigins.add(origin.replace("http://127.0.0.1:", "http://localhost:"));
    }
  }
  const allowedOrigins = Array.from(expandedOrigins);

  app.register(cors, {
    origin: allowedOrigins.length === 1 && allowedOrigins[0] === "*" ? true : allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });

  async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      reply.code(401).send({ error: "Missing or invalid Authorization Bearer token" });
      return false;
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      reply.code(401).send({ error: "Empty Bearer token" });
      return false;
    }
    try {
      req.authUser = await deps.jwt.verify(token);
      return true;
    } catch {
      reply.code(401).send({ error: "Invalid or expired token" });
      return false;
    }
  }

  async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const ok = await requireAuth(req, reply);
    if (!ok) return false;
    if (req.authUser?.role !== "admin") {
      reply.code(403).send({ error: "Admin role required" });
      return false;
    }
    return true;
  }

  // ── Service Info ────────────────────────────────────────────────────────────
  app.get("/", async () => {
    return {
      service: "krikbuzz-live-api",
      status: "ok",
      health: "/api/health",
      matches: "/api/matches",
      websocket: "/ws?matchId=demo&since=0",
      webUrl: "https://krikbuzz-live-six-steel.vercel.app",
    };
  });

  // ── Health ──────────────────────────────────────────────────────────────────
  app.get("/api/health", async () => {
    return { status: "ok" };
  });

  // ── Auth ────────────────────────────────────────────────────────────────────
  app.post("/api/auth/signup", async (req, reply) => {
    const parsed = signupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid signup payload",
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const email = parsed.data.email.toLowerCase();
    const name = parsed.data.name;
    const passwordHash = await hashPassword(parsed.data.password);
    // Role is ALWAYS forced to 'fan'; signup never accepts a role.
    const role: Role = "fan";

    try {
      const res = await deps.pool.query<{
        id: string;
        email: string;
        name: string;
        role: Role;
      }>(
        `INSERT INTO users (email, name, password_hash, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role`,
        [email, name, passwordHash, role],
      );
      const user: UserPublic = res.rows[0]!;
      const token = await deps.jwt.sign(user);
      return reply.code(201).send({ token, user });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        return reply.code(409).send({ error: "An account with this email already exists" });
      }
      throw err;
    }
  });

  app.post("/api/auth/login", async (req, reply) => {
    const parsed = loginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid login payload" });
    }

    const email = parsed.data.email.toLowerCase();
    const res = await deps.pool.query<{
      id: string;
      email: string;
      name: string;
      role: Role;
      password_hash: string;
    }>(
      `SELECT id, email, name, role, password_hash
       FROM users
       WHERE lower(email) = $1`,
      [email],
    );

    const row = res.rows[0];
    const hashToCheck = row ? row.password_hash : await getDummyHash();
    const valid = await verifyPassword(parsed.data.password, hashToCheck);
    if (!row || !valid) {
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    const user: UserPublic = {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
    };
    const token = await deps.jwt.sign(user);
    return reply.code(200).send({ token, user });
  });

  // ── Matches & Balls ─────────────────────────────────────────────────────────
  app.get("/api/matches", async () => {
    const matches = await listMatchSummaries(deps.pool);
    return { matches };
  });

  app.get<{ Params: { id: string } }>("/api/matches/:id/balls", async (req, reply) => {
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }
    const parsedQuery = ballsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({ error: "Invalid since query parameter" });
    }
    const rows = await getBallsSince(
      deps.pool,
      matchId,
      parsedQuery.data.since,
      parsedQuery.data.limit ?? 500,
    );
    return { balls: rows.map(rowToApiBall) };
  });

  // ── Predictions (shared xact advisory lock; server decides cycle) ───────────
  app.post<{ Params: { id: string } }>("/api/matches/:id/predictions", async (req, reply) => {
    if (!(await requireAuth(req, reply))) return;
    const matchId = req.params.id;
    const parsed = predictionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid prediction payload",
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const userId = req.authUser!.sub;
    const { innings, over, bucket } = parsed.data;

    try {
      const outcome = await withTransaction(deps.pool, async (client) => {
        // Shared transaction advisory lock: concurrent fans run in parallel;
        // strictly serialized against exclusive ball writes (never FOR UPDATE on matches).
        await acquireSharedMatchLock(client, matchId);

        if (deps.predictionBeforeLockCheckHook) {
          await deps.predictionBeforeLockCheckHook();
        }

        const match = await getMatchRow(client, matchId);
        if (!match) {
          return { kind: "not_found" as const };
        }

        if (over > match.overs_per_innings) {
          return {
            kind: "bad_request" as const,
            message: `Over must be between 1 and ${match.overs_per_innings}`,
          };
        }

        // Server, NOT client, decides the cycle.
        const serverCycle = match.open_cycle;
        if (innings !== match.open_innings || over !== match.open_over) {
          return {
            kind: "conflict" as const,
            message: `Predictions are only open for cycle ${match.open_cycle}, innings ${match.open_innings}, over ${match.open_over}`,
            openCycle: match.open_cycle,
            openInnings: match.open_innings,
            openOver: match.open_over,
          };
        }

        // Defense-in-depth: confirm no delivery (even wide/no-ball) exists for this over in serverCycle
        const existsRes = await client.query(
          `SELECT 1 FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_number = $4
           LIMIT 1`,
          [matchId, serverCycle, innings, over],
        );
        if ((existsRes.rowCount ?? 0) > 0) {
          return {
            kind: "conflict" as const,
            message: `Over ${over} of innings ${innings} has already started and is locked`,
            openCycle: match.open_cycle,
            openInnings: match.open_innings,
            openOver: match.open_over,
          };
        }

        const ins = await client.query<{
          id: string;
          cycle: number;
          innings: number;
          over_number: number;
          bucket: string;
          status: string;
          created_at: Date;
        }>(
          `INSERT INTO predictions (match_id, cycle, innings, over_number, user_id, bucket, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending')
           RETURNING id, cycle, innings, over_number, bucket, status, created_at`,
          [matchId, serverCycle, innings, over, userId, bucket],
        );
        return { kind: "created" as const, row: ins.rows[0]! };
      });

      if (outcome.kind === "not_found") {
        return reply.code(404).send({ error: "Match not found" });
      }
      if (outcome.kind === "bad_request") {
        return reply.code(400).send({ error: outcome.message });
      }
      if (outcome.kind === "conflict") {
        return reply.code(409).send({
          error: outcome.message,
          openCycle: outcome.openCycle,
          openInnings: outcome.openInnings,
          openOver: outcome.openOver,
        });
      }

      return reply.code(201).send({
        prediction: {
          id: outcome.row.id,
          matchId,
          cycle: outcome.row.cycle,
          innings: outcome.row.innings,
          over: outcome.row.over_number,
          bucket: outcome.row.bucket,
          status: outcome.row.status,
          createdAt: outcome.row.created_at.toISOString(),
        },
      });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        return reply.code(409).send({ error: "You already placed a prediction for this over" });
      }
      throw err;
    }
  });

  // ── Leaderboard (accumulated across cycles) ─────────────────────────────────
  app.get<{ Params: { id: string } }>("/api/matches/:id/predictions/me", async (req, reply) => {
    if (!(await requireAuth(req, reply))) return;
    const matchId = req.params.id;
    const res = await deps.pool.query<{
      id: string;
      cycle: number;
      innings: number;
      over_number: number;
      bucket: string;
      status: string;
      actual_runs: number | null;
      points_awarded: number | null;
      created_at: Date;
      scored_at: Date | null;
    }>(
      `SELECT id, cycle, innings, over_number, bucket, status, actual_runs, points_awarded, created_at, scored_at
       FROM predictions
       WHERE match_id = $1 AND user_id = $2
       ORDER BY created_at DESC
       LIMIT 30`,
      [matchId, req.authUser!.sub],
    );
    return {
      predictions: res.rows.map((r) => ({
        id: r.id,
        matchId,
        cycle: r.cycle,
        innings: r.innings,
        over: r.over_number,
        bucket: r.bucket,
        status: r.status,
        actualRuns: r.actual_runs,
        pointsAwarded: r.points_awarded,
        createdAt: r.created_at.toISOString(),
        scoredAt: r.scored_at ? r.scored_at.toISOString() : null,
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/matches/:id/leaderboard", async (req, reply) => {
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }
    const leaderboard = await getLeaderboardRows(deps.pool, matchId);
    return { leaderboard };
  });

  // ── Chat (5 msgs / 10s + blocklist & AI moderation) ─────────────────────────
  app.get<{ Params: { id: string } }>("/api/matches/:id/chat", async (req, reply) => {
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }
    const rawLimit = Number((req.query as { limit?: string }).limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;
    const res = await deps.pool.query<{
      id: string;
      user_id: string;
      user_name: string;
      text: string;
      created_at: Date;
    }>(
      `SELECT id, user_id, user_name, text, created_at
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [matchId, limit],
    );
    return {
      messages: res.rows.reverse().map((r) => ({
        type: "chat" as const,
        matchId,
        id: r.id,
        userId: r.user_id,
        userName: r.user_name,
        text: r.text,
        ts: r.created_at.toISOString(),
      })),
    };
  });

  app.post<{ Params: { id: string } }>("/api/matches/:id/chat", async (req, reply) => {
    if (!(await requireAuth(req, reply))) return;
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }

    const parsed = chatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid chat message",
        details: parsed.error.flatten().fieldErrors,
      });
    }

    // Rate limit: 5 messages per 10 seconds per user
    const rl = await chatRateLimiter.check(`chat:${req.authUser!.sub}`);
    if (!rl.allowed) {
      reply.header("Retry-After", String(rl.retryAfterSec));
      return reply.code(429).send({
        error: "Rate limit exceeded (max 5 messages per 10 seconds)",
        retryAfterSec: rl.retryAfterSec,
      });
    }

    // Moderation: local blocklist (EN/HI/Hinglish) -> LLM with short timeout -> fallback to blocklist
    const mod = await moderateChatMessage(parsed.data.text, llmClient, {
      timeoutMs: 1_500,
      onFallbackLog: log,
    });
    if (!mod.allowed) {
      return reply.code(422).send({
        error: "Message rejected by moderation for abusive content",
        source: mod.source,
      });
    }

    const ins = await deps.pool.query<{ id: string; created_at: Date }>(
      `INSERT INTO chat_messages (match_id, user_id, user_name, text, moderation_source)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, created_at`,
      [matchId, req.authUser!.sub, req.authUser!.name, parsed.data.text, mod.source],
    );

    const chatMsg: ChatWsMessage = {
      type: "chat",
      matchId,
      id: ins.rows[0]!.id,
      userId: req.authUser!.sub,
      userName: req.authUser!.name,
      text: parsed.data.text,
      ts: ins.rows[0]!.created_at.toISOString(),
    };
    await deps.eventBus.publish(matchEventsChannel(matchId), JSON.stringify(chatMsg));

    return reply.code(201).send({ message: chatMsg });
  });

  app.post<{ Params: { id: string } }>("/api/matches/:id/ask", async (req, reply) => {
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }
    const parsed = askRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid ask question",
        details: parsed.error.flatten().fieldErrors,
      });
    }
    const rlKey = `ask:${req.ip}:${matchId}`;
    const rl = await askRateLimiter.check(rlKey);
    if (!rl.allowed) {
      reply.header("Retry-After", String(rl.retryAfterSec));
      return reply.code(429).send({ error: "Too many Ask requests, please wait a moment" });
    }

    const result = await answerMatchQuestion({
      pool: deps.pool,
      matchId,
      question: parsed.data.question,
      llm: llmClient,
    });
    return reply.code(200).send(result);
  });

  // ── Admin-only Simulate Control ─────────────────────────────────────────────
  app.post<{ Params: { id: string } }>("/api/matches/:id/simulate", async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const matchId = req.params.id;
    const match = await getMatchRow(deps.pool, matchId);
    if (!match) {
      return reply.code(404).send({ error: "Match not found" });
    }
    const parsed = simulateRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid simulate payload" });
    }

    if (deps.onSimulateAction) {
      const res = await deps.onSimulateAction(matchId, parsed.data.action);
      return reply.code(200).send(res);
    }

    if (parsed.data.action === "status") {
      return reply.code(200).send({
        ok: true,
        status: match.status,
        lastSeq: match.last_seq,
        cycle: match.current_cycle,
      });
    }

    // Simple deterministic single-ball step fallback for Phase 3 smoke tests
    const cycleRows = await getCycleBalls(deps.pool, matchId, match.current_cycle);
    const sc = computeScorecard(
      cycleRows.map(rowToBallRecord),
      match.config_json,
      match.current_cycle,
    );
    const nextCycle =
      sc.status === "completed" ? match.current_cycle + 1 : match.current_cycle;
    const nextInnings =
      sc.status === "completed" ? 1 : sc.currentInnings;
    const activeInn =
      sc.status === "completed"
        ? null
        : nextInnings === 1
          ? sc.innings1
          : sc.innings2;
    const nextOver = activeInn ? activeInn.currentOverNumber : 1;
    const prevDeliveries =
      sc.status === "completed"
        ? 0
        : cycleRows.filter((r) => r.innings === nextInnings && r.over_number === nextOver).length;

    const batTeam = nextInnings === 1 ? match.config_json.teamA : match.config_json.teamB;
    const bowlTeam = nextInnings === 1 ? match.config_json.teamB : match.config_json.teamA;

    const draft: DeliveryDraft = {
      cycle: nextCycle,
      innings: nextInnings,
      overNumber: nextOver,
      deliveryIndex: prevDeliveries + 1,
      batterId: activeInn?.strikerId ?? batTeam.players[0]!.id,
      nonStrikerId: activeInn?.nonStrikerId ?? batTeam.players[1]!.id,
      bowlerId: bowlTeam.players[bowlTeam.players.length - 1 - ((nextOver - 1) % 5)]!.id,
      batRuns: 1,
      extraType: "none",
      extraRuns: 0,
      isWicket: false,
      wicketKind: null,
      dismissedBatterId: null,
      fielderName: null,
      shotNote: "push_to_cover",
    };

    const result = await commitBall(deps.pool, matchId, draft);
    // Publish strictly AFTER database commit
    await deps.eventBus.publish(
      matchEventsChannel(matchId),
      JSON.stringify(result.ballEvent),
    );
    if (result.leaderboardEvent) {
      await deps.eventBus.publish(
        matchEventsChannel(matchId),
        JSON.stringify(result.leaderboardEvent),
      );
    }

    return reply.code(200).send({
      ok: true,
      status: result.ballEvent.scoreboard.status,
      lastSeq: result.ballEvent.seq,
      cycle: result.ballEvent.cycle,
    });
  });

  return app;
}
