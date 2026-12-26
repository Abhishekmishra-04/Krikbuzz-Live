import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { assertSafeTestDatabaseUrl, deriveDirectDatabaseUrl, loadDotEnv } from "./config.js";
import { commitBall, scoreOverPredictionsTx } from "./db/ball-writer.js";
import { seedDemoMatch } from "./db/demo-fixture.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool, withTransaction } from "./db/pool.js";

loadDotEnv();

const PROD_DB_URL = process.env.DATABASE_URL;
const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_DB_URL_DIRECT = deriveDirectDatabaseUrl(
  process.env.TEST_DATABASE_URL_DIRECT,
  TEST_DB_URL,
);

if (TEST_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
if (TEST_DB_URL_DIRECT && PROD_DB_URL) assertSafeTestDatabaseUrl(TEST_DB_URL_DIRECT, PROD_DB_URL);

const hasTestDb = Boolean(TEST_DB_URL && TEST_DB_URL_DIRECT);

describe.skipIf(!hasTestDb)("Phase 5 Neon predictions & leaderboard tests", () => {
  let pool: pg.Pool;
  let bus: InMemoryEventBus;
  let app: ReturnType<typeof buildApp>;

  async function resetDemo(overs = 2) {
    await pool.query(
      "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
    );
    await seedDemoMatch(pool, overs);
  }

  async function signupFan(email: string, name: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: { email, password: "FanPassword123!", name },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { token: string; user: { id: string; name: string } };
  }

  async function bowlFullOver(params: {
    cycle: number;
    innings: 1 | 2;
    overNumber: number;
    batRunsPerBall: number[];
    includeWide?: boolean;
    includeBye?: boolean;
  }) {
    let deliveryIndex = 1;
    let lastResult = null;
    if (params.includeWide) {
      lastResult = await commitBall(pool, "demo", {
        cycle: params.cycle,
        innings: params.innings,
        overNumber: params.overNumber,
        deliveryIndex: deliveryIndex++,
        batterId: params.innings === 1 ? "mum-1" : "blr-1",
        nonStrikerId: params.innings === 1 ? "mum-2" : "blr-2",
        bowlerId: params.innings === 1 ? "blr-11" : "mum-11",
        batRuns: 0,
        extraType: "wide",
        extraRuns: 1,
        isWicket: false,
        wicketKind: null,
        dismissedBatterId: null,
        fielderName: null,
        shotNote: null,
      });
    }
    for (let i = 0; i < 6; i++) {
      const isBye = params.includeBye && i === 0;
      lastResult = await commitBall(pool, "demo", {
        cycle: params.cycle,
        innings: params.innings,
        overNumber: params.overNumber,
        deliveryIndex: deliveryIndex++,
        batterId: params.innings === 1 ? "mum-1" : "blr-1",
        nonStrikerId: params.innings === 1 ? "mum-2" : "blr-2",
        bowlerId: params.innings === 1 ? "blr-11" : "mum-11",
        batRuns: isBye ? 0 : (params.batRunsPerBall[i] ?? 0),
        extraType: isBye ? "bye" : "none",
        extraRuns: isBye ? 2 : 0,
        isWicket: false,
        wicketKind: null,
        dismissedBatterId: null,
        fielderName: null,
        shotNote: null,
      });
    }
    return lastResult!;
  }

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
    await runMigrations(TEST_DB_URL_DIRECT!);
    pool = createDbPool(TEST_DB_URL!, 10);
    bus = new InMemoryEventBus();
    const jwt = new JwtService("phase5-test-secret-over-32-chars-long", 3600);
    app = buildApp({ pool, eventBus: bus, jwt, corsOrigin: "*" });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await bus?.close();
    await pool?.end();
  });

  it("scores exact (10), adjacent (3), miss (0) INCLUDING extras, idempotently, and accumulates across cycles", async () => {
    await resetDemo(2);
    const alice = await signupFan("alice@example.com", "Alice");
    const bob = await signupFan("bob@example.com", "Bob");
    const carol = await signupFan("carol@example.com", "Carol");

    // Wrong target rejected (409)
    const wrongOver = await app.inject({
      method: "POST",
      url: "/api/matches/demo/predictions",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { innings: 1, over: 2, bucket: "0-5" },
    });
    expect(wrongOver.statusCode).toBe(409);

    // Cycle 1, Inn 1, Over 1 predictions (server sets cycle=1)
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/matches/demo/predictions",
          headers: { authorization: `Bearer ${alice.token}` },
          payload: { innings: 1, over: 1, bucket: "6-10" }, // exact!
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/matches/demo/predictions",
          headers: { authorization: `Bearer ${bob.token}` },
          payload: { innings: 1, over: 1, bucket: "11+" }, // adjacent!
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/matches/demo/predictions",
          headers: { authorization: `Bearer ${carol.token}` },
          payload: { innings: 1, over: 1, bucket: "0-5" }, // adjacent!
        })
      ).statusCode,
    ).toBe(201);

    // Bowl over 1: 1 wide (1) + 2 bye (2) + 4 bat runs = 7 total runs -> bucket "6-10"!
    const over1Done = await bowlFullOver({
      cycle: 1,
      innings: 1,
      overNumber: 1,
      batRunsPerBall: [0, 1, 1, 1, 1, 0],
      includeWide: true,
      includeBye: true,
    });
    expect(over1Done.leaderboardEvent).not.toBeNull();

    // Idempotency check: re-running scoreOverPredictionsTx MUST award 0 additional rows
    const rerunScored = await withTransaction(pool, (client) =>
      scoreOverPredictionsTx(client, "demo", 1, 1, 1, 7),
    );
    expect(rerunScored).toBe(0);

    let lbRes = await app.inject({ method: "GET", url: "/api/matches/demo/leaderboard" });
    expect(lbRes.statusCode).toBe(200);
    const lb1 = lbRes.json().leaderboard;
    expect(lb1[0]).toMatchObject({ userName: "Alice", points: 10, exactHits: 1, totalScored: 1 });
    expect(lb1.find((r: { userName: string }) => r.userName === "Bob")).toMatchObject({
      points: 3,
      adjacentHits: 1,
      totalScored: 1,
    });

    // Delivery 1 of LAST over (over 2) of innings 1 -> open target rolls to (cycle 1, innings 2, over 1)
    await bowlFullOver({
      cycle: 1,
      innings: 1,
      overNumber: 2,
      batRunsPerBall: [0, 0, 0, 0, 0, 0], // total inn1 = 7, target 8
    });

    // Predict innings 2 over 1 (0-5)
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/matches/demo/predictions",
          headers: { authorization: `Bearer ${bob.token}` },
          payload: { innings: 2, over: 1, bucket: "11+" }, // miss on 0-5!
        })
      ).statusCode,
    ).toBe(201);

    // Bowl innings 2 over 1 (0 runs)
    await bowlFullOver({
      cycle: 1,
      innings: 2,
      overNumber: 1,
      batRunsPerBall: [0, 0, 0, 0, 0, 0],
    });

    // Start innings 2 LAST over (over 2) with a wide -> open target MUST roll to CYCLE 2, innings 1, over 1!
    const wideLast = await commitBall(pool, "demo", {
      cycle: 1,
      innings: 2,
      overNumber: 2,
      deliveryIndex: 1,
      batterId: "blr-1",
      nonStrikerId: "blr-2",
      bowlerId: "mum-10",
      batRuns: 0,
      extraType: "wide",
      extraRuns: 1,
      isWicket: false,
      wicketKind: null,
      dismissedBatterId: null,
      fielderName: null,
      shotNote: null,
    });
    expect(wideLast.ballEvent.openCycle).toBe(2);
    expect(wideLast.ballEvent.openInnings).toBe(1);
    expect(wideLast.ballEvent.openOver).toBe(1);

    // Alice predicts { innings: 1, over: 1, bucket: "0-5" } -> server MUST assign cycle 2 (old cycle 1 never blocks!)
    const cycle2Pred = await app.inject({
      method: "POST",
      url: "/api/matches/demo/predictions",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { innings: 1, over: 1, bucket: "0-5" },
    });
    expect(cycle2Pred.statusCode).toBe(201);
    expect(cycle2Pred.json().prediction.cycle).toBe(2);

    // Complete cycle 1 innings 2 over 2 (6 dots -> cycle 1 completes)
    for (let i = 2; i <= 7; i++) {
      await commitBall(pool, "demo", {
        cycle: 1,
        innings: 2,
        overNumber: 2,
        deliveryIndex: i,
        batterId: "blr-1",
        nonStrikerId: "blr-2",
        bowlerId: "mum-10",
        batRuns: 0,
        extraType: "none",
        extraRuns: 0,
        isWicket: false,
        wicketKind: null,
        dismissedBatterId: null,
        fielderName: null,
        shotNote: null,
      });
    }

    // Score cycle 2 innings 1 over 1 with 2 runs -> Alice gets +10 = 20 total accumulated across cycles!
    await bowlFullOver({
      cycle: 2,
      innings: 1,
      overNumber: 1,
      batRunsPerBall: [0, 1, 0, 1, 0, 0],
    });

    lbRes = await app.inject({ method: "GET", url: "/api/matches/demo/leaderboard" });
    const lb2 = lbRes.json().leaderboard;
    expect(lb2[0]).toMatchObject({ userName: "Alice", points: 20, exactHits: 2, totalScored: 2 });
    const bobRow = lb2.find((r: { userName: string }) => r.userName === "Bob");
    expect(bobRow).toMatchObject({ points: 3, exactHits: 0, adjacentHits: 1, totalScored: 2 });

    // Check /predictions/me returns Alice's cycle 1 and cycle 2 scored picks
    const myPreds = await app.inject({
      method: "GET",
      url: "/api/matches/demo/predictions/me",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(myPreds.statusCode).toBe(200);
    expect(myPreds.json().predictions).toHaveLength(2);
    expect(myPreds.json().predictions.map((p: { cycle: number }) => p.cycle).sort()).toEqual([1, 2]);
  }, 90_000);

  it("voids pending predictions for overs never bowled when an innings ends early (all out)", async () => {
    await resetDemo(2);
    const fan = await signupFan("voidfan@example.com", "Void Fan");

    // Insert a pending prediction for over 2 directly (simulating a prediction placed before over 1 finished)
    await pool.query(
      `INSERT INTO predictions (match_id, cycle, innings, over_number, user_id, bucket, status)
       VALUES ('demo', 1, 1, 2, $1, '6-10', 'pending')`,
      [fan.user.id],
    );

    // 10 wickets in over 1 (Wait: 10 wickets across 6 legal + 4? No, use 10 balls? Actually 6 legal balls max per over —
    // use a 3-over match where team is all out in over 2 -> over 3 MUST be voided!)
    await pool.query("UPDATE matches SET overs_per_innings = 3, config_json = jsonb_set(config_json, '{oversPerInnings}', '3') WHERE id = 'demo'");
    await pool.query(
      `INSERT INTO predictions (match_id, cycle, innings, over_number, user_id, bucket, status)
       VALUES ('demo', 1, 1, 3, $1, '0-5', 'pending')`,
      [fan.user.id],
    );

    let strikerIdx = 0;
    for (let i = 0; i < 10; i++) {
      const overNumber = i < 6 ? 1 : 2;
      const deliveryIndex = i < 6 ? i + 1 : i - 5;
      const dismissed = `mum-${strikerIdx + 1}`;
      await commitBall(pool, "demo", {
        cycle: 1,
        innings: 1,
        overNumber,
        deliveryIndex,
        batterId: dismissed,
        nonStrikerId: "mum-11",
        bowlerId: overNumber === 1 ? "blr-11" : "blr-10",
        batRuns: 0,
        extraType: "none",
        extraRuns: 0,
        isWicket: true,
        wicketKind: "bowled",
        dismissedBatterId: dismissed,
        fielderName: null,
        shotNote: null,
      });
      strikerIdx++;
    }

    const res = await pool.query<{ over_number: number; status: string; points_awarded: number | null }>(
      `SELECT over_number, status, points_awarded FROM predictions WHERE match_id = 'demo' AND user_id = $1 ORDER BY over_number ASC`,
      [fan.user.id],
    );
    // Over 2 was bowled -> SCORED! Over 3 was never bowled -> VOIDED!
    expect(res.rows[0]).toMatchObject({ over_number: 2, status: "scored", points_awarded: 3 }); // 0 runs vs 6-10 adjacent = 3 pts
    expect(res.rows[1]).toMatchObject({ over_number: 3, status: "voided", points_awarded: null });

    const lb = await app.inject({ method: "GET", url: "/api/matches/demo/leaderboard" });
    expect(lb.json().leaderboard[0]).toMatchObject({ userName: "Void Fan", points: 3, totalScored: 1 });

    // Unknown match returns 404 on leaderboard API
    const missingLb = await app.inject({ method: "GET", url: "/api/matches/no-such-match/leaderboard" });
    expect(missingLb.statusCode).toBe(404);
  });

  it("ranks leaderboard tie-breakers deterministically (points DESC, exactHits DESC)", async () => {
    await resetDemo(2);
    const exactUser = await signupFan("exact-tie@example.com", "Exact Winner");
    const adjUser = await signupFan("adj-tie@example.com", "Adjacent Player");

    // Directly test ranking tie-breaker with equal points (10) where exact_hits breaks the tie
    await pool.query(
      `INSERT INTO leaderboard_totals (match_id, user_id, points, exact_hits, adjacent_hits, total_scored)
       VALUES ('demo', $1, 10, 1, 0, 1), ('demo', $2, 10, 0, 2, 2)`,
      [exactUser.user.id, adjUser.user.id],
    );
    const res = await app.inject({ method: "GET", url: "/api/matches/demo/leaderboard" });
    expect(res.statusCode).toBe(200);
    const rows = res.json().leaderboard;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ rank: 1, userName: "Exact Winner", points: 10, exactHits: 1 });
    expect(rows[1]).toMatchObject({ rank: 2, userName: "Adjacent Player", points: 10, exactHits: 0 });
  });
});
