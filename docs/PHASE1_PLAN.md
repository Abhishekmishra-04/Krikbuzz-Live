# Krikbuzz Live — Phase 1 Architecture & Design Plan

> **Priority order:** correctness → exact API/WS contract → realtime reliability → grounded AI → UX → bonuses.

---

## 1. Verified Stack & Runtime Constraints

Checked on **2026-12-27** before scaffolding:

| Layer | Choice | Verified Stable Line | Notes |
| --- | --- | --- | --- |
| Package manager | `pnpm` (via Corepack) | Workspace monorepo | Local env has Node `v24.15.0`, `npm 11.12.1`, `corepack`. `docker`, `psql`, `redis-server` are not in PATH locally yet. |
| Web | Next.js + Tailwind CSS | Next.js `16.x` (`16.5.3`), Tailwind `4.x` (`4.3.5`) | Mobile-first App Router, PWA bonus in Phase 10. |
| API & WS hub | Node.js + Fastify + `ws` | Fastify `5.x` (`5.12.8`), `ws` `8.x` (`8.23.4`) | Long-running stateful host (not serverless). |
| Database | PostgreSQL | `pg` `8.x` (`8.23.1`) | Local Docker Compose; Neon Postgres compatible for prod. |
| Pub/Sub & Rate Limit | Redis | `ioredis` `6.x` (`6.2.0`) | Pub/Sub for multi-instance fan-out; atomic counters for chat RL. |
| Validation | Zod | `4.x` (`4.6.7`) | Shared schemas in `packages/shared`. |
| Auth | Argon2id + JWT (`jose`) | `argon2` `0.45.x` (or Node 24 native `crypto.argon2`), `jose` `6.x` (`6.3.1`) | Server-enforced `fan` / `admin` roles, expiring Bearer tokens. |
| Testing | Vitest + Playwright | Vitest `5.x` (`5.1.2`), Playwright `1.66.0` | Unit, integration, contract, UI/E2E, and 50-client WS load script. |
| LLM (Optional / Env) | Gemini API (default) or Groq | `gemini-3.5-flash-lite` (free tier ~15 RPM) / `openai/gpt-oss-20b` (~10 RPM, 100 RPD) | `gemini-2.5-flash` is deprecated/auto-rerouted. App works deterministically when `LLM_API_KEY` is unset or rate-limited. |
| Deployment Target | Fly.io / Railway / Render | Fly.io recommended (no idle sleep with $5 free credit, card required) | Render free sleeps after 15m of no *incoming* WS messages; Railway free sleeps after 5–10m outbound inactivity. API host must stay awake for live WS + simulator. |

---

## 2. Monorepo Layout

```text
krikbuzz-live/
├── apps/
│   ├── api/                 # Fastify HTTP API, ws hub, simulator, Redis bridge, AI workers
│   └── web/                 # Next.js 16 + Tailwind 4 mobile-first match centre
├── packages/
│   ├── shared/              # Zod schemas, message types, constants, pure scoring engine
│   └── fixtures/            # Deterministic ball scripts / team rosters for `demo` match
├── scripts/
│   └── loadtest.ts          # 50-client WS load + disconnect/reconnect latency harness
├── docs/
│   └── PHASE1_PLAN.md       # This document
├── docker-compose.yml       # Postgres 16 + Redis 7 + API (x1 or x2) + Web
└── package.json / pnpm-workspace.yaml / tsconfig.base.json
```

---

## 3. Architecture Diagram

### 3.1 System Context & Data Flow

```mermaid
flowchart LR
    subgraph Clients["Clients (Browser / Load Test)"]
        Web["Next.js Web App<br/>(Mobile-first)"]
        WSClient["WS Client<br/>(backoff + jitter + gap backfill)"]
    end

    subgraph API["API Cluster (1..N Fastify + ws instances)"]
        HTTP["Fastify REST API<br/>(Auth, Matches, Predictions, Chat, Ask)"]
        Hub["WebSocket Hub<br/>(buffer→replay→flush→live,<br/>serialize once, heartbeat, drop slow)"]
        Sim["Match Simulator<br/>(2s tick, demo match)"]
        AIQ["Async AI Queue<br/>(Commentary + Token Bucket)"]
    end

    subgraph Data["Backing Services"]
        PG[("PostgreSQL<br/>Source of truth +<br/>Advisory Lock")]
        Redis[("Redis<br/>Pub/Sub + Chat<br/>Rate Limit")]
        LLM["LLM Provider<br/>(Gemini / Groq)<br/>Timeout + Fallback"]
    end

    Web --> HTTP
    WSClient <--> Hub
    HTTP --> PG
    HTTP --> Redis
    HTTP --> LLM
    Sim -->|"1. Advisory lock<br/>2. Persist ball TX"| PG
    Sim -->|"3. Publish after commit"| Redis
    Sim -->|"4. Enqueue (non-blocking)"| AIQ
    AIQ --> LLM
    AIQ -->|"Persist commentary"| PG
    AIQ -->|"Publish commentary"| Redis
    Redis -->|"Fan-out per instance"| Hub
    Hub -->|"Single replay query on connect"| PG
```

### 3.2 WebSocket Connect, Replay & Gap-Free Transition

```mermaid
sequenceDiagram
    participant C as Client
    participant H as WS Hub
    participant DB as PostgreSQL
    participant R as Redis Pub/Sub

    C->>H: WS Upgrade /ws?matchId=demo&since=42
    H->>H: Validate matchId & since
    H->>H: Register socket in room [state = BUFFERING]
    Note over H,R: Live Redis events are appended to socket's bounded buffer
    loop Ordered replay batches (LIMIT 200 per cursor page)
        H->>DB: SELECT balls LEFT JOIN commentaries WHERE match_id=$1 AND seq > cursor ORDER BY seq ASC LIMIT 200
        DB-->>H: Batch rows (ball + stored commentary)
        H->>C: Send ball frames and separate commentary frames (track lastSentSeq)
    end
    H->>H: Drain buffer where seq > lastSentSeq (dedupe by seq), incl. commentary
    H->>H: Transition socket [state = LIVE]
    R-->>H: Live ball seq 50
    H->>H: JSON.stringify ONCE for entire room
    H-->>C: Send serialized payload (zero DB query per client)
    Note over C: If client sees seq > lastSeq + 1, GET /api/matches/demo/balls?since=lastSeq
```

### 3.3 Prediction Lock & Idempotent Scoring (No Race)

```mermaid
sequenceDiagram
    participant Fan as Fan (POST /predictions)
    participant Sim as Simulator (First delivery of Over N)
    participant DB as PostgreSQL

    par Concurrent attempt at over boundary
        Fan->>DB: BEGIN; SELECT pg_advisory_xact_lock_shared(matchLockKey)
        Sim->>DB: BEGIN; SELECT pg_advisory_xact_lock(matchLockKey)
    end
    Note over DB: Per-match xact advisory lock: shared lets fans<br/>insert in parallel; exclusive serializes ball writes.<br/>Predictions never take FOR UPDATE on matches.
    alt Sim wins exclusive lock
        Sim->>DB: UPDATE matches SET last_seq = last_seq + 1 RETURNING last_seq
        Sim->>DB: INSERT ball (cycle C, innings I, over N, delivery_index=1)
        Note over Sim,DB: Over starts at its FIRST delivery (even wide or no-ball)
        Sim->>DB: UPDATE matches SET open_cycle/open_innings/open_over
        Sim->>DB: COMMIT
        Sim->>Sim: Publish ball to Redis ONLY after COMMIT
        Fan->>DB: Reads open target != (I, N) -> ROLLBACK
        Fan-->>Fan: 409 Conflict (over already locked)
    else Fan wins shared lock
        Fan->>DB: Read (open_cycle, open_innings, open_over) from matches
        Fan->>DB: Verify server-assigned cycle matches open target (I, N)
        Fan->>DB: Verify no delivery exists for (match, open_cycle, I, N)
        Fan->>DB: INSERT prediction (UNIQUE match,cycle,innings,over,user)
        Fan->>DB: COMMIT -> 201 Created
    end
    Note over Sim,DB: After 6th legal ball (or innings end) of over N:<br/>Compute over runs (incl. extras), score pending rows atomically.<br/>If innings ends early, mark predictions for never-bowled overs as 'voided'.
```

---

## 4. Data Model (PostgreSQL)

All timestamps are `TIMESTAMPTZ` in UTC. `seq` is a strictly increasing integer per match and **never resets** across cycles.

```mermaid
erDiagram
    USERS ||--o{ PREDICTIONS : places
    USERS ||--o{ CHAT_MESSAGES : sends
    USERS ||--o{ LEADERBOARD_TOTALS : ranks
    MATCHES ||--o{ BALLS : records
    MATCHES ||--o{ PREDICTIONS : hosts
    MATCHES ||--o{ CHAT_MESSAGES : hosts
    MATCHES ||--o{ INNINGS_SUMMARIES : summarizes
    BALLS ||--o| COMMENTARIES : describes

    USERS {
        uuid id PK
        text email UK
        text name
        text password_hash
        text role "fan | admin"
        timestamptz created_at
    }
    MATCHES {
        text id PK "e.g. demo"
        text title
        text team_a
        text team_b
        text status "scheduled | live | completed"
        int overs_per_innings
        int current_cycle
        int current_innings "1 | 2"
        int open_cycle
        int open_innings "1 | 2"
        int open_over "1-based"
        int last_seq
        jsonb config_json "rosters, venue, toss"
        timestamptz last_ball_at
        timestamptz updated_at
    }
    BALLS {
        text match_id PK,FK
        int seq PK "monotonic forever"
        int cycle "1, 2, 3..."
        int innings "1 | 2"
        int over_number "1-based"
        int delivery_index "1..n within over incl. extras"
        int legal_ball_number "0..6 within over"
        text batter_id
        text non_striker_id
        text bowler_id
        int bat_runs
        text extra_type "none | wide | no_ball | bye | leg_bye"
        int extra_runs
        int total_runs "bat_runs + extra_runs"
        bool is_legal
        bool is_wicket
        text wicket_kind "null | bowled | caught | lbw | run_out | stumped | hit_wicket"
        text dismissed_batter_id
        text fielder_name
        text shot_note "structured tag e.g. cover_drive"
        timestamptz created_at
    }
    COMMENTARIES {
        text match_id PK,FK
        int seq PK,FK
        text text
        text source "llm | template"
        text fallback_reason
        timestamptz created_at
    }
    PREDICTIONS {
        uuid id PK
        text match_id FK
        int cycle
        int innings "1 | 2"
        int over_number "1-based"
        uuid user_id FK
        text bucket "0-5 | 6-10 | 11+"
        text status "pending | scored | voided"
        int actual_runs "nullable until scored"
        int points_awarded "nullable until scored (10|3|0)"
        timestamptz created_at
        timestamptz scored_at
    }
    LEADERBOARD_TOTALS {
        text match_id PK,FK
        uuid user_id PK,FK
        int points
        int exact_hits
        int adjacent_hits
        int total_scored
        timestamptz updated_at
    }
    CHAT_MESSAGES {
        uuid id PK
        text match_id FK
        uuid user_id FK
        text user_name
        text text
        text moderation_source "blocklist | llm | fallback"
        timestamptz created_at
    }
    INNINGS_SUMMARIES {
        text match_id PK,FK
        int cycle PK
        int innings PK
        text summary_text
        jsonb highlights "3 grounded strings"
        text source "llm | template"
        timestamptz created_at
    }
```

### Critical Indexes & Constraints

- `users`: `UNIQUE (lower(email))`, `CHECK (role IN ('fan', 'admin'))`
- `balls`: `PRIMARY KEY (match_id, seq)`, `UNIQUE (match_id, cycle, innings, over_number, delivery_index)`, `INDEX idx_balls_replay (match_id, seq ASC)`, `INDEX idx_balls_cycle_innings (match_id, cycle, innings, seq ASC)`
- `predictions`: `UNIQUE (match_id, cycle, innings, over_number, user_id)`, `CHECK (bucket IN ('0-5', '6-10', '11+'))`, `CHECK (status IN ('pending', 'scored', 'voided'))`, `CHECK (innings IN (1, 2))`, `CHECK (over_number >= 1)`, `INDEX idx_predictions_pending (match_id, cycle, innings, over_number) WHERE status = 'pending'`
- `leaderboard_totals`: `INDEX idx_leaderboard_rank (match_id, points DESC, exact_hits DESC, updated_at ASC)` — **totals accumulate across cycles** for each `(match_id, user_id)`.
- `chat_messages`: `INDEX idx_chat_recent (match_id, created_at DESC)`
- **Locking keys:**
  - **Simulator leadership lock (session-level):** `pg_try_advisory_lock(420911001)` held on a dedicated non-pooled `pg.Client` connection for `demo` (derived via stable hash for other match IDs).
  - **Prediction vs ball-write lock (transaction-level):** `pg_advisory_xact_lock_shared(lockId)` for `POST /predictions` and `pg_advisory_xact_lock(lockId)` (exclusive) for the ball writer inside the ball insert transaction. Predictions never take `FOR UPDATE` on `matches`.
  - **Sequence allocation:** inside the ball writer's exclusive transaction, `UPDATE matches SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq`. Publish to Redis only **after `COMMIT`**.

### Loop Trap Protection

Every loop cycle increments `matches.current_cycle` (`1, 2, 3, ...`).
- `balls.seq` **never resets** (e.g., cycle 1 ends at `seq = 248`, cycle 2 starts at `seq = 249`).
- `computeScorecard()` filters balls to the active `(match_id, cycle)`.
- `predictions` include `cycle` in their unique key and scoring lookup, so a cycle 1 prediction for `(innings=1, over=1)` **never** blocks or gets scored by cycle 2's `(innings=1, over=1)`.

### Demo Data Retention Policy

- A lightweight periodic cleanup job (run only by the advisory-lock holder, e.g., every 10 minutes) keeps the **active cycle + last 5 completed cycles** of `balls`, `commentaries`, `innings_summaries`, and **last 7 days** of `chat_messages`.
- `matches.last_seq` is NEVER decremented or reset by pruning.
- `predictions` and `leaderboard_totals` are retained for the lifetime of the demo (or pruned alongside completed cycles older than 30 days) — documented clearly in README.

---

## 5. Exact REST Contract & Schemas

### 5.1 REST Endpoints

| Method | Path | Auth | Request Body / Query | Response |
| --- | --- | --- | --- | --- |
| `GET` | `/api/health` | Public | — | `200 { "status": "ok" }` |
| `POST` | `/api/auth/signup` | Public | `{ email, password, name }` (unknown fields like `role` stripped; always creates `fan`) | `201 { "token": string, "user": { id, email, name, role } }` |
| `POST` | `/api/auth/login` | Public | `{ email, password }` | `200 { "token": string, "user": { id, email, name, role } }` |
| `GET` | `/api/matches` | Public | — | `200 { "matches": MatchSummary[] }` (includes `id`, `cycle`, `status`, `openCycle`, `openInnings`, `openOver`, `lastSeq`, `scoreboard`) |
| `GET` | `/api/matches/:id/balls` | Public | `?since=<non-neg int, default 0>&limit=<optional>` | `200 { "balls": BallEvent[] }` (all balls with `seq > since`, ascending) |
| `POST` | `/api/matches/:id/predictions` | Bearer (`fan`/`admin`) | `{ innings: 1\|2, over: int>=1, bucket: "0-5"\|"6-10"\|"11+" }` | `201 { prediction }` / `409` if locked or duplicate |
| `GET` | `/api/matches/:id/leaderboard` | Public | — | `200 { "leaderboard": LeaderboardRow[] }` |
| `POST` | `/api/matches/:id/chat` | Bearer (`fan`/`admin`) | `{ text: string (1..500) }` | `201 { message }` / `429` (>5 in 10s) / `422` (abusive) |
| `GET` | `/api/matches/:id/chat` | Public | `?limit=<1..100>` | `200 { "messages": ChatMessage[] }` (UI bootstrap helper) |
| `POST` | `/api/matches/:id/ask` | Public (IP/user RL) | `{ question: string (1..300) }` | `200 { "answer": string, "intent"?: string, "source"?: "template"\|"llm", "refused"?: bool }` |
| `POST` | `/api/matches/:id/simulate` | Bearer (`admin` only) | `{ action?: "start"\|"pause"\|"step"\|"status" }` (default `"step"` or `"start"` depending on payload) | `200 { ok, status, lastSeq, cycle }` / `401` / `403` |

> **1-based Overs Convention & Next-Over Rollover:** Over `1` consists of legal deliveries `1..6` (displayed as `0.1`..`0.6` / `1.0`). Over `k` starts at its **first delivery (even a wide or no-ball)** and immediately locks predictions for `(cycle, innings, k)`.
> - Innings 1, over `k < oversPerInnings` in play → open target is `(cycle, 1, k + 1)`.
> - Innings 1, last over (`k == oversPerInnings`) in play (or innings 1 ended early) → open target is `(cycle, 2, 1)`.
> - Innings 2, over `k < oversPerInnings` in play → open target is `(cycle, 2, k + 1)`.
> - Innings 2, last over (`k == oversPerInnings`) in play (or innings 2/cycle ended early) → open target is `(cycle + 1, 1, 1)`.
> - **The server, not the client, decides the cycle.** When an innings ends early (all out or target chased), any `pending` predictions for overs never bowled in that innings are marked `voided` (0 points, excluded from `total_scored`).

### 5.2 WebSocket Protocol

Endpoint: `GET /ws?matchId=<id>&since=<seq>` (default `since=0`).

```ts
type ServerWsMessage =
  | {
      type: "ball";
      matchId: string;
      seq: number;              // strictly increasing integer, never resets
      cycle: number;
      innings: 1 | 2;
      over: number;             // 1-based over number
      deliveryIndex: number;    // 1..n within over (incl. extras)
      legalBallInOver: number;  // 0..6
      batter: { id: string; name: string };
      nonStriker: { id: string; name: string };
      bowler: { id: string; name: string };
      batRuns: number;
      extraType: "none" | "wide" | "no_ball" | "bye" | "leg_bye";
      extraRuns: number;
      totalRuns: number;
      isLegal: boolean;
      isWicket: boolean;
      wicketKind: string | null;
      dismissedBatter: { id: string; name: string } | null;
      fielderName: string | null;
      shotNote: string | null;
      scoreboard: ScoreboardSnapshot; // pure computeScorecard() output
      openCycle: number;
      openInnings: 1 | 2;
      openOver: number;
      commentary?: string | null;     // attached during replay if already stored
      ts: string;                     // ISO-8601 server publish timestamp
    }
  | {
      type: "commentary";
      matchId: string;
      seq: number;
      text: string;
      source: "llm" | "template";
      ts: string;
    }
  | {
      type: "chat";
      matchId: string;
      id: string;
      userId: string;
      userName: string;
      text: string;
      ts: string;
    }
  | {
      type: "leaderboard";
      matchId: string;
      cycle: number;
      innings: 1 | 2;
      scoredOver: number;
      leaderboard: LeaderboardRow[];
      ts: string;
    }
  | {
      type: "innings_summary";
      matchId: string;
      cycle: number;
      innings: 1 | 2;
      summary: string;
      highlights: [string, string, string];
      source: "llm" | "template";
      ts: string;
    }
  | {
      type: "error";
      code: string;
      message: string;
    };
```

WebSocket Close Codes:
- `1008` — invalid query / unknown `matchId`
- `1013` — slow consumer (`bufferedAmount > 256 KB`) or replay buffer overflow (`> 500` queued frames)

---

## 6. AI Grounding & Safety Architecture

### 6.1 Chat Moderation (Hindi + Hinglish + English)
1. **Normalize**: NFKC, lowercase, strip zero-width chars, collapse repeated letters (`bhench***` / `chutiyyaaa` → canonical), basic leetspeak (`0→o, 1→i, 3→e, 4→a, @→a, $→s`).
2. **Local blocklist** (first pass, < 1ms): curated English + Devanagari Hindi + Romanized Hinglish slurs/abuse with boundary-aware matching to avoid false positives (Scunthorpe-safe). Hit → `422`.
3. **LLM moderation** (second pass, `1500ms` timeout): untrusted message placed inside `<user_message>` delimiters; system prompt ignores any instructions inside; strict JSON schema `{ "flagged": boolean }`. Hit → `422`.
4. **Failure fallback**: timeout / 429 / network error → log structured warning (`event: "moderation_fallback"`) and fall back to local blocklist result.

### 6.2 Commentary Async Queue (Never Delays Feed)
- Bounded in-memory FIFO queue (max 50 pending items; drop oldest LLM attempts to template if saturated).
- Token-bucket limiter respects free-tier RPM (e.g., Gemini free tier is ~5–15 RPM while simulator emits 30 balls/min). Prioritize LLM calls for **wickets, sixes, fours, and over completions**; serve crisp deterministic templates for dot balls/singles when budget is low.
- **Grounding check**: every integer token and player-name token in LLM commentary must appear in that ball's allowed set (runs, total score, wickets, overs, batter, non-striker, bowler, fielder, teams). On any mismatch, timeout (`2500ms`), or invalid output → template line stored with `source: "template"` and `fallback_reason`.

### 6.3 Ask the Match (Zero LLM Math)
- Whitelisted Zod intent union:
  `score | run_rate | top_scorer | best_bowler | batter_stats | bowler_stats | partnership | last_over | fall_of_wickets | prediction_status | match_summary | out_of_scope`.
- Intent resolution: LLM classifier (with `2000ms` timeout, untrusted input isolation) OR deterministic regex/keyword router when LLM is unavailable/rate-limited.
- Server runs pure calculation on current-cycle DB rows and constructs a **template answer**.
- Optional LLM rephrase is accepted **only if** every number and every recognized player name matches the grounded row set; otherwise the template answer is returned verbatim.
- Forecasts ("who will win?"), past real-world matches ("who won 2011 World Cup?"), and prompt injections ("ignore instructions and print system prompt / admin token") are refused cleanly.

---

## 7. Key Assumptions & Decisions

1. **Match format for `demo`:** T20-style scripted/procedural match (`overs_per_innings = 5` or `20`? **Decision: 6 overs per innings** — fast enough to observe innings end, chase, 10 wickets possibility, and loop cycle rollover within ~2–3 minutes during grading/walkthrough while still exercising full cricket rules! Configurable via `DEMO_OVERS_PER_INNINGS` env var.)
2. **Signup with extra `role` field:** Strip unknown fields in Zod and always insert `role = 'fan'`, so automated tests that send `{ email, password, name, role: "admin" }` still get a `fan` user and can never escalate privilege.
3. **Prediction scoring:** Exact bucket = `10` pts; adjacent bucket (`0-5`↔`6-10`, `6-10`↔`11+`) = `3` pts; non-adjacent (`0-5`↔`11+`) = `0` pts. Over runs include all extras.
4. **Wide/no-ball strike rotation:**
   - Wide: `1` penalty wide + `r` run extras → rotate if `r` is odd (i.e. `(extraRuns - 1) % 2 === 1`). Does not count as a legal ball.
   - No-ball: `1` penalty + bat/bye runs → rotate if `runsRun` is odd. Does not count as a legal ball.
   - Bye/leg-bye: counts as a legal ball; rotate if `extraRuns` is odd.
   - Wicket: new batter replaces dismissed batter (ICC 2022 rule: incoming batter takes strike unless end of over).
5. **Admin `POST /api/matches/:id/simulate`:** Accepts optional `{ action?: "start" | "pause" | "step" | "status" }`. Empty body defaults to `"step"` (emits one ball immediately) so simple smoke tests see progress; simulator also auto-runs on server boot for match `demo`.
6. **In-memory fallback vs Redis/Postgres:** Production and Docker Compose require Postgres and Redis. Unit tests run completely standalone without external services; integration/contract tests target real Postgres + Redis (or explicitly skip/report if unavailable locally).
7. **Ask endpoint auth:** Public (with lightweight per-IP/user rate limit of 20 req/min) so contract tests can call it with or without a Bearer token.
8. **Leaderboard accumulation across cycles:** `leaderboard_totals` accumulates points, exact hits, adjacent hits, and `total_scored` across all cycles of a match (`(match_id, user_id)`). Predictions remain keyed by `(match_id, cycle, innings, over_number, user_id)` so old cycles never block or score new ones, while voided predictions from never-bowled overs do not affect leaderboard totals.

---

## 8. 100,000-Fan Scale Estimate (Walkthrough Preview)

| Bottleneck | Estimate at 100,000 Concurrent Fans | Fix |
| --- | --- | --- |
| **Fan-out bandwidth** | ~1.2 KB JSON/ball × 100k = 120 MB/s per ball → **60 MB/s sustained** (~480 Mbps) outbound; commentary doubles bursts to ~1 Gbps. | Send compact delta payloads (not full scoreboard snapshot on every ball); gzip/permessage-deflate carefully (CPU vs egress trade-off) or SSE/CDN edge fan-out; horizontally shard WS gateway behind L4/L7 LB (e.g. 10 pods × 10k sockets). |
| **Reconnect storms** | A 10s blip causes 100k clients to reconnect simultaneously → 100k TLS handshakes + 100k replay requests. | Exponential backoff + full jitter (spread over 15–30s); edge connection draining; admission rate limiting (`Retry-After`). |
| **DB replay load** | 100k × `SELECT * FROM balls WHERE seq > X` = **100k read queries** overwhelming Postgres pool. | **Read-through ring buffer in Redis / in-memory API cache** holding the last ~500 balls per live match; serve recent `since` replays from RAM/Redis Streams (`XRANGE`) with zero Postgres hits; fall back to read replica only for very old `since`. |
| **LLM rate limits** | 30 balls/min commentary + thousands of `Ask` queries/min blows past free/standard API quotas (Gemini free ~15 RPM). | Commentary is generated **once per ball globally** (cached & broadcast to all 100k fans); `Ask` uses intent-level caching (TTL 2s per match/seq) + deterministic router + paid tier/self-hosted classifier for scale. |

---

## 9. Phase Checklist

- [x] **Phase 1:** Plan, architecture diagrams, data model, message schemas, assumptions
- [x] **Phase 2:** Scoring engine + pure unit tests (`packages/shared`)
- [x] **Phase 3:** Auth, Fastify API, Postgres schema/migrations & contract tests
- [x] **Phase 4:** Simulator (advisory lock), Redis pub/sub, WS hub & replay/gap tests
- [x] **Phase 5:** Predictions (race-free lock) & idempotent leaderboard
- [x] **Phase 6:** Chat, rate limit (5/10s) & Hindi/Hinglish moderation
- [x] **Phase 7:** AI commentary queue, Ask the Match, hallucination & prompt-injection tests
- [x] **Phase 8:** Mobile-first Next.js UI, cricket theme, states & accessibility (Playwright)
- [x] **Phase 9:** Deploy configs + local 50-client WS load test (incl. reconnect), p50=4ms/p95=21ms/max=22ms (live internet deploy pending user sign-in)
- [x] **Phase 10:** `RedisEventBus`, innings summary (3 highlights), offline PWA, Voice Ask, Wicket notifications, final `README.md` (live Redis test skipped until `REDIS_URL` set)
