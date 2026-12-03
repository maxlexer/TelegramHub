# TelegramHub — Design Spec

Status: **Revision 2** · 2026-12-03 · Backend only (no website, no UI)
Repo: https://github.com/maxlexer/TelegramHub · Host: Cloudflare Workers · DB: Supabase (owner's existing project)

## 1. Goal

Customers message the owner's real Telegram account. A Telegram Business chatbot (our bot, via webhook) receives those messages and mirrors each customer into their own **forum topic** in a private team group. The 4-person team chats inside the topic. Everything they write there is sent back to the customer **from the owner's account**, not from the bot's name. A friendly **Internal** topic lets the team help each other. No chat commands are needed anywhere.

Everything in this document ships in one release. There is no "version 2".

**Changes in revision 2:** no second bot (testing happens on a disposable group in test mode); the owner's existing Supabase project is used; Telegram moved `can_reply` into `rights`; processing is a per-chat ordered queue; cron runs every minute. See §14.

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
| `BusinessConnection.rights.can_reply`: "the bot can send and edit messages in the private chats that had incoming messages in the last 24 hours". There is no top-level `can_reply` any more | core.telegram.org/bots/api, checked 2026-12-02 |
| Outgoing messages sent on the account's behalf carry `sender_business_bot`; away/greeting messages carry `is_from_offline` | Bot API, summary read; verified in Spike S2 |
| Connecting a business bot does not require Premium | Telegram API docs says so; **owner confirmed** the Chatbots menu works for them |
| A business bot cannot forward or copy messages from the business chat | grammY business guide |
| grammY exposes `business_message`, `edited_business_message`, `deleted_business_messages`, `business_connection` | grammY docs, confirmed |
| Telegram sends `X-Telegram-Bot-Api-Secret-Token` on every webhook call | Bot API |
| `createForumTopic` / `closeForumTopic` / `reopenForumTopic` need a forum-enabled supergroup and bot admin with *manage topics* | Not yet read in docs — verified in Spike S5 |

Anything marked unverified is covered by a spike in §13 that runs **before** feature work.

## 4. Architecture

```
Customer (Telegram, real account)
        │  business_message
        ▼
 Telegram ──webhook (HTTPS, secret header)──▶ Cloudflare Worker "telegramhub"
        ▲                                        │ fetch(): verify → store update → ack 200
        │ send/edit/close/reopen (Bot API)       │ waitUntil(): drain that chat's queue
        │                                        │ scheduled(): every minute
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
- `src/index.ts` — `fetch` (webhook + `/health`) and `scheduled` entry points. `src/webhook.ts` — verify, store, answer.
- `src/security/` — constant-time compare, webhook authentication, payload size cap.
- `src/telegram/` — zod schemas, routing, content mapper, `TelegramPort` interface and its grammY implementation (only grammY's `Api` class and types are used; no `Bot`/webhook adapter, because we acknowledge before processing).
- `src/relay/` — `inbound`, `outbound`, `edits`, `topics`, `team`, `connection`, `internal`.
- `src/queue/` — per-chat ordered processing. `src/jobs/` — close expired topics, retry, purge.
- `src/db/` — one method per SQL function. All SQL lives in `supabase/migrations/`.
- `scripts/` — `discover-ids`, `spikes`, `push-secrets`, `set-webhook`, `check-setup`.

## 5. Data model (RLS enabled on every table, **no policies**)

The Worker uses the Supabase secret key. The publishable/anon key is never used. Tables and functions are prefixed `th_` so they cannot collide with anything already in the existing project. `anon` and `authenticated` have no table or function privileges.

| Table | Key columns |
|---|---|
| `th_app_config` | `key` pk, `value` — holds `internal_thread_id:<group>` |
| `th_business_connections` | `id` pk, `owner_user_id`, `owner_chat_id`, `can_reply`, `is_enabled` |
| `th_customers` | `id`, `group_id`, `business_connection_id`, `chat_id`, profile fields, `thread_id`, `topic_state`, `last_inbound_at`, `window_expires_at`; unique(`group_id`,`chat_id`), unique(`group_id`,`thread_id`) |
| `th_messages` | `customer_id`, `direction` (`in`/`out`/`owner_phone`), `customer_msg_id`, `group_msg_id`, `kind`, `text`, `file_id`, `status` (`sending`/`sent`/`failed`/`dropped`); unique(`customer_id`,`customer_msg_id`), unique(`customer_id`,`group_msg_id`) |
| `th_inbound_updates` | `update_id` pk, `chat_key`, `payload` (nulled when done), `status` (`pending`/`processing`/`done`/`failed`/`dead`), `attempts`, `next_attempt_at`, `locked_until` |

Rules:
- Customers are keyed by group and chat, not by connection id, so reconnecting the bot reuses the topic. Keying by group also keeps test-group records apart from live ones.
- Every database access is one SQL function call, which keeps subrequests low and lets tests run the real SQL in an in-memory Postgres (PGlite).
- Retention: messages 90 days; update rows 7 days; payload nulled on success.

## 6. Flows

### 6.1 Every webhook request
1. POST to `/webhook/<WEBHOOK_PATH_TOKEN>` with the secret header (both compared in constant time), body ≤ 1 MB, JSON. Otherwise 404/401/413/400 with no body.
2. Route it. Irrelevant updates are acknowledged and **never stored**: other groups, service messages, other bots, Telegram's service chat (777000, it carries login codes) and, in test mode, every customer not on `ALLOWED_CUSTOMER_IDS`.
3. Insert into `th_inbound_updates` (`update_id` pk) with a `chat_key`. A duplicate is acknowledged and stops.
4. Return `200`, then `ctx.waitUntil` drains that chat's queue: one update at a time, oldest first, at most 4 per invocation. A second webhook that finds the chat busy waits briefly and takes over.
5. A failure stops that chat's queue (nothing overtakes) and backs off 15/60/120/300 s. A 429 uses `retry_after` and does not count as an attempt. After 5 attempts the update is marked `dead` and Internal is alerted once.

### 6.2 Customer → team (`business_message`)
Ignore unless: private chat, the connection belongs to `OWNER_USER_ID` (looked up with `getBusinessConnection` if unknown), the message was not sent by our bot (`sender_business_bot`), and the other party is not a bot.
1. If the sender is the owner: mirror into the topic as "📱 Sent from owner's phone" (or "🤖 Automatic reply"), direction `owner_phone`. Does not refresh the 24 h window. A person the owner writes to first gets a topic only once they answer.
2. Otherwise upsert the customer. `window_expires_at` = `message.date` + 24 h and never moves backwards.
3. New customer (or a topic the team deleted) → create topic `Name (@username)`, post and pin an **info card** (name, username, user id, language, first seen), then alert in Internal: "🆕 New customer: Name — [open topic]".
4. Closed topic → `reopenForumTopic`, set `open`.
5. Relay the content (§7) into the topic with `message_thread_id`. If the customer replied to something, set `reply_parameters` to the mirrored group message (looked up in `messages`).
6. Store the ID pair.

### 6.3 Team → customer (`message` in the team group)
Ignore unless: `chat.id == TEAM_GROUP_ID`, `message_thread_id` present, not the Internal topic, sender not a bot, and (unless `TEAM_USER_IDS` is `*`) sender is on the list. An anonymous admin gets a note explaining why nothing was sent. Look up the customer by `thread_id`; none means ignore.
1. **Window guard:** `now ≥ window_expires_at − 2 min` → do not send. React 👎 to the team message and post "Not sent — customer hasn't written in 24 h. This topic reopens when they do." (`status=dropped`). *(Changed 2026-12-03: no reactions. Success is silent; every failure note goes to Internal with a link to the team message.)*
2. Reserve a `sending` row, then send via the business connection, by `file_id` for files. Team reply-to maps to the customer's original message when known. Delivery is **at most once**: if the outcome is unknown the team is told to check, and nothing is resent automatically.
3. Success → react 👍, store ID pair with sender id. Telegram rejection (window, blocked, `can_reply` off) → 👎 plus a short generic note; details only in logs. *(Changed 2026-12-03: no reactions. Success is silent; every failure note goes to Internal with a link to the team message.)*

### 6.4 Edits, deletes, connection changes
- `edited_business_message` → edit the mirrored group message in place and append " ✏️ edited".
- `deleted_business_messages` → reply to each mirrored message: "🗑 Customer deleted this message" (original stays visible to the team).
- `edited_message` in a customer topic (by a teammate) → edit the customer's copy via the business connection (text/caption only; within the window).
- `business_connection` update → upsert; if disabled or `can_reply` false → alert in Internal: "⚠️ Business connection changed — replies are off."

### 6.5 Scheduled job (cron `* * * * *`)
1. Every 5th minute, **closeExpired:** open topics past their window get a silent "🔒 24 h window closed — topic reopens when the customer writes", then `closeForumTopic`. Batch ≤ 12. If the customer wrote meanwhile, reopen.
2. Other minutes, **retry:** drain chats whose oldest unfinished update is due.
3. Daily at 20:01 UTC, **purge**.
The cron touches the database every minute, which keeps a free project from auto-pausing.

A closed topic keeps its history. The team should be **regular members**; admins can still post in closed topics, which §6.3 guards against.

## 7. Message type map

| Incoming | Relayed as |
|---|---|
| text | `sendMessage`, plain text (no `parse_mode`), link previews off |
| photo (largest size), document, voice, audio, video, video_note, animation, sticker | matching `send*` by `file_id`, caption kept as plain text |
| album (`media_group_id`) | each item relayed individually in arrival order |
| location / venue / contact | text with details and a map link |
| poll, game, invoice, anything else | placeholder text "[unsupported: poll]" |

## 8. Reliability
- **Idempotent:** `update_id` pk plus unique message-ID pairs.
- **Durable:** the update is stored before the ack; the cron recovers anything left behind.
- **Ordered:** one queue per customer and per topic.
- **Flood guard:** past 30 relayed messages a minute from one customer, further ones are skipped (they remain in the owner's Telegram) and Internal is alerted once a minute.
- **Cloudflare free plan:** at most 4 updates per invocation keeps each under 50 subrequests (covered by a test). Workers Paid ($5/month) lifts the limits if volume grows.

## 9. Security (OWASP Top 10 + the notebook's Security checklists)

| Area | Control |
|---|---|
| A01 Access control | Group id check, owner id check, connection ownership check, `TEAM_USER_IDS` allowlist, ignore all other chats; in live mode the bot leaves any other group it is added to |
| A02 Crypto / secrets | HTTPS only (Workers). All settings live in the git-ignored `.env` and are copied to Cloudflare secrets with `npm run secrets:push` (stdin, never argv). Never in chat or repo. Rotate immediately if leaked |
| A03 Injection | No string-built SQL: supabase-js/RPC with bound parameters only. User text is never used with `parse_mode`, so no markup injection |
| A04 Insecure design | Threat model in this table; least privilege everywhere; durable, idempotent processing |
| A05 Misconfiguration | RLS on all tables, zero policies; anon key unused; no debug routes; `/health` returns only `ok`; generic errors outward, detail only in internal logs |
| A06 Components | Few deps (`grammy`, `zod`, `@supabase/supabase-js`), lockfile committed, `npm audit` clean (an `overrides` entry pins a patched `ws` under the dev tooling), Dependabot alerts on |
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
- `wrangler.jsonc`: name `telegramhub`, pinned `compatibility_date`, cron `* * * * *`, Smart Placement, observability on, preview URLs off. No `vars`: every setting is a secret pushed from `.env`.
- Settings: `BOT_TOKEN`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `OWNER_USER_ID`, `TEAM_GROUP_ID`, `TEAM_USER_IDS`, `ALLOWED_CUSTOMER_IDS`, `WEBHOOK_SECRET`, `WEBHOOK_PATH_TOKEN`. `WORKER_URL` is used by scripts only.
- URL: `https://telegramhub.<account-subdomain>.workers.dev/webhook/<token>`. `allowed_updates` = message, edited_message, business_connection, business_message, edited_business_message, deleted_business_messages, my_chat_member.
- Supabase: the owner's existing project. Apply `supabase/migrations/`, then run the security and performance advisors. "RLS enabled, no policy" notices are intended.

## 11. Testing
- Vitest. SQL functions and relays run against a real in-memory Postgres (PGlite) with the real migrations; Telegram is a fake. No Docker needed.
- Covered: duplicate update, two simultaneous first messages, window edges, closed-topic reopen, echo of our own send, 429, unknown delivery, bad secret, oversize body, wrong group, foreign connection, edits and deletes, each message kind, test-mode filtering, subrequest budget.
- **One bot only.** Real Telegram testing happens before go-live in **test mode**: `TEAM_GROUP_ID` is a disposable group, `ALLOWED_CUSTOMER_IDS` holds one tester, and the Chatbots setting in Telegram is limited to that tester's chat. A tester account other than the owner is required.
- After go-live there is no separate environment. Trying changes on Telegram means returning to test mode, during which real customers are not relayed (their messages stay in the owner's Telegram).

## 12. Operational behaviour

- Logs: Workers Logs enabled, structured (§9).
- Alerts land in the Internal topic: connection changes, 5×-failed updates, flood detection.
- `scripts/check-setup` verifies webhook info, group admin rights, topic support and table access, and prints what's wrong.

## 13. Verification spikes (run early with `npm run spike`; any failure changes the design before deploying)

- **S1** A business-chat `file_id` can be re-sent into the group topic, and a group `file_id` can be sent to the customer via `business_connection_id`.
- **S2** Messages the owner sends from their phone arrive as business updates, and our own sends echo back (drives echo detection).
- **S3** A send to a chat whose last incoming message is older than 24 h is rejected, and with what error.
- **S4** `reply_parameters` works on business sends and edits through the connection work.
- **S5** `createForumTopic` / `closeForumTopic` / `reopenForumTopic` behave as assumed; what a closed topic allows admins and members to do.
- **S6** `setMessageReaction` with 👍/👎 is allowed for the bot in the group.
- **S7** Sending into a deleted topic fails with "message thread not found" (drives topic re-creation).

## 14. Decisions (owner may override any)

| Decision | Why | By |
|---|---|---|
| No second bot; test on a disposable group in test mode | Owner's choice | Owner, 2026-12-03 |
| Use the existing Supabase project, `th_` prefix | Owner has a project; avoids collisions | Owner / Claude |
| Internal chat is a topic named "Internal" in the same group, created automatically | Fewer groups, no commands | Claude |
| Any group member may reply, optional ID allowlist | Small trusted team, invite-only group | Claude |
| `ALLOWED_CUSTOMER_IDS` must be set explicitly (`*` or a list) | A missing value must never mean "everyone" | Claude |
| Team to customer is at most once; customer to team is at least once | A repeated message to a customer is worse than a repeated one to the team | Claude |
| Cron every minute | Retries and queue leftovers recover within a minute | Claude |
| `*.workers.dev` URL | No domain needed | Claude |
| Messages logged 90 days | Useful history, bounded exposure | Claude |
| Edit in place + " ✏️ edited" | Cleaner topic history | Claude |
| Plain-text relay (no `parse_mode`) | Blocks markup injection | Claude |
| English UI strings | Team language | Claude |

## 15. Owner gates (things only the owner can do)
Tracked in `docs/owner-gates.md`.

## 16. Risks

- A customer silent for 24 h cannot be messaged by anyone (Telegram rule). The topic closes so nobody wastes a reply.
- Connecting the bot gives it access to the chats you allow. During testing allow only the tester's chat. At go-live exclude family and personal chats, or they will appear in the team group.
- Anything else sharing the Supabase project's secret key can read these tables.
- Telegram changes to Business bot rules could alter behaviour; spikes S1–S7 plus `check-setup` surface that quickly.
- Free-plan Cloudflare CPU/subrequest limits are tight under heavy bursts; mitigated by small batches and the paid-plan option.
