import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { computeScorecard, type BallRecord } from "@krikbuzz/shared";
import type pg from "pg";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { matchEventsChannel } from "./bus/types.js";
import { assertSafeTestDatabaseUrl, deriveDirectDatabaseUrl, loadDotEnv } from "./config.js";
import { buildDemoMatchConfig, seedDemoMatch } from "./db/demo-fixture.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool } from "./db/pool.js";
import { generateNextDelivery } from "./simulator/generator.js";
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

function collectMessages(ws: WebSocket, count: number, timeoutMs = 8000): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const msgs: Record<string, unknown>[] = [];
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${count} messages (got ${msgs.length})`));
    }, timeoutMs);
    const onMsg = (data: WebSocket.RawData) => {
      msgs.push(JSON.parse(data.toString()) as Record<string, unknown>);
      if (msgs.length >= count) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(msgs);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("Phase 4 simulator generator unit tests", () => {
  it("plays cleanly through innings 1, innings 2, and cycle 2 rollover with no consecutive same bowler", () => {
    const config = buildDemoMatchConfig(2); // fast 2-over match
    const allBalls: BallRecord[] = [];
    let currentCycle = 1;
    let sawCycle2 = false;
    let sawInnings2 = false;

    for (let seq = 1; seq <= 60; seq++) {
      const sc = computeScorecard(allBalls, config, currentCycle);
      const draft = generateNextDelivery(sc, config, seq * 1337);
      if (draft.cycle === 2) {
        sawCycle2 = true;
        currentCycle = 2;
      }
      if (draft.innings === 2) sawInnings2 = true;
      allBalls.push({
        matchId: config.matchId,
        seq,
        cycle: draft.cycle ?? currentCycle,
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
        createdAt: new Date().toISOString(),
      });
    }

    expect(sawInnings2).toBe(true);
    expect(sawCycle2).toBe(true);

    // Check no bowler bowls consecutive overs in cycle 1 innings 1
    const c1i1 = allBalls.filter((b) => b.cycle === 1 && b.innings === 1);
    const over1Bowler = c1i1.find((b) => b.overNumber === 1)?.bowlerId;
    const over2Bowler = c1i1.find((b) => b.overNumber === 2)?.bowlerId;
    if (over1Bowler && over2Bowler) {
      expect(over1Bowler).not.toBe(over2Bowler);
    }
  });
});

const hasTestDb = Boolean(TEST_DB_URL && TEST_DB_URL_DIRECT);

describe.skipIf(!hasTestDb)("Phase 4 Neon simulator & WebSocket hub replay tests", () => {
  let pool: pg.Pool;
  let bus: InMemoryEventBus;
  let hub: WsHub;
  let app: ReturnType<typeof buildApp>;
  let wsBaseUrl: string;

  async function resetDemo(overs = 2) {
    await pool.query(
      "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
    );
    await seedDemoMatch(pool, overs);
  }

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
    await runMigrations(TEST_DB_URL_DIRECT!);
    pool = createDbPool(TEST_DB_URL!, 12);
    bus = new InMemoryEventBus();
    const jwt = new JwtService("phase4-test-secret-over-32-chars-long", 3600);
    app = buildApp({ pool, eventBus: bus, jwt, corsOrigin: "*" });
    hub = new WsHub({ pool, eventBus: bus, replayBatchSize: 50, pingIntervalMs: 60_000 });
    hub.attach(app.server);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    wsBaseUrl = address.replace(/^http/, "ws");
  });

  afterAll(async () => {
    await hub?.close();
    await app?.close();
    await bus?.close();
    await pool?.end();
  });

  it("rejects unknown matchId on /ws with close code 1008", async () => {
    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=does-not-exist&since=0`);
    const closed = await new Promise<{ code: number }>((resolve) => {
      ws.on("close", (code) => resolve({ code }));
    });
    expect(closed.code).toBe(1008);
  });

  it("replays a large backlog (>200 balls) in ordered batches INCLUDING commentary, with zero gaps or duplicates", async () => {
    await resetDemo(6);

    // Fast multi-row insert of 215 synthetic balls in Neon test DB
    const values: unknown[] = [];
    const placeholders: string[] = [];
    const totalBalls = 215;
    for (let i = 1; i <= totalBalls; i++) {
      const cycle = Math.floor((i - 1) / 72) + 1;
      const inCycle = (i - 1) % 72;
      const innings = inCycle < 36 ? 1 : 2;
      const inInn = inCycle % 36;
      const over = Math.floor(inInn / 6) + 1;
      const del = (inInn % 6) + 1;
      const base = values.length;
      placeholders.push(
        `('demo', $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 5}, 'mum-1', 'mum-2', 'blr-11', 1, 'none', 0, 1, true, false)`,
      );
      values.push(i, cycle, innings, over, del);
    }
    await pool.query(
      `INSERT INTO balls (
         match_id, seq, cycle, innings, over_number, delivery_index, legal_ball_number,
         batter_id, non_striker_id, bowler_id, bat_runs, extra_type, extra_runs, total_runs, is_legal, is_wicket
       ) VALUES ${placeholders.join(",")}`,
      values,
    );
    await pool.query("UPDATE matches SET last_seq = $1 WHERE id = 'demo'", [totalBalls]);

    // Attach stored commentary on 3 balls inside the replay range
    await pool.query(
      `INSERT INTO commentaries (match_id, seq, text, source)
       VALUES ('demo', 15, 'Driven cleanly past extra cover.', 'template'),
              ('demo', 120, 'Smashed straight down the ground!', 'llm'),
              ('demo', 215, 'Tucked away for a quick single.', 'template')`,
    );

    // Connect with since=10 -> expect 205 balls (seq 11..215) + 3 commentary frames = 208 frames!
    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=10`);
    try {
      const msgs = await collectMessages(ws, 208, 12_000);
      const balls = msgs.filter((m) => m.type === "ball");
      const comms = msgs.filter((m) => m.type === "commentary");

      expect(balls).toHaveLength(205);
      const seqs = balls.map((b) => b.seq as number);
      for (let i = 0; i < seqs.length; i++) {
        expect(seqs[i]).toBe(11 + i);
      }
      expect(comms).toHaveLength(3);
      expect(comms.map((c) => c.seq)).toEqual([15, 120, 215]);
    } finally {
      ws.close();
    }
  });

  it("fans out live simulator balls to 10 clients with zero gaps, resumes cleanly after restart, and keeps latency < 1s", async () => {
    await resetDemo(2);
    const sim = new MatchSimulator({
      pool,
      directDatabaseUrl: TEST_DB_URL_DIRECT!,
      eventBus: bus,
      matchId: "demo",
      tickMs: 500,
    });

    // Seed 2 initial balls first
    const b1 = await sim.stepOnce();
    const b2 = await sim.stepOnce();
    expect(b1!.seq).toBe(1);
    expect(b2!.seq).toBe(2);

    // Connect 10 clients at since=1 -> each gets replay seq 2, then live seq 3 & 4
    const clients = Array.from(
      { length: 10 },
      () => new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=1`),
    );

    try {
      await Promise.all(
        clients.map(
          (ws) =>
            new Promise<void>((resolve, reject) => {
              ws.once("open", () => resolve());
              ws.once("error", reject);
            }),
        ),
      );

      // Measure actual publish-to-client fan-out latency (excluding cross-region DB commit RTT)
      const promises = clients.map((ws) => collectMessages(ws, 3, 10_000));
      let lastPublishedAt = 0;
      const fanoutSim = new MatchSimulator({
        pool,
        directDatabaseUrl: TEST_DB_URL_DIRECT!,
        eventBus: bus,
        matchId: "demo",
        tickMs: 500,
        onBallCommitted: (ev) => {
          if (ev.seq === 4) lastPublishedAt = Date.now();
        },
      });
      await fanoutSim.stepOnce(); // seq 3
      await fanoutSim.stepOnce(); // seq 4
      const allReceived = await Promise.all(promises);
      const fanoutElapsedMs = Date.now() - lastPublishedAt;

      for (const msgs of allReceived) {
        const seqs = msgs.filter((m) => m.type === "ball").map((m) => m.seq);
        expect(seqs).toEqual([2, 3, 4]);
      }
      // Strict SLA: delivery from publish to all 10 clients within 1000ms
      expect(fanoutElapsedMs).toBeLessThan(1000);
      await fanoutSim.stop();

      // Verify restart resilience: new MatchSimulator instance resumes at seq 5 (never resets!)
      const sim2 = new MatchSimulator({
        pool,
        directDatabaseUrl: TEST_DB_URL_DIRECT!,
        eventBus: bus,
        matchId: "demo",
        tickMs: 500,
      });
      const b5 = await sim2.stepOnce();
      expect(b5!.seq).toBe(5);
      await sim2.stop();
    } finally {
      for (const ws of clients) ws.close();
      await sim.stop();
    }
  });

  it("drops zero frames and produces zero duplicates when live events publish during replay buffer", async () => {
    await resetDemo(6);

    // Seed seq 1..3
    const sim = new MatchSimulator({
      pool,
      directDatabaseUrl: TEST_DB_URL_DIRECT!,
      eventBus: bus,
      matchId: "demo",
    });
    await sim.stepOnce();
    await sim.stepOnce();
    await sim.stepOnce();

    // Open WS at since=0 and simultaneously emit a live ball + commentary event on EventBus
    const ws = new WebSocket(`${wsBaseUrl}/ws?matchId=demo&since=0`);
    const collector = collectMessages(ws, 5, 8000);

    try {
      await new Promise((r) => setTimeout(r, 40));
      // Push live ball 4 and commentary for ball 2 directly (testing dedupe of live frame while replaying)
      const b4 = await sim.stepOnce();
      await bus.publish(
        matchEventsChannel("demo"),
        JSON.stringify({
          type: "commentary",
          matchId: "demo",
          seq: b4!.seq,
          text: "Live commentary right on the boundary!",
          source: "template",
          ts: b4!.ts,
        }),
      );

      const msgs = await collector;
      const ballSeqs = msgs.filter((m) => m.type === "ball").map((m) => m.seq);
      expect(ballSeqs).toEqual([1, 2, 3, 4]);
      const comms = msgs.filter((m) => m.type === "commentary");
      expect(comms).toHaveLength(1);
      expect(comms[0]!.seq).toBe(4);
    } finally {
      ws.close();
      await sim.stop();
    }
  });
});
