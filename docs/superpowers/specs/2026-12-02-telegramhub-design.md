# TelegramHub — Design Spec

Status: **Draft for owner review** · 2026-12-02 · Backend only (no website, no UI)
Repo: https://github.com/maxlexer/TelegramHub · Host: Cloudflare Workers · DB: Supabase Hobby (Singapore)

## 1. Goal

Customers message the owner's real Telegram account. A Telegram Business chatbot (our bot, via webhook) receives those messages and mirrors each customer into their own **forum topic** in a private team group. The 4-person team chats inside the topic. Everything they write there is sent back to the customer **from the owner's account**, not from the bot's name. A friendly **Internal** topic lets the team help each other. No chat commands are needed anywhere.

Everything in this document ships in one release. There is no "version 2".

## 2. Scope

**In**
- Auto-create one topic per customer on first message; reuse it forever.
- "New customer" alert in the Internal topic (alert only, no claim/assign).
- Two-way relay of text and every file-bearing type (photo, document, voice, audio, video, video note, sticker, animation) by `file_id`; no binary ever passes through the Worker.
- Reply threading both ways; edit mirroring both ways; customer-delete notices.
- Mirror messages the owner sends from their own phone into the topic, labelled.
- 24-hour window handling: close the topic when the window ends, reopen when the customer writes, drop and explain any send that slips through.
- Delivery feedback to the team (reaction on the team message, note on failure).
- Durable processing with retries, dedupe, flood guard, 429 handling.
- Operational alerts to the Internal topic (connection lost, repeated failures).
- 90-day automatic data purge.

**Out (Telegram-imposed, not choices)**
- Messaging a customer whose last message is older than 24 h (Telegram refuses; see §3).
- Seeing team deletions in the group (bots get no delete events for group messages).
- Forwarding or copying messages out of business chats (hence `file_id` relay).
- Any web UI. Admin is done in Telegram, Supabase and Cloudflare dashboards.

## 3. Telegram facts this design rests on

| Fact | Source / status |
|---|---|
| Business bot acts on the owner's behalf by passing `business_connection_id` on send/edit calls | Telegram docs, confirmed |
| `can_reply`: "sending and editing messages in private chats with incoming messages in the last 24 hours" | core.telegram.org/bots/features, confirmed |
| Connecting a business bot does not require Premium | Telegram API docs says so; **owner confirmed** the Chatbots menu works for them |
| A business bot cannot forward or copy messages from the business chat | grammY business guide |
| grammY exposes `business_message`, `edited_business_message`, `deleted_business_messages`, `business_connection` | grammY docs, confirmed |
| grammY Cloudflare adapter `cloudflare-mod`; `secretToken` option; Telegram sends `X-Telegram-Bot-Api-Secret-Token` | grammY docs + Bot API |
| `createForumTopic` / `closeForumTopic` / `reopenForumTopic` need a forum-enabled supergroup and bot admin with *manage topics* | Not yet read in docs — verified in Spike S5 |

Anything marked unverified is covered by a spike in §13 that runs **before** feature work.

## 4. Architecture

```
Customer (Telegram, real account)
        │  business_message
        ▼
 Telegram ──webhook (HTTPS, secret header)──▶ Cloudflare Worker "telegramhub"
        ▲                                        │ fetch(): verify → store update → ack 200
        │ send/edit/close/reopen (Bot API)       │ waitUntil(): process update
        │                                        │ scheduled(): every 5 min
        └────────────────────────────────────────┤
                                                 ▼
                                      Supabase Postgres (RLS on)

Team group (forum supergroup)
  ├─ Internal topic   (new-customer alerts, ops alerts, team chat)
  ├─ Topic: Name (@username)  ← one per customer
  └─ …
```

One Worker, TypeScript, grammY. Smart Placement enabled so the Worker runs near the Supabase region.

### Module layout (each file one purpose)
- `src/index.ts` — `fetch` (webhook + `/health`) and `scheduled` entry points only.
- `src/security/` — webhook auth (constant-time compare), payload size cap, schema guards (zod).
- `src/telegram/` — grammY bot factory, Bot API wrapper, message-type mapper (`kind` → send method).
- `src/relay/inbound.ts` — customer → topic. `src/relay/outbound.ts` — topic → customer. `src/relay/edits.ts`.
- `src/db/` — Supabase client + one function per query/RPC. No SQL outside this folder and `supabase/migrations/`.
- `src/jobs/` — `closeExpired`, `retryFailed`, `purge`.
- `supabase/migrations/` — versioned SQL. `scripts/` — `set-webhook`, `check-setup`.

## 5. Data model (Supabase, RLS enabled on every table, **no policies**)

The Worker uses the Supabase secret (service-role) key. The anon key is never used or exposed, so the public API sees nothing.

| Table | Key columns |
|---|---|
| `app_config` | `key` pk, `value` — holds `internal_thread_id` |
| `business_connections` | `id` pk (business_connection_id), `owner_user_id`, `owner_chat_id`, `can_reply`, `is_enabled`, `updated_at` |
| `customers` | `id` uuid pk, `business_connection_id`, `chat_id`, `telegram_user_id`, `first_name`, `last_name`, `username`, `language_code`, `thread_id` (unique), `topic_state` (`creating`/`open`/`closed`), `last_inbound_at`, `window_expires_at`, `info_message_id`, `created_at`; unique(`business_connection_id`,`chat_id`) |
| `messages` | `id` bigserial pk, `customer_id` fk, `direction` (`in`/`out`/`owner_phone`), `customer_msg_id`, `group_msg_id`, `sender_telegram_id`, `kind`, `text`, `file_id`, `status` (`sent`/`failed`/`dropped`), `error`, `created_at`; unique(`customer_id`,`customer_msg_id`), unique(`group_msg_id`) |
| `inbound_updates` | `update_id` pk, `payload` jsonb (nulled when done), `status` (`pending`/`done`/`failed`), `attempts`, `next_attempt_at`, `last_error`, `received_at` |

Rules:
- `customers` creation goes through one RPC (`claim_customer`) that upserts and returns the row, so two simultaneous first messages cannot create two topics (state `creating` is the lock).
- `messages` stores the **message-ID pairs** that make reply threading, edits and echo detection work.
- Indexes: `customers(thread_id)`, `customers(topic_state, window_expires_at)`, `messages(customer_id, created_at)`, `inbound_updates(status, next_attempt_at)`.
- Retention: `messages` 90 days; `inbound_updates` rows 7 days; payload nulled on success.
- Hobby limits (500 MB) are fine: rows are text and `file_id` strings only.

## 6. Flows

### 6.1 Every webhook request
1. Method POST, path `/webhook/<WEBHOOK_PATH_TOKEN>`, header `X-Telegram-Bot-Api-Secret-Token` equal to `WEBHOOK_SECRET` (constant-time), body ≤ 1 MB, JSON. Otherwise 404/401 with no detail.
2. Insert into `inbound_updates` with `update_id` as pk. Conflict means Telegram retried: ack and stop.
3. Return `200` immediately; `ctx.waitUntil(process(update))`.
4. On success mark `done` and null the payload. On error mark `failed`, set `next_attempt_at`; the cron retries (§6.5). A Telegram 429 uses its `retry_after`.

### 6.2 Customer → team (`business_message`)
Ignore unless: private chat, `business_connection_id` is the known one, `owner_user_id` matches config, sender is not the bot.
1. If the sender is the owner: this is either our own echo (found in `messages` by id → skip) or the owner typing on their phone → mirror into the topic as "📱 Sent from owner's phone" (direction `owner_phone`). Does not refresh the 24 h window.
2. Otherwise `claim_customer`. Set `last_inbound_at = message.date`, `window_expires_at = +24 h`.
3. New customer → create topic `Name (@username)`, post and pin an **info card** (name, username, user id, language, first seen), then alert in Internal: "🆕 New customer: Name — [open topic]".
4. Closed topic → `reopenForumTopic`, set `open`.
5. Relay the content (§7) into the topic with `message_thread_id`. If the customer replied to something, set `reply_parameters` to the mirrored group message (looked up in `messages`).
6. Store the ID pair.

### 6.3 Team → customer (`message` in the team group)
Ignore unless: `chat.id == TEAM_GROUP_ID`, `message_thread_id` present, not the Internal topic, sender not a bot, and (if `TEAM_USER_IDS` is set) sender is on the list. Look up the customer by `thread_id`; none means ignore.
1. **Window guard:** `now ≥ window_expires_at − 2 min` → do not send. React 👎 to the team message and post "Not sent — customer hasn't written in 24 h. This topic reopens when they do." (`status=dropped`).
2. Send via the business connection (`business_connection_id`, `chat_id = customer.chat_id`), by `file_id` for files. Team reply-to maps to the customer's original message when known.
3. Success → react 👍, store ID pair with sender id. Telegram rejection (window, blocked, `can_reply` off) → 👎 plus a short generic note; details only in logs.

### 6.4 Edits, deletes, connection changes
- `edited_business_message` → edit the mirrored group message in place and append " ✏️ edited".
- `deleted_business_messages` → reply to each mirrored message: "🗑 Customer deleted this message" (original stays visible to the team).
- `edited_message` in a customer topic (by a teammate) → edit the customer's copy via the business connection (text/caption only; within the window).
- `business_connection` update → upsert; if disabled or `can_reply` false → alert in Internal: "⚠️ Business connection changed — replies are off."

### 6.5 Scheduled job (cron `*/5 * * * *`)
1. **closeExpired:** `topic_state='open'` and `window_expires_at <= now` → post a silent "🔒 24 h window closed — topic reopens when the customer writes", `closeForumTopic`, set `closed`. Batch ≤ 20 per run (subrequest budget).
2. **retryFailed:** reprocess `inbound_updates` with `status in (pending,failed)`, `attempts < 5`, `next_attempt_at <= now`, oldest first, batch ≤ 10. After 5 failures alert Internal once.
3. **purge:** daily, delete expired `messages` and old `inbound_updates`.
The cron also touches the DB every 5 minutes, which keeps a Hobby project from auto-pausing.

A closed topic keeps its history; only members can no longer post. The team should be **regular members**; admins (and the group owner) can still post in closed topics, which §6.3 guards against.

## 7. Message type map

| Incoming | Relayed as |
|---|---|
| text | `sendMessage`, plain text (no `parse_mode`), link previews off |
| photo (largest size), document, voice, audio, video, video_note, animation, sticker | matching `send*` by `file_id`, caption kept as plain text |
| album (`media_group_id`) | each item relayed individually in arrival order |
| location / venue / contact | text with details and a map link |
| poll, game, invoice, anything else | placeholder text "[unsupported: poll]" |

## 8. Reliability

- **Idempotent:** `update_id` pk plus unique message-ID pairs. Re-delivery never double-sends.
- **Durable:** the update is stored before the ack; a crash after the ack is recovered by the cron.
- **Flood guard:** > 30 messages/min from one customer → relay stops for that minute, one alert to Internal. (Telegram caps a group around 20 messages/min, so bursts queue through retries.)
- **Rate limits:** honour 429 `retry_after`; relays that fail stay in `inbound_updates` and retry.
- **Cloudflare limits:** per update ≈ 3 Supabase calls (RPCs fold several steps into one) + 2–4 Telegram calls, under the 50-subrequest free-plan cap. Free plan allows 100k requests/day, ample for a 4-person team. If volume ever grows, Workers Paid ($5/month) lifts the limits with no code change.
- **Capacity:** per-customer data is a few KB; thousands of customers fit in the 500 MB Hobby DB.

## 9. Security (OWASP Top 10 + the notebook's Security checklists)

| Area | Control |
|---|---|
| A01 Access control | Group id check, owner id check, connection id check, optional `TEAM_USER_IDS` allowlist, ignore all other chats; bot leaves any other group it is added to |
| A02 Crypto / secrets | HTTPS only (Workers). Secrets only in `wrangler secret`: `BOT_TOKEN`, `WEBHOOK_SECRET`, `WEBHOOK_PATH_TOKEN`, `SUPABASE_SECRET_KEY`. `.dev.vars` git-ignored; never in chat or repo. Rotate immediately if leaked |
| A03 Injection | No string-built SQL: supabase-js/RPC with bound parameters only. User text is never used with `parse_mode`, so no markup injection |
| A04 Insecure design | Threat model in this table; least privilege everywhere; durable, idempotent processing |
| A05 Misconfiguration | RLS on all tables, zero policies; anon key unused; no debug routes; `/health` returns only `ok`; generic errors outward, detail only in internal logs |
| A06 Components | Few deps (`grammy`, `zod`, `@supabase/supabase-js`), lockfile committed, `npm audit` in the checklist, Dependabot alerts on |
| A07 Authentication | Secret header (constant-time) **and** secret path token on the webhook; reject everything else |
| A08 Integrity | Deploy from a clean checkout with the lockfile; migrations versioned in git |
| A09 Logging | Structured logs: ids, kinds, status, error codes. **Never** message text, tokens, or payload dumps |
| A10 SSRF | The Worker only calls `api.telegram.org` and the Supabase URL; never a user-supplied URL |
| Input validation | zod schemas for every Telegram field we read (types, lengths: text ≤ 4096, caption ≤ 1024, ids as integers), 1 MB body cap, unknown update types ignored |
| Files | No uploads handled, no filenames or paths trusted: we pass only `file_id` strings |
| Rate limiting | Per-customer flood guard; Cloudflare WAF rate-limit rule on `/webhook/*` as an optional extra |
| Background work | Updates are acked first and processed in `waitUntil` + cron |

Accepted risk: a customer's plain-text `@name` may ping a group member. Low impact, and stripping it would alter the message.

## 10. Cloudflare & Supabase setup

- `wrangler.jsonc`: name `telegramhub`, `compatibility_date` pinned, cron `*/5 * * * *`, Smart Placement on, non-secret vars (`TEAM_GROUP_ID`, `OWNER_USER_ID`, `SUPABASE_URL`, `TEAM_USER_IDS` optional).
- URL: `https://telegramhub.<account-subdomain>.workers.dev/webhook/<token>`. Registered with `setWebhook` (`secret_token`, `allowed_updates` = message, edited_message, business_connection, business_message, edited_business_message, deleted_business_messages, my_chat_member, `drop_pending_updates` false).
- Supabase: new Hobby project, region ap-southeast-1 (Singapore), migrations applied from `supabase/migrations/`, advisors run afterwards (security + performance).
- Deploy: `wrangler deploy` from the repo. The project folder is wired to `maxlexer/TelegramHub` on `main`.

## 11. Testing

- Vitest. Pure logic (guards, window math, type mapper) tested directly; relays tested against a fake Telegram API and an in-memory repo interface.
- RPC and migrations tested against a Supabase branch or local instance before production.
- Test cases include: duplicate update, two simultaneous first messages, window just before/after 24 h, closed-topic reopen, echo of our own send, 429 retry, bad secret, oversize body, wrong group, unknown connection, edits and deletes, each message kind.
- Manual end-to-end checklist in `docs/owner-gates.md` using the separate test bot.

## 12. Operational behaviour

- Logs: Workers Logs enabled, structured (§9).
- Alerts land in the Internal topic: connection changes, 5×-failed updates, flood detection.
- `scripts/check-setup` verifies webhook info, group admin rights, topic support and table access, and prints what's wrong.

## 13. Verification spikes (run first; any failure changes the design before building on it)

- **S1** A business-chat `file_id` can be re-sent into the group topic, and a group `file_id` can be sent to the customer via `business_connection_id`.
- **S2** Messages the owner sends from their phone arrive as business updates, and our own sends echo back (drives echo detection).
- **S3** A send to a chat whose last incoming message is older than 24 h is rejected, and with what error.
- **S4** `reply_parameters` works on business sends and edits through the connection work.
- **S5** `createForumTopic` / `closeForumTopic` / `reopenForumTopic` behave as assumed; what a closed topic allows admins and members to do.
- **S6** `setMessageReaction` with 👍/👎 is allowed for the bot in the group.

## 14. Decisions made by Claude (2026-12-02): owner may override any

| Decision | Why |
|---|---|
| Internal chat is a topic named "Internal" in the same group, created automatically | Fewer groups, no commands |
| Any group member may reply, optional ID allowlist available | 4 trusted staff, invite-only group |
| New Supabase project in Singapore | Closest to Cambodia; free |
| `*.workers.dev` URL | No domain needed; Telegram only needs HTTPS |
| Single bot, single business account, schema keyed by connection id | Matches need; extendable without migration pain |
| Separate test bot recommended | Keeps live customers out of testing |
| Messages logged 90 days | Useful history, bounded privacy exposure |
| Edit in place + " ✏️ edited" instead of a separate note | Cleaner topic history |
| Plain-text relay (no `parse_mode`) | Blocks markup injection |
| English UI strings | Team language |

## 15. Owner gates (things only the owner can do)

Tracked with checkboxes in `docs/owner-gates.md`: BotFather bot + Business Mode, test bot, forum supergroup + bot admin rights, connect the bot under Settings → Business → Chatbots **and exclude personal chats**, Cloudflare login/permissions for wrangler, Supabase project confirmation, setting secrets with `wrangler secret put`.

## 16. Risks

- A customer silent for 24 h cannot be messaged by anyone (Telegram rule). The topic closes so nobody wastes a reply.
- Connecting the bot gives it access to the chats you allow. Exclude family and personal chats in Telegram's chatbot settings or they will appear in the team group.
- Telegram changes to Business bot rules could alter behaviour; spikes S1–S6 plus `check-setup` surface that quickly.
- Free-plan Cloudflare CPU/subrequest limits are tight under heavy bursts; mitigated by batching and the paid-plan option.
