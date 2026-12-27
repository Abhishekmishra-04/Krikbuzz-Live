import { backfillMissingCommentaries, CommentaryQueue } from "./ai/commentary.js";
import { createLlmClient } from "./ai/llm-client.js";
import { maybePublishInningsSummary } from "./ai/summary.js";
import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { seedAdminFromEnv } from "./auth/seed-admin.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { RedisEventBus } from "./bus/redis.js";
import type { EventBus } from "./bus/types.js";
import { seedDemoMatch } from "./db/demo-fixture.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool } from "./db/pool.js";
import { MatchSimulator } from "./simulator/simulator.js";
import { WsHub } from "./ws/hub.js";

async function main() {
  const cfg = loadConfig();

  // Migrations run on the direct (non-pooled) connection
  await runMigrations(cfg.directDatabaseUrl);

  const pool = createDbPool(cfg.DATABASE_URL);
  await seedDemoMatch(pool, cfg.DEMO_OVERS_PER_INNINGS);
  await seedAdminFromEnv(pool, {
    email: cfg.ADMIN_EMAIL,
    password: cfg.ADMIN_PASSWORD,
    name: cfg.ADMIN_NAME,
  });

  const eventBus: EventBus =
    cfg.EVENT_BUS_DRIVER === "redis" && cfg.REDIS_URL
      ? new RedisEventBus(cfg.REDIS_URL)
      : new InMemoryEventBus();
  const jwt = new JwtService(cfg.JWT_SECRET, cfg.JWT_TTL_SECONDS);
  const llmClient = createLlmClient({
    provider: cfg.LLM_PROVIDER,
    apiKey: cfg.LLM_API_KEY,
    geminiModel: cfg.GEMINI_MODEL,
    groqModel: cfg.GROQ_MODEL,
  });
  let wsHub: WsHub | null = null;
  const commentaryQueue = new CommentaryQueue({
    pool,
    eventBus,
    llm: llmClient,
    hasConnectedClients: () => (wsHub?.getConnectedCount("demo") ?? 0) > 0,
    onLog: (data) => console.warn(JSON.stringify(data)),
  });

  const simulator = new MatchSimulator({
    pool,
    directDatabaseUrl: cfg.directDatabaseUrl,
    eventBus,
    matchId: "demo",
    tickMs: cfg.SIMULATOR_TICK_MS,
    onBallCommitted: (ballEvent) => {
      commentaryQueue.enqueue(ballEvent);
      void maybePublishInningsSummary({ pool, eventBus, ballEvent, llm: llmClient });
    },
    onLog: (event, data) => console.log(JSON.stringify({ event, ...data })),
  });

  const app = buildApp({
    pool,
    eventBus,
    jwt,
    corsOrigin: cfg.CORS_ORIGIN,
    llmClient,
    onLog: (data) => console.warn(JSON.stringify(data)),
    onSimulateAction: async (matchId, action) => {
      if (matchId === "demo") {
        if (action === "start") {
          await simulator.start();
          return simulator.status();
        }
        if (action === "pause") {
          await simulator.stop();
          return simulator.status();
        }
        if (action === "step") {
          await simulator.stepOnce({ requireLeader: false });
          return simulator.status();
        }
        return simulator.status();
      }
      return { ok: false, status: "unsupported_match", lastSeq: 0, cycle: 1 };
    },
  });

  wsHub = new WsHub({ pool, eventBus });
  wsHub.attach(app.server);

  // Heal any balls that missed commentary during an earlier abrupt stop/restart
  try {
    const backfilled = await backfillMissingCommentaries(pool, "demo");
    if (backfilled > 0) {
      console.log(JSON.stringify({ event: "commentary_startup_backfill", matchId: "demo", count: backfilled }));
    }
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "commentary_startup_backfill_error",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  if (cfg.SIMULATOR_ENABLED) {
    await simulator.start();
  }

  const close = async () => {
    await simulator.stop();
    await commentaryQueue.close();
    await wsHub?.close();
    await app.close();
    await eventBus.close();
    await pool.end();
  };
  process.on("SIGINT", () => void close().then(() => process.exit(0)));
  process.on("SIGTERM", () => void close().then(() => process.exit(0)));

  await app.listen({ port: cfg.PORT, host: cfg.HOST });
  console.log(
    `Krikbuzz Live API listening on http://${cfg.HOST}:${cfg.PORT} (bus=${eventBus.driver}, sim=${cfg.SIMULATOR_ENABLED})`,
  );
}

main().catch((err) => {
  console.error("Failed to start API:", err instanceof Error ? err.message : err);
  process.exit(1);
});
