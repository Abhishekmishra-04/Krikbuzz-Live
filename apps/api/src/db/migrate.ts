import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDirectClient } from "./pool.js";
import { deriveDirectDatabaseUrl, loadDotEnv } from "../config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(__dirname, "schema.sql");

export async function runMigrations(directConnectionString: string): Promise<void> {
  const sql = fs.readFileSync(SCHEMA_PATH, "utf8");
  const client = createDirectClient(directConnectionString);
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// Allow running as CLI:
//   node --import tsx src/db/migrate.ts                         (uses DATABASE_URL_DIRECT)
//   node --import tsx src/db/migrate.ts --target=test           (uses TEST_DATABASE_URL_DIRECT)
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  loadDotEnv();
  const isTest = process.argv.includes("--target=test");
  const directUrl = isTest
    ? deriveDirectDatabaseUrl(process.env.TEST_DATABASE_URL_DIRECT, process.env.TEST_DATABASE_URL)
    : deriveDirectDatabaseUrl(process.env.DATABASE_URL_DIRECT, process.env.DATABASE_URL);

  if (!directUrl) {
    console.error(
      isTest
        ? "TEST_DATABASE_URL_DIRECT (or TEST_DATABASE_URL) is not set."
        : "DATABASE_URL_DIRECT (or DATABASE_URL) is not set.",
    );
    process.exit(1);
  }

  runMigrations(directUrl)
    .then(() => {
      console.log(`Migrations applied successfully (target=${isTest ? "test" : "default"}).`);
    })
    .catch((err) => {
      console.error("Migration failed:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
