import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { buildApp } from "./app.js";
import { JwtService } from "./auth/jwt.js";
import { hashPassword, verifyPassword } from "./auth/password.js";
import { seedAdminFromEnv } from "./auth/seed-admin.js";
import { InMemoryEventBus } from "./bus/memory.js";
import { matchEventsChannel } from "./bus/types.js";
import {
  assertSafeTestDatabaseUrl,
  deriveDirectDatabaseUrl,
  loadDotEnv,
} from "./config.js";
import { commitBall } from "./db/ball-writer.js";
import { seedDemoMatch } from "./db/demo-fixture.js";
import { LeaderLock } from "./db/locks.js";
import { runMigrations } from "./db/migrate.js";
import { createDbPool, createDirectClient } from "./db/pool.js";

loadDotEnv();

const PROD_DB_URL = process.env.DATABASE_URL;
const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const TEST_DB_URL_DIRECT = deriveDirectDatabaseUrl(
  process.env.TEST_DATABASE_URL_DIRECT,
  TEST_DB_URL,
);

// Fail loudly immediately if TEST_DATABASE_URL is set and points at DATABASE_URL
if (TEST_DB_URL) {
  assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
}
if (TEST_DB_URL_DIRECT && PROD_DB_URL) {
  assertSafeTestDatabaseUrl(TEST_DB_URL_DIRECT, PROD_DB_URL);
}

describe("Phase 3 unit safety guards", () => {
  it("refuses to run tests when TEST_DATABASE_URL matches DATABASE_URL (exact or pooled-vs-direct)", () => {
    expect(() =>
      assertSafeTestDatabaseUrl(
        "postgresql://u:p@ep-abc-pooler.aws.neon.tech/neondb?sslmode=require",
        "postgresql://u:p@ep-abc-pooler.aws.neon.tech/neondb?sslmode=require",
      ),
    ).toThrow(/same database/i);

    expect(() =>
      assertSafeTestDatabaseUrl(
        "postgresql://u:p@ep-abc.aws.neon.tech/neondb",
        "postgresql://u:p@ep-abc-pooler.aws.neon.tech/neondb?sslmode=require",
      ),
    ).toThrow(/same database/i);

    expect(() =>
      assertSafeTestDatabaseUrl(
        "postgresql://u:p@ep-test-pooler.aws.neon.tech/neondb",
        "postgresql://u:p@ep-prod-pooler.aws.neon.tech/neondb",
      ),
    ).not.toThrow();
  });

  it("refuses to create a session-level direct client on a -pooler URL", () => {
    expect(() =>
      createDirectClient("postgresql://u:p@ep-abc-pooler.aws.neon.tech/neondb"),
    ).toThrow(/non-pooled/i);
  });

  it("hashes and verifies passwords with Argon2id PHC format", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    expect(hash.startsWith("$argon2id$v=19$")).toBe(true);
    expect(await verifyPassword("correct-horse-battery-staple", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("anything", "not-a-valid-hash")).toBe(false);
  });

  it("delivers events on InMemoryEventBus and supports unsubscribe", async () => {
    const bus = new InMemoryEventBus();
    const received: string[] = [];
    const unsub = await bus.subscribe(matchEventsChannel("demo"), (_ch, payload) => {
      received.push(payload);
    });
    await bus.publish(matchEventsChannel("demo"), "ball-1");
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual(["ball-1"]);

    await unsub();
    await bus.publish(matchEventsChannel("demo"), "ball-2");
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual(["ball-1"]);
    await bus.close();
  });
});

const hasTestDb = Boolean(TEST_DB_URL && TEST_DB_URL_DIRECT);

describe.skipIf(!hasTestDb)("Phase 3 Neon Postgres contract & concurrency tests", () => {
  const TEST_JWT_SECRET = "test-jwt-secret-that-is-definitely-over-32-chars";
  const ADMIN_EMAIL = "admin-test@krikbuzz.live";
  const ADMIN_PASSWORD = "AdminTestPassword!987";

  let pool: pg.Pool;
  let bus: InMemoryEventBus;
  let jwt: JwtService;
  let app: ReturnType<typeof buildApp>;
  let adminToken: string;

  async function resetTestMatchState() {
    await pool.query("TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE");
    await seedDemoMatch(pool, 6);
    await seedAdminFromEnv(pool, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
      name: "Test Admin",
    });
  }

  beforeAll(async () => {
    assertSafeTestDatabaseUrl(TEST_DB_URL, PROD_DB_URL);
    await runMigrations(TEST_DB_URL_DIRECT!);
    pool = createDbPool(TEST_DB_URL!, 12);
    bus = new InMemoryEventBus();
    jwt = new JwtService(TEST_JWT_SECRET, 3600);
    app = buildApp({
      pool,
      eventBus: bus,
      jwt,
      corsOrigin: "*",
    });
    await app.ready();
    await resetTestMatchState();

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(loginRes.statusCode).toBe(200);
    adminToken = loginRes.json().token;
  });

  afterAll(async () => {
    await app?.close();
    await bus?.close();
    await pool?.end();
  });

  it("GET / returns 200 service metadata without secrets and unknown routes still return 404", async () => {
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      service: "krikbuzz-live-api",
      status: "ok",
      health: "/api/health",
      matches: "/api/matches",
      websocket: "/ws?matchId=demo&since=0",
      webUrl: "https://krikbuzz-live-six-steel.vercel.app",
    });

    const missing = await app.inject({ method: "GET", url: "/does-not-exist" });
    expect(missing.statusCode).toBe(404);
  });

  it("GET /api/health returns exact { status: 'ok' }", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("enforces auth contract: argon2id, role stripped on signup, expired token 401, admin-only simulate", async () => {
    const signupRes = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        email: "fan1@example.com",
        password: "FanPassword123!",
        name: "Fan One",
        role: "admin", // MUST be ignored!
      },
    });
    expect(signupRes.statusCode).toBe(201);
    const body = signupRes.json();
    expect(body.token).toBeTruthy();
    expect(body.user.role).toBe("fan");

    // Verify stored hash in Postgres is Argon2id
    const dbUser = await pool.query<{ password_hash: string; role: string }>(
      "SELECT password_hash, role FROM users WHERE lower(email) = 'fan1@example.com'",
    );
    expect(dbUser.rows[0]?.role).toBe("fan");
    expect(dbUser.rows[0]?.password_hash.startsWith("$argon2id$v=19$")).toBe(true);

    // Wrong password -> 401
    const badLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "fan1@example.com", password: "wrong-password" },
    });
    expect(badLogin.statusCode).toBe(401);

    // Expired JWT -> 401
    const expiredJwt = await jwt.sign(body.user, -10);
    const expiredRes = await app.inject({
      method: "POST",
      url: "/api/matches/demo/predictions",
      headers: { authorization: `Bearer ${expiredJwt}` },
      payload: { innings: 1, over: 1, bucket: "6-10" },
    });
    expect(expiredRes.statusCode).toBe(401);

    // Simulate RBAC: unauth -> 401, fan -> 403, admin -> 200
    expect(
      (await app.inject({ method: "POST", url: "/api/matches/demo/simulate", payload: {} }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/matches/demo/simulate",
          headers: { authorization: `Bearer ${body.token}` },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    const adminSim = await app.inject({
      method: "POST",
      url: "/api/matches/demo/simulate",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { action: "status" },
    });
    expect(adminSim.statusCode).toBe(200);
    expect(adminSim.json().ok).toBe(true);
  });

  it("handles concurrent signups with the same email (mixed case) cleanly: exactly 1 x 201, rest 409", async () => {
    const attempts = Array.from({ length: 8 }, (_, i) =>
      app.inject({
        method: "POST",
        url: "/api/auth/signup",
        payload: {
          email: i % 2 === 0 ? "race@example.com" : "RACE@EXAMPLE.COM",
          password: "RacePassword123!",
          name: `Racer ${i}`,
        },
      }),
    );
    const responses = await Promise.all(attempts);
    const created = responses.filter((r) => r.statusCode === 201);
    const conflicts = responses.filter((r) => r.statusCode === 409);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(7);

    const countRes = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM users WHERE lower(email) = 'race@example.com'",
    );
    expect(Number(countRes.rows[0]?.cnt)).toBe(1);
  });

  it("handles simultaneous duplicate predictions: exactly 1 x 201, rest 409", async () => {
    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        email: "dup-pred@example.com",
        password: "PredPassword123!",
        name: "Dup Predictor",
      },
    });
    const token = signup.json().token;

    const attempts = Array.from({ length: 8 }, () =>
      app.inject({
        method: "POST",
        url: "/api/matches/demo/predictions",
        headers: { authorization: `Bearer ${token}` },
        payload: { innings: 1, over: 1, bucket: "6-10" },
      }),
    );
    const responses = await Promise.all(attempts);
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(7);

    const countRes = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM predictions WHERE match_id = 'demo' AND cycle = 1 AND innings = 1 AND over_number = 1",
    );
    expect(Number(countRes.rows[0]?.cnt)).toBe(1);
  });

  it("serializes a prediction racing the first ball (a wide) of an over with zero race", async () => {
    await resetTestMatchState();
    const signup = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        email: "racer-over@example.com",
        password: "RaceOverPassword123!",
        name: "Over Racer",
      },
    });
    const token = signup.json().token;

    // Race 1: prediction for over 1 vs wide delivery 1 of over 1
    const [predRes, ballRes] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/matches/demo/predictions",
        headers: { authorization: `Bearer ${token}` },
        payload: { innings: 1, over: 1, bucket: "0-5" },
      }),
      commitBall(pool, "demo", {
        innings: 1,
        overNumber: 1,
        deliveryIndex: 1,
        batterId: "mum-1",
        nonStrikerId: "mum-2",
        bowlerId: "blr-11",
        batRuns: 0,
        extraType: "wide",
        extraRuns: 1,
        isWicket: false,
        wicketKind: null,
        dismissedBatterId: null,
        fielderName: null,
        shotNote: null,
      }),
    ]);

    expect([201, 409]).toContain(predRes.statusCode);
    expect(ballRes.ballEvent.seq).toBe(1);
    // Wide delivery 1 MUST immediately lock over 1 and advance open target to over 2!
    expect(ballRes.ballEvent.openOver).toBe(2);

    // After the wide is committed, ANY new prediction for over 1 MUST be rejected with 409
    const signup2 = await app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        email: "late-over@example.com",
        password: "LateOverPassword123!",
        name: "Late Fan",
      },
    });
    const latePred = await app.inject({
      method: "POST",
      url: "/api/matches/demo/predictions",
      headers: { authorization: `Bearer ${signup2.json().token}` },
      payload: { innings: 1, over: 1, bucket: "11+" },
    });
    expect(latePred.statusCode).toBe(409);

    // Check DB consistency: if prediction won (201), row exists; if ball won (409), 0 rows exist
    const dbCount = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM predictions WHERE match_id = 'demo' AND cycle = 1 AND innings = 1 AND over_number = 1",
    );
    expect(Number(dbCount.rows[0]?.cnt)).toBe(predRes.statusCode === 201 ? 1 : 0);

    // Verify GET /api/matches and GET /api/matches/demo/balls?since=0 contracts
    const matchesRes = await app.inject({ method: "GET", url: "/api/matches" });
    expect(matchesRes.statusCode).toBe(200);
    const demo = matchesRes.json().matches.find((m: { id: string }) => m.id === "demo");
    expect(demo).toBeDefined();
    expect(demo.openCycle).toBe(1);
    expect(demo.openInnings).toBe(1);
    expect(demo.openOver).toBe(2);
    expect(demo.lastSeq).toBe(1);

    const ballsRes = await app.inject({ method: "GET", url: "/api/matches/demo/balls?since=0" });
    expect(ballsRes.statusCode).toBe(200);
    expect(ballsRes.json().balls).toHaveLength(1);
    expect(ballsRes.json().balls[0].seq).toBe(1);
    expect(ballsRes.json().balls[0].extraType).toBe("wide");

    const ballsAfter1 = await app.inject({
      method: "GET",
      url: "/api/matches/demo/balls?since=1",
    });
    expect(ballsAfter1.json().balls).toHaveLength(0);
  });

  it("enforces session-level LeaderLock on direct connections and revokes leadership on drop", async () => {
    let lostReason: string | null = null;
    const leader1 = new LeaderLock(TEST_DB_URL_DIRECT!, "demo", (reason) => {
      lostReason = reason;
    });
    const leader2 = new LeaderLock(TEST_DB_URL_DIRECT!, "demo");

    try {
      expect(await leader1.tryAcquire()).toBe(true);
      expect(leader1.isLeader).toBe(true);

      // Second instance cannot acquire while leader1 holds the direct session lock
      expect(await leader2.tryAcquire()).toBe(false);
      expect(leader2.isLeader).toBe(false);

      // Simulate sudden connection drop on leader1's direct socket
      leader1.forceDropForTest();
      await new Promise((r) => setTimeout(r, 1500));

      expect(leader1.isLeader).toBe(false);
      expect(lostReason).not.toBeNull();

      // After drop releases session lock on Postgres, leader2 can take over
      let acquired = false;
      for (let i = 0; i < 6; i++) {
        acquired = await leader2.tryAcquire();
        if (acquired) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(acquired).toBe(true);
    } finally {
      await leader1.release();
      await leader2.release();
    }
  });

  it("revokes leadership and tears down the socket when a heartbeat times out (silently dead socket)", async () => {
    let lostReason: string | null = null;
    let shouldStall = false;
    // Healthy until `shouldStall` flips true, then simulates a silently hung socket
    const stalledLeader = new LeaderLock(
      TEST_DB_URL_DIRECT!,
      "demo-heartbeat",
      (reason) => {
        lostReason = reason;
      },
      {
        heartbeatIntervalMs: 100,
        heartbeatTimeoutMs: 500,
        heartbeatProbe: (client) =>
          shouldStall
            ? new Promise<void>(() => {})
            : client.query("SELECT 1").then(() => undefined),
      },
    );
    const standbyLeader = new LeaderLock(TEST_DB_URL_DIRECT!, "demo-heartbeat");

    try {
      expect(await stalledLeader.tryAcquire()).toBe(true);
      expect(stalledLeader.isLeader).toBe(true);
      expect(await standbyLeader.tryAcquire()).toBe(false);

      // Now simulate the socket silently hanging mid-session
      shouldStall = true;
      await new Promise((r) => setTimeout(r, 900));

      expect(stalledLeader.isLeader).toBe(false);
      expect(lostReason).toMatch(/heartbeat timed out/i);

      // Socket teardown releases the session lock so standby can take over
      let acquired = false;
      for (let i = 0; i < 8; i++) {
        acquired = await standbyLeader.tryAcquire();
        if (acquired) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      expect(acquired).toBe(true);
    } finally {
      await stalledLeader.release();
      await standbyLeader.release();
    }
  });
});
