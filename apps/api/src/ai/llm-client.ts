export interface LlmConfig {
  provider: "none" | "gemini" | "groq";
  apiKey?: string;
  geminiModel: string;
  groqModel: string;
  /** Optional override for token-bucket budget (requests per minute). */
  rpmLimit?: number;
}

export interface LlmGenerateParams {
  system: string;
  user: string;
  timeoutMs: number;
  maxTokens?: number;
  jsonMode?: boolean;
  /** Allow skipping token bucket for moderation/Ask if desired. Default: true. */
  useRateBudget?: boolean;
}

export interface LlmGenerateResult {
  ok: boolean;
  text?: string;
  reason?: "disabled" | "rate_limited" | "timeout" | "http_error" | "empty_response" | "error";
  status?: number;
  detail?: string;
}

export interface LlmClient {
  readonly enabled: boolean;
  readonly provider: string;
  generate(params: LlmGenerateParams): Promise<LlmGenerateResult>;
}

/**
 * Simple in-memory token bucket to protect free-tier LLM quotas (e.g. ~5-15 RPM).
 */
export class TokenBucket {
  private tokens: number;
  private lastRefillAt: number;
  private readonly refillPerMs: number;

  constructor(private readonly capacity: number, windowMs = 60_000) {
    this.tokens = capacity;
    this.lastRefillAt = Date.now();
    this.refillPerMs = capacity / windowMs;
  }

  tryConsume(count = 1): boolean {
    const now = Date.now();
    const elapsed = Math.max(0, now - this.lastRefillAt);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillAt = now;
    if (this.tokens >= count) {
      this.tokens -= count;
      return true;
    }
    return false;
  }
}

export function createLlmClient(cfg: LlmConfig): LlmClient {
  const hasKey = Boolean(cfg.apiKey && cfg.apiKey.trim());
  const enabled = cfg.provider !== "none" && hasKey;
  const bucket = new TokenBucket(
    cfg.rpmLimit ?? (cfg.provider === "groq" ? 8 : 12),
    60_000,
  );

  return {
    enabled,
    provider: cfg.provider,
    async generate(params: LlmGenerateParams): Promise<LlmGenerateResult> {
      if (!enabled || !cfg.apiKey) {
        return { ok: false, reason: "disabled" };
      }
      if (params.useRateBudget !== false && !bucket.tryConsume(1)) {
        return { ok: false, reason: "rate_limited" };
      }

      const attemptOnce = async (): Promise<LlmGenerateResult> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), params.timeoutMs);

        try {
          if (cfg.provider === "gemini") {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.geminiModel)}:generateContent`;
            const body: Record<string, unknown> = {
              systemInstruction: { parts: [{ text: params.system }] },
              contents: [{ role: "user", parts: [{ text: params.user }] }],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: params.maxTokens ?? 180,
                ...(params.jsonMode ? { responseMimeType: "application/json" } : {}),
              },
            };
            const res = await fetch(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": cfg.apiKey!,
              },
              body: JSON.stringify(body),
              signal: controller.signal,
            });
            if (!res.ok) {
              return {
                ok: false,
                reason: res.status === 429 ? "rate_limited" : "http_error",
                status: res.status,
              };
            }
            const json = (await res.json()) as {
              candidates?: { content?: { parts?: { text?: string }[] } }[];
            };
            const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
            if (!text) return { ok: false, reason: "empty_response" };
            return { ok: true, text };
          }

          // Groq (OpenAI-compatible chat completions)
          const body: Record<string, unknown> = {
            model: cfg.groqModel,
            messages: [
              { role: "system", content: params.system },
              { role: "user", content: params.user },
            ],
            temperature: 0.2,
            max_tokens: params.maxTokens ?? 180,
            ...(params.jsonMode ? { response_format: { type: "json_object" } } : {}),
          };
          const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cfg.apiKey!}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!res.ok) {
            return {
              ok: false,
              reason: res.status === 429 ? "rate_limited" : "http_error",
              status: res.status,
            };
          }
          const json = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
          };
          const text = json.choices?.[0]?.message?.content?.trim();
          if (!text) return { ok: false, reason: "empty_response" };
          return { ok: true, text };
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            return { ok: false, reason: "timeout" };
          }
          return {
            ok: false,
            reason: "error",
            detail: err instanceof Error ? err.message : String(err),
          };
        } finally {
          clearTimeout(timer);
        }
      };

      const first = await attemptOnce();
      // Retry once on transient upstream 503 overload (never on 429 or timeout)
      if (!first.ok && first.status === 503) {
        await new Promise((r) => setTimeout(r, 400));
        return attemptOnce();
      }
      return first;
    },
  };
}
