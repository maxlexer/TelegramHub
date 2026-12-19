# TelegramHub — project memory

## Status
- 2026-12-03: application code complete on branch `feat/telegramhub-build` (135 tests passing).
- 2026-12-03: deployed LIVE to https://telegramhub.kittikuntep.workers.dev. Migration run by owner, webhook set, `npm run check` all green, Internal topic created. Spikes skipped by owner's decision: the acceptance checklist in `docs/owner-gates.md` is run in production instead.

## Decisions
- Each relayed customer message is also sent to the academy website's CRM board (`src/crm.ts`; contract: website repo `docs/crm-ingest.md`). Off unless `CRM_INGEST_URL` and `CRM_INGEST_SECRET` are both set. Failures log `crm_failed` and never block the relay. `npm run crm:backfill` imports existing customers.
- No second bot (owner). No disposable group either: production and testing share the group "All-Biz Tg CRM" (owner's decision, 2026-12-03).
- `ALLOWED_CUSTOMER_IDS=*` and `TEAM_USER_IDS=*` from the start. The only customer filter is the Telegram Business > Chatbots chat selection on the owner account.
- Ids: owner account (ALL-BIZ) `OWNER_USER_ID`; the developer (Ken) is the tester AND a group member/admin, so Ken counts as team as well as customer during tests.
- Supabase: the owner's existing project; all objects prefixed `th_`.
- Settings live in the git-ignored `.env`; `npm run secrets:push` copies them to Cloudflare.

## Environment
- Cloudflare: Wrangler on this machine is logged in via OAuth (checked 2026-12-02). No `telegramhub` Worker existed at that time.
- Supabase: the connected account showed two projects, both paused (2026-12-02). Which project is TelegramHub's is not confirmed until `SUPABASE_URL` is filled in.
- No Docker, Supabase CLI or `gh` on this machine. Database tests use PGlite.
- Git Bash on Windows rejects very long single commands; write files with the editor tools.

## Gotchas
- Bot API: `BusinessConnection.can_reply` no longer exists; it is `rights.can_reply`.
- npm 11 needs `allowScripts` for `esbuild` and `workerd`; `overrides.ws` keeps `npm audit` clean.
- `tsconfig` mixes Workers and Node types: pass plain path strings, not `URL` objects, to `node:fs`.
- `/health` parses the configuration and answers 503 (empty body) when it is invalid, so `npm run check` and `webhook:set` fail on bad secrets. The reason is only in the Worker logs (`health_failed`).
- Subrequests are budgeted per invocation: `Deps.budget` counts every database and Telegram call. A queued update starts only while `UPDATE_RESERVE` (19, measured worst case) are left. A new call path must go through `deps.repo` / `deps.tg`, or it is not counted.
- Telegram never gives a bot a customer's phone number. Customers without a username are reachable through a `text_mention` on their name (info card + "New customer" alert). A mention by id is not guaranteed, so `sendWithMention` resends as plain text if Telegram refuses it (2026-12-08).
- Mirror-only calls on the customer queue (owner-phone copies, edit mirrors, delete notes) go through `mirrorOrDrop`: a deleted topic or a definite refusal is dropped, not retried.

## Documents
- Spec: `docs/superpowers/specs/2026-12-02-telegramhub-design.md`
- Plan: `docs/superpowers/plans/2026-12-03-telegramhub.md`
- Owner actions: `docs/owner-gates.md`
