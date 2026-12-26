import pg from "pg";
import { isPooledDatabaseUrl } from "../config.js";

const { Pool, Client } = pg;

export function createDbPool(connectionString: string, max = 10): pg.Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    ssl: connectionString.includes("neon.tech") || connectionString.includes("sslmode=require")
      ? { rejectUnauthorized: true }
      : undefined,
  });
  return pool;
}

/**
 * Creates a dedicated, direct (non-pooled) pg.Client suitable for migrations
 * and session-level advisory locks. Refuses `-pooler` hostnames explicitly.
 */
export function createDirectClient(connectionString: string): pg.Client {
  if (isPooledDatabaseUrl(connectionString)) {
    throw new Error(
      "Direct non-pooled connection required: refusing to open session-level client against a -pooler URL.",
    );
  }
  return new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: connectionString.includes("neon.tech") || connectionString.includes("sslmode=require")
      ? { rejectUnauthorized: true }
      : undefined,
  });
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback failure when connection already dropped
    }
    throw err;
  } finally {
    client.release();
  }
}
