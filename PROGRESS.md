# Krikbuzz Live — Execution Progress

Last updated: `2026-12-27`

## Phase Status

| Phase | Title | Status | Commit | Notes |
| --- | --- | --- | --- | --- |
| 1 | Plan (architecture, data model, message schemas, assumptions) | Done | `43b5613` | `docs/PHASE1_PLAN.md` + `.gitignore` |
| 2 | Scoring engine & pure unit tests (`packages/shared`) | Done | `6d2cc0b` | `13 passed (13)`, typecheck + build passed |
| 3 | Auth, Neon schema/locks, EventBus interface, Fastify API, concurrency tests | **Done** | `2c1a86b` | Both Neon hosts TCP `True`; `migrate.ts --target=test` ×2 + main ×1 OK; **11 passed, 0 skipped** incl. heartbeat timeout failover. |
| 4 | Simulator & WebSocket hub | **Done** | committed | Generator unit + 4 Neon WS/simulator tests (**5 passed, 0 skipped**); 215-ball multi-batch replay incl. commentary, live-during-replay dedupe, 10-client fan-out <1s, restart resume, close `1008`. |
| 5 | Predictions & leaderboard | **Done** | committed | Added `GET /api/matches/:id/predictions/me`; **2/2 Neon tests passed** (10/3/0 incl. extras, idempotent scoring, innings+cycle rollover, cross-cycle accumulation, voided overs). |
| 6 | Chat, rate limit & AI moderation | **Done** | committed | **4/4 passed** (5/10s sliding-window `429`, EN/Devanagari HI/Hinglish/obfuscated `422`, Scunthorpe-safe, LLM timeout fallback + structured log, WS live broadcast). |
| 7 | AI commentary & Ask | **Done** | committed | **3/3 passed** (grounding verifier rejects wrong numbers/players/names, async non-blocking commentary queue with timeout fallback, Ask whitelisted intents + refusal of injection/forecasts/history + rephrase hallucination guard). |
| 8 | Mobile-first Web UI & accessibility | **Done** (build/typecheck verified; Playwright E2E untested) | committed | Next.js 16.5.3 + Tailwind 4.3.5 floodlit cricket UI; sticky scoreboard, Feed/Predict/Board/Chat/Ask, backoff+jitter+seq-gap WS client, `aria-live="polite"`, keyboard tabs, loading/empty/error/offline/reconnecting states, 4/6/W moments, Voice Ask & wicket notifications hooks. |
| 9 | Deploy & 50-client live WS load test | **Local hub passed** (cloud live-link needs sign-in) | committed | `Dockerfile.api`, `Dockerfile.web`, `fly.toml`, `docker-compose.yml`, `scripts/loadtest.ts`. Local 50-client + 20-reconnect test on Neon `test`: **live p50=4ms / p95=21ms / max=22ms**, **replay p50=263ms / p95=357ms / max=357ms**, 0 gaps/dupes/errors, 50/50 caught up. |
| 10 | Redis two-instance, innings summary, PWA, final README | **Done** (Redis test skipped; `REDIS_URL` unset) | committed | `RedisEventBus` (`ioredis`), grounded 3-highlight `innings_summaries`, offline PWA (`sw.js` + `SwRegister`), final `README.md` with plain-English walkthrough answers. `phase10.test.ts`: **1 passed, 1 skipped**. |

## Immediate Blocker (Phase 3 Gate)

- Active adapter `Wi-Fi` is using DNS server `10.41.98.86`, which returns `Query refused` for both:
  - `ep-wandering-heart-br54v4km.c-6.ap-southeast-1.aws.neon.tech` (`test` branch)
  - `ep-rough-cake-brk7d3wk.c-6.ap-southeast-1.aws.neon.tech` (`production` branch)
- `nslookup ... 8.8.8.8` resolves cleanly, so Neon itself is healthy.
- Uncommitted files ready to test once DNS resolves:
  - `apps/api/src/db/locks.ts` (periodic leader heartbeat + timeout socket teardown)
  - `apps/api/src/db/migrate.ts` (`--target=test` flag)
  - `apps/api/src/phase3.test.ts` (added heartbeat timeout failover test; 11 total tests)

## Resume Checklist

1. Fix DNS (`Set-DnsClientServerAddress -InterfaceAlias "Wi-Fi" -ServerAddresses 1.1.1.1,8.8.8.8; Clear-DnsClientCache`) or switch networks until `Test-NetConnection ep-wandering-heart-br54v4km.c-6.ap-southeast-1.aws.neon.tech -Port 5432` returns `TcpTestSucceeded : True`.
2. Run `apps/api/src/db/migrate.ts --target=test` twice, then `migrate.ts` against `DATABASE_URL_DIRECT`.
3. Run `corepack pnpm --filter @krikbuzz/api test` — require **11 passed, 0 skipped**.
4. Commit Phase 3 completion, then continue straight through Phases 4 → 10.

## External Keys / Sign-ins Needed Later

- **Phase 6/7 (optional for live LLM calls):** `LLM_PROVIDER=gemini` (or `groq`) + `LLM_API_KEY` in `.env`. Without it, moderation/commentary/Ask run deterministic local fallbacks.
- **Phase 9 (deploy):** Sign-in/token for a long-running WebSocket-capable host (Fly.io / Railway / Render) and web host (Vercel / Fly.io).
- **Phase 10 (two-instance Redis):** `REDIS_URL` (e.g. Upstash Redis or local Docker Redis).
