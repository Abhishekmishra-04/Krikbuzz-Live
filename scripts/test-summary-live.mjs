import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeScorecard } from "../packages/shared/dist/index.js";
import { buildDemoMatchConfig } from "../apps/api/dist/db/demo-fixture.js";
import { createLlmClient } from "../apps/api/dist/ai/llm-client.js";
import { buildInningsSummary, generateInningsSummary } from "../apps/api/dist/ai/summary.js";
import { verifyGroundedText } from "../apps/api/dist/ai/grounding.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, "../.env");
for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith("#")) continue;
  const eq = t.indexOf("=");
  if (eq === -1) continue;
  const k = t.slice(0, eq).trim();
  if (process.env[k] === undefined) process.env[k] = t.slice(eq + 1).trim();
}

const llm = createLlmClient({
  provider: "gemini",
  apiKey: process.env.LLM_API_KEY,
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
});

const cfg = buildDemoMatchConfig(1);
const now = new Date().toISOString();
const sc = computeScorecard(
  [
    { matchId: "demo", seq: 1, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 1, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 4, extraType: "none", extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "crisp_cover_drive", createdAt: now },
    { matchId: "demo", seq: 2, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 2, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 0, extraType: "none", extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "defended_solidly", createdAt: now },
    { matchId: "demo", seq: 3, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 3, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 6, extraType: "none", extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "lofted_straight", createdAt: now },
    { matchId: "demo", seq: 4, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 4, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 1, extraType: "none", extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "worked_to_mid_wicket", createdAt: now },
    { matchId: "demo", seq: 5, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 5, batterId: "mum-2", nonStrikerId: "mum-1", bowlerId: "blr-11", batRuns: 0, extraType: "none", extraRuns: 0, isWicket: true, wicketKind: "bowled", dismissedBatterId: "mum-2", fielderName: null, shotNote: "wicket_bowled", createdAt: now },
    { matchId: "demo", seq: 6, cycle: 1, innings: 1, overNumber: 1, deliveryIndex: 6, batterId: "mum-3", nonStrikerId: "mum-1", bowlerId: "blr-11", batRuns: 2, extraType: "none", extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "flicked_through_mid_wicket", createdAt: now },
  ],
  cfg,
  1,
);

const base = buildInningsSummary(sc, 1);
const rawRes = await llm.generate({
  system:
    'Rewrite this verified cricket innings summary and its 3 highlights in crisp broadcast style without changing, adding, or omitting any numbers or player names. Respond ONLY with strict JSON: {"summary":"...","highlights":["...","...","..."]}',
  user: JSON.stringify({ summary: base.summary, highlights: base.highlights }),
  timeoutMs: 12000,
  maxTokens: 320,
  jsonMode: true,
});

console.log("RAW_OK:", rawRes.ok, "REASON:", rawRes.reason ?? null, "STATUS:", rawRes.status ?? null);
if (rawRes.text) {
  console.log("RAW_TEXT:\n" + rawRes.text);
  try {
    const parsed = JSON.parse(rawRes.text);
    const check = verifyGroundedText({
      candidate: `${parsed.summary} ${parsed.highlights.join(" ")}`,
      allowedNumbers: base.allowedNumbers,
      allowedNames: base.allowedNames,
    });
    console.log("GROUNDING_CHECK:", JSON.stringify(check));
  } catch (e) {
    console.log("JSON_PARSE_ERR:", e.message);
  }
}

const final = await generateInningsSummary(sc, 1, llm);
console.log("FINAL_SUMMARY:\n" + JSON.stringify(final, null, 2));
