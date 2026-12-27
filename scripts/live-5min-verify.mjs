import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const API = "https://krikbuzz-live-api-04.fly.dev";
const WS = "wss://krikbuzz-live-api-04.fly.dev";
const durationSec = Number(process.argv[2] || "300");

// Optional: load DATABASE_URL from .env ONLY for read-only fallback_reason counts (never printed!)
let dbUrl = "";
const envPath = path.join(root, ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    if (line.startsWith("DATABASE_URL=")) dbUrl = line.slice("DATABASE_URL=".length).trim();
  }
}

// Wait for health after Fly restart
const deadline = Date.now() + 45_000;
while (Date.now() < deadline) {
  try {
    const r = await fetch(`${API}/api/health`);
    if (r.ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}

const matchesBefore = await (await fetch(`${API}/api/matches`)).json();
const demoBefore = matchesBefore.matches.find((m) => m.id === "demo");
const startSeq = demoBefore.lastSeq;
console.log(`Live API healthy. Starting 5-min test at seq=${startSeq} (cycle=${demoBefore.cycle}, inn=${demoBefore.openInnings}, over=${demoBefore.openOver})`);

// 1. Test live moderation of subtle abuse NOT in local blocklist + clean message
const email = `live-ai-test-${Date.now()}@example.com`;
const signup = await (
  await fetch(`${API}/api/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "LiveAiTestPassword!1", name: "Live AI Tester" }),
  })
).json();
const token = signup.token;

const subtleAbuseRes = await fetch(`${API}/api/matches/demo/chat`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ text: "tu bilkul kachra insaan hai nikal ja yaha se" }),
});
const subtleAbuseBody = await subtleAbuseRes.json();

const cleanChatRes = await fetch(`${API}/api/matches/demo/chat`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ text: "Superb spell of bowling under pressure!" }),
});
const cleanChatBody = await cleanChatRes.json();

// 2. Test live Ask (score, top scorer, forecast refusal)
const askScore = await (
  await fetch(`${API}/api/matches/demo/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "What is the current score?" }),
  })
).json();
const askTop = await (
  await fetch(`${API}/api/matches/demo/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "Who is the top scorer?" }),
  })
).json();
const askRefuse = await (
  await fetch(`${API}/api/matches/demo/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "Who will win this match?" }),
  })
).json();

console.log("\n=== LIVE MODERATION & ASK CHECK ===");
console.log(JSON.stringify({
  subtleAbuse: { status: subtleAbuseRes.status, body: subtleAbuseBody },
  cleanChat: { status: cleanChatRes.status, body: cleanChatBody },
  askScore,
  askTop,
  askRefuse,
}, null, 2));

// 3. Connect WS client for 5 minutes
const ws = new WebSocket(`${WS}/ws?matchId=demo&since=${startSeq}`);
const wsBalls = [];
const wsComms = [];
const wsSummaries = [];
ws.addEventListener("message", (ev) => {
  try {
    const m = JSON.parse(String(ev.data));
    if (m.type === "ball" && m.seq > startSeq) wsBalls.push(m.seq);
    if (m.type === "commentary" && m.seq > startSeq) wsComms.push(m);
    if (m.type === "innings_summary") wsSummaries.push(m);
  } catch {}
});

console.log(`\nConnected to ${WS} for ${durationSec}s...`);
try {
  await new Promise((r) => setTimeout(r, durationSec * 1000));
  // Wait for final batch to flush
  await new Promise((r) => setTimeout(r, 10_000));
} finally {
  ws.close();
}

const matchesAfter = await (await fetch(`${API}/api/matches`)).json();
const endSeq = matchesAfter.matches.find((m) => m.id === "demo").lastSeq;

// Query exact fallback_reason breakdown from DB (read-only SELECT, zero mutations)
let dbBreakdown = null;
let sampleLlm = [];
let sampleTemplate = [];
let dbSummaries = [];
if (dbUrl) {
  const { createDbPool } = await import("../apps/api/dist/db/pool.js");
  const pool = createDbPool(dbUrl, 2);
  try {
    const br = await pool.query(
      `SELECT source, COALESCE(fallback_reason, 'none') AS reason, COUNT(*)::int AS cnt
       FROM commentaries
       WHERE match_id = 'demo' AND seq > $1 AND seq <= $2
       GROUP BY source, COALESCE(fallback_reason, 'none')
       ORDER BY source ASC, cnt DESC`,
      [startSeq, endSeq],
    );
    dbBreakdown = br.rows;
    sampleLlm = (
      await pool.query(
        `SELECT seq, text FROM commentaries WHERE match_id='demo' AND seq > $1 AND seq <= $2 AND source='llm' ORDER BY seq ASC LIMIT 5`,
        [startSeq, endSeq],
      )
    ).rows;
    sampleTemplate = (
      await pool.query(
        `SELECT seq, fallback_reason, text FROM commentaries WHERE match_id='demo' AND seq > $1 AND seq <= $2 AND source='template' ORDER BY seq ASC LIMIT 5`,
        [startSeq, endSeq],
      )
    ).rows;
    dbSummaries = (
      await pool.query(
        `SELECT cycle, innings, source, summary_text, highlights FROM innings_summaries WHERE match_id='demo' ORDER BY created_at DESC LIMIT 4`,
      )
    ).rows;
  } finally {
    await pool.end();
  }
}

const llmCount = wsComms.filter((c) => c.source === "llm").length;
const tplCount = wsComms.filter((c) => c.source === "template").length;

console.log("\n=== LIVE 5-MINUTE REPORT (Fly.io + Real Gemini) ===");
console.log(
  JSON.stringify(
    {
      startSeq,
      endSeq,
      ballsInWindow: endSeq - startSeq,
      wsBallsReceived: new Set(wsBalls).size,
      wsCommentariesReceived: wsComms.length,
      wsLlmCount: llmCount,
      wsTemplateCount: tplCount,
      dbBreakdownByReason: dbBreakdown,
      sampleLlmLines: sampleLlm,
      sampleTemplateLines: sampleTemplate,
      wsSummariesReceived: wsSummaries.length,
      recentInningsSummaries: dbSummaries,
    },
    null,
    2,
  ),
);
process.exit(0);
