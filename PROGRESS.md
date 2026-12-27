# Krikbuzz Live — Progress & Verification Status

All mandatory requirements (**M1–M7**) and **G2** (innings summary with 3 highlights) are implemented, verified locally and in production, and pushed to GitHub.

| Area | Status | Notes |
| --- | --- | --- |
| M1 Auth | Done | Argon2id, expiring Bearer JWT, role stripped on signup, admin seeded from env |
| M2 Live feed & scoring | Done | Pure `computeScorecard`, monotonic `seq`, store-before-publish, direct `LeaderLock` + heartbeat + auto-reacquire, `cycle` isolation |
| M3 Realtime & replay | Done | Buffer → batched replay (incl. commentary) → dedupe → live, serialize once, zero DB query/client, heartbeats, backoff + jitter + REST backfill |
| M4 Predictions & leaderboard | Done | Shared/exclusive xact advisory lock, wide/no-ball starts over, 10/3/0 incl. extras, idempotent scoring, voided overs, cross-cycle leaderboard |
| M5 Chat | Done | 5/10s `429` rate limit, EN/HI/Hinglish blocklist + Gemini moderation `422` + fallback |
| M6 AI | Done | Every-ball batched Gemini commentary gated to connected WS clients, Ask whitelisted queries + grounding verifier + refusals |
| M7 Product quality | Done | Mobile-first Next.js 16 + Tailwind 4 UI, a11y (`aria-live="polite"`, keyboard tabs, focus rings), offline PWA scorecard cache, `README.md` |
| G1 Two instances + Redis | Untested | `RedisEventBus` + Compose `api-2` ready; live Redis test skipped (`REDIS_URL` unset) |
| G2 Innings summary | Done | 3 grounded highlights, idempotent DB + WS broadcast (real Gemini verified in prod) |
| Bonus: Offline PWA | Done | Offline reload renders last saved scorecard + timestamp and auto-reconnects when online |
| Bonus: Voice Ask | Untested | Web Speech API button wired with honest unsupported fallback |
| Bonus: Wicket notifications | In-tab only | Uses `Notification` API while tab is open (not closed-app Web Push) |

## Live Production
- Web (Vercel): https://krikbuzz-live-six-steel.vercel.app
- API / WS (Fly.io, 1 machine `sin`, `512MB`): https://krikbuzz-live-api-04.fly.dev (note: Fly trial stops machines after 5m0s until a credit card is added; proxy auto-wakes on traffic and simulator resumes from `lastSeq`)
- Database: Neon Postgres (pooled for queries, direct for migrations & leader lock)
- AI: Gemini (`gemini-3.5-flash-lite`) active in production
