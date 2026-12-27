import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function loadDotEnv() {
  const out = {};
  for (const line of fs.readFileSync(path.join(root, ".env"), "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

const env = loadDotEnv();
const testDb = env.TEST_DATABASE_URL;
const testDbDirect = env.TEST_DATABASE_URL_DIRECT;
const prodDb = env.DATABASE_URL;
const canon = (u) => {
  const p = new URL(u);
  return `${p.hostname.toLowerCase().replace(/-pooler(?=\.)/, "")}:${p.port || "5432"}/${p.pathname.replace(/^\//, "").toLowerCase()}`;
};
if (!testDb || (prodDb && canon(testDb) === canon(prodDb))) {
  console.error("REFUSED: TEST_DATABASE_URL missing or matches DATABASE_URL.");
  process.exit(1);
}
if (!env.LLM_API_KEY) {
  console.error("Missing LLM_API_KEY in .env");
  process.exit(1);
}

const durationSec = Number(process.argv[2] || "300");

const { createDbPool } = await import("../apps/api/dist/db/pool.js");
const { seedDemoMatch } = await import("../apps/api/dist/db/demo-fixture.js");
const pool = createDbPool(testDb, 6);
await pool.query(
  "TRUNCATE TABLE commentaries, innings_summaries, chat_messages, leaderboard_totals, predictions, balls, users, matches CASCADE",
);
await seedDemoMatch(pool, 6);

const apiProc = spawn(process.execPath, ["apps/api/dist/server.js"], {
  cwd: root,
  env: {
    ...process.env,
    NODE_ENV: "development",
    HOST: "127.0.0.1",
    PORT: "4000",
    CORS_ORIGIN: "http://localhost:3000,http://127.0.0.1:3000",
    DATABASE_URL: testDb,
    DATABASE_URL_DIRECT: testDbDirect,
    JWT_SECRET: env.JWT_SECRET,
    DEMO_OVERS_PER_INNINGS: "6",
    SIMULATOR_ENABLED: "true",
    SIMULATOR_TICK_MS: "2000",
    EVENT_BUS_DRIVER: "memory",
    LLM_PROVIDER: "gemini",
    LLM_API_KEY: env.LLM_API_KEY,
    GEMINI_MODEL: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  },
  stdio: "inherit",
});

// Wait for health
const deadline = Date.now() + 25_000;
while (Date.now() < deadline) {
  try {
    const r = await fetch("http://127.0.0.1:4000/api/health");
    if (r.ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 300));
}

const ws = new WebSocket("ws://127.0.0.1:4000/ws?matchId=demo&since=0");
let wsBalls = 0;
let wsComms = 0;
let wsLlmComms = 0;
let wsTemplateComms = 0;
const wsSummaries = [];

ws.addEventListener("message", (ev) => {
  try {
    const msg = JSON.parse(String(ev.data));
    if (msg.type === "ball") wsBalls += 1;
    if (msg.type === "commentary") {
      wsComms += 1;
      if (msg.source === "llm") wsLlmComms += 1;
      else wsTemplateComms += 1;
    }
    if (msg.type === "innings_summary") {
      wsSummaries.push({ cycle: msg.cycle, innings: msg.innings, source: msg.source, summary: msg.summary });
    }
  } catch {}
});

console.log(`Connected client to live simulator with Gemini for ${durationSec}s...`);
try {
  await new Promise((r) => setTimeout(r, durationSec * 1000));
  // Allow final in-flight batch (up to 8s) to flush cleanly
  await new Promise((r) => setTimeout(r, 8_000));

  const ballCountRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM balls WHERE match_id='demo'");
  const breakdownRes = await pool.query(
    `SELECT source, COALESCE(fallback_reason, 'none') AS reason, COUNT(*)::int AS cnt
     FROM commentaries
     WHERE match_id = 'demo'
     GROUP BY source, COALESCE(fallback_reason, 'none')
     ORDER BY source ASC, cnt DESC`,
  );
  const sampleLlm = await pool.query(
    `SELECT seq, text FROM commentaries WHERE match_id='demo' AND source='llm' ORDER BY seq ASC LIMIT 4`,
  );
  const sampleTpl = await pool.query(
    `SELECT seq, fallback_reason, text FROM commentaries WHERE match_id='demo' AND source='template' ORDER BY seq ASC LIMIT 4`,
  );
  const sumRes = await pool.query(
    `SELECT cycle, innings, source, summary_text, highlights FROM innings_summaries WHERE match_id='demo' ORDER BY cycle, innings`,
  );

  console.log("\n=== 5-MINUTE SIMULATOR + GEMINI COMMENTARY REPORT ===");
  console.log(
    JSON.stringify(
      {
        durationSec,
        ballsInDb: ballCountRes.rows[0].cnt,
        wsBallsReceived: wsBalls,
        wsCommentariesReceived: wsComms,
        wsLlmCommentaries: wsLlmComms,
        wsTemplateCommentaries: wsTemplateComms,
        commentaryBreakdownByReason: breakdownRes.rows,
        sampleLlmLines: sampleLlm.rows,
        sampleTemplateLines: sampleTpl.rows,
        inningsSummariesSaved: sumRes.rows,
        wsSummariesReceived: wsSummaries.length,
      },
      null,
      2,
    ),
  );
} finally {
  ws.close();
  apiProc.kill("SIGTERM");
  await pool.end();
  setTimeout(() => process.exit(0), 200).unref();
}
