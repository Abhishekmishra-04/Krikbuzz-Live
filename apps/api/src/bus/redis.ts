import { Redis } from "ioredis";
import type { EventBus, EventHandler } from "./types.js";

/**
 * Multi-instance Redis Pub/Sub EventBus backed by two dedicated ioredis connections
 * (publisher + subscriber, since Redis forbids publishing on a subscribed connection).
 *
 * Plugs cleanly behind the exact same `EventBus` interface as `InMemoryEventBus`.
 */
export class RedisEventBus implements EventBus {
  readonly driver = "redis" as const;
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private closed = false;

  constructor(redisUrl: string) {
    this.pub = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    this.sub = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });

    this.sub.on("message", (channel: string, message: string) => {
      const set = this.handlers.get(channel);
      if (!set || set.size === 0) return;
      for (const handler of Array.from(set)) {
        try {
          handler(channel, message);
        } catch {
          // isolate subscriber failures
        }
      }
    });
  }

  async publish(channel: string, payload: string): Promise<void> {
    if (this.closed) return;
    await this.pub.publish(channel, payload);
  }

  async subscribe(channel: string, handler: EventHandler): Promise<() => Promise<void>> {
    let set = this.handlers.get(channel);
    const isFirst = !set;
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);
    if (isFirst) {
      await this.sub.subscribe(channel);
    }
    return async () => {
      const current = this.handlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(channel);
        if (!this.closed) {
          await this.sub.unsubscribe(channel);
        }
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.handlers.clear();
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }
}
