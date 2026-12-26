import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

let envLoaded = false;

/**
 * Loads `.env` from the repository root into `process.env` without overwriting
 * existing environment variables and without ever printing values.
 */
export function loadDotEnv(envPath = path.join(REPO_ROOT, ".env")): void {
  if (envLoaded) return;
  envLoaded = true;
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function isPooledDatabaseUrl(connectionString: string): boolean {
  try {
    const u = new URL(connectionString);
    return u.hostname.includes("-pooler");
  } catch {
    return connectionString.includes("-pooler");
  }
}

/**
 * Produces a canonical database identity string (host without `-pooler`, port, db name)
 * without exposing credentials. Used to guarantee test runs never touch DATABASE_URL.
 */
export function canonicalDatabaseTarget(connectionString: string): string {
  const u = new URL(connectionString);
  const host = u.hostname.toLowerCase().replace(/-pooler(?=\.)/, "");
  const port = u.port || "5432";
  const dbName = u.pathname.replace(/^\//, "").toLowerCase();
  return `${host}:${port}/${dbName}`;
}

export function assertSafeTestDatabaseUrl(
  testUrl: string | undefined,
  prodUrl: string | undefined,
): string {
  if (!testUrl || !testUrl.trim()) {
    throw new Error("TEST_DATABASE_URL is not configured.");
  }
  if (prodUrl && prodUrl.trim()) {
    const testTarget = canonicalDatabaseTarget(testUrl);
    const prodTarget = canonicalDatabaseTarget(prodUrl);
    if (testTarget === prodTarget) {
      throw new Error(
        `Refusing to run tests: TEST_DATABASE_URL targets the same database as DATABASE_URL (${testTarget}).`,
      );
    }
  }
  return testUrl;
}

export function deriveDirectDatabaseUrl(
  directUrl: string | undefined,
  pooledUrl: string | undefined,
): string | undefined {
  if (directUrl && directUrl.trim()) {
    return directUrl.trim();
  }
  if (!pooledUrl || !pooledUrl.trim()) return undefined;
  const u = new URL(pooledUrl.trim());
  if (u.hostname.includes("-pooler")) {
    u.hostname = u.hostname.replace(/-pooler(?=\.)/, "");
    return u.toString();
  }
  return pooledUrl.trim();
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default("0.0.0.0"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_DIRECT: z.string().optional(),
  JWT_SECRET: z.string().min(16),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(60 * 60 * 24 * 30).default(86400),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(8).optional(),
  ADMIN_NAME: z.string().min(1).default("Krikbuzz Admin"),
  DEMO_OVERS_PER_INNINGS: z.coerce.number().int().min(1).max(50).default(6),
  SIMULATOR_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  SIMULATOR_TICK_MS: z.coerce.number().int().min(200).max(10000).default(2000),
  EVENT_BUS_DRIVER: z.enum(["memory", "redis"]).default("memory"),
  REDIS_URL: z.string().optional(),
  LLM_PROVIDER: z.enum(["none", "gemini", "groq"]).default("none"),
  LLM_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GROQ_MODEL: z.string().default("openai/gpt-oss-20b"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  directDatabaseUrl: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  loadDotEnv();
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const keys = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid environment configuration for keys: ${keys}`);
  }
  const direct = deriveDirectDatabaseUrl(
    parsed.data.DATABASE_URL_DIRECT,
    parsed.data.DATABASE_URL,
  );
  if (!direct) {
    throw new Error("Could not determine direct (non-pooled) database URL.");
  }
  return {
    ...parsed.data,
    directDatabaseUrl: direct,
  };
}
