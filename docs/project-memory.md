# TelegramHub — project memory

## Status
- 2026-12-03: application code complete on branch `feat/telegramhub-build` (135 tests passing, final review fixes applied). Not deployed. Pending: Telegram spikes (`docs/spikes.md`), the Supabase migration, and the owner gates in `docs/owner-gates.md`.

## Decisions
- No second bot (owner). Telegram testing happens on a disposable group in test mode before go-live.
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
- Subrequests are budgeted per invocation: `Deps.budget` counts every database and Telegram call. A queued update starts only while `UPDATE_RESERVE` (17, measured worst case) are left. A new call path must go through `deps.repo` / `deps.tg`, or it is not counted.
- Mirror-only calls on the customer queue (owner-phone copies, edit mirrors, delete notes) go through `mirrorOrDrop`: a deleted topic or a definite refusal is dropped, not retried.

## Documents
- Spec: `docs/superpowers/specs/2026-12-02-telegramhub-design.md`
- Plan: `docs/superpowers/plans/2026-12-03-telegramhub.md`
- Owner actions: `docs/owner-gates.md`
