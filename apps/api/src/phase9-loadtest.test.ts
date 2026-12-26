import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type pg from "pg";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { assertSafeTestDatabaseUrl, deriveDirectDatabaseUrl, loadDotEnv } from "./config.js";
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

if (TEST_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
if (TEST_DB_URL_DIRECT && PROD_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL_DIRECT, PROD_DB_URL);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

const hasTestDb = Boolean(TEST_DB_URL && TEST_DB_URL_DIRECT);

describe.skipIf(!hasTestDb)("Phase 9 50-client WS load & reconnect test (local hub + Neon test)", () => {
  let pool: pg.Pool;
  let bus: InMemoryEventBus;
  let hub: WsHub;
  let app: ReturnType<typeof buildApp>;
  let wsBaseUrl: string;

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
    await runMigrations(TEST_DB_URL_DIRECT!);
    pool = createDbPool(TEST_DB_URL!, 16);
    bus = new InMemoryEventBus();
    const jwt = new JwtService("phase9-loadtest-secret-over-32-chars", 3600);
    app = buildApp({ pool, eventBus: bus, jwt, corsOrigin: "*" });
    hub = new WsHub({ pool, eventBus: bus, replayBatchSize: 50, pingIntervalMs: 60_000 });
    hub.attach(app.server);
    const addr = await app.listen({ port: 0, host: "127.0.0.1" });
    wsBaseUrl = addr.replace(/^http/, "ws");
    await pool.query(
      "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
    );
    await seedDemoMatch(pool, 6);
  });

  afterAll(async () => {
    await hub?.close();
    await app?.close();
    await bus?.close();
    await pool?.end();
  });

  it("handles 50 concurrent clients with 20 mid-stream disconnects/reconnects, 0 gaps, 0 duplicates, p95 < 1s", async () => {
    const publishTimes = new Map<number, number>();
    const sim = new MatchSimulator({
      pool,
      directDatabaseUrl: TEST_DB_URL_DIRECT!,
      eventBus: bus,
      matchId: "demo",
      tickMs: 500,
      onBallCommitted: (ev) => {
        publishTimes.set(ev.seq, Date.now());
      },
    });

    // Seed 2 balls before connecting 50 clients (fast initial replay check)
    await sim.stepOnce();
    await sim.stepOnce();

    interface ClientState {
      ws: WebSocket | null;
      lastSeq: number;
      seen: Set<number>;
    }
    const clientCount = 50;
    const disconnectCount = 20;
    const liveLatencies: number[] = [];
    const replayLatencies: number[] = [];
    let gaps = 0;
    let duplicates = 0;
    let errors = 0;

    interface TrackedState extends ClientState {
      isReconnecting: boolean;
      reconnectedAt: number;
    }

    const states: TrackedState[] = Array.from({ length: clientCount }, () => ({
      ws: null,
      lastSeq: 0,
      seen: new Set<number>(),
      isReconnecting: false,
      reconnectedAt: 0,
    }));

    const connectClient = (st: TrackedState, isReconnect = false): Promise<void> =>
      new Promise((resolve) => {
        if (isReconnect) {
          st.isReconnecting = true;
          st.reconnectedAt = Date.now();
        }
        const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=${st.lastSeq}`);
        st.ws = ws;
        ws.once("open", () => resolve());
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as { type?: string; seq?: number };
          if (msg.type !== "ball" || typeof msg.seq !== "number") return;
          if (st.seen.has(msg.seq)) {
            duplicates += 1;
            return;
          }
          if (st.lastSeq > 0 && msg.seq > st.lastSeq + 1) {
            gaps += 1;
          }
          st.seen.add(msg.seq);
          if (msg.seq > st.lastSeq) st.lastSeq = msg.seq;

          // Separate live delivery SLA from intentional offline reconnect replay!
          if (st.isReconnecting && msg.seq <= 6) {
            replayLatencies.push(Math.max(0, Date.now() - st.reconnectedAt));
          } else if (msg.seq >= 3) {
            const pubAt = publishTimes.get(msg.seq);
            if (pubAt !== undefined) {
              liveLatencies.push(Math.max(0, Date.now() - pubAt));
            }
          }
        });
        ws.on("error", () => {
          errors += 1;
        });
      });

    try {
      await Promise.all(states.map((s) => connectClient(s, false)));
      // Wait for initial replay of seq 1..2 to reach all 50 clients
      await waitUntil(() => states.every((s) => s.lastSeq >= 2), 10_000);

      // Step 3 & 4 live to all 50 clients
      await sim.stepOnce();
      await sim.stepOnce();
      await waitUntil(() => states.every((s) => s.lastSeq >= 4), 10_000);

      // Abruptly disconnect 20 clients while balls 5 & 6 publish
      const churned = states.slice(0, disconnectCount);
      for (const s of churned) s.ws?.terminate();
      await new Promise((r) => setTimeout(r, 100));

      await sim.stepOnce(); // seq 5
      await sim.stepOnce(); // seq 6

      // Reconnect the 20 churned clients with since=<lastSeq>
      await Promise.all(churned.map((s) => connectClient(s, true)));
      await waitUntil(() => states.every((s) => s.lastSeq >= 6), 15_000);
      for (const s of churned) s.isReconnecting = false;

      // Emit final live ball 7 to all 50 re-converged clients
      await sim.stepOnce();
      await waitUntil(() => states.every((s) => s.lastSeq >= 7), 10_000);

      const liveSorted = liveLatencies.slice().sort((a, b) => a - b);
      const replaySorted = replayLatencies.slice().sort((a, b) => a - b);
      const report = {
        clients: clientCount,
        reconnectedClients: disconnectCount,
        liveSamples: liveSorted.length,
        liveP50Ms: percentile(liveSorted, 50),
        liveP95Ms: percentile(liveSorted, 95),
        liveMaxMs: liveSorted[liveSorted.length - 1] ?? 0,
        replaySamples: replaySorted.length,
        replayP50Ms: percentile(replaySorted, 50),
        replayP95Ms: percentile(replaySorted, 95),
        replayMaxMs: replaySorted[replaySorted.length - 1] ?? 0,
        gaps,
        duplicates,
        errors,
        caughtUp: states.filter((s) => s.lastSeq === 7).length,
      };
      console.log("PHASE9_LOADTEST_REPORT=" + JSON.stringify(report));

      expect(gaps).toBe(0);
      expect(duplicates).toBe(0);
      expect(errors).toBe(0);
      expect(report.caughtUp).toBe(clientCount);
      expect(report.liveP95Ms).toBeLessThan(1000);
      expect(report.liveMaxMs).toBeLessThan(1000);
    } finally {
      for (const s of states) s.ws?.close();
      await sim.stop();
    }
  }, 60_000);
});

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for all 50 WS clients to catch up");
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
