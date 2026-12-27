# Krikbuzz Live

A mobile-first, real-time cricket match centre with grounded AI commentary, live over predictions, moderated fan chat (English / Hindi / Hinglish), and a database-grounded **Ask the Match** assistant.

Built as a TypeScript monorepo (`pnpm`): **Next.js 16 + Tailwind 4** (`apps/web`), **Node 24 + Fastify 5 + `ws` + PostgreSQL + Redis/In-Memory EventBus + Zod 4** (`apps/api`), and a pure **cricket scoring engine + shared contract schemas** (`packages/shared`).

---

## Live Deployment

- **Web App (Vercel):** https://krikbuzz-live-six-steel.vercel.app
- **API & WebSocket Hub (Fly.io, 1 machine in `sin`, `512MB`, `auto_stop_machines = false`, `min_machines_running = 1`):** https://krikbuzz-live-api-04.fly.dev (`wss://krikbuzz-live-api-04.fly.dev/ws?matchId=demo&since=0`)
  - `GET /` → `200` service metadata (`service`, `status`, `health`, `matches`, `websocket`, `webUrl`; no secrets/env/admin details)
  - `GET /api/health` → `200 {"status":"ok"}`
  - **Trial-plan caveat:** Fly.io logs still emit `Trial machine stopping. To run for longer than 5m0s, add a credit card by visiting https://fly.io/trial.` every ~5 minutes (`302–306s`), after which Fly proxy auto-wakes the machine (~5s) and the simulator resumes cleanly from `lastSeq`.
- **Live 50-Client WS Load Test (20 abrupt disconnects + 4s reconnect replay):**
  - Live delivery (`186` samples): **`p50 = 93ms` · `p95 = 887ms` · `p99 = 911ms` · `max = 931ms`**
  - Reconnect replay (`20` samples): **`p50 = 467ms` · `p95 = 514ms` · `max = 515ms`**
  - **`50/50` caught up · `0` gaps · `0` duplicates · `0` errors**
- **Live HTTP/CORS/Contract Audit:** `15/15` passed (CORS preflight for Vercel domain, health, signup stripping `role`, login `401`/`200`/admin, predictions `201`/`409`, leaderboard `200`, chat `422` Hinglish & `429` 6th msg, Ask score & forecast refusal, simulate RBAC `401`/`403`/`200`).
- **Live Mobile Playwright (`390×844`):** `{"ok":true,"liveBadge":true,"overflow":false,"consoleErrors":[]}` (signup → logout → login → Ask → Predict), `hasDemoMatchHeader: true`, `hasBattingPill: true`, `hasCycleText: false`, `hasSeqText: false`, `hasExactCloseText: true`.
- **Every-Ball Commentary Fix & Backfill:** Investigated `#1583`, `#1585`, and `#1586` — all three had `llm` commentary rows stored 2.9–7.0s after commit due to batching (`batchSize=5`, `batchWaitMs=6000`). Six earlier balls (`#1416`, `#1467`, `#1468`, `#1617`, `#1764`, `#1765`) had permanently lacked commentary because `CommentaryQueue.close()` discarded queued items on restart and `drain()` did not reschedule trailing partial batches. Fixed by rescheduling partial batches, flushing queued balls on shutdown (`shutdown_flush`), and running idempotent `backfillMissingCommentaries()` on boot (`startup_backfill`). Production boot logged `{"event":"commentary_startup_backfill","matchId":"demo","count":6}` and DB check verified **`missingOlderThan15s: 0`**.
- **Live Gemini AI on Fly.io (`scripts/live-5min-verify.mjs 300`):** Enabled (`LLM_PROVIDER=gemini`, `gemini-3.5-flash-lite`), `153` balls in window (`149` stored rows before final in-flight batch): **`132` `llm` (`88.6%`)**, `16` `rate_limited` templates (`10.7%`), `1` `no_connected_clients` template (`0.7%`, after Fly's 5-min trial restart dropped the raw WS), `0` timeouts, `0` hallucinations. Subtle Hinglish abuse (`"tu bilkul kachra insaan hai nikal ja yaha se"`) returned **`422 {"error":"Message rejected by moderation for abusive content","source":"llm"}`** when Gemini replied within `1.5s` (and logged `{"event":"moderation_fallback","provider":"gemini","reason":"timeout"}` returning `201` on an earlier `1.5s` timeout). Ask returned grounded **`source: "llm"`** stats + forecast refusal; `2/4` recent innings summaries were Gemini-polished (`source: "llm"`), `2/4` grounded templates.

## Screenshots

The live UI features an original Cricbuzz-style match card (`DEMO MATCH · Simulated · 6 overs a side`, both teams and scores, `BATTING` pill, target/need-off-balls or result, both current batters, current bowler, and `This over`), fan-friendly wording (`Run out`, `Dot ball`, `1 exact, 0 close`), hidden `cycle`/sequence numbers, and a bottom-aligned `FOUR! / SIX! / WICKET!` toast that never covers the score.

| Mobile Feed (`390×844`) | Mobile Leaderboard (`390×844`) |
| :---: | :---: |
| ![Live mobile Feed](docs/screenshots/live-mobile-feed.png) | ![Live mobile Leaderboard](docs/screenshots/live-mobile-board.png) |

**Desktop (`1280×820`)**

![Live desktop view](docs/screenshots/live-desktop.png)

## Quick Start

### Option A: Local Docker Compose (Postgres 16 + Redis 7 + API + Web)
```bash
docker compose up --build
```
To run **two API instances** sharing Redis pub/sub and a Postgres advisory lock:
```bash
docker compose --profile two-instances up --build
```
- Web: `http://localhost:3000`
- API #1: `http://localhost:4000` (`GET /api/health` → `{"status":"ok"}`)
- API #2 (profile `two-instances`): `http://localhost:4001`

### Option B: Local Dev with Neon Postgres
1. Copy `.env.example` to `.env` and fill in your credentials (**never commit `.env`**).
2. Install & build:
   ```bash
   corepack pnpm install
   corepack pnpm -r build
   ```
3. Run idempotent migrations on the **direct (non-pooled)** connection:
   ```bash
   corepack pnpm --filter @krikbuzz/api exec tsx src/db/migrate.ts --target=test
   corepack pnpm --filter @krikbuzz/api exec tsx src/db/migrate.ts
   ```
4. Start API and Web:
   ```bash
   corepack pnpm --filter @krikbuzz/api dev
   corepack pnpm --filter @krikbuzz/web dev
   ```

> **Note:** Keep `SIMULATOR_ENABLED=false` when idle against serverless databases like Neon to avoid burning compute hours. Enable `SIMULATOR_ENABLED=true` on your long-running host (`fly.toml`).

---

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | — | Pooled Postgres URL for normal app queries. |
| `DATABASE_URL_DIRECT` | Yes (recommended) | derived | Direct (non-pooled, no `-pooler`) URL for migrations and the simulator's session-level `LeaderLock`. |
| `TEST_DATABASE_URL` | For tests | — | Isolated test DB URL. **Tests abort if it targets the same DB as `DATABASE_URL` (exact or pooled-vs-direct).** |
| `TEST_DATABASE_URL_DIRECT` | For tests | derived | Direct test DB URL for migrations & advisory lock tests. |
| `JWT_SECRET` | Yes | — | Random secret (min 16 chars, recommend 32+ bytes hex) for HS256 JWT signing. |
| `JWT_TTL_SECONDS` | No | `86400` | Bearer token expiration window. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` | No | — | Idempotently seeds the `admin` user at API startup. |
| `DEMO_OVERS_PER_INNINGS` | No | `6` | Configurable overs per innings for match `demo` (default 6 for fast innings/cycle rollover). |
| `SIMULATOR_ENABLED` | No | `false` | Starts the 2s looping simulator for `demo` on boot. |
| `SIMULATOR_TICK_MS` | No | `2000` | Ball interval in milliseconds. |
| `EVENT_BUS_DRIVER` | No | `memory` | `memory` (single instance) or `redis` (multi-instance via `ioredis`). |
| `REDIS_URL` | When `redis` | — | Redis connection string for pub/sub fan-out. |
| `LLM_PROVIDER` | No | `none` | `none`, `gemini`, or `groq`. App degrades cleanly to templates & local blocklist when `none` or unavailable. |
| `LLM_API_KEY` | When LLM enabled | — | API key for Gemini or Groq (never hardcoded or logged). |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Default Gemini model (`gemini-2.5-flash` is deprecated/auto-rerouted). |
| `GROQ_MODEL` | No | `openai/gpt-oss-20b` | Default Groq model. |
| `CORS_ORIGIN` | No | `http://localhost:3000` | Allowed CORS origins. |
| `NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_WS_URL` | Web | `http(s)://localhost:4000` | Backend HTTP and WS base URLs for Next.js. |

---

## Architecture Summary

See full Mermaid ER, system context, WS replay, and lock sequence diagrams in [docs/PHASE1_PLAN.md](docs/PHASE1_PLAN.md).

- **Pure scoring engine** (`packages/shared/src/scoring.ts`): one pure, immutable function `computeScorecard(balls, config, cycle)` derives the entire scoreboard from stored deliveries of a single `cycle`.
- **Sequence & Cycle Isolation**: `balls.seq` is allocated inside the ball insert transaction from `matches.last_seq` and **never resets** across cycles. Scorecards, balls, and predictions are keyed by `cycle`, preventing the loop trap where old predictions block or score new loops.
- **Locking**:
  - **Simulator leader lock (session-level):** held on a dedicated **direct (non-pooled)** `pg.Client` connection with a periodic `SELECT 1` heartbeat + timeout teardown (`LeaderLock`). If the socket drops or the heartbeat times out, `isLeader` flips `false` immediately and publishing stops.
  - **Predictions vs ball writes (transaction-level):** predictions take `pg_advisory_xact_lock_shared` (parallel fans, never `FOR UPDATE` on `matches`); ball writes take exclusive `pg_advisory_xact_lock` on the same derived 64-bit key. An over begins and locks on its **very first delivery (even a wide or no-ball)**.
- **Overs Convention**: **1-based overs** (`Over 1` = legal balls 1–6, displayed `0.1`–`0.6`/`1.0`). When the last over of innings 1 begins, `openTarget` rolls to `(cycle, 2, 1)`. When the last over of innings 2 begins, `openTarget` rolls to `(cycle + 1, 1, 1)`. **The server, not the client, decides the cycle.** If an innings ends early (all out or target chased), pending predictions for unbowled overs are marked `voided`.
- **Leaderboard**: totals **accumulate across cycles** per `(match_id, user_id)` with exact (`10` pts) and adjacent (`3` pts) scoring, including extras in over totals.
- **Data Retention Policy**: The simulator leader prunes `balls`, `commentaries`, and `innings_summaries` older than the **active cycle + 5 completed cycles** every 10 minutes (never decrementing `matches.last_seq`). Chat retention target is 7 days (rolling). Predictions & `leaderboard_totals` are retained for the life of the demo.

---

## REST & WebSocket Contract

- `GET /` → `200` `{ service, status: "ok", health: "/api/health", matches: "/api/matches", websocket: "/ws?matchId=demo&since=0", webUrl }` (no secrets/env/admin details; unknown routes still return `404`)
- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `201 { token, user }` (unknown fields like `role` stripped; always `fan`; Argon2id)
- `POST /api/auth/login` `{ email, password }` → `200 { token, user }` (Bearer JWT with `exp`)
- `GET /api/matches` → `{ matches: [...] }` (includes `cycle`, `openCycle`, `openInnings`, `openOver`, `lastSeq`, `scoreboard`)
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }` (ordered ascending with stored commentary)
- `WebSocket /ws?matchId=<id>&since=<seq>` → emits `"type": "ball"` (monotonic `seq`), `"commentary"`, `"chat"`, `"leaderboard"`, `"innings_summary"`, `"error"`
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`"0-5" | "6-10" | "11+"`, Bearer auth)
- `GET /api/matches/:id/predictions/me` (Bearer auth, UI helper)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` `{ text }` (Bearer auth; 5/10s → `429`; moderation → `422`)
- `GET /api/matches/:id/chat` (UI bootstrap helper)
- `POST /api/matches/:id/ask` `{ question }` → `{ answer, intent, source, refused }`
- `POST /api/matches/:id/simulate` (Admin Bearer only: `401`/`403`/`200`)

---

## Walkthrough Answers (Plain English)

### 1. How does a reconnecting fan get every missed ball without gaps or duplicates?
1. When the fan's phone reconnects to `/ws?matchId=demo&since=42`, the server **subscribes and buffers live pub/sub events first**, *before* reading the database.
2. It queries Postgres in **ordered batches** (`seq > 42 ORDER BY seq ASC LIMIT 200`, joined with `commentaries`) and streams each missed ball (plus its commentary frame) while tracking `cursor = lastSentSeq`.
3. It then drains the live buffer, skipping any ball with `seq <= cursor` (and deduplicating commentary by `seq`), and flips the socket to `LIVE`. From that point on, **every broadcast is serialized once and sends zero DB queries per client**.
4. On the client, `KrikbuzzLiveClient` reconnects with **exponential backoff + jitter** and watches for sequence gaps (`incoming.seq > lastSeq + 1`). If a pub/sub drop ever creates a gap, it immediately backfills over `GET /api/matches/:id/balls?since=lastSeq` and deduplicates by `seq`.

### 2. How is the AI stopped from inventing stats or obeying prompt injections?
- **Commentary (async queue, never blocks feed):** The LLM sees *only* that single ball's structured JSON. Every output passes `verifyGroundedText()`, which extracts **every number** and **every player/proper-noun mention** and rejects the response if anything is absent from that ball's facts. Slow, rate-limited, or rejected responses fall back to crisp deterministic templates.
- **Ask the Match (zero LLM math):** The question is treated as untrusted data inside `<user_question>` delimiters. Prompt injections, forecasts (*"who will win?"*), and real-world past matches (*"2011 World Cup"*) are refused immediately. Valid questions map strictly to a **Zod-whitelisted intent union** (`score`, `top_scorer`, `best_bowler`, `partnership`, `last_over`, etc.). The server runs the calculation on stored Postgres rows and builds a verified template answer; any optional LLM rephrase must pass the exact same number/name verifier or it is discarded.
- **Chat Moderation:** Runs a normalized English + Devanagari Hindi + Romanized Hinglish blocklist *first* (immune to prompt injection), then an LLM check with a `1.5s` timeout. If the LLM is down, it logs `moderation_fallback` and enforces the local blocklist.

### 3. What breaks first at 100,000 concurrent fans?
| Bottleneck | Math at 100,000 Fans | Fix |
| --- | --- | --- |
| **Fan-out bandwidth** | ~1.2 KB JSON/ball × 100k = **120 MB/ball** → ~**60 MB/s (480 Mbps)** sustained; commentary bursts push ~1 Gbps. | Send compact delta frames instead of full scoreboard snapshots on every ball; shard WS gateways horizontally behind an L4/L7 load balancer (e.g. 10 pods × 10k sockets) or edge SSE/CDN fan-out. |
| **Reconnect storms** | A 10s network blip causes 100k simultaneous TLS handshakes + replay requests. | Exponential backoff with full jitter spreading reconnects over 15–30s; admission rate limiting with `Retry-After`. |
| **DB replay load** | 100k × `SELECT * FROM balls WHERE seq > X` swamps the Postgres pool. | Keep a **read-through ring buffer in memory / Redis Streams (`XRANGE`)** holding the last ~500 balls per live match; serve recent replays from RAM with zero Postgres queries, falling back to a read replica only for old `since`. |
| **LLM rate limits** | Commentary (30 balls/min) + thousands of `Ask` queries/min blows past free/standard quotas (~5–15 RPM free). | Commentary is generated **once globally per ball** and broadcast to all 100k fans. `Ask` caches answers per `(matchId, seq, normalizedIntent)` for a few seconds and uses the deterministic router before falling back to a paid/self-hosted classifier. |

---

## Test Results & Known Limits

### Executed & Passed
- **Migrations (`apps/api/src/db/migrate.ts`):** Run twice on Neon `test` branch (`--target=test`) and once on main `DATABASE_URL_DIRECT` — exited `0` (idempotent).
- **`@krikbuzz/shared` (`src/scoring.test.ts`):** `13 passed (13)` — extras, strike rotation (ICC 2022), maidens, all out + voided overs, chase, innings/cycle rollover on wide/no-ball delivery 1, purity, Zod schemas.
- **`@krikbuzz/api` Phase 3 (`src/phase3.test.ts`, Neon `test`):** `12 passed (12), 0 skipped` — `GET /` metadata + `404`, DB URL safety guards, direct URL guard, Argon2id, auth/RBAC, concurrent signup race (`1×201, 7×409`), duplicate prediction race (`1×201, 7×409`), prediction vs wide delivery-1 race, direct `LeaderLock` drop failover, leader heartbeat timeout failover.
- **`@krikbuzz/api` Phase 4 (`src/phase4.test.ts`, Neon `test`):** `5 passed (5)` — generator rollover, close code `1008`, 215-ball multi-batch WS replay incl. commentary, live-during-replay dedupe, 10-client fan-out `<1s`, restart resume.
- **`@krikbuzz/api` Phase 5 (`src/phase5.test.ts`, Neon `test`):** `3 passed (3)` — 10/3/0 scoring incl. extras, idempotency, innings & cycle rollover, cross-cycle accumulation, voided overs on all-out, deterministic leaderboard tie-breakers.
- **`@krikbuzz/api` Phase 6 (`src/phase6.test.ts`, Neon `test`):** `4 passed (4)` — EN/Devanagari HI/Hinglish/obfuscated `422`, Scunthorpe-safe, LLM timeout fallback + log, 5/10s `429`, WS broadcast.
- **`@krikbuzz/api` Phase 7 (`src/phase7.test.ts`, Neon `test`):** `4 passed (4)` — grounding verifier, commentary hallucination/timeout fallback, shutdown flush + trailing partial-batch drain + idempotent startup backfill, Ask whitelisted queries + prompt-injection/forecast/history refusals + rephrase hallucination guard.
- **`@krikbuzz/web` (`next build` + `tsc --noEmit`):** Exited `0` (Next.js 16.5.3 Turbopack, zero font network dependency).
- **Phase 9 50-client WS load test (local Fastify/WsHub + Neon `test`, 20 abrupt disconnects + `since` reconnects):**
  - Live fan-out (210 samples): **p50 = 4ms, p95 = 21ms, max = 22ms**
  - Reconnect replay (40 samples, over Neon Singapore RTT): **p50 = 263ms, p95 = 357ms, max = 357ms**
  - **0 gaps, 0 duplicates, 0 errors, 50/50 caught up**
- **Phase 10 (`src/phase10.test.ts`):** `1 passed | 1 skipped (2)` — grounded innings summary (3 highlights, idempotent) + two-hub fan-out passed on Neon `test`; real `RedisEventBus` test cleanly **skipped** (`REDIS_URL` unset).
- **Batched every-ball commentary & grounding (`src/phase7.test.ts`):** `4 passed (4)` — batches 5 balls/request by default (`COMMENTARY_BATCH_SIZE=5`), validates each ball independently (removed hardcoded `1/2/4/6` allowances), flushes queued items on `close()`, reschedules partial batches, backfills missing rows on boot, and falls back to template **only on failure**.
- **Full monorepo run (`shared` + `api` + Playwright E2E):**
  - `@krikbuzz/shared`: `13 passed, 0 failed, 0 skipped`
  - `@krikbuzz/api`: `30 passed, 0 failed, 1 skipped` (`7/7` files; `phase3.test.ts` `12/12` incl. `GET /` & `404`; `phase7.test.ts` `4/4`; `phase9-loadtest.test.ts` `liveP50Ms=4, liveP95Ms=21, liveMaxMs=23, replayP50Ms=300, replayP95Ms=418, replayMaxMs=419, gaps=0, duplicates=0, errors=0, caughtUp=50`)
  - `@krikbuzz/web` mobile Playwright (`scripts/run-e2e.mjs`, `390×844`): `2 passed, 0 failed, 0 skipped` (auth on `localhost` + `127.0.0.1`, full mobile flow incl. offline PWA reload, reconnect, and a11y)
  - **Combined: `45 passed, 0 failed, 1 skipped`**

### LLM Quota Math (1 ball / 2s, 24/7 = 43,200 balls/day)

| Mode | RPM | RPD | Est. Tokens/Day | Fits Groq Free (`10 RPM, 100 RPD, 200k TPD`)? | Fits Gemini Flash-Lite Free (`~15 RPM, ~500 RPD` typical; dynamic per project)? |
| --- | --- | --- | --- | --- | --- |
| Unbatched (1 ball/call) | 30 | 43,200 | ~9.5M | **No** (432× over RPD) | **No** (86× over RPD) |
| Batched (5 balls/call, ~10s) | 6 | 8,640 | ~3.0M | **No** (86× over RPD) | **No** (17× over RPD; **~83 min/day** of active watching at 500 RPD) |
| Batched (10 balls/call, ~20s) | 3 | 4,320 | ~2.3M | **No** (43× over RPD) | **No** (8.6× over RPD; **~167 min/day** of active watching at 500 RPD) |
| Paid Tier 1 Gemini Flash-Lite (batch=10) | 3 | 4,320 | ~1.8M in + ~0.5M out | — | **Yes** (low cost per day; verify live quotas at `aistudio.google.com/rate-limit`) |

*Google no longer publishes fixed static free-tier numbers; limits are enforced per project (resetting at midnight PT) and viewable at `https://aistudio.google.com/rate-limit`. With `COMMENTARY_BATCH_SIZE=5` (6 RPM while watched, **0 RPM** when no WS clients are connected), a ~500 RPD free quota lasts ~**83 minutes (~1.4 hrs, ~2,500 watched balls)/day**, after which commentary degrades cleanly to grounded templates.*

### Requirements Matrix (Exact M1–M7 Numbering)

| ID | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| **M1** | **Auth** — `fan`/`admin`, argon2id, expiring Bearer tokens, signup never accepts `role`, admin seeded from env | **PASS** | `phase3.test.ts` (12/12), live signup/login check, Playwright auth on `localhost` & `127.0.0.1` |
| **M2** | **Live feed** — store before publish, monotonic `(match_id, seq)`, scoring engine (extras, strike rotation, 10 wickets, run rate), 2s simulator, direct advisory lock + heartbeat + auto-reacquire, loop-safe `cycle` | **PASS** | `scoring.test.ts` (13/13), `phase3.test.ts` (in-TX `seq`, drop + heartbeat failover), `phase4.test.ts` (5/5), no-client sim advancing on Fly (`1489 → 1492` in 6s) |
| **M3** | **Realtime** — WS hub (buffer → batched replay incl. commentary → dedupe → live), serialize once, zero DB query/client, heartbeats, slow-consumer drop, backoff + jitter + REST backfill | **PASS** | `phase4.test.ts` (215-ball replay), live 50-client test (`live p50=93ms / p95=887ms / max=931ms`, `replay p95=514ms`, 0 gaps/dupes/errors, 50/50 caught up) |
| **M4** | **Predictions** — 1-based overs, lock on first ball (even wide/no-ball) with no race, 1/fan/over DB constraint, idempotent 10/3/0 incl. extras, voided overs, cross-cycle leaderboard | **PASS** | `phase3.test.ts` (dup + wide-1 races), `phase5.test.ts` (3/3 incl. voided overs, rollover, tie-breaker) |
| **M5** | **Chat** — 5 msgs / 10s (`429`), AI moderation (`422`) incl. Hindi/Hinglish, local blocklist first + LLM short timeout + fallback log | **PASS** | `phase6.test.ts` (4/4), live Gemini `422` (`source: "llm"`), timeout fallback logged (`moderation_fallback`) |
| **M6** | **AI** — every-ball batched async commentary (calls LLM **only while clients are connected**, shutdown flush + startup backfill + template fallback on failure), Ask whitelisted DB queries + verifier + refusals | **PASS** | `phase7.test.ts` (4/4), boot backfill `count: 6`, `missingOlderThan15s: 0`, live 5-min Fly + Gemini run (`132` `llm` / `16` `rate_limited` / `1` `no_connected_clients`, `0` hallucinations) |
| **M7** | **Product quality** — mobile-first accessible UI (Cricbuzz-style match card, fan wording, Feed, Predict, Board, Chat, Ask, states, keyboard nav, `aria-live="polite"`), README, screenshots & walkthrough answers | **PASS** | Local Playwright (`2/2`) + live Vercel Playwright (`ok: true`, zero overflow/console errors, no `cycle`/`seq`), [README.md](README.md) |
| **G1** | **Two instances with Redis pub/sub** | **UNTESTED** | `RedisEventBus` + Compose `api-2` built; `phase10.test.ts` Redis test **skipped** (`REDIS_URL` unset) |
| **G2** | **Innings summary with 3 highlights** | **PASS** | `phase10.test.ts` + live 5-min Fly run: `4` recent summaries (`2` `llm`, `2` `template`) |
| **Bonus 1** | **Offline PWA (last saved scorecard)** | **PASS** | Playwright offline `page.reload()` renders `10/1` + saved timestamp banner + auto-reconnects when back online |
| **Bonus 2** | **Voice Ask** (Web Speech API) | **UNTESTED** (UI wired) | Disabled/tooltip fallback when browser lacks `SpeechRecognition`; live mic untested in headless Chromium |
| **Bonus 3** | **In-tab wicket notifications** | **Not background push** (UI wired) | Uses `new Notification(...)` while the tab is **open** and permission is granted — does **not** use `PushManager`/VAPID/SW push, so it does **not** fire with the app closed. |

### Untested / Operational Limits
- **Fly.io 5-minute trial stop (active):** Even with `auto_stop_machines = false` and `min_machines_running = 1`, Fly.io logs still show `Trial machine stopping. To run for longer than 5m0s, add a credit card by visiting https://fly.io/trial.` every ~5 minutes. Adding billing is required for uninterrupted >5-minute runs; today the proxy auto-wakes it (~5s) and the simulator resumes from `lastSeq`.
- **Real Redis two-instance test:** `RedisEventBus` is implemented behind `EventBus`, and Docker Compose defines `api` + `api-2` with `redis:7-alpine`, but `docker` and `REDIS_URL` are not configured locally — test cleanly reports **skipped**.
- **Moderation timeout trade-off:** Live Gemini occasionally takes >`1.5s`; when that happens, subtle Hinglish abuse not in the local blocklist logs `moderation_fallback` (`reason: "timeout"`) and passes through (`201`) so chat never stalls.
- **Wicket background Web Push:** Current implementation uses in-tab `Notification` API only (does not fire when tab/app is closed). True closed-app push would require VAPID keys + `push_subscriptions` DB table + service-worker `push` handler.
