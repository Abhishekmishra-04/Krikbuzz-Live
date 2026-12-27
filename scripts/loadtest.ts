import { WebSocket } from "ws";

interface Args {
  wsUrl: string;
  httpUrl: string;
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
  const wsUrl = get("--url", "ws://localhost:4000").replace(/\/$/, "");
  const httpUrl = get("--http", wsUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:")).replace(/\/$/, "");
  return {
    wsUrl,
    httpUrl,
    matchId: get("--matchId", "demo"),
    clients: Number(get("--clients", "50")),
    durationSec: Number(get("--duration", "18")),
    disconnectCount: Number(get("--disconnect", "20")),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function runLoadTest(cfg: Args) {
  // Fetch current lastSeq so we cleanly separate initial replay from true LIVE delivery latency
  let baselineSeq = 0;
  try {
    const mRes = await fetch(`${cfg.httpUrl}/api/matches`);
    const mJson = (await mRes.json()) as { matches?: { id: string; lastSeq: number }[] };
    baselineSeq = mJson.matches?.find((m) => m.id === cfg.matchId)?.lastSeq ?? 0;
  } catch {
    baselineSeq = 0;
  }

  console.log(
    `Starting ${cfg.clients}-client WS load test against ${cfg.wsUrl} (matchId=${cfg.matchId}, baselineSeq=${baselineSeq}, duration=${cfg.durationSec}s, churn=${cfg.disconnectCount} reconnects)`,
  );

  const liveLatenciesMs: number[] = [];
  const replayCatchupMs: number[] = [];
  let gapsDetected = 0;
  let duplicatesDetected = 0;
  let errors = 0;

  interface ClientTracker {
    id: number;
    ws: WebSocket | null;
    lastSeq: number;
    seen: Set<number>;
    reconnectedAt: number | null;
  }

  const trackers: ClientTracker[] = [];

  const openClient = (t: ClientTracker, isReconnect: boolean) => {
    if (isReconnect) {
      t.reconnectedAt = Date.now();
    }
    const url = `${cfg.wsUrl}/ws?matchId=${encodeURIComponent(cfg.matchId)}&since=${t.lastSeq}`;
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
        if (t.lastSeq > baselineSeq && msg.seq > t.lastSeq + 1) {
          gapsDetected += 1;
        }
        t.seen.add(msg.seq);
        if (msg.seq > t.lastSeq) t.lastSeq = msg.seq;

        if (t.reconnectedAt !== null && msg.ts) {
          const age = Date.now() - Date.parse(msg.ts);
          if (age > 1500) {
            replayCatchupMs.push(Math.max(0, Date.now() - t.reconnectedAt));
            return;
          }
          t.reconnectedAt = null;
        }

        // Measure only true LIVE balls emitted after test start
        if (msg.seq > baselineSeq && msg.ts) {
          const latency = Date.now() - Date.parse(msg.ts);
          if (Number.isFinite(latency) && latency >= 0 && latency < 60_000) {
            liveLatenciesMs.push(latency);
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

  for (let i = 0; i < cfg.clients; i++) {
    const t: ClientTracker = {
      id: i,
      ws: null,
      lastSeq: baselineSeq, // start near live edge so live latency starts cleanly
      seen: new Set(),
      reconnectedAt: null,
    };
    trackers.push(t);
    openClient(t, false);
  }

  const churnDelayMs = Math.floor(cfg.durationSec * 400);
  await new Promise((r) => setTimeout(r, churnDelayMs));

  const churnTargets = trackers.slice(0, Math.min(cfg.disconnectCount, cfg.clients));
  for (const t of churnTargets) {
    t.ws?.terminate();
  }
  console.log(`Disconnected ${churnTargets.length} clients for 4s to test reconnect replay...`);
  await new Promise((r) => setTimeout(r, 4_000));

  for (const t of churnTargets) {
    openClient(t, true);
  }

  const remainingMs = Math.max(3_000, cfg.durationSec * 1_000 - churnDelayMs - 4_000);
  await new Promise((r) => setTimeout(r, remainingMs));

  const liveSorted = liveLatenciesMs.slice().sort((a, b) => a - b);
  const replaySorted = replayCatchupMs.slice().sort((a, b) => a - b);
  const maxSeenSeq = Math.max(0, ...trackers.map((t) => t.lastSeq));
  const caughtUp = trackers.filter((t) => t.lastSeq === maxSeenSeq).length;

  for (const t of trackers) {
    t.ws?.close();
  }

  const report = {
    clients: cfg.clients,
    reconnectedClients: churnTargets.length,
    baselineSeq,
    maxSeenSeq,
    liveSamples: liveSorted.length,
    liveP50Ms: percentile(liveSorted, 50),
    liveP95Ms: percentile(liveSorted, 95),
    liveP99Ms: percentile(liveSorted, 99),
    liveMaxMs: liveSorted[liveSorted.length - 1] ?? 0,
    replaySamples: replaySorted.length,
    replayP50Ms: percentile(replaySorted, 50),
    replayP95Ms: percentile(replaySorted, 95),
    replayMaxMs: replaySorted[replaySorted.length - 1] ?? 0,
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
