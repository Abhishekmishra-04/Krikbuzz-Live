import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeScorecard } from "../packages/shared/dist/index.js";
import { buildDemoMatchConfig } from "../apps/api/dist/db/demo-fixture.js";
import { createLlmClient } from "../apps/api/dist/ai/llm-client.js";
import { generateBatchedGroundedCommentary } from "../apps/api/dist/ai/commentary.js";
import { moderateChatMessage } from "../apps/api/dist/chat/moderation.js";
import { generateInningsSummary } from "../apps/api/dist/ai/summary.js";
import { verifyGroundedText } from "../apps/api/dist/ai/grounding.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    if (process.env[k] === undefined) process.env[k] = t.slice(eq + 1).trim();
  }
}

async function main() {
  const provider = (process.env.LLM_PROVIDER || "none").toLowerCase();
  const apiKey = process.env.LLM_API_KEY || "";
  if (provider === "none" || !apiKey) {
    console.error("Set LLM_PROVIDER=gemini (or groq) and LLM_API_KEY in .env first (never printed).");
    process.exit(1);
  }

  const rawLlm = createLlmClient({
    provider: provider as "gemini" | "groq",
    apiKey,
    geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
  });
  const llm = {
    ...rawLlm,
    async generate(params: Parameters<typeof rawLlm.generate>[0]) {
      const res = await rawLlm.generate(params);
      if (!res.ok) {
        console.warn(`  [LLM fail] reason=${res.reason} status=${res.status} detail=${res.detail ?? ""}`);
      }
      return res;
    },
  };

  const cfg = buildDemoMatchConfig(1);
  const now = new Date().toISOString();
  const records = [
    { matchId: "demo", seq: 1, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 1, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 4, extraType: "none" as const, extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "crisp_cover_drive", createdAt: now },
    { matchId: "demo", seq: 2, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 2, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 0, extraType: "none" as const, extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "defended_solidly", createdAt: now },
    { matchId: "demo", seq: 3, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 3, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 6, extraType: "none" as const, extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "lofted_straight", createdAt: now },
    { matchId: "demo", seq: 4, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 4, batterId: "mum-1", nonStrikerId: "mum-2", bowlerId: "blr-11", batRuns: 1, extraType: "none" as const, extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "worked_to_mid_wicket", createdAt: now },
    { matchId: "demo", seq: 5, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 5, batterId: "mum-2", nonStrikerId: "mum-1", bowlerId: "blr-11", batRuns: 0, extraType: "none" as const, extraRuns: 0, isWicket: true, wicketKind: "bowled" as const, dismissedBatterId: "mum-2", fielderName: null, shotNote: "wicket_bowled", createdAt: now },
    { matchId: "demo", seq: 6, cycle: 1, innings: 1 as const, overNumber: 1, deliveryIndex: 6, batterId: "mum-3", nonStrikerId: "mum-1", bowlerId: "blr-11", batRuns: 2, extraType: "none" as const, extraRuns: 0, isWicket: false, wicketKind: null, dismissedBatterId: null, fielderName: null, shotNote: "flicked_through_mid_wicket", createdAt: now },
  ];

  const scFinal = computeScorecard(records, cfg, 1);
  const ballEvents = records.map((r, i) => ({
    type: "ball" as const,
    matchId: "demo",
    seq: r.seq,
    cycle: 1,
    innings: 1 as const,
    over: 1,
    deliveryIndex: r.deliveryIndex,
    legalBallInOver: r.deliveryIndex,
    batter: { id: r.batterId, name: cfg.teamA.players.find((p) => p.id === r.batterId)!.name },
    nonStriker: { id: r.nonStrikerId, name: cfg.teamA.players.find((p) => p.id === r.nonStrikerId)!.name },
    bowler: { id: r.bowlerId, name: cfg.teamB.players.find((p) => p.id === r.bowlerId)!.name },
    batRuns: r.batRuns,
    extraType: r.extraType,
    extraRuns: r.extraRuns,
    totalRuns: r.batRuns + r.extraRuns,
    isLegal: true,
    isWicket: r.isWicket,
    wicketKind: r.wicketKind,
    dismissedBatter: r.dismissedBatterId ? { id: r.dismissedBatterId, name: cfg.teamA.players.find((p) => p.id === r.dismissedBatterId)!.name } : null,
    fielderName: null,
    shotNote: r.shotNote,
    token: r.isWicket ? "W" : String(r.batRuns),
    scoreboard: computeScorecard(records.slice(0, i + 1), cfg, 1),
    openCycle: 1,
    openInnings: 2 as const,
    openOver: 1,
    ts: now,
  }));

  console.log(`=== Live LLM Smoke Test (provider=${provider}, model=${provider === "gemini" ? process.env.GEMINI_MODEL : process.env.GROQ_MODEL}) ===\n`);

  console.log("1. Batched Commentary (6 balls, 1 call):");
  const comm = await generateBatchedGroundedCommentary(ballEvents, llm, { timeoutMs: 12000 });
  console.log(JSON.stringify(comm, null, 2));

  console.log("\n2. Moderation (subtle Hinglish + clean cricket):");
  console.log("  Abuse:", await moderateChatMessage("tu bilkul kachra insaan hai nikal ja yaha se", llm, { timeoutMs: 8000 }));
  console.log("  Clean:", await moderateChatMessage("What a fantastic over by Adithya Bhat!", llm, { timeoutMs: 8000 }));

  console.log("\n3. Ask rephrase grounding check:");
  const rawAnswer = "Aarav Deshmukh is the top scorer with 11 runs off 4 balls (SR 275, 1 four, 1 six).";
  const rephrase = await llm.generate({
    system: "Rephrase this verified cricket answer in one concise natural sentence without changing, adding, or omitting any numbers or player names.",
    user: `<verified_answer>\n${rawAnswer}\n</verified_answer>`,
    timeoutMs: 8000,
    maxTokens: 80,
  });
  console.log("  Rephrase:", rephrase.ok ? rephrase.text : `FAILED (${rephrase.reason}, status=${rephrase.status})`);
  if (rephrase.ok && rephrase.text) {
    console.log("  Grounded?", verifyGroundedText({ candidate: rephrase.text, allowedNumbers: [11, 4, 275, 1], allowedNames: ["Aarav Deshmukh"] }));
  }

  console.log("\n4. Innings Summary (3 highlights):");
  const summary = await generateInningsSummary(scFinal, 1, llm);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("Smoke test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
