import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type pg from "pg";
import { type EventBus, matchEventsChannel } from "../bus/types.js";
import { getBallsSince, getMatchRow, rowToApiBall } from "../db/queries.js";

export interface WsHubOptions {
  pool: pg.Pool;
  eventBus: EventBus;
  /** Size of each cursor-based replay batch from Postgres. Default: 200. */
  replayBatchSize?: number;
  /** Max buffered frames while a connecting socket replays history. Default: 500. */
  maxConnectBufferFrames?: number;
  /** Slow consumer backpressure threshold in bytes. Default: 256 KB. */
  maxBufferedBytes?: number;
  /** Heartbeat ping interval in ms. Default: 25000ms. */
  pingIntervalMs?: number;
}

interface BufferedFrame {
  raw: string;
  type: string;
  seq?: number;
}

interface ClientState {
  ws: WebSocket;
  matchId: string;
  phase: "BUFFERING" | "LIVE" | "CLOSED";
  buffer: BufferedFrame[];
  isAlive: boolean;
}

interface RoomState {
  clients: Set<ClientState>;
  unsubscribe: (() => Promise<void>) | null;
}

/**
 * High-fan-out WebSocket hub implementing gap-free, duplicate-free replay:
 * 1. Register socket in room [state = BUFFERING] and buffer live EventBus frames FIRST.
 * 2. Replay backlog from Postgres in ordered cursor batches (including stored commentary).
 * 3. Drain buffered frames with seq > lastSentSeq (dedupe by seq for both ball & commentary).
 * 4. Transition to [state = LIVE].
 *
 * Broadcast invariants:
 * - Zero database queries per client during live fan-out.
 * - Single JSON string reused for every LIVE socket in the room (serialize once per broadcast).
 * - Slow consumers (bufferedAmount > maxBufferedBytes) are dropped with close code 1013.
 * - Heartbeat ping/pong terminates dead sockets.
 */
export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, RoomState>();
  private readonly replayBatchSize: number;
  private readonly maxConnectBufferFrames: number;
  private readonly maxBufferedBytes: number;
  private readonly pingIntervalMs: number;
  private pingTimer: NodeJS.Timeout | null = null;
  private attachedServer: Server | null = null;

  constructor(private readonly opts: WsHubOptions) {
    this.wss = new WebSocketServer({ noServer: true });
    this.replayBatchSize = opts.replayBatchSize ?? 200;
    this.maxConnectBufferFrames = opts.maxConnectBufferFrames ?? 500;
    this.maxBufferedBytes = opts.maxBufferedBytes ?? 256 * 1024;
    this.pingIntervalMs = opts.pingIntervalMs ?? 25_000;
  }

  attach(server: Server): void {
    this.attachedServer = server;
    server.on("upgrade", this.handleUpgrade);
    this.pingTimer = setInterval(() => this.runHeartbeat(), this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  getConnectedCount(matchId?: string): number {
    if (matchId) {
      return this.rooms.get(matchId)?.clients.size ?? 0;
    }
    let total = 0;
    for (const room of this.rooms.values()) {
      total += room.clients.size;
    }
    return total;
  }

  private readonly handleUpgrade = (
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): void => {
    const rawUrl = req.url ?? "/";
    let url: URL;
    try {
      url = new URL(rawUrl, "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws") {
      return;
    }

    const matchId = (url.searchParams.get("matchId") ?? "").trim();
    const sinceParam = url.searchParams.get("since") ?? "0";
    const sinceSeq = Number(sinceParam);

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (!matchId || !Number.isInteger(sinceSeq) || sinceSeq < 0) {
        this.sendErrorAndClose(ws, 1008, "invalid_params", "Valid matchId and non-negative integer since required");
        return;
      }
      void this.onConnection(ws, matchId, sinceSeq);
    });
  };

  private sendErrorAndClose(ws: WebSocket, code: number, errCode: string, message: string): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "error", code: errCode, message }));
    }
    ws.close(code, errCode);
  }

  private safeSend(state: ClientState, payload: string): boolean {
    if (state.phase === "CLOSED" || state.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (state.ws.bufferedAmount > this.maxBufferedBytes) {
      this.removeClient(state);
      state.ws.close(1013, "slow_consumer");
      return false;
    }
    state.ws.send(payload);
    return true;
  }

  private async ensureRoom(matchId: string): Promise<RoomState> {
    let room = this.rooms.get(matchId);
    if (room) return room;

    room = { clients: new Set(), unsubscribe: null };
    this.rooms.set(matchId, room);

    const channel = matchEventsChannel(matchId);
    room.unsubscribe = await this.opts.eventBus.subscribe(channel, (_ch, rawPayload) => {
      this.onRoomEvent(matchId, rawPayload);
    });
    return room;
  }

  private onRoomEvent(matchId: string, rawPayload: string): void {
    const room = this.rooms.get(matchId);
    if (!room || room.clients.size === 0) return;

    // Parse minimal metadata ONLY if at least one client is currently BUFFERING.
    // When all clients are LIVE, forward the exact pre-serialized string with zero parse/stringify!
    let parsedMeta: { type: string; seq?: number } | null = null;
    for (const client of Array.from(room.clients)) {
      if (client.phase === "LIVE") {
        this.safeSend(client, rawPayload);
      } else if (client.phase === "BUFFERING") {
        if (!parsedMeta) {
          try {
            const obj = JSON.parse(rawPayload) as { type?: unknown; seq?: unknown };
            parsedMeta = {
              type: typeof obj.type === "string" ? obj.type : "unknown",
              seq: typeof obj.seq === "number" ? obj.seq : undefined,
            };
          } catch {
            parsedMeta = { type: "unknown" };
          }
        }
        if (client.buffer.length >= this.maxConnectBufferFrames) {
          this.removeClient(client);
          client.ws.close(1013, "replay_buffer_overflow");
          continue;
        }
        client.buffer.push({
          raw: rawPayload,
          type: parsedMeta.type,
          seq: parsedMeta.seq,
        });
      }
    }
  }

  private removeClient(state: ClientState): void {
    if (state.phase === "CLOSED") return;
    state.phase = "CLOSED";
    state.buffer.length = 0;

    const room = this.rooms.get(state.matchId);
    if (!room) return;
    room.clients.delete(state);
    if (room.clients.size === 0) {
      this.rooms.delete(state.matchId);
      if (room.unsubscribe) {
        void room.unsubscribe();
      }
    }
  }

  private async onConnection(ws: WebSocket, matchId: string, sinceSeq: number): Promise<void> {
    const state: ClientState = {
      ws,
      matchId,
      phase: "BUFFERING",
      buffer: [],
      isAlive: true,
    };

    ws.on("pong", () => {
      state.isAlive = true;
    });
    ws.on("close", () => {
      this.removeClient(state);
    });
    ws.on("error", () => {
      this.removeClient(state);
    });

    try {
      const match = await getMatchRow(this.opts.pool, matchId);
      if (!match) {
        this.sendErrorAndClose(ws, 1008, "match_not_found", `Unknown matchId: ${matchId}`);
        return;
      }

      // STEP 1: Subscribe & start BUFFERING live events BEFORE querying DB replay!
      const room = await this.ensureRoom(matchId);
      if (ws.readyState !== WebSocket.OPEN) {
        this.removeClient(state);
        return;
      }
      room.clients.add(state);

      // STEP 2: Send backlog from Postgres in ordered cursor batches (ball + commentary)
      let cursor = sinceSeq;
      const replayedCommentarySeqs = new Set<number>();

      while (state.phase === "BUFFERING" && ws.readyState === WebSocket.OPEN) {
        const batch = await getBallsSince(
          this.opts.pool,
          matchId,
          cursor,
          this.replayBatchSize,
        );
        if (batch.length === 0) break;

        for (const row of batch) {
          const apiBall = rowToApiBall(row);
          if (!this.safeSend(state, JSON.stringify(apiBall))) return;
          cursor = row.seq;

          if (row.commentary_text) {
            replayedCommentarySeqs.add(row.seq);
            const commentaryMsg = JSON.stringify({
              type: "commentary",
              matchId,
              seq: row.seq,
              text: row.commentary_text,
              source: row.commentary_source ?? "template",
              ts: apiBall.ts,
            });
            if (!this.safeSend(state, commentaryMsg)) return;
          }
        }

        if (batch.length < this.replayBatchSize) break;
      }

      if (state.phase !== "BUFFERING" || ws.readyState !== WebSocket.OPEN) {
        return;
      }

      // STEP 3: Drain buffered live messages strictly deduplicating by seq
      const pending = state.buffer.splice(0, state.buffer.length);
      for (const frame of pending) {
        if (frame.type === "ball" && typeof frame.seq === "number") {
          if (frame.seq <= cursor) continue;
          cursor = frame.seq;
        } else if (frame.type === "commentary" && typeof frame.seq === "number") {
          if (replayedCommentarySeqs.has(frame.seq)) continue;
          replayedCommentarySeqs.add(frame.seq);
        }
        if (!this.safeSend(state, frame.raw)) return;
      }

      // STEP 4: Go LIVE (zero DB queries per client from here on!)
      state.phase = "LIVE";
    } catch {
      this.removeClient(state);
      if (ws.readyState === WebSocket.OPEN) {
        this.sendErrorAndClose(ws, 1011, "replay_error", "Failed to replay match feed");
      }
    }
  }

  private runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const client of Array.from(room.clients)) {
        if (client.ws.readyState !== WebSocket.OPEN) {
          this.removeClient(client);
          continue;
        }
        if (!client.isAlive) {
          this.removeClient(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }

  async close(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.attachedServer) {
      this.attachedServer.off("upgrade", this.handleUpgrade);
      this.attachedServer = null;
    }
    for (const room of Array.from(this.rooms.values())) {
      for (const client of Array.from(room.clients)) {
        client.phase = "CLOSED";
        client.ws.close(1001, "server_shutdown");
      }
      if (room.unsubscribe) {
        await room.unsubscribe();
      }
    }
    this.rooms.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
