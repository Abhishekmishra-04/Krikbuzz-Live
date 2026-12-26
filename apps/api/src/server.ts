import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { seedAdminFromEnv } from "./auth/seed-admin.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { seedDemoMatch } from "./db/demo-fixture.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool } from "./db/pool.js";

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

  const eventBus = new InMemoryEventBus();
  const jwt = new JwtService(cfg.JWT_SECRET, cfg.JWT_TTL_SECONDS);

  const app = buildApp({
    pool,
    eventBus,
    jwt,
    corsOrigin: cfg.CORS_ORIGIN,
  });

  const close = async () => {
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
