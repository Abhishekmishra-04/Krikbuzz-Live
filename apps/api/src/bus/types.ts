export type EventHandler = (channel: string, payload: string) => void;

/**
 * Abstraction over pub/sub transport.
 * Default implementation is in-memory for single-instance runs and tests.
 * Redis implementation plugs in cleanly behind the same interface for multi-instance fan-out.
 */
export interface EventBus {
  readonly driver: "memory" | "redis";
  publish(channel: string, payload: string): Promise<void>;
  subscribe(channel: string, handler: EventHandler): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function matchEventsChannel(matchId: string): string {
  return `match:${matchId}:events`;
}
