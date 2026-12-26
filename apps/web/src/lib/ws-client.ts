import { getWsBaseUrl, fetchBallsSince, type ChatItem, type FeedBall } from "./api";
import type { LeaderboardRow } from "@krikbuzz/shared";

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "offline";

export interface LiveClientCallbacks {
  onStatus: (status: ConnectionStatus) => void;
  onBall: (ball: FeedBall, isReplay: boolean) => void;
  onCommentary: (payload: { seq: number; text: string; source: "llm" | "template" }) => void;
  onChat: (msg: ChatItem) => void;
  onLeaderboard: (rows: LeaderboardRow[]) => void;
  onInningsSummary?: (payload: {
    cycle: number;
    innings: 1 | 2;
    summary: string;
    highlights: string[];
  }) => void;
}

/**
 * Resilient WebSocket live client:
 * - Tracks `lastSeq` strictly.
 * - Reconnects with exponential backoff + jitter (250ms -> 10s cap).
 * - Detects seq gaps (`incoming.seq > lastSeq + 1`) and immediately backfills via REST
 *   GET /api/matches/:id/balls?since=lastSeq, deduplicating strictly by seq.
 * - Honors browser online/offline events.
 */
export class KrikbuzzLiveClient {
  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private attempt = 0;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backfilling = false;
  private seenBallSeqs = new Set<number>();

  constructor(
    private readonly matchId: string,
    private readonly callbacks: LiveClientCallbacks,
    initialSince = 0,
  ) {
    this.lastSeq = initialSince;
  }

  start(): void {
    this.stopped = false;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.handleOnline);
      window.addEventListener("offline", this.handleOffline);
      if (!navigator.onLine) {
        this.callbacks.onStatus("offline");
        return;
      }
    }
    this.connect(false);
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.handleOnline);
      window.removeEventListener("offline", this.handleOffline);
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  private readonly handleOnline = () => {
    if (this.stopped) return;
    this.attempt = 0;
    this.connect(true);
  };

  private readonly handleOffline = () => {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.callbacks.onStatus("offline");
    if (this.ws) {
      this.ws.close();
    }
  };

  private connect(isReconnect: boolean): void {
    if (this.stopped) return;
    this.callbacks.onStatus(isReconnect ? "reconnecting" : "connecting");

    const url = `${getWsBaseUrl()}/ws?matchId=${encodeURIComponent(this.matchId)}&since=${this.lastSeq}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.stopped || this.ws !== ws) return;
      this.attempt = 0;
      this.callbacks.onStatus("live");
    };

    ws.onmessage = (event) => {
      if (this.stopped || this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        this.handleMessage(msg);
      } catch {
        // ignore malformed frame
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (this.stopped || this.ws !== ws) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        this.callbacks.onStatus("offline");
        return;
      }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.callbacks.onStatus("reconnecting");
    const base = Math.min(10_000, 250 * 2 ** this.attempt);
    const jitter = Math.floor(Math.random() * (base * 0.5));
    const delay = Math.min(10_000, Math.floor(base * 0.5) + jitter);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.connect(true);
    }, delay);
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const type = msg.type;
    if (type === "ball" && typeof msg.seq === "number") {
      const seq = msg.seq;
      if (this.seenBallSeqs.has(seq)) return;

      // Detect seq gap (e.g. dropped pub/sub frame) and backfill over REST immediately
      if (this.lastSeq > 0 && seq > this.lastSeq + 1 && !this.backfilling) {
        void this.backfillGap(this.lastSeq);
      }

      this.seenBallSeqs.add(seq);
      if (seq > this.lastSeq) {
        this.lastSeq = seq;
      }
      this.callbacks.onBall(msg as unknown as FeedBall, false);
      return;
    }

    if (type === "commentary" && typeof msg.seq === "number" && typeof msg.text === "string") {
      this.callbacks.onCommentary({
        seq: msg.seq,
        text: msg.text,
        source: msg.source === "llm" ? "llm" : "template",
      });
      return;
    }

    if (type === "chat" && typeof msg.id === "string" && typeof msg.text === "string") {
      this.callbacks.onChat({
        id: msg.id,
        userId: String(msg.userId ?? ""),
        userName: String(msg.userName ?? "Fan"),
        text: msg.text,
        ts: String(msg.ts ?? new Date().toISOString()),
      });
      return;
    }

    if (type === "leaderboard" && Array.isArray(msg.leaderboard)) {
      this.callbacks.onLeaderboard(msg.leaderboard as LeaderboardRow[]);
      return;
    }

    if (
      type === "innings_summary" &&
      typeof msg.summary === "string" &&
      Array.isArray(msg.highlights)
    ) {
      this.callbacks.onInningsSummary?.({
        cycle: Number(msg.cycle ?? 1),
        innings: msg.innings === 2 ? 2 : 1,
        summary: msg.summary,
        highlights: msg.highlights.map(String),
      });
    }
  }

  private async backfillGap(fromSeq: number): Promise<void> {
    this.backfilling = true;
    try {
      const missed = await fetchBallsSince(this.matchId, fromSeq);
      for (const ball of missed) {
        if (this.seenBallSeqs.has(ball.seq)) continue;
        this.seenBallSeqs.add(ball.seq);
        if (ball.seq > this.lastSeq) {
          this.lastSeq = ball.seq;
        }
        this.callbacks.onBall(ball, true);
        if (ball.commentary) {
          this.callbacks.onCommentary({
            seq: ball.seq,
            text: ball.commentary,
            source: ball.commentarySource ?? "template",
          });
        }
      }
    } catch {
      // reconnect will retry replay
    } finally {
      this.backfilling = false;
    }
  }
}
