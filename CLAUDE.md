# TelegramHub

Backend-only Telegram Business relay: Cloudflare Worker (TypeScript) + Supabase.

## Rules
- Never read `.env` values into chat, logs or commits.
- Logs carry ids, kinds, statuses and error codes only. Never message text or tokens.
- Never send `parse_mode` with user text.

## Project memory
See [docs/project-memory.md](docs/project-memory.md): status, decisions, environment and gotchas.
