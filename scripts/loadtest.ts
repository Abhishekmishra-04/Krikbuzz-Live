import { WebSocket } from "ws";

interface Args {
  wsUrl: string;
  matchId: string;
  clients: number;
  durationSec: number;
  disconnectCount: number;
}

function parseArgs(): Args {
  const args = process.argv.slice(2);
  const get = (flag: string, fallback: string) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1]! : fallback;
  };
  return {
    wsUrl: get("--url", "ws://localhost:4000"),
    matchId: get("--matchId", "demo"),
    clients: Number(get("--clients", "50")),
    durationSec: Number(get("--duration", "16")),
    disconnectCount: Number(get("--disconnect", "20")),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function runLoadTest(cfg: Args) {
  console.log(
    `Starting ${cfg.clients}-client WS load test against ${cfg.wsUrl} (matchId=${cfg.matchId}, duration=${cfg.durationSec}s, churn=${cfg.disconnectCount} reconnects)`,
  );

  const latenciesMs: number[] = [];
  let gapsDetected = 0;
  let duplicatesDetected = 0;
  let errors = 0;

  interface ClientTracker {
    id: number;
    ws: WebSocket | null;
    lastSeq: number;
    seen: Set<number>;
    reconnected: boolean;
  }

  const trackers: ClientTracker[] = [];

  const openClient = (t: ClientTracker) => {
    const url = `${cfg.wsUrl.replace(/\/$/, "")}/ws?matchId=${encodeURIComponent(cfg.matchId)}&since=${t.lastSeq}`;
    const ws = new WebSocket(url);
    t.ws = ws;

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; seq?: number; ts?: string };
        if (msg.type !== "ball" || typeof msg.seq !== "number") return;

        if (t.seen.has(msg.seq)) {
          duplicatesDetected += 1;
          return;
        }
        if (t.lastSeq > 0 && msg.seq > t.lastSeq + 1) {
          gapsDetected += 1;
        }
        t.seen.add(msg.seq);
        if (msg.seq > t.lastSeq) t.lastSeq = msg.seq;

        if (msg.ts) {
          const latency = Date.now() - Date.parse(msg.ts);
          if (Number.isFinite(latency) && latency >= 0 && latency < 60_000) {
            latenciesMs.push(latency);
          }
        }
      } catch {
        errors += 1;
      }
    });

    ws.on("error", () => {
      errors += 1;
    });
  };

  // Start all clients staggered slightly to avoid artificial SYN burst inside the harness
  for (let i = 0; i < cfg.clients; i++) {
    const t: ClientTracker = { id: i, ws: null, lastSeq: 0, seen: new Set(), reconnected: false };
    trackers.push(t);
    openClient(t);
  }

  // Wait ~40% through duration, then abruptly disconnect `disconnectCount` clients
  const churnDelayMs = Math.floor(cfg.durationSec * 400);
  await new Promise((r) => setTimeout(r, churnDelayMs));

  const churnTargets = trackers.slice(0, Math.min(cfg.disconnectCount, cfg.clients));
  for (const t of churnTargets) {
    t.ws?.terminate();
  }
  console.log(`Disconnected ${churnTargets.length} clients for 3s to test reconnect replay...`);
  await new Promise((r) => setTimeout(r, 3_000));

  for (const t of churnTargets) {
    t.reconnected = true;
    openClient(t);
  }

  const remainingMs = Math.max(2_000, cfg.durationSec * 1_000 - churnDelayMs - 3_000);
  await new Promise((r) => setTimeout(r, remainingMs));

  // Summarize results
  const sorted = latenciesMs.slice().sort((a, b) => a - b);
  const maxSeenSeq = Math.max(0, ...trackers.map((t) => t.lastSeq));
  const caughtUp = trackers.filter((t) => t.lastSeq === maxSeenSeq).length;

  for (const t of trackers) {
    t.ws?.close();
  }

  const report = {
    clients: cfg.clients,
    reconnectedClients: churnTargets.length,
    samples: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
    maxSeenSeq,
    clientsCaughtUpToMaxSeq: caughtUp,
    gapsDetected,
    duplicatesDetected,
    errors,
  };

  console.log(JSON.stringify(report, null, 2));
  if (gapsDetected > 0 || duplicatesDetected > 0 || errors > 0 || caughtUp < cfg.clients) {
    process.exitCode = 1;
  }
}

runLoadTest(parseArgs()).catch((err) => {
  console.error("Load test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
