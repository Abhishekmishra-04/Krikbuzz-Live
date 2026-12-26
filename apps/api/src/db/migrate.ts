import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDirectClient } from "./pool.js";
import { loadConfig } from "../config.js";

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

// Allow running as CLI: `node --import tsx src/db/migrate.ts`
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const cfg = loadConfig();
  runMigrations(cfg.directDatabaseUrl)
    .then(() => {
      console.log("Migrations applied successfully.");
    })
    .catch((err) => {
      console.error("Migration failed:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
