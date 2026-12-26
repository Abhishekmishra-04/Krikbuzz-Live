import crypto from "node:crypto";
import type pg from "pg";
import { createDirectClient } from "./pool.js";

/**
 * Derives a deterministic signed 64-bit Postgres advisory lock key from a namespace + id.
 * Returning decimal string avoids JS Number precision loss (pg accepts bigint as string).
 */
export function advisoryLockKey(namespace: string, id: string): string {
  const digest = crypto.createHash("sha256").update(`${namespace}:${id}`).digest();
  return digest.readBigInt64BE(0).toString();
}

export const MATCH_WRITE_LOCK_NS = "krikbuzz:match-write";
export const SIM_LEADER_LOCK_NS = "krikbuzz:sim-leader";

/**
 * Shared transaction-level advisory lock for predictions.
 * Concurrent fan predictions run in parallel while blocking ONLY against ball writes.
 * Predictions never take FOR UPDATE on the matches row.
 */
export async function acquireSharedMatchLock(
  client: pg.PoolClient,
  matchId: string,
): Promise<void> {
  const key = advisoryLockKey(MATCH_WRITE_LOCK_NS, matchId);
  await client.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [key]);
}

/**
 * Exclusive transaction-level advisory lock for the ball writer.
 * Serializes seq allocation, ball insert, over-start locking, scoring, and voiding.
 */
export async function acquireExclusiveMatchLock(
  client: pg.PoolClient,
  matchId: string,
): Promise<void> {
  const key = advisoryLockKey(MATCH_WRITE_LOCK_NS, matchId);
  await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [key]);
}

/**
 * Holds a session-level Postgres advisory lock on a dedicated DIRECT (non-pooled) connection.
 * If that connection drops or errors, leadership is immediately revoked and `onLost` fires
 * so the simulator stops publishing at once.
 */
export class LeaderLock {
  private client: pg.Client | null = null;
  private held = false;
  private released = false;
  private readonly key: string;

  constructor(
    private readonly directConnectionString: string,
    private readonly matchId: string,
    private readonly onLost?: (reason: string) => void,
  ) {
    this.key = advisoryLockKey(SIM_LEADER_LOCK_NS, matchId);
  }

  get isLeader(): boolean {
    return this.held && !this.released;
  }

  async tryAcquire(): Promise<boolean> {
    if (this.isLeader) return true;
    this.released = false;
    const client = createDirectClient(this.directConnectionString);

    const handleDisconnect = (reason: string) => {
      if (this.client !== client) return;
      const wasLeader = this.held;
      this.held = false;
      this.client = null;
      if (wasLeader && !this.released) {
        this.onLost?.(reason);
      }
    };

    client.on("error", (err) => {
      handleDisconnect(`leader connection error: ${err.message}`);
    });
    client.on("end", () => {
      handleDisconnect("leader connection ended");
    });

    await client.connect();
    try {
      const res = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [this.key],
      );
      const locked = res.rows[0]?.locked === true;
      if (!locked) {
        await client.end().catch(() => {});
        return false;
      }
      this.client = client;
      this.held = true;
      return true;
    } catch (err) {
      await client.end().catch(() => {});
      throw err;
    }
  }

  async release(): Promise<void> {
    this.released = true;
    const wasHeld = this.held;
    this.held = false;
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      if (wasHeld) {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [this.key]);
      }
    } catch {
      // connection may already be closed
    } finally {
      await client.end().catch(() => {});
    }
  }

  /** Helper for tests: forcibly terminates the underlying direct socket to simulate a drop. */
  forceDropForTest(): void {
    const client = this.client;
    if (!client) return;
    const stream = (client as unknown as { connection?: { stream?: { destroy?: () => void } } })
      .connection?.stream;
    if (stream?.destroy) {
      stream.destroy();
    } else {
      void client.end();
    }
  }
}
