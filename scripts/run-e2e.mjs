import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function loadDotEnv() {
  const envPath = path.join(root, ".env");
  if (!fs.existsSync(envPath)) return {};
  const out = {};
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

async function waitForHttp(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const fileEnv = loadDotEnv();
const testDb = fileEnv.TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const testDbDirect = fileEnv.TEST_DATABASE_URL_DIRECT || process.env.TEST_DATABASE_URL_DIRECT;
const prodDb = fileEnv.DATABASE_URL || process.env.DATABASE_URL;

if (!testDb) {
  console.error("TEST_DATABASE_URL missing — refusing to run E2E against DATABASE_URL.");
  process.exit(1);
}
const canon = (u) => {
  const p = new URL(u);
  return `${p.hostname.toLowerCase().replace(/-pooler(?=\.)/, "")}:${p.port || "5432"}/${p.pathname.replace(/^\//, "").toLowerCase()}`;
};
if (prodDb && canon(testDb) === canon(prodDb)) {
  console.error("Refusing to run E2E: TEST_DATABASE_URL targets DATABASE_URL.");
  process.exit(1);
}

const apiEnv = {
  ...process.env,
  NODE_ENV: "production",
  HOST: "127.0.0.1",
  PORT: "4000",
  CORS_ORIGIN: "http://127.0.0.1:3000,http://localhost:3000",
  DATABASE_URL: testDb,
  DATABASE_URL_DIRECT: testDbDirect || testDb.replace(/-pooler(?=\.)/, ""),
  JWT_SECRET: fileEnv.JWT_SECRET || "e2e-test-secret-over-32-chars-long-1234",
  DEMO_OVERS_PER_INNINGS: "6",
  SIMULATOR_ENABLED: "false",
  EVENT_BUS_DRIVER: "memory",
  LLM_PROVIDER: "none",
};

const webEnv = {
  ...process.env,
  PORT: "3000",
  NEXT_PUBLIC_API_URL: "http://127.0.0.1:4000",
  NEXT_PUBLIC_WS_URL: "ws://127.0.0.1:4000",
};

const apiProc = spawn(process.execPath, ["apps/api/dist/server.js"], {
  cwd: root,
  env: apiEnv,
  stdio: "inherit",
});

const webProc = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "127.0.0.1"],
  {
    cwd: path.join(root, "apps/web"),
    env: webEnv,
    stdio: "inherit",
  },
);

const cleanup = () => {
  apiProc.kill("SIGTERM");
  webProc.kill("SIGTERM");
};

try {
  await waitForHttp("http://127.0.0.1:4000/api/health", 30_000);
  await waitForHttp("http://127.0.0.1:3000/", 30_000);

  // Reset test demo state cleanly with 3 real balls using admin login/step? Use seed helper via existing API DB
  const { createDbPool } = await import("../apps/api/dist/db/pool.js");
  const { seedDemoMatch } = await import("../apps/api/dist/db/demo-fixture.js");
  const { commitBall } = await import("../apps/api/dist/db/ball-writer.js");
  const pool = createDbPool(testDb, 4);
  try {
    await pool.query(
      "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
    );
    await seedDemoMatch(pool, 6);
    for (let i = 1; i <= 3; i++) {
      const r = await commitBall(pool, "demo", {
        cycle: 1,
        innings: 1,
        overNumber: 1,
        deliveryIndex: i,
        batterId: "mum-1",
        nonStrikerId: "mum-2",
        bowlerId: "blr-11",
        batRuns: i === 1 ? 4 : i === 2 ? 6 : 0,
        extraType: "none",
        extraRuns: 0,
        isWicket: i === 3,
        wicketKind: i === 3 ? "bowled" : null,
        dismissedBatterId: i === 3 ? "mum-1" : null,
        fielderName: null,
        shotNote: i === 1 ? "crisp_cover_drive" : i === 2 ? "lofted_straight" : "wicket_bowled",
      });
      await pool.query(
        `INSERT INTO commentaries (match_id, seq, text, source)
         VALUES ('demo', $1, $2, 'template')
         ON CONFLICT DO NOTHING`,
        [
          r.ballEvent.seq,
          i === 1
            ? "FOUR! Aarav Deshmukh finds the cover boundary off Adithya Bhat."
            : i === 2
              ? "SIX! Launched straight back over the bowler's head!"
              : "WICKET! Middle stump rattled by Adithya Bhat!",
        ],
      );
    }
  } finally {
    await pool.end();
  }

  const pw = spawn(
    process.platform === "win32" ? "corepack.cmd" : "corepack",
    ["pnpm", "--filter", "@krikbuzz/web", "exec", "playwright", "test"],
    {
      cwd: root,
      env: { ...process.env, E2E_BASE_URL: "http://127.0.0.1:3000" },
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  const code = await new Promise((resolve) => pw.on("close", resolve));
  process.exitCode = code ?? 1;
} finally {
  cleanup();
}
