import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type pg from "pg";
import { buildApp } from "./app.js";
import { maybePublishInningsSummary } from "./ai/summary.js";
import { JwtService } from "./auth/jwt.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { RedisEventBus } from "./bus/redis.js";
import { assertSafeTestDatabaseUrl, deriveDirectDatabaseUrl, loadDotEnv } from "./config.js";
import { commitBall } from "./db/ball-writer.js";
import { seedDemoMatch } from "./db/demo-fixture.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool } from "./db/pool.js";
import { MatchSimulator } from "./simulator/simulator.js";
import { WsHub } from "./ws/hub.js";

loadDotEnv();

const PROD_DB_URL = process.env.DATABASE_URL;
const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_DB_URL_DIRECT = deriveDirectDatabaseUrl(
  process.env.TEST_DATABASE_URL_DIRECT,
  TEST_DB_URL,
);
const REDIS_URL = process.env.REDIS_URL;

if (TEST_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
if (TEST_DB_URL_DIRECT && PROD_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL_DIRECT, PROD_DB_URL);

const hasTestDb = Boolean(TEST_DB_URL && TEST_DB_URL_DIRECT);

describe.skipIf(!hasTestDb)("Phase 10 innings summary & two-hub fan-out tests", () => {
  let pool: pg.Pool;
  let bus: InMemoryEventBus;
  let hubA: WsHub;
  let hubB: WsHub;
  let appA: ReturnType<typeof buildApp>;
  let appB: ReturnType<typeof buildApp>;
  let wsUrlA: string;
  let wsUrlB: string;

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
    await runMigrations(TEST_DB_URL_DIRECT!);
    pool = createDbPool(TEST_DB_URL!, 10);
    bus = new InMemoryEventBus();
    const jwt = new JwtService("phase10-test-secret-over-32-chars-long", 3600);
    appA = buildApp({ pool, eventBus: bus, jwt, corsOrigin: "*" });
    appB = buildApp({ pool, eventBus: bus, jwt, corsOrigin: "*" });
    hubA = new WsHub({ pool, eventBus: bus, pingIntervalMs: 60_000 });
    hubB = new WsHub({ pool, eventBus: bus, pingIntervalMs: 60_000 });
    hubA.attach(appA.server);
    hubB.attach(appB.server);
    wsUrlA = (await appA.listen({ port: 0, host: "127.0.0.1" })).replace(/^http/, "ws");
    wsUrlB = (await appB.listen({ port: 0, host: "127.0.0.1" })).replace(/^http/, "ws");

    await pool.query(
      "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
    );
    await seedDemoMatch(pool, 1); // 1-over innings so innings summary triggers fast!
  });

  afterAll(async () => {
    await hubA?.close();
    await hubB?.close();
    await appA?.close();
    await appB?.close();
    await bus?.close();
    await pool?.end();
  });

  it("fans out balls from Instance A across BOTH Hub A and Hub B and publishes grounded 3-highlight innings summary", async () => {
    const wsA = new WebSocket(`${wsUrlA}/ws?matchId=demo&since=0`);
    const wsB = new WebSocket(`${wsUrlB}/ws?matchId=demo&since=0`);

    const receivedA: Record<string, unknown>[] = [];
    const receivedB: Record<string, unknown>[] = [];

    wsA.on("message", (d) => receivedA.push(JSON.parse(d.toString()) as Record<string, unknown>));
    wsB.on("message", (d) => receivedB.push(JSON.parse(d.toString()) as Record<string, unknown>));

    await Promise.all([
      new Promise<void>((res) => wsA.once("open", () => res())),
      new Promise<void>((res) => wsB.once("open", () => res())),
    ]);
    await new Promise((r) => setTimeout(r, 400));

    const sim = new MatchSimulator({
      pool,
      directDatabaseUrl: TEST_DB_URL_DIRECT!,
      eventBus: bus,
      matchId: "demo",
      onBallCommitted: (ballEvent) => {
        void maybePublishInningsSummary({ pool, eventBus: bus, ballEvent });
      },
    });

    try {
      // Bowl 6 legal balls to complete innings 1 (1-over innings)
      let lastBall = null;
      for (let d = 1; d <= 6; d++) {
        const res = await commitBall(pool, "demo", {
          cycle: 1,
          innings: 1,
          overNumber: 1,
          deliveryIndex: d,
          batterId: "mum-1",
          nonStrikerId: "mum-2",
          bowlerId: "blr-11",
          batRuns: d === 1 ? 4 : d === 6 ? 6 : 1,
          extraType: "none",
          extraRuns: 0,
          isWicket: false,
          wicketKind: null,
          dismissedBatterId: null,
          fielderName: null,
          shotNote: null,
        });
        await bus.publish("match:demo:events", JSON.stringify(res.ballEvent));
        lastBall = res.ballEvent;
      }

      const summary = await maybePublishInningsSummary({
        pool,
        eventBus: bus,
        ballEvent: lastBall!,
      });
      expect(summary).not.toBeNull();
      expect(summary!.highlights).toHaveLength(3);
      expect(summary!.summary).toContain("14/0");

      // Idempotency: second call returns null and doesn't duplicate DB row
      const dup = await maybePublishInningsSummary({
        pool,
        eventBus: bus,
        ballEvent: lastBall!,
      });
      expect(dup).toBeNull();

      await new Promise((r) => setTimeout(r, 400));

      const ballsA = receivedA.filter((m) => m.type === "ball").map((m) => m.seq);
      const ballsB = receivedB.filter((m) => m.type === "ball").map((m) => m.seq);
      expect(ballsA).toEqual([1, 2, 3, 4, 5, 6]);
      expect(ballsB).toEqual([1, 2, 3, 4, 5, 6]);
      expect(receivedB.some((m) => m.type === "innings_summary")).toBe(true);
    } finally {
      wsA.close();
      wsB.close();
      await sim.stop();
    }
  }, 45_000);
});

describe.skipIf(!REDIS_URL)("Phase 10 real Redis Pub/Sub adapter test", () => {
  it("publishes and delivers across two independent RedisEventBus instances", async () => {
    const bus1 = new RedisEventBus(REDIS_URL!);
    const bus2 = new RedisEventBus(REDIS_URL!);
    const got: string[] = [];
    const unsub = await bus2.subscribe("match:redis-test:events", (_ch, p) => got.push(p));
    await bus1.publish("match:redis-test:events", '{"type":"ping"}');
    await new Promise((r) => setTimeout(r, 250));
    await unsub();
    await bus1.close();
    await bus2.close();
    expect(got).toEqual(['{"type":"ping"}']);
  });
});
