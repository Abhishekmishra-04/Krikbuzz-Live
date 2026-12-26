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

const fileEnv = loadDotEnv();
const testDb = fileEnv.TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const testDbDirect = fileEnv.TEST_DATABASE_URL_DIRECT || process.env.TEST_DATABASE_URL_DIRECT;
const prodDb = fileEnv.DATABASE_URL || process.env.DATABASE_URL;

if (!testDb) {
  console.error("TEST_DATABASE_URL missing — refusing to start local demo against DATABASE_URL.");
  process.exit(1);
}
const canon = (u) => {
  const p = new URL(u);
  return `${p.hostname.toLowerCase().replace(/-pooler(?=\.)/, "")}:${p.port || "5432"}/${p.pathname.replace(/^\//, "").toLowerCase()}`;
};
if (prodDb && canon(testDb) === canon(prodDb)) {
  console.error("Refusing to start: TEST_DATABASE_URL targets the same DB as DATABASE_URL.");
  process.exit(1);
}

const apiEnv = {
  ...process.env,
  NODE_ENV: "development",
  HOST: "127.0.0.1",
  PORT: "4000",
  CORS_ORIGIN: "http://localhost:3000,http://127.0.0.1:3000",
  DATABASE_URL: testDb,
  DATABASE_URL_DIRECT: testDbDirect || testDb.replace(/-pooler(?=\.)/, ""),
  JWT_SECRET: fileEnv.JWT_SECRET || "local-dev-jwt-secret-over-32-chars-long",
  JWT_TTL_SECONDS: fileEnv.JWT_TTL_SECONDS || "86400",
  ADMIN_EMAIL: fileEnv.ADMIN_EMAIL,
  ADMIN_PASSWORD: fileEnv.ADMIN_PASSWORD,
  ADMIN_NAME: fileEnv.ADMIN_NAME || "Krikbuzz Admin",
  DEMO_OVERS_PER_INNINGS: fileEnv.DEMO_OVERS_PER_INNINGS || "6",
  SIMULATOR_ENABLED: "true",
  SIMULATOR_TICK_MS: fileEnv.SIMULATOR_TICK_MS || "2000",
  EVENT_BUS_DRIVER: "memory",
  LLM_PROVIDER: fileEnv.LLM_PROVIDER || "none",
  LLM_API_KEY: fileEnv.LLM_API_KEY || "",
  GEMINI_MODEL: fileEnv.GEMINI_MODEL || "gemini-3.5-flash-lite",
  GROQ_MODEL: fileEnv.GROQ_MODEL || "openai/gpt-oss-20b",
};

const webEnv = {
  ...process.env,
  PORT: "3000",
  NEXT_PUBLIC_API_URL: "http://localhost:4000",
  NEXT_PUBLIC_WS_URL: "ws://localhost:4000",
};

const mode = process.argv[2] || "both";
const procs = [];

if (mode === "api" || mode === "both") {
  procs.push(
    spawn(process.execPath, ["apps/api/dist/server.js"], {
      cwd: root,
      env: apiEnv,
      stdio: "inherit",
    }),
  );
}

if (mode === "web" || mode === "both") {
  procs.push(
    spawn(
      process.execPath,
      ["node_modules/next/dist/bin/next", "start", "-p", "3000", "-H", "127.0.0.1"],
      {
        cwd: path.join(root, "apps/web"),
        env: webEnv,
        stdio: "inherit",
      },
    ),
  );
}

const shutdown = () => {
  for (const p of procs) {
    try {
      p.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
};
process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
