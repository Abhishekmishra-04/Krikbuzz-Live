import type { EventBus, EventHandler } from "./types.js";

/**
 * Single-instance in-memory pub/sub EventBus.
 * Delivers asynchronously via queueMicrotask to mimic real network pub/sub boundaries
 * and avoid re-entrant stack growth.
 */
export class InMemoryEventBus implements EventBus {
  readonly driver = "memory" as const;
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private closed = false;

  async publish(channel: string, payload: string): Promise<void> {
    if (this.closed) return;
    const set = this.listeners.get(channel);
    if (!set || set.size === 0) return;
    const snapshot = Array.from(set);
    queueMicrotask(() => {
      for (const handler of snapshot) {
        try {
          handler(channel, payload);
        } catch {
          // isolate subscriber failures
        }
      }
    });
  }

  async subscribe(channel: string, handler: EventHandler): Promise<() => Promise<void>> {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(handler);
    return async () => {
      const current = this.listeners.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.listeners.delete(channel);
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
  }
}
