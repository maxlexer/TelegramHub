# TelegramHub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Relay customer chats on the owner's Telegram account into one forum topic per customer in a team group, and send the team's replies back as the owner.

**Architecture:** One Cloudflare Worker verifies each webhook call, stores the update in Supabase, answers 200, then processes that chat's queue one update at a time. A per-minute cron closes topics whose 24 h window ended, retries stuck updates and purges old data. All SQL lives in functions inside one migration.

**Tech Stack:** TypeScript, Cloudflare Workers (Wrangler 4.170), grammY 1.48 (`Api` client and types only), zod 4, supabase-js 2, Postgres 17 on Supabase, Vitest 5 with PGlite 0.6.

**Spec:** `docs/superpowers/specs/2026-12-02-telegramhub-design.md` (revision 2). Read it with this plan.

## How this plan was checked

Every code block below was copied from a prototype run outside the repo on 2026-12-02/03:

- The tasks were replayed in order in a clean folder. After each one, all tests so far and `tsc --noEmit` passed (118 tests at the end).
- `wrangler deploy --dry-run` built the Worker (about 298 KiB gzipped). `npm audit` reported 0 vulnerabilities.
- The Worker booted in the local Workers runtime and answered `/health`, 404, 401, ignored-stranger and database-down requests as expected. That boot test ran before the last round of small fixes.

**Not verified:** anything that needs real Telegram or the real Supabase project. Tasks 3, 12, 13 and 14 do that.

Still follow the test-first steps. If a test passes before its implementation exists, stop and find out why.

## Global Constraints

- Backend only. No website, no UI, no chat commands.
- Never `parse_mode` on user text. Never download or upload files: relay by `file_id`.
- Logs carry ids, kinds, statuses and error codes only. Never message text, tokens or payloads.
- Secrets live only in the git-ignored `.env` and in Cloudflare secrets. Never in chat, argv, code or commits.
- All database access goes through `th_*` SQL functions. RLS on, zero policies, nothing granted to `anon` or `authenticated`.
- `ALLOWED_CUSTOMER_IDS` has no default. `*` means live; a list means test mode.
- Free-plan budget: at most 4 queued updates per invocation (`DRAIN_LIMIT`), under 50 subrequests.
- Limits: text 4096, caption 1024, webhook body 1,000,000 bytes, reply safety margin 120 s, flood limit 30 per minute, 5 attempts.
- Team to customer is at most once. Customer to team is at least once.
- One bot, no test bot. Real Telegram testing uses the disposable group in test mode.
- Commands run in the repo root. `npm test` and `npm run typecheck` must pass before every commit.

## File structure

```
src/
  index.ts            fetch + scheduled entry points, builds dependencies
  webhook.ts          verify -> route -> store -> answer -> drain
  config.ts  log.ts
  security/           equal.ts, webhook.ts
  telegram/           schema.ts, route.ts, content.ts, port.ts, api.ts, updates.ts
  db/                 repo.ts (one method per SQL function), supabase.ts
  relay/              deps.ts, internal.ts, connection.ts, topics.ts, inbound.ts,
                      team.ts, outbound.ts, edits.ts
  queue/              dispatch.ts, drain.ts
  jobs/               close-expired.ts, scheduled.ts
supabase/migrations/  20261202000000_init.sql
scripts/              env.ts, discover-ids.ts, spikes.ts, push-secrets.ts,
                      set-webhook.ts, check-setup.ts
tests/                one file per area, helpers/ for the in-memory database and fake Telegram
```

## Task order and who is needed

| Task | What | Needs the owner? |
|---|---|---|
| 1-2 | Scaffold, Telegram layer | no |
| 3 | Id discovery and spikes | **yes** (keys, test group, tester) |
| 4-11 | Build | no |
| 12 | Apply migration | maybe (paused or unlisted project) |
| 13 | Deploy in test mode | no, unless Cloudflare asks for a subdomain |
| 14 | End-to-end acceptance | **yes** |
| 15 | Go live | **yes** |

Run Task 3 as early as the owner allows: spike S3 needs a real 24 hour wait. If the owner is not ready, continue with Tasks 4-11 and do Task 3 before Task 13.

---

### Task 1: Project scaffold and configuration

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `src/config.ts`, `src/log.ts`, `src/index.ts` (temporary)
- Test: `tests/config.test.ts`
- Already present: `.gitignore`, `.env.example`, `.env` (webhook secrets pre-generated)

**Interfaces:**
- Produces: `parseConfig(env: unknown): Config`; `interface Config { botToken, botId, supabaseUrl, supabaseKey, webhookSecret, webhookPathToken, teamGroupId, ownerUserId, teamUserIds: number[] | "*", allowedCustomerIds: number[] | "*" }`; `type Logger = (level, event, fields?) => void`; `consoleLogger`.

- [ ] **Step 1: Create the project files**

`package.json`:

```json
{
  "name": "telegramhub",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "deploy": "wrangler deploy",
    "discover": "tsx --env-file=.env scripts/discover-ids.ts",
    "spike": "tsx --env-file=.env scripts/spikes.ts",
    "secrets:push": "tsx --env-file=.env scripts/push-secrets.ts",
    "webhook:set": "tsx --env-file=.env scripts/set-webhook.ts",
    "check": "tsx --env-file=.env scripts/check-setup.ts"
  },
  "dependencies": {
    "@supabase/supabase-js": "^2.120.0",
    "grammy": "^1.48.0",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "@cloudflare/workers-types": "^5.20261201.1",
    "@electric-sql/pglite": "^0.6.1",
    "@types/node": "^24.19.4",
    "tsx": "^4.23.15",
    "typescript": "^7.0.2",
    "vitest": "^5.1.2",
    "wrangler": "^4.170.0"
  },
  "allowScripts": {
    "esbuild": true,
    "workerd": true
  },
  "overrides": {
    "ws": "^8.22.3"
  }
}
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022"],
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "skipLibCheck": true,
    "isolatedModules": true,
    "types": ["@cloudflare/workers-types", "node"]
  },
  "include": ["src", "scripts", "tests", "vitest.config.ts"]
}
```

`vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // PGlite boots a real Postgres in WASM; the first boot on Windows can be slow.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
```

`wrangler.jsonc`:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "telegramhub",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "workers_dev": true,
  "preview_urls": false,
  "triggers": { "crons": ["* * * * *"] },
  "placement": { "mode": "smart" },
  "observability": { "enabled": true }
}
```

- [ ] **Step 2: Install**

Run: `npm install`
Expected: succeeds and writes `package-lock.json`. A warning about install scripts for `esbuild` and `workerd` is covered by `allowScripts`.

- [ ] **Step 3: Write the failing test**

`tests/config.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";

const env = {
  BOT_TOKEN: `999:${"A".repeat(35)}`,
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_0000000000000000",
  WEBHOOK_SECRET: "s".repeat(48),
  WEBHOOK_PATH_TOKEN: "p".repeat(48),
  TEAM_GROUP_ID: "-1001234567890",
  OWNER_USER_ID: "111",
  TEAM_USER_IDS: "*",
  ALLOWED_CUSTOMER_IDS: "555, 556",
};

describe("parseConfig", () => {
  it("reads a complete environment", () => {
    expect(parseConfig(env)).toMatchObject({ botId: 999, teamGroupId: -1001234567890, teamUserIds: "*", allowedCustomerIds: [555, 556] });
  });

  it.each(["", undefined, "everyone"])("fails closed when ALLOWED_CUSTOMER_IDS is %j", (value) => {
    expect(() => parseConfig({ ...env, ALLOWED_CUSTOMER_IDS: value })).toThrow(/ALLOWED_CUSTOMER_IDS/);
  });

  it("never echoes a secret in the error", () => {
    const secret = "short-secret-value";
    expect(() => parseConfig({ ...env, WEBHOOK_SECRET: secret })).toThrow(/WEBHOOK_SECRET/);
    try {
      parseConfig({ ...env, WEBHOOK_SECRET: secret });
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });
});
```

- [ ] **Step 4: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/config`.

- [ ] **Step 5: Implement**

`src/config.ts`:

```ts
import { z } from "zod";

export interface Config {
  botToken: string;
  botId: number;
  supabaseUrl: string;
  supabaseKey: string;
  webhookSecret: string;
  webhookPathToken: string;
  teamGroupId: number;
  ownerUserId: number;
  /** "*" = any group member may reply. */
  teamUserIds: number[] | "*";
  /** "*" = live. A list = test mode: every other customer is ignored and never stored. */
  allowedCustomerIds: number[] | "*";
}

const idList = z
  .string()
  .trim()
  .regex(/^(\*|\d+(\s*,\s*\d+)*)$/, 'must be "*" or a comma-separated list of numeric ids')
  .transform((v) => (v === "*" ? ("*" as const) : v.split(",").map((s) => Number(s.trim()))));

const secretToken = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, "must be 32-256 chars of A-Z a-z 0-9 _ -");

const EnvSchema = z.object({
  BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{30,}$/, "does not look like a bot token"),
  SUPABASE_URL: z.url({ protocol: /^https$/ }),
  SUPABASE_SECRET_KEY: z.string().min(20),
  WEBHOOK_SECRET: secretToken,
  WEBHOOK_PATH_TOKEN: secretToken,
  TEAM_GROUP_ID: z.string().regex(/^-100\d+$/, "must be a supergroup id starting with -100").transform(Number),
  OWNER_USER_ID: z.string().regex(/^\d+$/, "must be a numeric id").transform(Number),
  TEAM_USER_IDS: idList,
  // No default on purpose: a missing value must never mean "everyone".
  ALLOWED_CUSTOMER_IDS: idList,
});

export function parseConfig(env: unknown): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    // Names and rules only. Never echo values: they are secrets.
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration. ${problems.join("; ")}`);
  }
  const e = result.data;
  return {
    botToken: e.BOT_TOKEN,
    botId: Number(e.BOT_TOKEN.split(":")[0]),
    supabaseUrl: e.SUPABASE_URL,
    supabaseKey: e.SUPABASE_SECRET_KEY,
    webhookSecret: e.WEBHOOK_SECRET,
    webhookPathToken: e.WEBHOOK_PATH_TOKEN,
    teamGroupId: e.TEAM_GROUP_ID,
    ownerUserId: e.OWNER_USER_ID,
    teamUserIds: e.TEAM_USER_IDS,
    allowedCustomerIds: e.ALLOWED_CUSTOMER_IDS,
  };
}
```

`src/log.ts`:

```ts
export type LogFields = Record<string, string | number | boolean | null | undefined>;
export type Logger = (level: "info" | "warn" | "error", event: string, fields?: LogFields) => void;

/** Structured logs: ids, kinds, statuses and error codes only. Never message text or tokens. */
export const consoleLogger: Logger = (level, event, fields) => {
  console[level](JSON.stringify({ level, event, ...fields }));
};
```

`src/index.ts` (replaced in Task 10):

```ts
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/health") return new Response("ok");
    return new Response(null, { status: 404 });
  },
};
```

- [ ] **Step 6: Verify**

Run: `npm test` → 5 passed. `npm run typecheck` → no output. `npx wrangler deploy --dry-run` → ends with `--dry-run: exiting now.`

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts wrangler.jsonc .gitignore .env.example CLAUDE.md docs src tests
git status --short   # .env must NOT be listed
git commit -m "chore: scaffold Worker project with validated configuration"
```

---

### Task 2: Telegram layer

**Files:**
- Create: `src/telegram/schema.ts`, `content.ts`, `port.ts`, `api.ts`, `updates.ts`
- Test: `tests/content.test.ts`, helper `tests/helpers/fixtures.ts`

**Interfaces:**
- Consumes: `Config` (Task 1).
- Produces: `UpdateSchema`, `MessageSchema`, types `TgUpdate`, `TgMessage`, `TgBusinessConnection`, `TgDeletedMessages`, `TgChatMemberUpdate`; `Content { kind: Kind; text: string | null; fileId: string | null }`; `extractContent(msg): Content | null`; `withLabel(content, label): Content[]`; `markEdited(text, max)`; `clip`, `textContent`, `isCaptionable`; `interface TelegramPort`, `TelegramError`, `isRateLimit`, `isRefusal`, `isThreadMissing`, `isNotModified`, `describeError`; `createTelegram(token): TelegramPort`; `ALLOWED_UPDATES`.

`api.ts` is a thin adapter with no unit test; the spikes in Task 3 exercise it against real Telegram.

- [ ] **Step 1: Write the fixtures and the failing test**

`tests/helpers/fixtures.ts`:

```ts
import type { Config } from "../../src/config";
import type { TgMessage } from "../../src/telegram/schema";

export const GROUP = -1001234567890;
export const OWNER = 111;
export const BOT = 999;
export const CUSTOMER = 555;
export const TEAMMATE = 222;
export const CONN = "conn-1";
export const NOW = 1_800_000_000;

export const testConfig: Config = {
  botToken: `${BOT}:${"A".repeat(35)}`,
  botId: BOT,
  supabaseUrl: "https://example.supabase.co",
  supabaseKey: "sb_secret_test_key_0000000000",
  webhookSecret: "s".repeat(48),
  webhookPathToken: "p".repeat(48),
  teamGroupId: GROUP,
  ownerUserId: OWNER,
  teamUserIds: "*",
  allowedCustomerIds: "*",
};

const person = (id: number, first_name: string, extra: object = {}) => ({ id, is_bot: false, first_name, ...extra });
let nextMessageId = 1;

/** A message in the customer's chat with the owner. */
export function customerMessage(over: Partial<TgMessage> = {}): TgMessage {
  return {
    message_id: nextMessageId++,
    date: NOW,
    chat: { id: CUSTOMER, type: "private" },
    from: person(CUSTOMER, "Dara", { username: "dara", language_code: "km" }),
    business_connection_id: CONN,
    text: "hello",
    ...over,
  };
}

/** The owner typing on their own phone in that chat. */
export const ownerMessage = (over: Partial<TgMessage> = {}) =>
  customerMessage({ from: person(OWNER, "Owner"), text: "from my phone", ...over });

/** A teammate writing inside a customer topic. */
export function teamMessage(threadId: number, over: Partial<TgMessage> = {}): TgMessage {
  return {
    message_id: nextMessageId++,
    date: NOW,
    chat: { id: GROUP, type: "supergroup" },
    from: person(TEAMMATE, "Sokha"),
    is_topic_message: true,
    message_thread_id: threadId,
    // Telegram marks every topic message as replying to the topic's first message.
    reply_to_message: { message_id: threadId },
    text: "hi, how can we help?",
    ...over,
  };
}
```

`tests/content.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { CAPTION_LIMIT, TEXT_LIMIT, clip, extractContent, markEdited, withLabel } from "../src/telegram/content";
import { MessageSchema } from "../src/telegram/schema";
import { customerMessage } from "./helpers/fixtures";

const of = (over: object) => extractContent(MessageSchema.parse({ ...customerMessage(), text: undefined, ...over }));
const file = { file_id: "F" };

describe("extractContent", () => {
  it.each(["document", "voice", "audio", "video", "video_note", "animation", "sticker"])("maps %s", (kind) => {
    expect(of({ [kind]: file })).toMatchObject({ kind, fileId: "F" });
  });

  it("takes the largest photo", () => {
    expect(of({ photo: [{ file_id: "s" }, { file_id: "l" }] })?.fileId).toBe("l");
  });

  it("prefers animation over the document it also carries", () => {
    expect(of({ animation: file, document: file })?.kind).toBe("animation");
  });

  it("renders location, venue and contact as text with details", () => {
    const point = { latitude: 11.5, longitude: 104.9 };
    expect(of({ location: point })?.text).toContain("https://maps.google.com/?q=11.5,104.9");
    expect(of({ venue: { title: "Cafe", address: "St 1", location: point }, location: point })?.kind).toBe("venue");
    expect(of({ contact: { phone_number: "012", first_name: "Bo" } })?.text).toBe("👤 Contact: Bo\n012");
  });

  it("names unsupported types and ignores service messages", () => {
    expect(of({ poll: {} })?.text).toBe("[unsupported: poll]");
    expect(of({ forum_topic_closed: {} })).toBeNull();
  });
});

describe("text limits", () => {
  it("never splits a surrogate pair", () => {
    expect(clip("ab😀cd", 4)).toBe("ab…");
  });

  it("keeps the edit mark inside the limit", () => {
    const result = markEdited("x".repeat(TEXT_LIMIT), TEXT_LIMIT);
    expect(result.length).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(result.endsWith("✏️ edited")).toBe(true);
    expect(markEdited(null, CAPTION_LIMIT)).toBe("✏️ edited");
  });

  it("sends a label separately when it will not fit", () => {
    expect(withLabel({ kind: "text", text: "x".repeat(TEXT_LIMIT), fileId: null }, "L")).toHaveLength(2);
    expect(withLabel({ kind: "photo", text: null, fileId: "F" }, "L")).toEqual([{ kind: "photo", text: "L", fileId: "F" }]);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/telegram/content`.

- [ ] **Step 3: Implement**

`src/telegram/schema.ts`:

```ts
import { z } from "zod";

const Id = z.number().int();
// Telegram counts characters; JS .length counts UTF-16 units, so allow double.
const text = (max: number) => z.string().max(max * 2);

const User = z.looseObject({
  id: Id,
  is_bot: z.boolean(),
  first_name: text(256),
  last_name: text(256).optional(),
  username: text(64).optional(),
  language_code: text(35).optional(),
});

const Chat = z.looseObject({ id: Id, type: z.string().max(32) });
const FileRef = z.looseObject({ file_id: z.string().min(1).max(512) });
const Point = z.looseObject({ latitude: z.number(), longitude: z.number() });

export const MessageSchema = z.looseObject({
  message_id: Id,
  date: Id,
  chat: Chat,
  from: User.optional(),
  sender_chat: Chat.optional(),
  business_connection_id: z.string().max(128).optional(),
  sender_business_bot: User.optional(),
  is_from_offline: z.boolean().optional(),
  message_thread_id: Id.optional(),
  is_topic_message: z.boolean().optional(),
  reply_to_message: z.looseObject({ message_id: Id }).optional(),
  text: text(4096).optional(),
  caption: text(1024).optional(),
  photo: z.array(FileRef).min(1).max(20).optional(),
  document: FileRef.optional(),
  voice: FileRef.optional(),
  audio: FileRef.optional(),
  video: FileRef.optional(),
  video_note: FileRef.optional(),
  animation: FileRef.optional(),
  sticker: FileRef.optional(),
  location: Point.optional(),
  venue: z.looseObject({ title: text(256), address: text(512), location: Point }).optional(),
  contact: z.looseObject({ phone_number: text(64), first_name: text(256), last_name: text(256).optional() }).optional(),
});

export const BusinessConnectionSchema = z.looseObject({
  id: z.string().max(128),
  user: User,
  user_chat_id: Id,
  is_enabled: z.boolean(),
  // Bot API 9.0 moved `can_reply` into `rights`.
  rights: z.looseObject({ can_reply: z.boolean().optional() }).optional(),
});

export const DeletedBusinessMessagesSchema = z.looseObject({
  business_connection_id: z.string().max(128),
  chat: Chat,
  message_ids: z.array(Id).max(1000),
});

export const ChatMemberUpdateSchema = z.looseObject({
  chat: Chat,
  new_chat_member: z.looseObject({ status: z.string().max(32) }),
});

export const UpdateSchema = z.looseObject({
  update_id: Id,
  message: MessageSchema.optional(),
  edited_message: MessageSchema.optional(),
  business_message: MessageSchema.optional(),
  edited_business_message: MessageSchema.optional(),
  business_connection: BusinessConnectionSchema.optional(),
  deleted_business_messages: DeletedBusinessMessagesSchema.optional(),
  my_chat_member: ChatMemberUpdateSchema.optional(),
});

export type TgUpdate = z.infer<typeof UpdateSchema>;
export type TgMessage = z.infer<typeof MessageSchema>;
export type TgBusinessConnection = z.infer<typeof BusinessConnectionSchema>;
export type TgDeletedMessages = z.infer<typeof DeletedBusinessMessagesSchema>;
export type TgChatMemberUpdate = z.infer<typeof ChatMemberUpdateSchema>;
```

`src/telegram/content.ts`:

```ts
import type { TgMessage } from "./schema";

export type MediaKind =
  | "photo" | "document" | "voice" | "audio" | "video" | "video_note" | "animation" | "sticker";
export type TextKind = "text" | "location" | "venue" | "contact" | "unsupported";
export type Kind = MediaKind | TextKind;

export interface Content {
  kind: Kind;
  /** Message body for text kinds, caption for media. */
  text: string | null;
  /** Set for media kinds only. We never download or upload bytes. */
  fileId: string | null;
}

export const TEXT_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
export const EDITED_SUFFIX = " ✏️ edited";

const CAPTIONABLE: readonly Kind[] = ["photo", "document", "voice", "audio", "video", "animation"];
// Order matters: an animation message also carries `document`.
const MEDIA_ORDER = ["animation", "document", "voice", "audio", "video", "video_note", "sticker"] as const;
const UNSUPPORTED = ["poll", "dice", "game", "invoice", "story", "paid_media", "giveaway", "checklist"] as const;

export const isMedia = (c: Content): boolean => c.fileId !== null;
export const isCaptionable = (kind: string): boolean => (CAPTIONABLE as readonly string[]).includes(kind);

export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max - 1);
  // Do not leave half of a surrogate pair behind.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export const textContent = (body: string): Content => ({ kind: "text", text: clip(body, TEXT_LIMIT), fileId: null });

const mapLink = (lat: number, lng: number) => `https://maps.google.com/?q=${lat},${lng}`;

/** Returns null for service messages (topic created, user joined, ...), which are never relayed. */
export function extractContent(msg: TgMessage): Content | null {
  if (msg.text !== undefined) return { kind: "text", text: msg.text, fileId: null };
  const caption = msg.caption ?? null;

  const largest = msg.photo?.[msg.photo.length - 1];
  if (largest) return { kind: "photo", text: caption, fileId: largest.file_id };

  for (const kind of MEDIA_ORDER) {
    const file = msg[kind];
    if (file) return { kind, text: isCaptionable(kind) ? caption : null, fileId: file.file_id };
  }

  // A venue message also carries `location`, so it is checked first.
  if (msg.venue) {
    const { title, address, location } = msg.venue;
    return { kind: "venue", text: `📍 ${title}\n${address}\n${mapLink(location.latitude, location.longitude)}`, fileId: null };
  }
  if (msg.location) {
    return { kind: "location", text: `📍 Location\n${mapLink(msg.location.latitude, msg.location.longitude)}`, fileId: null };
  }
  if (msg.contact) {
    const name = [msg.contact.first_name, msg.contact.last_name].filter(Boolean).join(" ");
    return { kind: "contact", text: `👤 Contact: ${name}\n${msg.contact.phone_number}`, fileId: null };
  }
  const other = UNSUPPORTED.find((key) => msg[key] !== undefined);
  return other ? { kind: "unsupported", text: `[unsupported: ${other}]`, fileId: null } : null;
}

/**
 * Puts a label on a mirrored message. Returns the messages to send in order;
 * the last one is the content itself and is the one to remember.
 */
export function withLabel(content: Content, label: string): Content[] {
  if (!isMedia(content)) {
    const joined = `${label}\n${content.text ?? ""}`;
    return joined.length <= TEXT_LIMIT ? [{ ...content, text: joined }] : [textContent(label), content];
  }
  if (isCaptionable(content.kind)) {
    const joined = content.text ? `${label}\n${content.text}` : label;
    if (joined.length <= CAPTION_LIMIT) return [{ ...content, text: joined }];
  }
  return [textContent(label), content];
}

export function markEdited(value: string | null, max: number): string {
  if (!value) return EDITED_SUFFIX.trim();
  return clip(value, max - EDITED_SUFFIX.length) + EDITED_SUFFIX;
}
```

`src/telegram/port.ts`:

```ts
import type { Content } from "./content";

export interface SendOptions {
  businessConnectionId?: string;
  threadId?: number;
  replyTo?: number;
  silent?: boolean;
}

export interface ConnectionInfo {
  ownerUserId: number;
  ownerChatId: number;
  canReply: boolean;
  isEnabled: boolean;
}

export type Reaction = "👍" | "👎";

/** Everything the relay needs from Telegram. Tests use a fake; production uses grammY. */
export interface TelegramPort {
  send(chatId: number, content: Content, options?: SendOptions): Promise<number>;
  editText(chatId: number, messageId: number, text: string, businessConnectionId?: string): Promise<void>;
  editCaption(chatId: number, messageId: number, caption: string, businessConnectionId?: string): Promise<void>;
  editMedia(chatId: number, messageId: number, content: Content, caption: string): Promise<void>;
  react(chatId: number, messageId: number, emoji: Reaction): Promise<void>;
  createTopic(chatId: number, name: string): Promise<number>;
  closeTopic(chatId: number, threadId: number): Promise<void>;
  reopenTopic(chatId: number, threadId: number): Promise<void>;
  deleteTopic(chatId: number, threadId: number): Promise<void>;
  pin(chatId: number, messageId: number): Promise<void>;
  getBusinessConnection(id: string): Promise<ConnectionInfo>;
  leaveChat(chatId: number): Promise<void>;
}

/** Telegram answered with an error. Any other thrown error means the outcome is unknown. */
export class TelegramError extends Error {
  constructor(
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`tg:${code} ${description}`);
    this.name = "TelegramError";
  }
}

export const isRateLimit = (e: unknown): e is TelegramError => e instanceof TelegramError && e.code === 429;
/** Telegram definitely did not perform the call. */
export const isRefusal = (e: unknown): e is TelegramError => e instanceof TelegramError && e.code < 500;
export const isThreadMissing = (e: unknown): boolean =>
  e instanceof TelegramError && /message thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(e.description);
export const isNotModified = (e: unknown): boolean =>
  e instanceof TelegramError && /not modified|TOPIC_NOT_MODIFIED/i.test(e.description);

/** A log-safe description. Unknown errors are reduced to their class name. */
export function describeError(e: unknown): string {
  if (e instanceof TelegramError || (e instanceof Error && e.name === "DbError")) return e.message.slice(0, 200);
  return e instanceof Error ? e.name : "unknown";
}
```

`src/telegram/api.ts`:

```ts
import { Api, GrammyError } from "grammy";
import type { Content } from "./content";
import { TelegramError, type SendOptions, type TelegramPort } from "./port";

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GrammyError) throw new TelegramError(e.error_code, e.description, e.parameters.retry_after);
    throw e;
  }
}

function sendOne(api: Api, chatId: number, content: Content, o: SendOptions) {
  const common = {
    business_connection_id: o.businessConnectionId,
    message_thread_id: o.threadId,
    disable_notification: o.silent,
    reply_parameters: o.replyTo ? { message_id: o.replyTo, allow_sending_without_reply: true } : undefined,
  };
  // No parse_mode anywhere: user text must never be read as markup.
  const withCaption = { ...common, caption: content.text ?? undefined };
  const file = content.fileId ?? "";
  switch (content.kind) {
    case "photo": return api.sendPhoto(chatId, file, withCaption);
    case "document": return api.sendDocument(chatId, file, withCaption);
    case "voice": return api.sendVoice(chatId, file, withCaption);
    case "audio": return api.sendAudio(chatId, file, withCaption);
    case "video": return api.sendVideo(chatId, file, withCaption);
    case "animation": return api.sendAnimation(chatId, file, withCaption);
    case "video_note": return api.sendVideoNote(chatId, file, common);
    case "sticker": return api.sendSticker(chatId, file, common);
    default:
      return api.sendMessage(chatId, content.text ?? "", { ...common, link_preview_options: { is_disabled: true } });
  }
}

export function createTelegram(token: string): TelegramPort {
  const api = new Api(token);
  return {
    send: (chatId, content, options = {}) => call(async () => (await sendOne(api, chatId, content, options)).message_id),
    editText: (chatId, messageId, text, businessConnectionId) =>
      call(async () => {
        await api.editMessageText(chatId, messageId, text, {
          business_connection_id: businessConnectionId,
          link_preview_options: { is_disabled: true },
        });
      }),
    editCaption: (chatId, messageId, caption, businessConnectionId) =>
      call(async () => {
        await api.editMessageCaption(chatId, messageId, { caption, business_connection_id: businessConnectionId });
      }),
    editMedia: (chatId, messageId, content, caption) =>
      call(async () => {
        const type = content.kind as "photo" | "document" | "audio" | "video" | "animation";
        await api.editMessageMedia(chatId, messageId, { type, media: content.fileId ?? "", caption });
      }),
    react: (chatId, messageId, emoji) =>
      call(async () => {
        await api.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji }]);
      }),
    createTopic: (chatId, name) => call(async () => (await api.createForumTopic(chatId, name)).message_thread_id),
    closeTopic: (chatId, threadId) => call(async () => { await api.closeForumTopic(chatId, threadId); }),
    reopenTopic: (chatId, threadId) => call(async () => { await api.reopenForumTopic(chatId, threadId); }),
    deleteTopic: (chatId, threadId) => call(async () => { await api.deleteForumTopic(chatId, threadId); }),
    pin: (chatId, messageId) => call(async () => { await api.pinChatMessage(chatId, messageId, { disable_notification: true }); }),
    getBusinessConnection: (id) =>
      call(async () => {
        const c = await api.getBusinessConnection(id);
        return {
          ownerUserId: c.user.id,
          ownerChatId: c.user_chat_id,
          canReply: c.rights?.can_reply === true,
          isEnabled: c.is_enabled,
        };
      }),
    leaveChat: (chatId) => call(async () => { await api.leaveChat(chatId); }),
  };
}
```

`src/telegram/updates.ts`:

```ts
/** The only update types Telegram is asked to deliver. */
export const ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
  "my_chat_member",
] as const;
```

- [ ] **Step 4: Verify**

Run: `npm test` → 19 passed. `npm run typecheck` → no output.

- [ ] **Step 5: Commit**

```bash
git add src/telegram tests
git commit -m "feat: Telegram schemas, content mapper and API port"
```

---

### Task 3: Id discovery and verification spikes (owner needed)

**Files:**
- Create: `scripts/env.ts`, `scripts/discover-ids.ts`, `scripts/spikes.ts`, `docs/spikes.md`

**Interfaces:**
- Consumes: `createTelegram`, `extractContent`, `textContent`, `TelegramError`, `UpdateSchema`, `ALLOWED_UPDATES` (Task 2).
- Produces: `required(name): string` for scripts; recorded spike results.

- [ ] **Step 1: Write the scripts**

`scripts/env.ts`:

```ts
/** Reads a required value from .env (loaded by `tsx --env-file=.env`). */
export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing ${name} in .env`);
    process.exit(1);
  }
  return value;
}
```

`scripts/discover-ids.ts`:

```ts
/**
 * Finds the numeric ids that go into .env. Works only before a webhook is set.
 * Prints ids and names, never message text.
 */
import { Api } from "grammy";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { required } from "./env";

const LISTEN_MS = 3 * 60_000;
const api = new Api(required("BOT_TOKEN"));

if ((await api.getWebhookInfo()).url) {
  console.error("A webhook is already set. Remove it first: npm run webhook:set -- --delete");
  process.exit(1);
}
const me = await api.getMe();
console.log(`Bot @${me.username} (id ${me.id}) · Business Mode: ${me.can_connect_to_business ? "on" : "OFF"}`);
console.log(`Listening for ${LISTEN_MS / 60_000} minutes. Now:
  1. the owner sends any message inside a topic of the test group
  2. the owner re-saves the bot under Settings > Telegram Business > Chatbots
  3. the tester sends the owner a message
`);

const seen = new Set<string>();
const report = (line: string) => {
  if (!seen.has(line)) console.log(line);
  seen.add(line);
};

let offset = 0;
const end = Date.now() + LISTEN_MS;
while (Date.now() < end) {
  const updates = await api.getUpdates({ offset, timeout: 20, allowed_updates: ALLOWED_UPDATES });
  for (const u of updates) {
    offset = u.update_id + 1;
    const group = u.message;
    if (group && group.chat.type === "supergroup") {
      report(`GROUP  id ${group.chat.id}  "${group.chat.title}"  topics: ${group.chat.is_forum ? "on" : "OFF"}`);
      if (group.from) report(`MEMBER id ${group.from.id}  ${group.from.first_name}`);
    }
    if (u.business_connection) {
      const c = u.business_connection;
      report(`OWNER  id ${c.user.id}  ${c.user.first_name}  can reply: ${c.rights?.can_reply === true}  enabled: ${c.is_enabled}`);
    }
    const business = u.business_message;
    if (business?.from) report(`BUSINESS CHAT id ${business.chat.id}  sender ${business.from.id} ${business.from.first_name}`);
  }
}
console.log("Done. Put the ids into .env: OWNER_USER_ID, TEAM_GROUP_ID (test group), ALLOWED_CUSTOMER_IDS (tester).");
```

`scripts/spikes.ts`:

```ts
/**
 * Spikes S1-S7: confirms what Telegram really does, on the disposable group,
 * before anything is deployed. Run `npm run spike`, and 24 h after the tester's
 * last message `npm run spike -- --expired`. Prints no message text.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Api } from "grammy";
import { createTelegram } from "../src/telegram/api";
import { extractContent, textContent } from "../src/telegram/content";
import { TelegramError } from "../src/telegram/port";
import { UpdateSchema } from "../src/telegram/schema";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { required } from "./env";

const STATE = ".spike-state.json";
const LISTEN_MS = 10 * 60_000;

const token = required("BOT_TOKEN");
const botId = Number(token.split(":")[0]);
const group = Number(required("TEAM_GROUP_ID"));
const owner = Number(required("OWNER_USER_ID"));
const testers = required("ALLOWED_CUSTOMER_IDS");
if (!/^\d+$/.test(testers)) {
  console.error("Spikes need exactly one tester id in ALLOWED_CUSTOMER_IDS (never *).");
  process.exit(1);
}
const tester = Number(testers);
const api = new Api(token);
const tg = createTelegram(token);

async function attempt<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    const result = await run();
    console.log(`OK    ${label}`);
    return result;
  } catch (e) {
    console.log(`FAIL  ${label}  ${e instanceof TelegramError ? e.message : (e as Error).name}`);
    return undefined;
  }
}
const pause = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

if (process.argv.includes("--expired")) {
  const state = JSON.parse(readFileSync(STATE, "utf8")) as { connectionId: string; lastInboundAt: number };
  const hours = (Date.now() / 1000 - state.lastInboundAt) / 3600;
  console.log(`Tester last wrote ${hours.toFixed(1)} h ago.`);
  if (hours < 24) console.log("Not yet 24 h: this run does not answer S3.");
  await attempt("S3 send after the window (a FAIL line here is the expected answer)", () =>
    tg.send(tester, textContent("24 h window test"), { businessConnectionId: state.connectionId }));
  process.exit(0);
}

if ((await api.getWebhookInfo()).url) {
  console.error("A webhook is set. Spikes run before the webhook: npm run webhook:set -- --delete");
  process.exit(1);
}
const chat = await api.getChat(group);
console.log(`Test group: "${"title" in chat ? chat.title : group}". Ctrl+C now if that is the real group.`);
await pause(8);

const topic = await attempt("S5 create topic", () => tg.createTopic(group, "spike"));
if (!topic) process.exit(1);
const first = await attempt("S5 post into topic", () => tg.send(group, textContent("spike topic"), { threadId: topic }));
if (first) {
  await attempt("S6 react 👍", () => tg.react(group, first, "👍"));
  await attempt("S6 react 👎", () => tg.react(group, first, "👎"));
  await attempt("S5 pin message", () => tg.pin(group, first));
}
await attempt("S5 close topic", () => tg.closeTopic(group, topic));
await attempt("S5 bot posts in closed topic", () => tg.send(group, textContent("bot in closed topic"), { threadId: topic }));
console.log("S5 closed for 45 s: try typing there as a regular member, then as an admin. Note what each can do.");
await pause(45);
await attempt("S5 reopen topic", () => tg.reopenTopic(group, topic));

const doomed = await attempt("S7 create a second topic", () => tg.createTopic(group, "spike-delete"));
if (doomed) {
  await attempt("S7 delete it (needs Delete Messages right)", () => tg.deleteTopic(group, doomed));
  await attempt("S7 send into the deleted topic (expect FAIL with 'message thread not found')", () =>
    tg.send(group, textContent("ghost"), { threadId: doomed }));
}

console.log(`
Listening for ${LISTEN_MS / 60_000} minutes:
  a) tester -> owner: text, photo, document, voice, video note, sticker
  b) owner's phone -> tester: one text
  c) in the "spike" topic: send text, photo, voice, sticker
`);

let offset = 0;
let connectionId = "";
let lastCustomerMessage: number | undefined;
const end = Date.now() + LISTEN_MS;
while (Date.now() < end) {
  const updates = await api.getUpdates({ offset, timeout: 20, allowed_updates: ALLOWED_UPDATES });
  for (const raw of updates) {
    offset = raw.update_id + 1;
    const parsed = UpdateSchema.safeParse(raw);
    if (!parsed.success) {
      console.log(`FAIL  schema rejected update ${raw.update_id}: ${parsed.error.issues[0]?.path.join(".")}`);
      continue;
    }
    const update = parsed.data;
    const business = update.business_message;
    if (business && business.chat.id === tester) {
      const content = extractContent(business);
      if (business.sender_business_bot) {
        console.log(`OK    S2 our own send echoed back, sender_business_bot is us: ${business.sender_business_bot.id === botId}`);
      } else if (business.from?.id === owner) {
        console.log("OK    S2 a message typed on the owner's phone arrived");
      } else if (content) {
        connectionId = business.business_connection_id!;
        lastCustomerMessage = business.message_id;
        writeFileSync(STATE, JSON.stringify({ connectionId, lastInboundAt: business.date }));
        await attempt(`S1 customer ${content.kind} -> group topic by file_id`, () => tg.send(group, content, { threadId: topic }));
      }
    }
    const message = update.message;
    if (message?.chat.id === group && message.message_thread_id === topic && message.from && !message.from.is_bot) {
      const content = extractContent(message);
      if (!content) continue;
      if (!connectionId) {
        console.log("      have the tester write to the owner first");
        continue;
      }
      const sent = await attempt(`S1+S4 group ${content.kind} -> customer, as a reply`, () =>
        tg.send(tester, content, { businessConnectionId: connectionId, replyTo: lastCustomerMessage }));
      if (sent && content.kind === "text") {
        await attempt("S4 edit through the business connection", () =>
          tg.editText(tester, sent, `${content.text} (edited)`, connectionId));
      }
    }
  }
}
console.log("Done. Record every OK/FAIL in docs/spikes.md.");
```

- [ ] **Step 2: Create the results sheet**

`docs/spikes.md`:

```markdown
# Spike results

Record OK or FAIL, the date, and the exact Telegram error text where there is one.

| Spike | Question | Result | If it fails |
|---|---|---|---|
| S1 | Can a business-chat file_id be re-sent to the group, and a group file_id to the customer? | | Stop: relaying without downloading files is not possible; redesign with the owner |
| S2 | Do the owner's phone messages arrive, and do our sends echo with sender_business_bot? | | Phone messages missing: drop that feature. Echo without sender_business_bot: dedupe on stored ids before mirroring |
| S3 | Is a send refused after 24 h, and with what error? | | If it succeeds, stop and review the window rules with the owner |
| S4 | Do reply_parameters and edits work through the connection? | | Remove the failing feature from outbound/edits and its tests |
| S5 | Topic create, close, reopen; what can members and admins do in a closed topic? | | Fix bot rights; adjust spec §6.5 |
| S6 | May the bot react with 👍 and 👎? | | Replace reactions with a short reply note |
| S7 | Does sending into a deleted topic fail with "message thread not found"? | | Update isThreadMissing and its test to the real text. If the send lands in General instead, check the returned thread id |
```

- [ ] **Step 3: Type check and commit**

Run: `npm run typecheck` → no output.

```bash
git add scripts docs/spikes.md
git commit -m "chore: add id discovery and Telegram verification spikes"
```

- [ ] **Step 4: Owner gates**

Confirm every item under "Open: before the spikes" in `docs/owner-gates.md`. The Chatbots setting must be limited to the tester's chat **before** discovery, so no real customer appears.

- [ ] **Step 5: Discover ids**

Run: `npm run discover` and do the three actions it prints.
Expected: `GROUP`, `MEMBER`, `OWNER` and `BUSINESS CHAT` lines. Write `OWNER_USER_ID`, `TEAM_GROUP_ID` (the **test** group) and `ALLOWED_CUSTOMER_IDS` (the tester's id) into `.env`. These ids are not secrets; the keys are, so do not print the file.

- [ ] **Step 6: Run the spikes**

Run: `npm run spike -- --group "<test group title>"` in the background (it takes about 11 minutes) and relay its prompts to the owner as they appear, or ask the owner to run it in the VS Code terminal and paste the output. The script refuses unless the title matches the real title of the group `TEAM_GROUP_ID` points to, and it refuses without `--group`; nothing is sent in that case. It prints no message text or secrets.
Expected: `OK` for S1, S2, S4, S5, S6; `FAIL ... message thread not found` for the final S7 line.

- [ ] **Step 7: Run S3 a day later**

At least 24 h after the tester's last message, run: `npm run spike -- --expired`
Before 24 h the script exits without sending anything, so running it early is safe but does not answer S3. It refuses if the saved state belongs to a different tester id.
Expected: `FAIL` with Telegram's refusal. Record the error text.

- [ ] **Step 8: Record and gate**

Fill in `docs/spikes.md`. Any unexpected result: apply the "If it fails" column and update the spec **before** continuing. Commit:

```bash
git add docs/spikes.md
git commit -m "docs: record spike results"
```

---

### Task 4: Webhook authentication and routing

**Files:**
- Create: `src/security/equal.ts`, `src/security/webhook.ts`, `src/telegram/route.ts`
- Test: `tests/security.test.ts`

**Interfaces:**
- Consumes: `Config`, `UpdateSchema`, `TgUpdate`, `extractContent`.
- Produces: `constantTimeEqual(a, b): Promise<boolean>`; `readWebhookRequest(request, config): Promise<WebhookResult>` where `WebhookResult = { ok: true; update: TgUpdate | null } | { ok: false; status }`; `MAX_BODY_BYTES`; `routeUpdate(update, config): string | null` (keys `c:<chat>`, `t:<thread>`, `sys`); `TELEGRAM_SERVICE_CHAT`.

- [ ] **Step 1: Write the failing test**

`tests/security.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { constantTimeEqual } from "../src/security/equal";
import { MAX_BODY_BYTES, readWebhookRequest } from "../src/security/webhook";
import { TELEGRAM_SERVICE_CHAT, routeUpdate } from "../src/telegram/route";
import { CUSTOMER, GROUP, customerMessage, teamMessage, testConfig } from "./helpers/fixtures";

const url = `https://x.workers.dev/webhook/${testConfig.webhookPathToken}`;
const request = (over: { url?: string; secret?: string; body?: string; method?: string } = {}) =>
  new Request(over.url ?? url, {
    method: over.method ?? "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": over.secret ?? testConfig.webhookSecret },
    body: over.method === "GET" ? undefined : (over.body ?? JSON.stringify({ update_id: 1 })),
  });

describe("webhook authentication", () => {
  it("compares secrets", async () => {
    expect(await constantTimeEqual("abc", "abc")).toBe(true);
    expect(await constantTimeEqual("abc", "abd")).toBe(false);
    expect(await constantTimeEqual("abc", "abcd")).toBe(false);
  });

  it("accepts Telegram", async () => {
    expect(await readWebhookRequest(request(), testConfig)).toMatchObject({ ok: true, update: { update_id: 1 } });
  });

  it.each([
    ["a wrong path", { url: "https://x.workers.dev/webhook/guess" }, 404],
    ["a GET", { method: "GET" }, 404],
    ["a wrong secret", { secret: "nope" }, 401],
    ["a missing secret", { secret: "" }, 401],
    ["an oversize body", { body: "x".repeat(MAX_BODY_BYTES + 1) }, 413],
    ["broken JSON", { body: "{" }, 400],
  ])("rejects %s", async (_name, over, status) => {
    expect(await readWebhookRequest(request(over), testConfig)).toEqual({ ok: false, status });
  });

  it("acknowledges but ignores a shape it does not understand", async () => {
    expect(await readWebhookRequest(request({ body: '{"update_id":"x"}' }), testConfig)).toEqual({ ok: true, update: null });
  });
});

describe("routing", () => {
  it("queues business messages per customer and team messages per topic", () => {
    expect(routeUpdate({ update_id: 1, business_message: customerMessage() }, testConfig)).toBe(`c:${CUSTOMER}`);
    expect(routeUpdate({ update_id: 1, message: teamMessage(42) }, testConfig)).toBe("t:42");
  });

  it("drops other groups, the General topic and unknown update types", () => {
    expect(routeUpdate({ update_id: 1, message: teamMessage(42, { chat: { id: -100777, type: "supergroup" } }) }, testConfig)).toBeNull();
    expect(routeUpdate({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: GROUP, type: "supergroup" } } }, testConfig)).toBeNull();
    expect(routeUpdate({ update_id: 1 }, testConfig)).toBeNull();
  });

  it("never touches Telegram's service chat, which carries login codes", () => {
    const code = customerMessage({ chat: { id: TELEGRAM_SERVICE_CHAT, type: "private" } });
    expect(routeUpdate({ update_id: 1, business_message: code }, testConfig)).toBeNull();
  });

  it("drops service messages and other bots in topics, but keeps anonymous admins", () => {
    const bot = { id: 5, is_bot: true, first_name: "b" };
    expect(routeUpdate({ update_id: 1, message: teamMessage(42, { text: undefined }) }, testConfig)).toBeNull();
    expect(routeUpdate({ update_id: 1, message: teamMessage(42, { from: bot }) }, testConfig)).toBeNull();
    const anonymous = teamMessage(42, { from: bot, sender_chat: { id: GROUP, type: "supergroup" } });
    expect(routeUpdate({ update_id: 1, message: anonymous }, testConfig)).toBe("t:42");
  });

  it("in test mode, drops every other customer before anything is stored", () => {
    const testing = { ...testConfig, allowedCustomerIds: [CUSTOMER] };
    expect(routeUpdate({ update_id: 1, business_message: customerMessage() }, testing)).toBe(`c:${CUSTOMER}`);
    const stranger = customerMessage({ chat: { id: 777, type: "private" } });
    expect(routeUpdate({ update_id: 1, business_message: stranger }, testing)).toBeNull();
    expect(routeUpdate(
      { update_id: 1, deleted_business_messages: { business_connection_id: "c", chat: { id: 777, type: "private" }, message_ids: [1] } },
      testing)).toBeNull();
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/security/equal`.

- [ ] **Step 3: Implement**

`src/security/equal.ts`:

```ts
/** Compares two secrets in time that does not depend on where they differ. */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
```

`src/security/webhook.ts`:

```ts
import type { Config } from "../config";
import { UpdateSchema, type TgUpdate } from "../telegram/schema";
import { constantTimeEqual } from "./equal";

export const MAX_BODY_BYTES = 1_000_000;

export type WebhookResult =
  | { ok: true; update: TgUpdate | null }
  | { ok: false; status: 400 | 401 | 404 | 413 };

export async function readWebhookRequest(request: Request, config: Config): Promise<WebhookResult> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || !(await constantTimeEqual(path, `/webhook/${config.webhookPathToken}`))) {
    return { ok: false, status: 404 };
  }
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!(await constantTimeEqual(header, config.webhookSecret))) return { ok: false, status: 401 };

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return { ok: false, status: 413 };
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return { ok: false, status: 413 };

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { ok: false, status: 400 };
  }
  // The caller is authenticated Telegram. A shape we do not understand is
  // acknowledged and ignored, otherwise Telegram would redeliver it forever.
  const parsed = UpdateSchema.safeParse(json);
  return { ok: true, update: parsed.success ? parsed.data : null };
}
```

`src/telegram/route.ts`:

```ts
import type { Config } from "../config";
import { extractContent } from "./content";
import type { TgUpdate } from "./schema";

/** Telegram's own service chat. It carries login codes and must never reach a group. */
export const TELEGRAM_SERVICE_CHAT = 777000;

/**
 * Decides whether an update matters and which queue it belongs to.
 * Updates sharing a key are processed one at a time, in order.
 * null = ignore, and do not even store it.
 */
export function routeUpdate(update: TgUpdate, config: Config): string | null {
  const business = update.business_message ?? update.edited_business_message ?? update.deleted_business_messages;
  if (business) {
    const chatId = business.chat.id;
    if (chatId === TELEGRAM_SERVICE_CHAT) return null;
    if (config.allowedCustomerIds !== "*" && !config.allowedCustomerIds.includes(chatId)) return null;
    return `c:${chatId}`;
  }

  const group = update.message ?? update.edited_message;
  if (group) {
    if (group.chat.id !== config.teamGroupId || !group.is_topic_message || !group.message_thread_id) return null;
    // Other bots are ignored, except anonymous admins, who get told why nothing was sent.
    if (group.from?.is_bot && group.sender_chat?.id !== group.chat.id) return null;
    // Service messages (topic closed, message pinned, ...) carry nothing to relay.
    if (!extractContent(group)) return null;
    return `t:${group.message_thread_id}`;
  }

  return update.business_connection || update.my_chat_member ? "sys" : null;
}
```

- [ ] **Step 4: Verify**

Run: `npm test` → 33 passed. `npm run typecheck` → no output.

- [ ] **Step 5: Commit**

```bash
git add src/security src/telegram/route.ts tests/security.test.ts
git commit -m "feat: authenticate webhooks and drop irrelevant updates before storage"
```

---

### Task 5: Database

**Files:**
- Create: `supabase/migrations/20261202000000_init.sql`, `src/db/repo.ts`, `src/db/supabase.ts`
- Test: `tests/db.test.ts`, helper `tests/helpers/db.ts`

**Interfaces:**
- Produces: `type RpcClient = (fn, args) => Promise<unknown>`; `class Repo` with `enqueueUpdate, claimNext, completeUpdate, failUpdate, dueChatKeys, getConnection, upsertConnection, inboundContext, findCustomerByChat, findCustomerByThread, setTopic, setInfoMessage, expiredCustomers, markClosed, findByCustomerMsg, findByGroupMsg, recordMessage, reserveOutbound, finishOutbound, releaseOutbound, updateMessage, configGet, configSetIfAbsent, configDelete, purge`; types `Customer, Connection, StoredMessage, NewMessage, InboundContext, Job, Claim`; `supabaseRpc(url, key): RpcClient`; `createTestDb()`.

- [ ] **Step 1: Write the test helper and the failing test**

`tests/helpers/db.ts`:

```ts
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { Repo, type RpcClient } from "../../src/db/repo";

const MIGRATIONS = join(process.cwd(), "supabase", "migrations");

/** A real Postgres in memory, running the real migrations. */
export async function createTestDb() {
  const db = new PGlite();
  // Supabase provides these roles; plain Postgres does not.
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls;");
  for (const file of readdirSync(MIGRATIONS).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
  const rpc: RpcClient = async (fn, args) => {
    const names = Object.keys(args);
    const params = names.map((name, i) => `${name} => $${i + 1}`).join(", ");
    const values = names.map((name) => {
      const v = args[name];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : (v ?? null);
    });
    const result = await db.query<{ r: unknown }>(`select public.${fn}(${params}) as r`, values);
    return result.rows[0]?.r ?? null;
  };
  const reset = async () => {
    await db.exec(
      "truncate public.th_messages, public.th_customers, public.th_inbound_updates, public.th_business_connections, public.th_app_config restart identity",
    );
  };
  return { db, rpc, repo: new Repo(rpc), reset };
}

export type TestDb = Awaited<ReturnType<typeof createTestDb>>;
```

`tests/db.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./helpers/db";

let t: TestDb;
beforeAll(async () => { t = await createTestDb(); });
beforeEach(async () => { await t.reset(); });

const NOW = 1_800_000_000;
const user = { id: 555, first_name: "Dara", username: "dara" };
const context = (over: Partial<Parameters<TestDb["repo"]["inboundContext"]>[0]> = {}) =>
  t.repo.inboundContext({
    groupId: -1001, connectionId: "c1", chatId: 555, user, messageTs: NOW, customerMsgId: 1,
    replyTo: null, floodLimit: 30, now: NOW, ...over,
  });
const record = (customerId: string, id: number) =>
  t.repo.recordMessage({
    customer_id: customerId, direction: "in", customer_msg_id: id, group_msg_id: 900 + id,
    sender_telegram_id: 555, kind: "text", text: "x", file_id: null,
  }, NOW);

describe("update queue", () => {
  it("stores an update once", async () => {
    expect(await t.repo.enqueueUpdate(1, "c:1", { update_id: 1 }, NOW)).toBe(true);
    expect(await t.repo.enqueueUpdate(1, "c:1", { update_id: 1 }, NOW)).toBe(false);
  });

  it("hands out one update per chat at a time, oldest first", async () => {
    await t.repo.enqueueUpdate(2, "c:1", { update_id: 2 }, NOW);
    await t.repo.enqueueUpdate(1, "c:1", { update_id: 1 }, NOW);
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ update_id: 1 });
    expect(await t.repo.claimNext("c:1", NOW)).toEqual({ busy: true });
    await t.repo.completeUpdate(1);
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ update_id: 2 });
  });

  it("reclaims an update whose worker died", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    expect(await t.repo.claimNext("c:1", NOW + 61)).toMatchObject({ attempts: 2 });
  });

  it("makes later updates wait while the oldest one backs off", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.enqueueUpdate(2, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.failUpdate(1, "boom", NOW + 100, true, 5);
    expect(await t.repo.claimNext("c:1", NOW + 50)).toBeNull();
    expect(await t.repo.dueChatKeys(NOW + 50, 10)).toEqual([]);
    expect(await t.repo.dueChatKeys(NOW + 100, 10)).toEqual(["c:1"]);
  });

  it("declares an update dead after the last attempt and moves on", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.enqueueUpdate(2, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    expect(await t.repo.failUpdate(1, "boom", NOW, true, 1)).toEqual({ dead: true });
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ update_id: 2 });
  });

  it("does not count a rate-limited attempt", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.failUpdate(1, "429", NOW, false, 5);
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ attempts: 1 });
  });

  it("drops the payload once done", async () => {
    await t.repo.enqueueUpdate(1, "c:1", { private: "x" }, NOW);
    await t.repo.completeUpdate(1);
    const rows = await t.db.query<{ payload: unknown }>("select payload from public.th_inbound_updates");
    expect(rows.rows[0]?.payload).toBeNull();
  });
});

describe("customers", () => {
  it("creates once and keeps the topic across a reconnect", async () => {
    const first = await context();
    await t.repo.setTopic(first.customer.id, 42, "open");
    const second = await context({ connectionId: "c2", customerMsgId: 2 });
    expect(second.customer.id).toBe(first.customer.id);
    expect(second.customer.thread_id).toBe(42);
    expect(second.customer.business_connection_id).toBe("c2");
  });

  it("sets a 24 h window that an old delayed message cannot move back", async () => {
    await context();
    const late = await context({ messageTs: NOW - 5000, customerMsgId: 2 });
    expect(late.customer.window_expires_at).toBe(NOW + 86_400);
  });

  it("flags duplicates and maps reply targets", async () => {
    const { customer } = await context();
    await record(customer.id, 1);
    expect((await context()).duplicate).toBe(true);
    expect((await context({ customerMsgId: 2, replyTo: 1 })).reply_group_msg_id).toBe(901);
  });

  it("raises the flood flag past the limit and alerts once per minute", async () => {
    const { customer } = await context();
    await record(customer.id, 1);
    await record(customer.id, 2);
    expect(await context({ customerMsgId: 3, floodLimit: 2 })).toMatchObject({ flood: true, flood_alert: true });
    expect(await context({ customerMsgId: 4, floodLimit: 2 })).toMatchObject({ flood: true, flood_alert: false });
    expect(await context({ customerMsgId: 5, floodLimit: 2, now: NOW + 61 })).toMatchObject({ flood: false });
  });

  it("lists expired open topics for this group only, and refuses to close a revived one", async () => {
    const { customer } = await context();
    await t.repo.setTopic(customer.id, 42, "open");
    expect(await t.repo.expiredCustomers(-1001, NOW + 86_399, 10)).toEqual([]);
    expect(await t.repo.expiredCustomers(-1002, NOW + 86_400, 10)).toEqual([]);
    expect(await t.repo.expiredCustomers(-1001, NOW + 86_400, 10)).toHaveLength(1);
    await context({ messageTs: NOW + 86_400, customerMsgId: 2 });
    expect(await t.repo.markClosed(customer.id, NOW + 86_400)).toBe(false);
  });
});

describe("outbound reservation", () => {
  it("lets only the first attempt send", async () => {
    const { customer } = await context();
    const input = { customerId: customer.id, groupMsgId: 77, senderId: 1, kind: "text", text: "yo", fileId: null, now: NOW };
    expect((await t.repo.reserveOutbound(input)).state).toBe("reserved");
    expect(await t.repo.reserveOutbound(input)).toMatchObject({ state: "exists", message: { status: "sending" } });
  });
});

describe("config, retention and access", () => {
  it("returns the first value written", async () => {
    expect(await t.repo.configSetIfAbsent("k", "1")).toBe("1");
    expect(await t.repo.configSetIfAbsent("k", "2")).toBe("1");
    expect(await t.repo.configGet("missing")).toBeNull();
  });

  it("returns null, not an empty object, for a missing row", async () => {
    expect(await t.repo.getConnection("nope")).toBeNull();
    expect(await t.repo.findCustomerByChat(-1001, 1)).toBeNull();
    expect(await t.repo.claimNext("c:none", NOW)).toBeNull();
  });

  it("purges old rows only", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW - 8 * 86_400);
    await t.repo.enqueueUpdate(2, "c:1", {}, NOW);
    expect(await t.repo.purge(NOW)).toEqual({ messages: 0, updates: 1 });
  });

  it("denies the public roles any access", async () => {
    await t.db.exec("set role anon");
    try {
      await expect(t.db.query("select * from public.th_customers")).rejects.toThrow(/permission denied/);
      await expect(t.db.query("select public.th_config_get('k')")).rejects.toThrow(/permission denied/);
    } finally {
      await t.db.exec("reset role");
    }
  });

  it("has row level security on every table", async () => {
    const result = await t.db.query(
      "select relname from pg_class where relkind = 'r' and relname like 'th\\_%' and not relrowsecurity",
    );
    expect(result.rows).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../../src/db/repo`.

- [ ] **Step 3: Write the migration**

`supabase/migrations/20261202000000_init.sql`:

```sql
-- TelegramHub schema. Everything is prefixed th_ so it can live in an existing project.
-- RLS is on with zero policies: only the service role (the Worker) can read or write.
-- All functions take the time as unix seconds (p_now) so behaviour is testable.

create table public.th_app_config (
  key text primary key,
  value text not null
);

create table public.th_business_connections (
  id text primary key,
  owner_user_id bigint not null,
  owner_chat_id bigint not null,
  can_reply boolean not null,
  is_enabled boolean not null,
  updated_at timestamptz not null
);

create table public.th_customers (
  id uuid primary key default gen_random_uuid(),
  group_id bigint not null,
  business_connection_id text not null,
  chat_id bigint not null,
  telegram_user_id bigint not null,
  first_name text not null,
  last_name text,
  username text,
  language_code text,
  thread_id bigint,
  topic_state text not null default 'creating' check (topic_state in ('creating', 'open', 'closed')),
  info_message_id bigint,
  last_inbound_at timestamptz not null,
  window_expires_at timestamptz not null,
  flood_alerted_at timestamptz,
  created_at timestamptz not null,
  -- Keyed by chat, not by connection id: reconnecting the bot must reuse the topic.
  unique (group_id, chat_id),
  unique (group_id, thread_id)
);
create index th_customers_expiry on public.th_customers (group_id, topic_state, window_expires_at);

create table public.th_messages (
  id bigint generated always as identity primary key,
  customer_id uuid not null references public.th_customers (id) on delete cascade,
  direction text not null check (direction in ('in', 'out', 'owner_phone')),
  customer_msg_id bigint,
  group_msg_id bigint,
  sender_telegram_id bigint,
  kind text not null,
  text text,
  file_id text,
  status text not null check (status in ('sending', 'sent', 'failed', 'dropped')),
  error text,
  created_at timestamptz not null,
  unique (customer_id, customer_msg_id),
  unique (customer_id, group_msg_id)
);
create index th_messages_recent on public.th_messages (customer_id, created_at);
create index th_messages_created on public.th_messages (created_at);

create table public.th_inbound_updates (
  update_id bigint primary key,
  chat_key text not null,
  payload jsonb,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'failed', 'dead')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null,
  locked_until timestamptz,
  last_error text,
  received_at timestamptz not null
);
create index th_inbound_open on public.th_inbound_updates (chat_key, update_id)
  where status in ('pending', 'processing', 'failed');
create index th_inbound_received on public.th_inbound_updates (received_at);

alter table public.th_app_config enable row level security;
alter table public.th_business_connections enable row level security;
alter table public.th_customers enable row level security;
alter table public.th_messages enable row level security;
alter table public.th_inbound_updates enable row level security;

-- Queue ----------------------------------------------------------------------

create function public.th_enqueue_update(p_update_id bigint, p_chat_key text, p_payload jsonb, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_inbound_updates (update_id, chat_key, payload, next_attempt_at, received_at)
  values (p_update_id, p_chat_key, p_payload, to_timestamp(p_now), to_timestamp(p_now))
  on conflict (update_id) do nothing;
  return to_jsonb(found);
end $$;

-- Hands out the oldest unfinished update of a chat. Returns {busy: true} while
-- someone else is working on it, and null if there is nothing to do yet
-- (empty, or backing off). This is what keeps a chat in order.
create function public.th_claim_next(p_chat_key text, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare v public.th_inbound_updates%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext(p_chat_key));
  select * into v from public.th_inbound_updates
    where chat_key = p_chat_key and status in ('pending', 'processing', 'failed')
    order by update_id limit 1;
  if not found then return null; end if;
  if v.status = 'processing' and v.locked_until > to_timestamp(p_now) then
    return jsonb_build_object('busy', true);
  end if;
  if v.next_attempt_at > to_timestamp(p_now) then return null; end if;
  update public.th_inbound_updates
    set status = 'processing', attempts = attempts + 1, locked_until = to_timestamp(p_now + 60)
    where update_id = v.update_id
    returning * into v;
  return jsonb_build_object('update_id', v.update_id, 'payload', v.payload, 'attempts', v.attempts);
end $$;

create function public.th_complete_update(p_update_id bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_inbound_updates
    set status = 'done', payload = null, locked_until = null, last_error = null
    where update_id = p_update_id;
  return null;
end $$;

create function public.th_fail_update(
  p_update_id bigint, p_error text, p_retry_at bigint, p_count_attempt boolean, p_max_attempts int)
returns jsonb language plpgsql set search_path = '' as $$
declare v_status text;
begin
  update public.th_inbound_updates
    set attempts = case when p_count_attempt then attempts else greatest(attempts - 1, 0) end,
        status = case when p_count_attempt and attempts >= p_max_attempts then 'dead' else 'failed' end,
        next_attempt_at = to_timestamp(p_retry_at),
        locked_until = null,
        last_error = left(p_error, 200)
    where update_id = p_update_id
    returning status into v_status;
  return jsonb_build_object('dead', coalesce(v_status = 'dead', false));
end $$;

create function public.th_due_chat_keys(p_now bigint, p_limit int)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(d.chat_key order by d.update_id), '[]'::jsonb) from (
    select h.chat_key, h.update_id from (
      select distinct on (chat_key) chat_key, update_id, status, next_attempt_at, locked_until
      from public.th_inbound_updates
      where status in ('pending', 'processing', 'failed')
      order by chat_key, update_id
    ) h
    where h.next_attempt_at <= to_timestamp(p_now)
      and (h.status <> 'processing' or h.locked_until <= to_timestamp(p_now))
    order by h.update_id
    limit p_limit
  ) d
$$;

-- Business connections -------------------------------------------------------

create function public.th_get_connection(p_id text)
returns jsonb language sql set search_path = '' as $$
  select to_jsonb(c) - 'updated_at' from public.th_business_connections c where c.id = p_id
$$;

create function public.th_upsert_connection(
  p_id text, p_owner_user_id bigint, p_owner_chat_id bigint, p_can_reply boolean, p_is_enabled boolean, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_business_connections (id, owner_user_id, owner_chat_id, can_reply, is_enabled, updated_at)
  values (p_id, p_owner_user_id, p_owner_chat_id, p_can_reply, p_is_enabled, to_timestamp(p_now))
  on conflict (id) do update set
    owner_user_id = excluded.owner_user_id, owner_chat_id = excluded.owner_chat_id,
    can_reply = excluded.can_reply, is_enabled = excluded.is_enabled, updated_at = excluded.updated_at;
  return null;
end $$;

-- Customers ------------------------------------------------------------------

create function public.th_customer_json(c public.th_customers)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'business_connection_id', c.business_connection_id, 'chat_id', c.chat_id,
    'first_name', c.first_name, 'last_name', c.last_name, 'username', c.username,
    'language_code', c.language_code, 'thread_id', c.thread_id, 'topic_state', c.topic_state,
    'window_expires_at', floor(extract(epoch from c.window_expires_at))::bigint,
    'created_at', floor(extract(epoch from c.created_at))::bigint)
$$;

-- One round trip for everything an incoming customer message needs.
create function public.th_inbound_context(
  p_group_id bigint, p_connection_id text, p_chat_id bigint, p_user jsonb, p_message_ts bigint,
  p_customer_msg_id bigint, p_reply_to bigint, p_flood_limit int, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare
  c public.th_customers%rowtype;
  v_duplicate boolean;
  v_reply bigint;
  v_flood boolean := false;
  v_flood_alert boolean := false;
begin
  insert into public.th_customers as t (
    group_id, business_connection_id, chat_id, telegram_user_id, first_name, last_name, username,
    language_code, last_inbound_at, window_expires_at, created_at)
  values (
    p_group_id, p_connection_id, p_chat_id, (p_user ->> 'id')::bigint,
    coalesce(p_user ->> 'first_name', 'Customer'), p_user ->> 'last_name', p_user ->> 'username',
    p_user ->> 'language_code', to_timestamp(p_message_ts), to_timestamp(p_message_ts + 86400),
    to_timestamp(p_now))
  on conflict (group_id, chat_id) do update set
    business_connection_id = excluded.business_connection_id,
    first_name = excluded.first_name, last_name = excluded.last_name,
    username = excluded.username, language_code = excluded.language_code,
    -- greatest(): a delayed old message must never move the window backwards.
    last_inbound_at = greatest(t.last_inbound_at, excluded.last_inbound_at),
    window_expires_at = greatest(t.window_expires_at, excluded.window_expires_at)
  returning * into c;

  v_duplicate := exists (
    select 1 from public.th_messages m where m.customer_id = c.id and m.customer_msg_id = p_customer_msg_id);

  select m.group_msg_id into v_reply from public.th_messages m
    where m.customer_id = c.id and m.customer_msg_id = p_reply_to;

  if not v_duplicate and (
    select count(*) from public.th_messages m
    where m.customer_id = c.id and m.direction = 'in' and m.created_at > to_timestamp(p_now - 60)
  ) >= p_flood_limit then
    v_flood := true;
    if c.flood_alerted_at is null or c.flood_alerted_at <= to_timestamp(p_now - 60) then
      v_flood_alert := true;
      update public.th_customers set flood_alerted_at = to_timestamp(p_now) where id = c.id;
    end if;
  end if;

  return jsonb_build_object(
    'customer', public.th_customer_json(c), 'duplicate', v_duplicate, 'reply_group_msg_id', v_reply,
    'flood', v_flood, 'flood_alert', v_flood_alert);
end $$;

create function public.th_find_customer_by_chat(p_group_id bigint, p_chat_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_customer_json(c) from public.th_customers c
  where c.group_id = p_group_id and c.chat_id = p_chat_id
$$;

create function public.th_find_customer_by_thread(p_group_id bigint, p_thread_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_customer_json(c) from public.th_customers c
  where c.group_id = p_group_id and c.thread_id = p_thread_id
$$;

create function public.th_set_topic(p_customer_id uuid, p_thread_id bigint, p_state text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set thread_id = p_thread_id, topic_state = p_state where id = p_customer_id;
  return null;
end $$;

create function public.th_set_info_message(p_customer_id uuid, p_message_id bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set info_message_id = p_message_id where id = p_customer_id;
  return null;
end $$;

create function public.th_expired_customers(p_group_id bigint, p_now bigint, p_limit int)
returns jsonb language sql set search_path = '' as $$
  select coalesce(jsonb_agg(public.th_customer_json(c)), '[]'::jsonb)
  from public.th_customers c
  where c.id in (
    select id from public.th_customers
    where group_id = p_group_id and topic_state = 'open' and thread_id is not null
      and window_expires_at <= to_timestamp(p_now)
    order by window_expires_at limit p_limit)
$$;

-- Returns false if the customer wrote again while the topic was being closed.
create function public.th_mark_closed(p_customer_id uuid, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_customers set topic_state = 'closed'
    where id = p_customer_id and window_expires_at <= to_timestamp(p_now);
  return to_jsonb(found);
end $$;

-- Messages -------------------------------------------------------------------

create function public.th_message_json(m public.th_messages)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', m.id, 'direction', m.direction, 'customer_msg_id', m.customer_msg_id,
    'group_msg_id', m.group_msg_id, 'kind', m.kind, 'text', m.text, 'file_id', m.file_id, 'status', m.status)
$$;

create function public.th_find_by_customer_msg(p_customer_id uuid, p_customer_msg_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_message_json(m) from public.th_messages m
  where m.customer_id = p_customer_id and m.customer_msg_id = p_customer_msg_id
$$;

create function public.th_find_by_group_msg(p_customer_id uuid, p_group_msg_id bigint)
returns jsonb language sql set search_path = '' as $$
  select public.th_message_json(m) from public.th_messages m
  where m.customer_id = p_customer_id and m.group_msg_id = p_group_msg_id
$$;

create function public.th_record_message(p_message jsonb, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  insert into public.th_messages (
    customer_id, direction, customer_msg_id, group_msg_id, sender_telegram_id, kind, text, file_id, status, created_at)
  values (
    (p_message ->> 'customer_id')::uuid, p_message ->> 'direction', (p_message ->> 'customer_msg_id')::bigint,
    (p_message ->> 'group_msg_id')::bigint, (p_message ->> 'sender_telegram_id')::bigint,
    p_message ->> 'kind', p_message ->> 'text', p_message ->> 'file_id', 'sent', to_timestamp(p_now))
  on conflict do nothing;
  return null;
end $$;

-- Written before sending to the customer, so a retry can never send twice.
create function public.th_reserve_outbound(
  p_customer_id uuid, p_group_msg_id bigint, p_sender_id bigint, p_kind text, p_text text, p_file_id text, p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare m public.th_messages%rowtype;
begin
  insert into public.th_messages (
    customer_id, direction, group_msg_id, sender_telegram_id, kind, text, file_id, status, created_at)
  values (p_customer_id, 'out', p_group_msg_id, p_sender_id, p_kind, p_text, p_file_id, 'sending', to_timestamp(p_now))
  on conflict (customer_id, group_msg_id) do nothing
  returning * into m;
  if found then
    return jsonb_build_object('state', 'reserved', 'message', public.th_message_json(m));
  end if;
  select * into m from public.th_messages where customer_id = p_customer_id and group_msg_id = p_group_msg_id;
  return jsonb_build_object('state', 'exists', 'message', public.th_message_json(m));
end $$;

create function public.th_finish_outbound(p_id bigint, p_status text, p_customer_msg_id bigint, p_error text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_messages
    set status = p_status, customer_msg_id = p_customer_msg_id, error = left(p_error, 200)
    where id = p_id;
  return null;
end $$;

create function public.th_release_outbound(p_id bigint)
returns jsonb language plpgsql set search_path = '' as $$
begin
  delete from public.th_messages where id = p_id and status = 'sending';
  return null;
end $$;

create function public.th_update_message(p_id bigint, p_text text, p_file_id text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  update public.th_messages set text = p_text, file_id = p_file_id where id = p_id;
  return null;
end $$;

-- Config and retention -------------------------------------------------------

create function public.th_config_get(p_key text)
returns jsonb language sql set search_path = '' as $$
  select to_jsonb(value) from public.th_app_config where key = p_key
$$;

-- Returns whichever value won, so two racing writers agree.
create function public.th_config_set_if_absent(p_key text, p_value text)
returns jsonb language plpgsql set search_path = '' as $$
declare v text;
begin
  insert into public.th_app_config (key, value) values (p_key, p_value) on conflict (key) do nothing;
  select value into v from public.th_app_config where key = p_key;
  return to_jsonb(v);
end $$;

create function public.th_config_delete(p_key text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  delete from public.th_app_config where key = p_key;
  return null;
end $$;

create function public.th_purge(p_now bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare v_messages int; v_updates int;
begin
  delete from public.th_messages where created_at < to_timestamp(p_now - 90 * 86400);
  get diagnostics v_messages = row_count;
  delete from public.th_inbound_updates where received_at < to_timestamp(p_now - 7 * 86400);
  get diagnostics v_updates = row_count;
  return jsonb_build_object('messages', v_messages, 'updates', v_updates);
end $$;

-- Privileges -----------------------------------------------------------------

revoke all on table
  public.th_app_config, public.th_business_connections, public.th_customers,
  public.th_messages, public.th_inbound_updates
from anon, authenticated;

grant usage on schema public to service_role;
grant select, insert, update, delete on table
  public.th_app_config, public.th_business_connections, public.th_customers,
  public.th_messages, public.th_inbound_updates
to service_role;

do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as signature from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'th\_%'
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.signature);
    execute format('grant execute on function %s to service_role', f.signature);
  end loop;
end $$;
```

- [ ] **Step 4: Write the data access code**

`src/db/repo.ts`:

```ts
export type RpcClient = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

export interface Customer {
  id: string;
  business_connection_id: string;
  chat_id: number;
  first_name: string;
  last_name: string | null;
  username: string | null;
  language_code: string | null;
  thread_id: number | null;
  topic_state: "creating" | "open" | "closed";
  window_expires_at: number;
  created_at: number;
}

export interface Connection {
  id: string;
  owner_user_id: number;
  owner_chat_id: number;
  can_reply: boolean;
  is_enabled: boolean;
}

export type Direction = "in" | "out" | "owner_phone";
export type MessageStatus = "sending" | "sent" | "failed" | "dropped";

export interface StoredMessage {
  id: number;
  direction: Direction;
  customer_msg_id: number | null;
  group_msg_id: number | null;
  kind: string;
  text: string | null;
  file_id: string | null;
  status: MessageStatus;
}

export interface NewMessage {
  customer_id: string;
  direction: Direction;
  customer_msg_id: number;
  group_msg_id: number;
  sender_telegram_id: number;
  kind: string;
  text: string | null;
  file_id: string | null;
}

export interface UserProfile {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface InboundContext {
  customer: Customer;
  duplicate: boolean;
  reply_group_msg_id: number | null;
  flood: boolean;
  flood_alert: boolean;
}

export interface Job {
  update_id: number;
  payload: unknown;
  attempts: number;
}

/** {busy: true} = another invocation holds this chat right now. */
export type Claim = Job | { busy: true };

/** The only place that knows the database. Every method is one SQL function call. */
export class Repo {
  constructor(private readonly rpc: RpcClient) {}

  private async call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return (await this.rpc(fn, args)) as T;
  }

  // Queue
  enqueueUpdate(updateId: number, chatKey: string, payload: object, now: number) {
    return this.call<boolean>("th_enqueue_update", { p_update_id: updateId, p_chat_key: chatKey, p_payload: payload, p_now: now });
  }
  claimNext(chatKey: string, now: number) {
    return this.call<Claim | null>("th_claim_next", { p_chat_key: chatKey, p_now: now });
  }
  async completeUpdate(updateId: number) {
    await this.call("th_complete_update", { p_update_id: updateId });
  }
  failUpdate(updateId: number, error: string, retryAt: number, countAttempt: boolean, maxAttempts: number) {
    return this.call<{ dead: boolean }>("th_fail_update", {
      p_update_id: updateId, p_error: error, p_retry_at: retryAt, p_count_attempt: countAttempt, p_max_attempts: maxAttempts,
    });
  }
  dueChatKeys(now: number, limit: number) {
    return this.call<string[]>("th_due_chat_keys", { p_now: now, p_limit: limit });
  }

  // Business connections
  getConnection(id: string) {
    return this.call<Connection | null>("th_get_connection", { p_id: id });
  }
  async upsertConnection(c: Connection, now: number) {
    await this.call("th_upsert_connection", {
      p_id: c.id, p_owner_user_id: c.owner_user_id, p_owner_chat_id: c.owner_chat_id,
      p_can_reply: c.can_reply, p_is_enabled: c.is_enabled, p_now: now,
    });
  }

  // Customers
  inboundContext(input: {
    groupId: number; connectionId: string; chatId: number; user: UserProfile; messageTs: number;
    customerMsgId: number; replyTo: number | null; floodLimit: number; now: number;
  }) {
    return this.call<InboundContext>("th_inbound_context", {
      p_group_id: input.groupId, p_connection_id: input.connectionId, p_chat_id: input.chatId,
      p_user: input.user, p_message_ts: input.messageTs, p_customer_msg_id: input.customerMsgId,
      p_reply_to: input.replyTo, p_flood_limit: input.floodLimit, p_now: input.now,
    });
  }
  findCustomerByChat(groupId: number, chatId: number) {
    return this.call<Customer | null>("th_find_customer_by_chat", { p_group_id: groupId, p_chat_id: chatId });
  }
  findCustomerByThread(groupId: number, threadId: number) {
    return this.call<Customer | null>("th_find_customer_by_thread", { p_group_id: groupId, p_thread_id: threadId });
  }
  async setTopic(customerId: string, threadId: number | null, state: Customer["topic_state"]) {
    await this.call("th_set_topic", { p_customer_id: customerId, p_thread_id: threadId, p_state: state });
  }
  async setInfoMessage(customerId: string, messageId: number) {
    await this.call("th_set_info_message", { p_customer_id: customerId, p_message_id: messageId });
  }
  expiredCustomers(groupId: number, now: number, limit: number) {
    return this.call<Customer[]>("th_expired_customers", { p_group_id: groupId, p_now: now, p_limit: limit });
  }
  markClosed(customerId: string, now: number) {
    return this.call<boolean>("th_mark_closed", { p_customer_id: customerId, p_now: now });
  }

  // Messages
  findByCustomerMsg(customerId: string, customerMsgId: number) {
    return this.call<StoredMessage | null>("th_find_by_customer_msg", { p_customer_id: customerId, p_customer_msg_id: customerMsgId });
  }
  findByGroupMsg(customerId: string, groupMsgId: number) {
    return this.call<StoredMessage | null>("th_find_by_group_msg", { p_customer_id: customerId, p_group_msg_id: groupMsgId });
  }
  async recordMessage(message: NewMessage, now: number) {
    await this.call("th_record_message", { p_message: message, p_now: now });
  }
  reserveOutbound(input: {
    customerId: string; groupMsgId: number; senderId: number; kind: string;
    text: string | null; fileId: string | null; now: number;
  }) {
    return this.call<{ state: "reserved" | "exists"; message: StoredMessage }>("th_reserve_outbound", {
      p_customer_id: input.customerId, p_group_msg_id: input.groupMsgId, p_sender_id: input.senderId,
      p_kind: input.kind, p_text: input.text, p_file_id: input.fileId, p_now: input.now,
    });
  }
  async finishOutbound(id: number, status: MessageStatus, customerMsgId: number | null, error: string | null) {
    await this.call("th_finish_outbound", { p_id: id, p_status: status, p_customer_msg_id: customerMsgId, p_error: error });
  }
  async releaseOutbound(id: number) {
    await this.call("th_release_outbound", { p_id: id });
  }
  async updateMessage(id: number, text: string | null, fileId: string | null) {
    await this.call("th_update_message", { p_id: id, p_text: text, p_file_id: fileId });
  }

  // Config and retention
  configGet(key: string) {
    return this.call<string | null>("th_config_get", { p_key: key });
  }
  configSetIfAbsent(key: string, value: string) {
    return this.call<string>("th_config_set_if_absent", { p_key: key, p_value: value });
  }
  async configDelete(key: string) {
    await this.call("th_config_delete", { p_key: key });
  }
  purge(now: number) {
    return this.call<{ messages: number; updates: number }>("th_purge", { p_now: now });
  }
}
```

`src/db/supabase.ts`:

```ts
import { createClient } from "@supabase/supabase-js";
import type { RpcClient } from "./repo";

export class DbError extends Error {
  constructor(fn: string, code: string) {
    super(`db:${fn} ${code}`);
    this.name = "DbError";
  }
}

export function supabaseRpc(url: string, secretKey: string): RpcClient {
  const client = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    // The code only: database messages can quote row values.
    if (error) throw new DbError(fn, error.code || "request-failed");
    return data;
  };
}
```

- [ ] **Step 5: Verify**

Run: `npm test` → 51 passed. `npm run typecheck` → no output.

- [ ] **Step 6: Commit**

```bash
git add supabase src/db tests
git commit -m "feat: database schema, queue functions and repository"
```

---

### Task 6: Customer to team

**Files:**
- Create: `src/relay/deps.ts`, `internal.ts`, `connection.ts`, `topics.ts`, `inbound.ts`
- Test: `tests/inbound.test.ts`, helpers `tests/helpers/fake-telegram.ts`, `tests/helpers/world.ts`

**Interfaces:**
- Consumes: `Config`, `Repo`, `TelegramPort`, `Content`, `Logger`.
- Produces: `interface Deps { config, repo, tg, log, now(): number, sleep(ms) }`; `internalThreadId(deps)`, `alertInternal(text, deps)`, `internalKey(groupId)`; `resolveConnection(id, deps): Promise<Connection | null>`, `handleBusinessConnection`, `handleMyChatMember`; `ensureOpenTopic`, `sendToTopic(customer, content, replyTo, deps)`, `topicName`; `handleBusinessMessage(msg, deps)`, `OWNER_PHONE_LABEL`, `AUTO_REPLY_LABEL`, `FLOOD_LIMIT`; `createWorld()`.

- [ ] **Step 1: Write the fake Telegram and the test world**

`tests/helpers/fake-telegram.ts`:

```ts
import type { Content } from "../../src/telegram/content";
import type { ConnectionInfo, SendOptions, TelegramPort } from "../../src/telegram/port";

export interface Call {
  op: keyof TelegramPort;
  args: unknown[];
}

export interface Sent {
  chatId: number;
  content: Content;
  options: SendOptions;
  id: number;
}

/** Records every call. Queue an error with failNext() to simulate Telegram. */
export class FakeTelegram implements TelegramPort {
  calls: Call[] = [];
  sent: Sent[] = [];
  connection: ConnectionInfo = { ownerUserId: 111, ownerChatId: 111, canReply: true, isEnabled: true };
  private nextId = 1000;
  private failures = new Map<keyof TelegramPort, unknown[]>();

  failNext(op: keyof TelegramPort, error: unknown) {
    const queue = this.failures.get(op) ?? [];
    queue.push(error);
    this.failures.set(op, queue);
  }

  ops(op: keyof TelegramPort) {
    return this.calls.filter((c) => c.op === op).map((c) => c.args);
  }

  texts(chatId: number) {
    return this.sent.filter((s) => s.chatId === chatId).map((s) => s.content.text);
  }

  private async record(op: keyof TelegramPort, ...args: unknown[]) {
    this.calls.push({ op, args });
    const error = this.failures.get(op)?.shift();
    if (error) throw error;
  }

  async send(chatId: number, content: Content, options: SendOptions = {}) {
    await this.record("send", chatId, content, options);
    const id = ++this.nextId;
    this.sent.push({ chatId, content, options, id });
    return id;
  }
  async editText(chatId: number, messageId: number, text: string, businessConnectionId?: string) {
    await this.record("editText", chatId, messageId, text, businessConnectionId);
  }
  async editCaption(chatId: number, messageId: number, caption: string, businessConnectionId?: string) {
    await this.record("editCaption", chatId, messageId, caption, businessConnectionId);
  }
  async editMedia(chatId: number, messageId: number, content: Content, caption: string) {
    await this.record("editMedia", chatId, messageId, content, caption);
  }
  async react(chatId: number, messageId: number, emoji: "👍" | "👎") {
    await this.record("react", chatId, messageId, emoji);
  }
  async createTopic(chatId: number, name: string) {
    await this.record("createTopic", chatId, name);
    return ++this.nextId;
  }
  async closeTopic(chatId: number, threadId: number) {
    await this.record("closeTopic", chatId, threadId);
  }
  async reopenTopic(chatId: number, threadId: number) {
    await this.record("reopenTopic", chatId, threadId);
  }
  async deleteTopic(chatId: number, threadId: number) {
    await this.record("deleteTopic", chatId, threadId);
  }
  async pin(chatId: number, messageId: number) {
    await this.record("pin", chatId, messageId);
  }
  async getBusinessConnection(id: string) {
    await this.record("getBusinessConnection", id);
    return this.connection;
  }
  async leaveChat(chatId: number) {
    await this.record("leaveChat", chatId);
  }
}
```

`tests/helpers/world.ts`:

```ts
import type { Config } from "../../src/config";
import { Repo } from "../../src/db/repo";
import type { Deps } from "../../src/relay/deps";
import { handleBusinessMessage } from "../../src/relay/inbound";
import { createTestDb } from "./db";
import { FakeTelegram } from "./fake-telegram";
import { CUSTOMER, GROUP, NOW, customerMessage, testConfig } from "./fixtures";

/** Real SQL, fake Telegram, controllable clock. */
export async function createWorld() {
  const database = await createTestDb();
  // Counts database round trips: each one is a Cloudflare subrequest in production.
  const repo = new Repo((fn, args) => {
    world.dbCalls++;
    return database.rpc(fn, args);
  });
  const world = {
    database,
    tg: new FakeTelegram(),
    clock: NOW,
    logs: [] as string[],
    dbCalls: 0,
    deps: undefined as unknown as Deps,
    async reset(config: Partial<Config> = {}) {
      await database.reset();
      world.tg = new FakeTelegram();
      world.clock = NOW;
      world.logs = [];
      world.dbCalls = 0;
      world.deps = {
        config: { ...testConfig, ...config },
        repo,
        tg: world.tg,
        log: (_level, event) => void world.logs.push(event),
        now: () => world.clock,
        // Short but real, so waiting invocations still take turns.
        sleep: () => new Promise((resolve) => setTimeout(resolve, 20)),
      };
    },
    /** A customer says hello; returns their record and topic. */
    async arrive() {
      await handleBusinessMessage(customerMessage(), world.deps);
      const customer = (await database.repo.findCustomerByChat(GROUP, CUSTOMER))!;
      return { customer, thread: customer.thread_id! };
    },
  };
  await world.reset();
  return world;
}

export type World = Awaited<ReturnType<typeof createWorld>>;
```

- [ ] **Step 2: Write the failing test**

`tests/inbound.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REPLIES_OFF_ALERT, handleBusinessConnection, handleMyChatMember } from "../src/relay/connection";
import { AUTO_REPLY_LABEL, OWNER_PHONE_LABEL, handleBusinessMessage } from "../src/relay/inbound";
import { TelegramError } from "../src/telegram/port";
import { BOT, CONN, CUSTOMER, GROUP, NOW, OWNER, customerMessage, ownerMessage } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

let w: World;
beforeAll(async () => { w = await createWorld(); });
beforeEach(async () => { await w.reset(); });

describe("new customer", () => {
  it("creates a named topic, pins an info card, alerts Internal and relays", async () => {
    const { thread } = await w.arrive();
    expect(w.tg.ops("createTopic").map((a) => a[1])).toEqual(["Dara (@dara)", "Internal"]);
    expect(w.tg.ops("pin")).toHaveLength(1);
    const inTopic = w.tg.sent.filter((s) => s.options.threadId === thread).map((s) => s.content.text);
    expect(inTopic[0]).toContain("ID: 555");
    expect(inTopic[1]).toBe("hello");
    expect(w.tg.texts(GROUP).some((t) => t?.startsWith("🆕 New customer: Dara (@dara)\nhttps://t.me/c/1234567890/"))).toBe(true);
  });

  it("reuses the topic for the next message", async () => {
    await w.arrive();
    await handleBusinessMessage(customerMessage({ text: "again" }), w.deps);
    expect(w.tg.ops("createTopic")).toHaveLength(2);
    expect(w.tg.sent.at(-1)?.content.text).toBe("again");
  });

  it("still relays when pinning fails", async () => {
    w.tg.failNext("pin", new TelegramError(400, "not enough rights"));
    await w.arrive();
    expect(w.tg.texts(GROUP)).toContain("hello");
  });
});

describe("filtering", () => {
  it("ignores our own echo", async () => {
    await handleBusinessMessage(
      ownerMessage({ sender_business_bot: { id: BOT, is_bot: true, first_name: "bot" } }), w.deps);
    expect(w.tg.calls).toEqual([]);
  });

  it("ignores a connection that belongs to someone else", async () => {
    w.tg.connection = { ...w.tg.connection, ownerUserId: 31337 };
    await handleBusinessMessage(customerMessage(), w.deps);
    expect(w.tg.ops("send")).toEqual([]);
  });

  it("ignores non-private chats and service messages", async () => {
    await handleBusinessMessage(customerMessage({ chat: { id: -5, type: "group" } }), w.deps);
    await handleBusinessMessage(customerMessage({ text: undefined }), w.deps);
    expect(w.tg.calls).toEqual([]);
  });

  it("ignores chats with bots", async () => {
    await handleBusinessMessage(customerMessage({ from: { id: CUSTOMER, is_bot: true, first_name: "SomeBot" } }), w.deps);
    expect(w.tg.ops("send")).toEqual([]);
  });

  it("relays the same message only once", async () => {
    const msg = customerMessage({ text: "once" });
    await handleBusinessMessage(msg, w.deps);
    await handleBusinessMessage(msg, w.deps);
    expect(w.tg.texts(GROUP).filter((t) => t === "once")).toHaveLength(1);
  });
});

describe("existing topic", () => {
  it("reopens a closed topic", async () => {
    const { customer, thread } = await w.arrive();
    await w.deps.repo.setTopic(customer.id, thread, "closed");
    await handleBusinessMessage(customerMessage({ text: "back" }), w.deps);
    expect(w.tg.ops("reopenTopic")).toEqual([[GROUP, thread]]);
    expect(w.tg.sent.at(-1)?.options.threadId).toBe(thread);
  });

  it("builds a new topic if the team deleted it", async () => {
    const { thread } = await w.arrive();
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message thread not found"));
    await handleBusinessMessage(customerMessage({ text: "lost?" }), w.deps);
    const last = w.tg.sent.filter((s) => s.content.text === "lost?").at(-1)!;
    expect(last.options.threadId).not.toBe(thread);
  });

  it("threads a customer reply onto the mirrored message", async () => {
    await w.arrive();
    const first = customerMessage({ text: "question" });
    await handleBusinessMessage(first, w.deps);
    const mirrored = w.tg.sent.at(-1)!.id;
    await handleBusinessMessage(customerMessage({ text: "more", reply_to_message: { message_id: first.message_id } }), w.deps);
    expect(w.tg.sent.at(-1)?.options.replyTo).toBe(mirrored);
  });

  it("relays media by file_id with its caption", async () => {
    await w.arrive();
    await handleBusinessMessage(
      customerMessage({ text: undefined, photo: [{ file_id: "small" }, { file_id: "big" }], caption: "look" }), w.deps);
    expect(w.tg.sent.at(-1)?.content).toEqual({ kind: "photo", text: "look", fileId: "big" });
  });

  it("stops relaying a flood and alerts once", async () => {
    await w.arrive();
    for (let i = 0; i < 35; i++) await handleBusinessMessage(customerMessage({ text: `m${i}` }), w.deps);
    expect(w.tg.texts(GROUP).filter((t) => /^m\d+$/.test(t ?? ""))).toHaveLength(29);
    expect(w.tg.texts(GROUP).filter((t) => t?.includes("more than 30 messages"))).toHaveLength(1);
  });
});

describe("owner's phone", () => {
  it("mirrors with a label and leaves the window alone", async () => {
    const { customer, thread } = await w.arrive();
    w.clock = NOW + 5000;
    await handleBusinessMessage(ownerMessage({ date: NOW + 5000 }), w.deps);
    expect(w.tg.sent.at(-1)).toMatchObject({
      options: { threadId: thread },
      content: { text: `${OWNER_PHONE_LABEL}\nfrom my phone` },
    });
    const after = await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER);
    expect(after?.window_expires_at).toBe(customer.window_expires_at);
  });

  it("labels automatic replies differently", async () => {
    await w.arrive();
    await handleBusinessMessage(ownerMessage({ is_from_offline: true, text: "away" }), w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(`${AUTO_REPLY_LABEL}\naway`);
  });

  it("sends the label separately for a sticker", async () => {
    await w.arrive();
    await handleBusinessMessage(ownerMessage({ text: undefined, sticker: { file_id: "st" } }), w.deps);
    expect(w.tg.sent.slice(-2).map((s) => s.content.kind)).toEqual(["text", "sticker"]);
  });

  it("does nothing for a chat that has no topic yet", async () => {
    await handleBusinessMessage(ownerMessage(), w.deps);
    expect(w.tg.ops("send")).toEqual([]);
  });
});

describe("business connection", () => {
  const update = (over: object = {}) => ({
    id: CONN, user: { id: OWNER, is_bot: false, first_name: "O" }, user_chat_id: OWNER,
    is_enabled: true, rights: { can_reply: true }, ...over,
  });

  it("stores rights without alerting while replies work", async () => {
    await handleBusinessConnection(update(), w.deps);
    expect(await w.deps.repo.getConnection(CONN)).toMatchObject({ can_reply: true, is_enabled: true });
    expect(w.tg.ops("send")).toEqual([]);
  });

  it("alerts when the reply right is removed", async () => {
    await handleBusinessConnection(update({ rights: {} }), w.deps);
    expect(w.tg.texts(GROUP)).toContain(REPLIES_OFF_ALERT);
  });

  it("ignores strangers who connect the bot", async () => {
    await handleBusinessConnection(update({ user: { id: 31337, is_bot: false, first_name: "X" } }), w.deps);
    expect(await w.deps.repo.getConnection(CONN)).toBeNull();
  });
});

describe("added to another group", () => {
  const added = { chat: { id: -100999, type: "supergroup" }, new_chat_member: { status: "member" } };

  it("leaves when live", async () => {
    await handleMyChatMember(added, w.deps);
    expect(w.tg.ops("leaveChat")).toEqual([[-100999]]);
  });

  it("stays put in test mode, where the real group is 'another group'", async () => {
    await w.reset({ allowedCustomerIds: [CUSTOMER] });
    await handleMyChatMember(added, w.deps);
    expect(w.tg.ops("leaveChat")).toEqual([]);
  });
});
```

- [ ] **Step 3: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../../src/relay/inbound`.

- [ ] **Step 4: Implement**

`src/relay/deps.ts`:

```ts
import type { Config } from "../config";
import type { Repo } from "../db/repo";
import type { Logger } from "../log";
import type { TelegramPort } from "../telegram/port";

export interface Deps {
  config: Config;
  repo: Repo;
  tg: TelegramPort;
  log: Logger;
  /** Unix seconds. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}
```

`src/relay/internal.ts`:

```ts
import { textContent } from "../telegram/content";
import { describeError, isThreadMissing } from "../telegram/port";
import type { Deps } from "./deps";

export const INTERNAL_TOPIC_NAME = "Internal";
export const internalKey = (groupId: number) => `internal_thread_id:${groupId}`;

export async function internalThreadId(deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const key = internalKey(config.teamGroupId);
  const stored = await repo.configGet(key);
  if (stored) return Number(stored);

  const created = await tg.createTopic(config.teamGroupId, INTERNAL_TOPIC_NAME);
  const winner = Number(await repo.configSetIfAbsent(key, String(created)));
  // Someone else created it first: remove ours.
  if (winner !== created) await tg.deleteTopic(config.teamGroupId, created).catch(() => {});
  return winner;
}

/** Best effort: an alert that fails is logged, never allowed to break message relay. */
export async function alertInternal(text: string, deps: Deps): Promise<void> {
  const { config, repo, tg, log } = deps;
  const send = async () => tg.send(config.teamGroupId, textContent(text), { threadId: await internalThreadId(deps) });
  try {
    try {
      await send();
    } catch (e) {
      if (!isThreadMissing(e)) throw e;
      await repo.configDelete(internalKey(config.teamGroupId));
      await send();
    }
  } catch (e) {
    log("error", "internal_alert_failed", { error: describeError(e) });
  }
}
```

`src/relay/connection.ts`:

```ts
import type { Connection } from "../db/repo";
import type { TgBusinessConnection, TgChatMemberUpdate } from "../telegram/schema";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";

export const REPLIES_OFF_ALERT = "⚠️ Business connection changed — replies are off.";

/**
 * Returns the connection only if it belongs to the configured owner.
 * Anyone can connect a public bot to their own account, so this check matters.
 */
export async function resolveConnection(id: string, deps: Deps): Promise<Connection | null> {
  const { config, repo, tg, now } = deps;
  let connection = await repo.getConnection(id);
  if (!connection) {
    // We can miss the `business_connection` update if the bot was connected before the webhook existed.
    const info = await tg.getBusinessConnection(id);
    if (info.ownerUserId !== config.ownerUserId) return null;
    connection = {
      id,
      owner_user_id: info.ownerUserId,
      owner_chat_id: info.ownerChatId,
      can_reply: info.canReply,
      is_enabled: info.isEnabled,
    };
    await repo.upsertConnection(connection, now());
  }
  return connection.owner_user_id === config.ownerUserId ? connection : null;
}

export async function handleBusinessConnection(update: TgBusinessConnection, deps: Deps): Promise<void> {
  const { config, repo, now, log } = deps;
  if (update.user.id !== config.ownerUserId) {
    log("warn", "foreign_business_connection_ignored", { user_id: update.user.id });
    return;
  }
  const canReply = update.rights?.can_reply === true;
  await repo.upsertConnection(
    { id: update.id, owner_user_id: update.user.id, owner_chat_id: update.user_chat_id, can_reply: canReply, is_enabled: update.is_enabled },
    now(),
  );
  if (!update.is_enabled || !canReply) await alertInternal(REPLIES_OFF_ALERT, deps);
}

export async function handleMyChatMember(update: TgChatMemberUpdate, deps: Deps): Promise<void> {
  const { config, tg } = deps;
  // In test mode the bot is also a member of the real group. It must not walk out of it.
  if (config.allowedCustomerIds !== "*") return;
  if (update.chat.type === "private" || update.chat.id === config.teamGroupId) return;
  if (!["member", "administrator"].includes(update.new_chat_member.status)) return;
  await tg.leaveChat(update.chat.id);
}
```

`src/relay/topics.ts`:

```ts
import type { Customer } from "../db/repo";
import { clip, textContent, type Content } from "../telegram/content";
import { describeError, isNotModified, isThreadMissing } from "../telegram/port";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";

export function displayName(c: Customer): string {
  return [c.first_name, c.last_name].filter(Boolean).join(" ");
}

export function topicName(c: Customer): string {
  return clip(c.username ? `${displayName(c)} (@${c.username})` : displayName(c), 128);
}

export function topicLink(groupId: number, threadId: number): string {
  return `https://t.me/c/${String(groupId).replace(/^-100/, "")}/${threadId}`;
}

export function infoCard(c: Customer): string {
  const seen = new Date(c.created_at * 1000).toISOString().slice(0, 16).replace("T", " ");
  return [
    `👤 ${topicName(c)}`,
    `ID: ${c.chat_id}`,
    `Language: ${c.language_code ?? "unknown"}`,
    `First seen: ${seen} UTC`,
  ].join("\n");
}

/** Pin and alert are extras: failing them must not stop the customer's message. */
async function announce(customer: Customer, threadId: number, deps: Deps): Promise<void> {
  const { config, repo, tg, log } = deps;
  try {
    const card = await tg.send(config.teamGroupId, textContent(infoCard(customer)), { threadId });
    await repo.setInfoMessage(customer.id, card);
    await tg.pin(config.teamGroupId, card);
  } catch (e) {
    log("warn", "info_card_failed", { customer_id: customer.id, error: describeError(e) });
  }
  await alertInternal(`🆕 New customer: ${topicName(customer)}\n${topicLink(config.teamGroupId, threadId)}`, deps);
}

async function createTopic(customer: Customer, deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const threadId = await tg.createTopic(config.teamGroupId, topicName(customer));
  await repo.setTopic(customer.id, threadId, "open");
  customer.thread_id = threadId;
  customer.topic_state = "open";
  await announce(customer, threadId, deps);
  return threadId;
}

/** Returns an open topic for the customer, creating or reopening as needed. */
export async function ensureOpenTopic(customer: Customer, deps: Deps): Promise<number> {
  const { config, repo, tg } = deps;
  const threadId = customer.thread_id;
  if (threadId === null) return createTopic(customer, deps);
  if (customer.topic_state === "closed") {
    try {
      await tg.reopenTopic(config.teamGroupId, threadId);
    } catch (e) {
      if (isThreadMissing(e)) return createTopic(customer, deps);
      if (!isNotModified(e)) throw e;
    }
    await repo.setTopic(customer.id, threadId, "open");
    customer.topic_state = "open";
  }
  return threadId;
}

/** Sends into the customer's topic, rebuilding it once if someone deleted it. */
export async function sendToTopic(customer: Customer, content: Content, replyTo: number | null, deps: Deps): Promise<number> {
  const { config, tg } = deps;
  const send = async (reply: number | null) => {
    const threadId = await ensureOpenTopic(customer, deps);
    return tg.send(config.teamGroupId, content, { threadId, replyTo: reply ?? undefined });
  };
  try {
    return await send(replyTo);
  } catch (e) {
    if (!isThreadMissing(e)) throw e;
    customer.thread_id = null;
    return send(null);
  }
}
```

`src/relay/inbound.ts`:

```ts
import { extractContent, withLabel, type Content } from "../telegram/content";
import type { TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { alertInternal } from "./internal";
import { sendToTopic, topicName } from "./topics";

export const FLOOD_LIMIT = 30;
export const OWNER_PHONE_LABEL = "📱 Sent from owner's phone";
export const AUTO_REPLY_LABEL = "🤖 Automatic reply from the owner account";

export async function handleBusinessMessage(msg: TgMessage, deps: Deps): Promise<void> {
  const { config } = deps;
  if (!msg.business_connection_id || msg.chat.type !== "private" || !msg.from) return;
  // Our own sends come back to us.
  if (msg.sender_business_bot?.id === config.botId || msg.from.id === config.botId) return;
  const content = extractContent(msg);
  if (!content) return;
  if (!(await resolveConnection(msg.business_connection_id, deps))) return;

  if (msg.from.id === config.ownerUserId) {
    if (msg.chat.id !== config.ownerUserId) await mirrorOwnerMessage(msg, content, deps);
    return;
  }
  // Only the person on the other side of the chat counts as a customer, and bots never do.
  if (msg.from.id === msg.chat.id && !msg.from.is_bot) await relayCustomerMessage(msg, content, deps);
}

async function relayCustomerMessage(msg: TgMessage, content: Content, deps: Deps): Promise<void> {
  const { config, repo, now } = deps;
  const from = msg.from!;
  const context = await repo.inboundContext({
    groupId: config.teamGroupId,
    connectionId: msg.business_connection_id!,
    chatId: msg.chat.id,
    user: { id: from.id, first_name: from.first_name, last_name: from.last_name, username: from.username, language_code: from.language_code },
    messageTs: msg.date,
    customerMsgId: msg.message_id,
    replyTo: msg.reply_to_message?.message_id ?? null,
    floodLimit: FLOOD_LIMIT,
    now: now(),
  });
  if (context.duplicate) return;
  if (context.flood) {
    if (context.flood_alert) {
      await alertInternal(
        `⚠️ ${topicName(context.customer)} sent more than ${FLOOD_LIMIT} messages in a minute. ` +
          "Some are not being relayed; they are still in the owner's Telegram.",
        deps,
      );
    }
    return;
  }

  const groupMsgId = await sendToTopic(context.customer, content, context.reply_group_msg_id, deps);
  await repo.recordMessage(
    {
      customer_id: context.customer.id, direction: "in", customer_msg_id: msg.message_id, group_msg_id: groupMsgId,
      sender_telegram_id: from.id, kind: content.kind, text: content.text, file_id: content.fileId,
    },
    now(),
  );
}

/** The owner typing on their phone. Does not touch the 24 h window. */
async function mirrorOwnerMessage(msg: TgMessage, content: Content, deps: Deps): Promise<void> {
  const { config, repo, tg, now } = deps;
  const customer = await repo.findCustomerByChat(config.teamGroupId, msg.chat.id);
  // People the owner writes to first get a topic once they answer.
  if (!customer || customer.thread_id === null) return;
  if (await repo.findByCustomerMsg(customer.id, msg.message_id)) return;

  const reply = msg.reply_to_message
    ? await repo.findByCustomerMsg(customer.id, msg.reply_to_message.message_id)
    : null;
  const parts = withLabel(content, msg.is_from_offline ? AUTO_REPLY_LABEL : OWNER_PHONE_LABEL);
  let groupMsgId = 0;
  for (const part of parts) {
    // A closed topic still accepts the bot, which is an admin, so it stays closed.
    groupMsgId = await tg.send(config.teamGroupId, part, {
      threadId: customer.thread_id,
      replyTo: reply?.group_msg_id ?? undefined,
    });
  }
  await repo.recordMessage(
    {
      customer_id: customer.id, direction: "owner_phone", customer_msg_id: msg.message_id, group_msg_id: groupMsgId,
      sender_telegram_id: msg.from!.id, kind: content.kind, text: content.text, file_id: content.fileId,
    },
    now(),
  );
}
```

- [ ] **Step 5: Verify**

Run: `npm test` → 73 passed. `npm run typecheck` → no output.

- [ ] **Step 6: Commit**

```bash
git add src/relay tests
git commit -m "feat: mirror customer messages into per-customer topics"
```

---

### Task 7: Team to customer

**Files:**
- Create: `src/relay/team.ts`, `src/relay/outbound.ts`
- Test: `tests/outbound.test.ts`

**Interfaces:**
- Consumes: `Deps`, `resolveConnection`, `Repo.reserveOutbound/finishOutbound/releaseOutbound`.
- Produces: `teamContext(msg, deps): Promise<Customer | null>`, `windowClosed(customer, now)`, `react`, `notify`, `reject`, `WINDOW_MARGIN`; `handleTeamMessage(msg, deps)`; `NOTE_WINDOW`, `NOTE_REPLIES_OFF`, `NOTE_UNSUPPORTED`, `NOTE_REFUSED`, `NOTE_UNKNOWN`.

- [ ] **Step 1: Write the failing test**

`tests/outbound.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  NOTE_REFUSED, NOTE_REPLIES_OFF, NOTE_UNKNOWN, NOTE_UNSUPPORTED, NOTE_WINDOW, handleTeamMessage,
} from "../src/relay/outbound";
import { WINDOW_MARGIN } from "../src/relay/team";
import { TelegramError } from "../src/telegram/port";
import { BOT, CONN, CUSTOMER, GROUP, NOW, TEAMMATE, teamMessage } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

let w: World;
beforeAll(async () => { w = await createWorld(); });
beforeEach(async () => { await w.reset(); });

const toCustomer = () => w.tg.sent.filter((s) => s.chatId === CUSTOMER);
const reactions = () => w.tg.ops("react").map((a) => a[2]);

describe("team to customer", () => {
  it("sends through the business connection and reacts 👍", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toHaveLength(1);
    expect(toCustomer()[0]).toMatchObject({ options: { businessConnectionId: CONN }, content: { text: "hi, how can we help?" } });
    expect(toCustomer()[0]?.options.replyTo).toBeUndefined();
    expect(reactions()).toEqual(["👍"]);
  });

  it("maps a team reply back to the customer's own message", async () => {
    const { customer, thread } = await w.arrive();
    const greeting = w.tg.sent.find((s) => s.content.text === "hello")!;
    await handleTeamMessage(teamMessage(thread, { reply_to_message: { message_id: greeting.id } }), w.deps);
    const original = (await w.deps.repo.findByGroupMsg(customer.id, greeting.id))!;
    expect(toCustomer()[0]?.options.replyTo).toBe(original.customer_msg_id);
  });

  it("never sends the same team message twice", async () => {
    const { thread } = await w.arrive();
    const msg = teamMessage(thread);
    await handleTeamMessage(msg, w.deps);
    await handleTeamMessage(msg, w.deps);
    expect(toCustomer()).toHaveLength(1);
  });
});

describe("who and where", () => {
  it.each([
    ["another group", { chat: { id: -100777, type: "supergroup" } }],
    ["the General topic", { is_topic_message: undefined, message_thread_id: undefined }],
    ["another bot", { from: { id: BOT, is_bot: true, first_name: "bot" } }],
    ["a service message", { text: undefined }],
  ])("ignores %s", async (_name, over) => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread, over), w.deps);
    expect(toCustomer()).toEqual([]);
    expect(reactions()).toEqual([]);
  });

  it("ignores a topic with no customer, such as Internal", async () => {
    await w.arrive();
    await handleTeamMessage(teamMessage(424242), w.deps);
    expect(toCustomer()).toEqual([]);
  });

  it("honours the teammate allowlist", async () => {
    await w.reset({ teamUserIds: [TEAMMATE + 1] });
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toEqual([]);
  });

  it("tells an anonymous admin why nothing was sent", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(
      teamMessage(thread, { from: { id: 1087968824, is_bot: true, first_name: "Group" }, sender_chat: { id: GROUP, type: "supergroup" } }),
      w.deps);
    expect(toCustomer()).toEqual([]);
    expect(w.tg.sent.at(-1)?.content.text).toContain("Remain anonymous");
  });
});

describe("refusals", () => {
  it("drops a send just inside the safety margin", async () => {
    const { thread } = await w.arrive();
    w.clock = NOW + 86_400 - WINDOW_MARGIN;
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toEqual([]);
    expect(reactions()).toEqual(["👎"]);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_WINDOW);
  });

  it("sends just before the margin", async () => {
    const { thread } = await w.arrive();
    w.clock = NOW + 86_400 - WINDOW_MARGIN - 1;
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toHaveLength(1);
  });

  it("refuses when replies are off", async () => {
    const { thread } = await w.arrive();
    await w.deps.repo.upsertConnection({ id: CONN, owner_user_id: 111, owner_chat_id: 111, can_reply: false, is_enabled: true }, NOW);
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_REPLIES_OFF);
  });

  it("refuses unsupported types", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread, { text: undefined, poll: {} }), w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_UNSUPPORTED);
  });

  it("explains a Telegram refusal without leaking details", async () => {
    const { thread } = await w.arrive();
    w.tg.failNext("send", new TelegramError(403, "Forbidden: bot was blocked by the user"));
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_REFUSED);
    expect(reactions()).toEqual(["👎"]);
  });

  it("lets the queue retry after a rate limit, then sends exactly once", async () => {
    const { thread } = await w.arrive();
    const msg = teamMessage(thread);
    w.tg.failNext("send", new TelegramError(429, "Too Many Requests", 5));
    await expect(handleTeamMessage(msg, w.deps)).rejects.toThrow("429");
    await handleTeamMessage(msg, w.deps);
    expect(toCustomer()).toHaveLength(1);
  });

  it("does not resend when the outcome is unknown", async () => {
    const { thread } = await w.arrive();
    const msg = teamMessage(thread);
    w.tg.failNext("send", new Error("socket hang up"));
    await handleTeamMessage(msg, w.deps);
    await handleTeamMessage(msg, w.deps);
    expect(toCustomer()).toEqual([]);
    expect(w.tg.ops("send").filter((a) => a[0] === CUSTOMER)).toHaveLength(1);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_UNKNOWN);
  });

  it("reports an interrupted earlier attempt instead of sending again", async () => {
    const { customer, thread } = await w.arrive();
    const msg = teamMessage(thread);
    await w.deps.repo.reserveOutbound({
      customerId: customer.id, groupMsgId: msg.message_id, senderId: TEAMMATE, kind: "text", text: "x", fileId: null, now: NOW,
    });
    await handleTeamMessage(msg, w.deps);
    expect(toCustomer()).toEqual([]);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_UNKNOWN);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/relay/outbound`.

- [ ] **Step 3: Implement**

`src/relay/team.ts`:

```ts
import type { Customer } from "../db/repo";
import { textContent } from "../telegram/content";
import { describeError, type Reaction } from "../telegram/port";
import type { TgMessage } from "../telegram/schema";
import type { Deps } from "./deps";

/** Replies stop this many seconds before Telegram's own 24 h limit. */
export const WINDOW_MARGIN = 120;

export const windowClosed = (customer: Customer, now: number) => now >= customer.window_expires_at - WINDOW_MARGIN;

/** The customer behind a team message, or null if the message is none of our business. */
export async function teamContext(msg: TgMessage, deps: Deps): Promise<Customer | null> {
  const { config, repo } = deps;
  if (msg.chat.id !== config.teamGroupId || !msg.is_topic_message || !msg.message_thread_id || !msg.from) return null;
  const anonymousAdmin = msg.from.is_bot && msg.sender_chat?.id === config.teamGroupId;
  if (msg.from.is_bot && !anonymousAdmin) return null;
  if (!anonymousAdmin && config.teamUserIds !== "*" && !config.teamUserIds.includes(msg.from.id)) return null;
  // The Internal topic has no customer, so it falls out here.
  const customer = await repo.findCustomerByThread(config.teamGroupId, msg.message_thread_id);
  if (customer && anonymousAdmin) {
    await notify(msg, "Not sent — turn off “Remain anonymous” in your admin rights to reply to customers.", deps);
    return null;
  }
  return customer;
}

export async function react(msg: TgMessage, emoji: Reaction, deps: Deps): Promise<void> {
  await deps.tg
    .react(msg.chat.id, msg.message_id, emoji)
    .catch((e) => deps.log("warn", "reaction_failed", { message_id: msg.message_id, error: describeError(e) }));
}

export async function notify(msg: TgMessage, text: string, deps: Deps): Promise<void> {
  await deps.tg
    .send(msg.chat.id, textContent(text), { threadId: msg.message_thread_id, replyTo: msg.message_id })
    .catch((e) => deps.log("warn", "notice_failed", { message_id: msg.message_id, error: describeError(e) }));
}

export async function reject(msg: TgMessage, text: string, deps: Deps): Promise<void> {
  await react(msg, "👎", deps);
  await notify(msg, text, deps);
}
```

`src/relay/outbound.ts`:

```ts
import { extractContent } from "../telegram/content";
import { describeError, isRateLimit, isRefusal } from "../telegram/port";
import type { TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { react, reject, teamContext, windowClosed } from "./team";

export const NOTE_WINDOW = "Not sent — customer hasn't written in 24 h. This topic reopens when they do.";
export const NOTE_REPLIES_OFF = "Not sent — replies are currently off for the business connection.";
export const NOTE_UNSUPPORTED = "Not sent — this message type can't be sent to customers.";
export const NOTE_REFUSED = "Not sent — Telegram refused it. The customer may have blocked the account.";
export const NOTE_UNKNOWN = "⚠️ Delivery unknown — check the customer chat before sending again.";

/**
 * Team -> customer is at-most-once: a row is reserved before sending, so no retry
 * can make a customer receive the same message twice.
 */
export async function handleTeamMessage(msg: TgMessage, deps: Deps): Promise<void> {
  const { repo, tg, now, log } = deps;
  const customer = await teamContext(msg, deps);
  if (!customer) return;
  const content = extractContent(msg);
  if (!content) return;

  // Everything that only reads happens before the reservation, so a failure here
  // is retried cleanly and never reported as "delivery unknown".
  const connection = await resolveConnection(customer.business_connection_id, deps);
  const replied = msg.reply_to_message?.message_id;
  // In a forum every message "replies" to the topic's first message; that is not a real reply.
  const target = replied && replied !== msg.message_thread_id ? await repo.findByGroupMsg(customer.id, replied) : null;

  const reservation = await repo.reserveOutbound({
    customerId: customer.id, groupMsgId: msg.message_id, senderId: msg.from!.id,
    kind: content.kind, text: content.text, fileId: content.fileId, now: now(),
  });
  const row = reservation.message;
  if (reservation.state === "exists") {
    // A previous attempt stopped between sending and recording.
    if (row.status === "sending") {
      await repo.finishOutbound(row.id, "failed", null, "delivery unknown");
      await reject(msg, NOTE_UNKNOWN, deps);
    }
    return;
  }

  const drop = async (reason: string, note: string) => {
    await repo.finishOutbound(row.id, "dropped", null, reason);
    await reject(msg, note, deps);
  };
  if (content.kind === "unsupported") return drop("unsupported", NOTE_UNSUPPORTED);
  if (windowClosed(customer, now())) return drop("window closed", NOTE_WINDOW);
  if (!connection?.is_enabled || !connection.can_reply) return drop("replies off", NOTE_REPLIES_OFF);

  let sentId: number;
  try {
    sentId = await tg.send(customer.chat_id, content, {
      businessConnectionId: connection.id,
      replyTo: target?.customer_msg_id ?? undefined,
    });
  } catch (e) {
    if (isRateLimit(e)) {
      // Definitely not sent: free the reservation and let the queue retry.
      await repo.releaseOutbound(row.id);
      throw e;
    }
    log("error", "outbound_failed", { customer_id: customer.id, kind: content.kind, error: describeError(e) });
    await repo.finishOutbound(row.id, "failed", null, describeError(e));
    await reject(msg, isRefusal(e) ? NOTE_REFUSED : NOTE_UNKNOWN, deps);
    return;
  }
  await repo.finishOutbound(row.id, "sent", sentId, null);
  await react(msg, "👍", deps);
}
```

- [ ] **Step 4: Verify**

Run: `npm test` → 91 passed. `npm run typecheck` → no output.

- [ ] **Step 5: Commit**

```bash
git add src/relay tests/outbound.test.ts
git commit -m "feat: send team replies to customers at most once, with window guard"
```

---

### Task 8: Edits and deletes

**Files:**
- Create: `src/relay/edits.ts`
- Test: `tests/edits.test.ts`

**Interfaces:**
- Consumes: `teamContext`, `windowClosed`, `react`, `reject`, `resolveConnection`, `OWNER_PHONE_LABEL`, `markEdited`.
- Produces: `handleBusinessEdit(msg, deps)`, `handleBusinessDelete(deleted, deps)`, `handleTeamEdit(msg, deps)`; `NOTE_EDIT_WINDOW`, `NOTE_EDIT_FAILED`, `NOTE_DELETED_BY_CUSTOMER`, `NOTE_DELETED_IN_CHAT`.

- [ ] **Step 1: Write the failing test**

`tests/edits.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  NOTE_DELETED_BY_CUSTOMER, NOTE_DELETED_IN_CHAT, NOTE_EDIT_FAILED, NOTE_EDIT_WINDOW,
  handleBusinessDelete, handleBusinessEdit, handleTeamEdit,
} from "../src/relay/edits";
import { OWNER_PHONE_LABEL, handleBusinessMessage } from "../src/relay/inbound";
import { handleTeamMessage } from "../src/relay/outbound";
import { TelegramError } from "../src/telegram/port";
import { BOT, CONN, CUSTOMER, GROUP, NOW, customerMessage, ownerMessage, teamMessage } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

let w: World;
beforeAll(async () => { w = await createWorld(); });
beforeEach(async () => { await w.reset(); });

async function mirrored(msg = customerMessage({ text: "v1" })) {
  await handleBusinessMessage(msg, w.deps);
  return { msg, groupId: w.tg.sent.at(-1)!.id };
}
const deletion = (...message_ids: number[]) => ({
  business_connection_id: CONN, chat: { id: CUSTOMER, type: "private" }, message_ids,
});

describe("customer edits", () => {
  it("edits the mirrored text in place and marks it", async () => {
    await w.arrive();
    const { msg, groupId } = await mirrored();
    await handleBusinessEdit({ ...msg, text: "v2" }, w.deps);
    expect(w.tg.ops("editText")).toEqual([[GROUP, groupId, "v2 ✏️ edited", undefined]]);
  });

  it("keeps the owner label when the owner edits on the phone", async () => {
    await w.arrive();
    const { msg } = await mirrored(ownerMessage({ text: "typo" }));
    await handleBusinessEdit({ ...msg, text: "fixed" }, w.deps);
    expect(w.tg.ops("editText")[0]?.[2]).toBe(`${OWNER_PHONE_LABEL}\nfixed ✏️ edited`);
  });

  it("edits a caption, or swaps the file when it changed", async () => {
    await w.arrive();
    const photo = customerMessage({ text: undefined, photo: [{ file_id: "a" }], caption: "one" });
    await mirrored(photo);
    await handleBusinessEdit({ ...photo, caption: "two" }, w.deps);
    await handleBusinessEdit({ ...photo, photo: [{ file_id: "b" }], caption: "two" }, w.deps);
    expect(w.tg.ops("editCaption")).toHaveLength(1);
    expect(w.tg.ops("editMedia")).toHaveLength(1);
  });

  it("ignores live location updates, unchanged content and our own echo", async () => {
    await w.arrive();
    const location = customerMessage({ text: undefined, location: { latitude: 1, longitude: 2 } });
    await mirrored(location);
    await handleBusinessEdit({ ...location, location: { latitude: 3, longitude: 4 } }, w.deps);
    const { msg } = await mirrored();
    await handleBusinessEdit(msg, w.deps);
    await handleBusinessEdit({ ...msg, text: "v9", sender_business_bot: { id: BOT, is_bot: true, first_name: "b" } }, w.deps);
    expect(w.tg.ops("editText")).toEqual([]);
  });

  it("posts a note when the owner edits a message the team sent", async () => {
    const { thread } = await w.arrive();
    const team = teamMessage(thread);
    await handleTeamMessage(team, w.deps);
    const sentToCustomer = w.tg.sent.find((s) => s.chatId === CUSTOMER)!.id;
    await handleBusinessEdit(ownerMessage({ message_id: sentToCustomer, text: "changed" }), w.deps);
    expect(w.tg.sent.at(-1)).toMatchObject({ options: { replyTo: team.message_id } });
    expect(w.tg.sent.at(-1)?.content.text).toContain("changed");
  });
});

describe("deletes", () => {
  it("replies to the mirrored message and keeps it", async () => {
    await w.arrive();
    const { msg, groupId } = await mirrored();
    await handleBusinessDelete(deletion(msg.message_id, 98765), w.deps);
    expect(w.tg.sent.at(-1)).toMatchObject({ options: { replyTo: groupId }, content: { text: NOTE_DELETED_BY_CUSTOMER } });
  });

  it("does not blame the customer for a team message", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread), w.deps);
    const sentToCustomer = w.tg.sent.find((s) => s.chatId === CUSTOMER)!.id;
    await handleBusinessDelete(deletion(sentToCustomer), w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_DELETED_IN_CHAT);
  });

  it("summarises a bulk delete", async () => {
    await w.arrive();
    const before = w.tg.sent.length;
    await handleBusinessDelete(deletion(1, 2, 3, 4), w.deps);
    expect(w.tg.sent.length).toBe(before + 1);
    expect(w.tg.sent.at(-1)?.content.text).toContain("4 messages");
  });
});

describe("team edits", () => {
  async function delivered() {
    const { thread } = await w.arrive();
    const msg = teamMessage(thread, { text: "price is 10" });
    await handleTeamMessage(msg, w.deps);
    return { msg, customerMsgId: w.tg.sent.find((s) => s.chatId === CUSTOMER)!.id };
  }

  it("edits the customer's copy", async () => {
    const { msg, customerMsgId } = await delivered();
    await handleTeamEdit({ ...msg, text: "price is 12" }, w.deps);
    expect(w.tg.ops("editText")).toEqual([[CUSTOMER, customerMsgId, "price is 12", CONN]]);
  });

  it("refuses after the window", async () => {
    const { msg } = await delivered();
    w.clock = NOW + 86_400;
    await handleTeamEdit({ ...msg, text: "late" }, w.deps);
    expect(w.tg.ops("editText")).toEqual([]);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_EDIT_WINDOW);
  });

  it("reports a refused edit", async () => {
    const { msg } = await delivered();
    w.tg.failNext("editText", new TelegramError(400, "Bad Request: message can't be edited"));
    await handleTeamEdit({ ...msg, text: "x" }, w.deps);
    expect(w.tg.sent.at(-1)?.content.text).toBe(NOTE_EDIT_FAILED);
  });

  it("ignores edits of messages that were never delivered", async () => {
    const { thread } = await w.arrive();
    await handleTeamEdit(teamMessage(thread), w.deps);
    expect(w.tg.ops("editText")).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/relay/edits`.

- [ ] **Step 3: Implement**

`src/relay/edits.ts`:

```ts
import type { Customer, StoredMessage } from "../db/repo";
import { CAPTION_LIMIT, TEXT_LIMIT, clip, extractContent, isCaptionable, markEdited, textContent, type Content } from "../telegram/content";
import { isNotModified, isRateLimit, isRefusal } from "../telegram/port";
import type { TgDeletedMessages, TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { OWNER_PHONE_LABEL } from "./inbound";
import { react, reject, teamContext, windowClosed } from "./team";

export const NOTE_EDIT_WINDOW = "Edit not applied — the 24 h window has closed.";
export const NOTE_EDIT_FAILED = "Edit not applied to the customer.";
export const NOTE_DELETED_BY_CUSTOMER = "🗑 Customer deleted this message";
export const NOTE_DELETED_IN_CHAT = "🗑 This message was deleted in the customer chat";
const MAX_DELETE_NOTES = 3;

const editable = (kind: string) => kind === "text" || isCaptionable(kind);

async function customerWithTopic(connectionId: string, chatId: number, deps: Deps): Promise<(Customer & { thread_id: number }) | null> {
  if (!(await resolveConnection(connectionId, deps))) return null;
  const customer = await deps.repo.findCustomerByChat(deps.config.teamGroupId, chatId);
  return customer && customer.thread_id !== null ? { ...customer, thread_id: customer.thread_id } : null;
}

/** Applies a customer-side (or owner-phone) edit to the mirrored copy in the topic. */
async function editMirror(record: StoredMessage, content: Content, deps: Deps): Promise<void> {
  const { config, tg } = deps;
  const messageId = record.group_msg_id!;
  const label = record.direction === "owner_phone" ? `${OWNER_PHONE_LABEL}\n` : "";
  const body = label + (content.text ?? "");
  if (content.kind === "text") return tg.editText(config.teamGroupId, messageId, markEdited(body, TEXT_LIMIT));
  const caption = markEdited(body, CAPTION_LIMIT);
  // A voice message cannot have its file swapped, only its caption.
  if (content.fileId !== record.file_id && content.kind !== "voice") {
    return tg.editMedia(config.teamGroupId, messageId, content, caption);
  }
  return tg.editCaption(config.teamGroupId, messageId, caption);
}

export async function handleBusinessEdit(msg: TgMessage, deps: Deps): Promise<void> {
  const { config, repo, tg } = deps;
  if (!msg.business_connection_id || msg.sender_business_bot?.id === config.botId) return;
  const customer = await customerWithTopic(msg.business_connection_id, msg.chat.id, deps);
  if (!customer) return;
  const record = await repo.findByCustomerMsg(customer.id, msg.message_id);
  if (!record?.group_msg_id) return;
  const content = extractContent(msg);
  // Live locations send a stream of edits; they and other non-editable kinds are ignored.
  if (!content || !editable(content.kind)) return;
  if (content.text === record.text && content.fileId === record.file_id) return;

  if (record.direction === "out") {
    // The group message belongs to a teammate, so the bot cannot change it.
    await tg.send(config.teamGroupId, textContent(clip(`✏️ Edited on the owner's phone:\n${content.text ?? ""}`, TEXT_LIMIT)), {
      threadId: customer.thread_id,
      replyTo: record.group_msg_id,
    });
  } else {
    try {
      await editMirror(record, content, deps);
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }
  await repo.updateMessage(record.id, content.text, content.fileId);
}

export async function handleBusinessDelete(deleted: TgDeletedMessages, deps: Deps): Promise<void> {
  const { config, repo, tg } = deps;
  const customer = await customerWithTopic(deleted.business_connection_id, deleted.chat.id, deps);
  if (!customer) return;
  const note = (text: string, replyTo?: number) =>
    tg.send(config.teamGroupId, textContent(text), { threadId: customer.thread_id, replyTo });

  // Each note costs two subrequests, so a bulk delete gets one summary.
  if (deleted.message_ids.length > MAX_DELETE_NOTES) {
    await note(`🗑 ${deleted.message_ids.length} messages were deleted in the customer chat`);
    return;
  }
  for (const id of deleted.message_ids) {
    const record = await repo.findByCustomerMsg(customer.id, id);
    if (!record?.group_msg_id) continue;
    await note(record.direction === "in" ? NOTE_DELETED_BY_CUSTOMER : NOTE_DELETED_IN_CHAT, record.group_msg_id);
  }
}

/** A teammate edited a message that was already delivered: change the customer's copy. */
export async function handleTeamEdit(msg: TgMessage, deps: Deps): Promise<void> {
  const { repo, tg, now } = deps;
  const customer = await teamContext(msg, deps);
  if (!customer) return;
  const record = await repo.findByGroupMsg(customer.id, msg.message_id);
  if (!record || record.direction !== "out" || record.status !== "sent" || !record.customer_msg_id) return;
  const content = extractContent(msg);
  // Only text and captions are mirrored; swapping the file is not.
  if (!content || !editable(content.kind) || content.text === record.text) return;
  if (windowClosed(customer, now())) return reject(msg, NOTE_EDIT_WINDOW, deps);
  const connection = await resolveConnection(customer.business_connection_id, deps);
  if (!connection?.is_enabled || !connection.can_reply) return reject(msg, NOTE_EDIT_FAILED, deps);

  try {
    if (content.kind === "text") {
      await tg.editText(customer.chat_id, record.customer_msg_id, content.text ?? "", connection.id);
    } else {
      await tg.editCaption(customer.chat_id, record.customer_msg_id, content.text ?? "", connection.id);
    }
  } catch (e) {
    // Edits are safe to repeat, so anything but a definite refusal is retried.
    if (!isNotModified(e)) {
      if (!isRefusal(e) || isRateLimit(e)) throw e;
      return reject(msg, NOTE_EDIT_FAILED, deps);
    }
  }
  await repo.updateMessage(record.id, content.text, content.fileId);
  await react(msg, "👍", deps);
}
```

- [ ] **Step 4: Verify**

Run: `npm test` → 103 passed. `npm run typecheck` → no output.

- [ ] **Step 5: Commit**

```bash
git add src/relay/edits.ts tests/edits.test.ts
git commit -m "feat: mirror edits and customer-side deletes"
```

---

### Task 9: Queue and webhook

**Files:**
- Create: `src/queue/dispatch.ts`, `src/queue/drain.ts`, `src/webhook.ts`
- Test: `tests/queue.test.ts`

**Interfaces:**
- Consumes: all relay handlers, `readWebhookRequest`, `routeUpdate`, `Repo` queue methods.
- Produces: `dispatch(update, deps)`; `drainChat(chatKey, deps, { limit?, busyWaits? }): Promise<number>`; `DRAIN_LIMIT = 4`, `BUSY_WAITS`, `MAX_ATTEMPTS = 5`; `handleWebhook(request, deps, defer): Promise<Response>`.

- [ ] **Step 1: Write the failing test**

`tests/queue.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUSY_WAITS, DRAIN_LIMIT, MAX_ATTEMPTS, drainChat } from "../src/queue/drain";
import { TelegramError } from "../src/telegram/port";
import { handleWebhook } from "../src/webhook";
import { CUSTOMER, GROUP, customerMessage, teamMessage, testConfig } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

let w: World;
beforeAll(async () => { w = await createWorld(); });
beforeEach(async () => { await w.reset(); });

const KEY = `c:${CUSTOMER}`;
const enqueue = (id: number, text: string) =>
  w.deps.repo.enqueueUpdate(id, KEY, { update_id: id, business_message: customerMessage({ text }) }, w.clock);
const relayed = () => w.tg.texts(GROUP).filter((t) => t?.startsWith("q"));

async function deliver(body: object) {
  const work: Promise<unknown>[] = [];
  const response = await handleWebhook(
    new Request(`https://x/webhook/${testConfig.webhookPathToken}`, {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": testConfig.webhookSecret },
      body: JSON.stringify(body),
    }),
    w.deps, (p) => void work.push(p));
  await Promise.all(work);
  return response.status;
}

describe("webhook", () => {
  it("relays once even when Telegram delivers twice", async () => {
    const update = { update_id: 10, business_message: customerMessage({ text: "q1" }) };
    expect(await deliver(update)).toBe(200);
    expect(await deliver(update)).toBe(200);
    expect(relayed()).toEqual(["q1"]);
  });

  it("creates one topic when two first messages arrive together", async () => {
    await Promise.all([
      deliver({ update_id: 11, business_message: customerMessage({ text: "q1" }) }),
      deliver({ update_id: 12, business_message: customerMessage({ text: "q2" }) }),
    ]);
    expect(w.tg.ops("createTopic").filter((a) => a[1] === "Dara (@dara)")).toHaveLength(1);
    expect(relayed()).toEqual(["q1", "q2"]);
  });
});

describe("drainChat", () => {
  it("processes in order up to the limit", async () => {
    for (let i = 1; i <= DRAIN_LIMIT + 2; i++) await enqueue(i, `q${i}`);
    expect(await drainChat(KEY, w.deps)).toBe(DRAIN_LIMIT);
    expect(relayed()).toEqual(["q1", "q2", "q3", "q4"]);
  });

  it("lets a waiting invocation take over, with its own budget", async () => {
    await w.arrive();
    for (let i = 1; i <= DRAIN_LIMIT * 2; i++) await enqueue(i, `q${i}`);
    const counts = await Promise.all([drainChat(KEY, w.deps), drainChat(KEY, w.deps)]);
    expect(counts[0]! + counts[1]!).toBe(DRAIN_LIMIT * 2);
    expect(relayed()).toEqual(["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8"]);
  });

  it("stays under the free plan's 50 subrequests with the costliest queue", async () => {
    const { thread } = await w.arrive();
    const greeting = w.tg.sent.find((s) => s.content.text === "hello")!;
    for (let i = 1; i <= DRAIN_LIMIT; i++) {
      const message = teamMessage(thread, { text: `t${i}`, reply_to_message: { message_id: greeting.id } });
      await w.deps.repo.enqueueUpdate(i, `t:${thread}`, { update_id: i, message }, w.clock);
    }
    w.dbCalls = 0;
    w.tg.calls = [];
    expect(await drainChat(`t:${thread}`, w.deps)).toBe(DRAIN_LIMIT);
    expect(w.dbCalls + w.tg.calls.length + BUSY_WAITS).toBeLessThanOrEqual(45);
  });

  it("stops at a failure so nothing overtakes, then retries after the backoff", async () => {
    await w.arrive();
    await enqueue(1, "q1");
    await enqueue(2, "q2");
    w.tg.failNext("send", new Error("network"));
    await drainChat(KEY, w.deps);
    expect(relayed()).toEqual([]);
    w.clock += 15;
    await drainChat(KEY, w.deps);
    expect(relayed()).toEqual(["q1", "q2"]);
  });

  it("waits as long as Telegram asks on a 429", async () => {
    await w.arrive();
    await enqueue(1, "q1");
    w.tg.failNext("send", new TelegramError(429, "Too Many Requests", 100));
    await drainChat(KEY, w.deps);
    w.clock += 100;
    expect(await drainChat(KEY, w.deps)).toBe(0);
    w.clock += 1;
    await drainChat(KEY, w.deps);
    expect(relayed()).toEqual(["q1"]);
  });

  it(`alerts after ${MAX_ATTEMPTS} failures and moves on`, async () => {
    await w.arrive();
    await enqueue(1, "q1");
    await enqueue(2, "q2");
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      w.tg.failNext("send", new TelegramError(400, "Bad Request: nope"));
      await drainChat(KEY, w.deps);
      w.clock += 300;
    }
    expect(w.tg.texts(GROUP).some((t) => t?.includes("could not be relayed after 5 tries"))).toBe(true);
    await drainChat(KEY, w.deps);
    expect(relayed()).toEqual(["q2"]);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/queue/drain`.

- [ ] **Step 3: Implement**

`src/queue/dispatch.ts`:

```ts
import { handleBusinessConnection, handleMyChatMember } from "../relay/connection";
import type { Deps } from "../relay/deps";
import { handleBusinessDelete, handleBusinessEdit, handleTeamEdit } from "../relay/edits";
import { handleBusinessMessage } from "../relay/inbound";
import { handleTeamMessage } from "../relay/outbound";
import type { TgUpdate } from "../telegram/schema";

export async function dispatch(update: TgUpdate, deps: Deps): Promise<void> {
  if (update.business_message) return handleBusinessMessage(update.business_message, deps);
  if (update.edited_business_message) return handleBusinessEdit(update.edited_business_message, deps);
  if (update.deleted_business_messages) return handleBusinessDelete(update.deleted_business_messages, deps);
  if (update.message) return handleTeamMessage(update.message, deps);
  if (update.edited_message) return handleTeamEdit(update.edited_message, deps);
  if (update.business_connection) return handleBusinessConnection(update.business_connection, deps);
  if (update.my_chat_member) return handleMyChatMember(update.my_chat_member, deps);
}
```

`src/queue/drain.ts`:

```ts
import type { Deps } from "../relay/deps";
import { alertInternal } from "../relay/internal";
import { describeError, isRateLimit } from "../telegram/port";
import { UpdateSchema } from "../telegram/schema";
import { dispatch } from "./dispatch";

export const MAX_ATTEMPTS = 5;
/**
 * Updates per invocation. The free plan allows 50 subrequests per invocation and
 * one update costs at most about 13, so 4 plus the waits below stays under it.
 */
export const DRAIN_LIMIT = 4;
/** A webhook that finds its chat busy waits and takes over, using its own budget. */
export const BUSY_WAITS = 4;
export const BUSY_WAIT_MS = 1500;
const BACKOFF_SECONDS = [15, 60, 120, 300];

const deadAlert = (updateId: number) =>
  `⚠️ A message could not be relayed after ${MAX_ATTEMPTS} tries (update ${updateId}). Check the Worker logs.`;

/**
 * Works through one chat's queue in order. Stops at the first failure so a
 * later message can never overtake an earlier one. Returns how many were claimed.
 */
export async function drainChat(
  chatKey: string,
  deps: Deps,
  { limit = DRAIN_LIMIT, busyWaits = BUSY_WAITS } = {},
): Promise<number> {
  const { repo, now, log, sleep } = deps;
  let claimed = 0;
  let waits = 0;
  while (claimed < limit) {
    const job = await repo.claimNext(chatKey, now());
    if (!job) break;
    if ("busy" in job) {
      if (waits++ >= busyWaits) break;
      await sleep(BUSY_WAIT_MS);
      continue;
    }
    claimed++;
    try {
      // More claims than attempts means the Worker keeps dying on this update.
      if (job.attempts > MAX_ATTEMPTS) throw new Error("abandoned");
      await dispatch(UpdateSchema.parse(job.payload), deps);
      await repo.completeUpdate(job.update_id);
    } catch (e) {
      const limited = isRateLimit(e);
      const delay = limited
        ? (e.retryAfter ?? 30) + 1
        : (BACKOFF_SECONDS[job.attempts - 1] ?? BACKOFF_SECONDS[BACKOFF_SECONDS.length - 1]!);
      const { dead } = await repo.failUpdate(job.update_id, describeError(e), now() + delay, !limited, MAX_ATTEMPTS);
      log("error", "update_failed", { update_id: job.update_id, attempts: job.attempts, dead, error: describeError(e) });
      if (dead) {
        await alertInternal(deadAlert(job.update_id), deps);
        continue;
      }
      break;
    }
  }
  return claimed;
}
```

`src/webhook.ts`:

```ts
import { drainChat } from "./queue/drain";
import type { Deps } from "./relay/deps";
import { readWebhookRequest } from "./security/webhook";
import { describeError } from "./telegram/port";
import { routeUpdate } from "./telegram/route";

const ack = () => new Response("ok");

/** Verify, store, answer. The actual work runs after the answer via `defer`. */
export async function handleWebhook(request: Request, deps: Deps, defer: (work: Promise<unknown>) => void): Promise<Response> {
  const result = await readWebhookRequest(request, deps.config);
  if (!result.ok) return new Response(null, { status: result.status });
  if (!result.update) {
    deps.log("warn", "update_shape_ignored");
    return ack();
  }
  const chatKey = routeUpdate(result.update, deps.config);
  if (!chatKey) return ack();
  // If storing fails we answer 500 and Telegram delivers the update again.
  const isNew = await deps.repo.enqueueUpdate(result.update.update_id, chatKey, result.update, deps.now());
  if (isNew) {
    defer(drainChat(chatKey, deps).catch((e) => deps.log("error", "drain_failed", { error: describeError(e) })));
  }
  return ack();
}
```

- [ ] **Step 4: Verify**

Run: `npm test` → 111 passed. `npm run typecheck` → no output.

- [ ] **Step 5: Commit**

```bash
git add src/queue src/webhook.ts tests/queue.test.ts
git commit -m "feat: durable per-chat ordered processing behind the webhook"
```

---

### Task 10: Scheduled jobs and Worker entry

**Files:**
- Create: `src/jobs/close-expired.ts`, `src/jobs/scheduled.ts`
- Modify: `src/index.ts` (replace the Task 1 stub entirely)
- Test: `tests/jobs.test.ts`

**Interfaces:**
- Consumes: `drainChat`, `Repo.expiredCustomers/markClosed/dueChatKeys/purge`.
- Produces: `closeExpired(deps)`, `CLOSE_NOTICE`, `retryDue(deps)`, `runScheduled(scheduledTimeMs, deps)`; `buildDeps(env): Deps`; the default Worker export.

- [ ] **Step 1: Write the failing test**

`tests/jobs.test.ts`:

```ts
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLOSE_NOTICE, closeExpired } from "../src/jobs/close-expired";
import { runScheduled } from "../src/jobs/scheduled";
import worker from "../src/index";
import { TelegramError } from "../src/telegram/port";
import { CUSTOMER, GROUP, NOW, customerMessage } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

let w: World;
beforeAll(async () => { w = await createWorld(); });
beforeEach(async () => { await w.reset(); });

const enqueue = (id: number, text: string) =>
  w.deps.repo.enqueueUpdate(id, `c:${CUSTOMER}`, { update_id: id, business_message: customerMessage({ text }) }, w.clock);
const relayed = () => w.tg.texts(GROUP).filter((t) => t?.startsWith("q"));

describe("scheduled jobs", () => {
  const at = (hour: number, minute: number) => Date.UTC(2027, 0, 1, hour, minute);

  it("closes an expired topic with a silent notice", async () => {
    const { thread } = await w.arrive();
    w.clock = NOW + 86_400;
    await closeExpired(w.deps);
    expect(w.tg.sent.at(-1)).toMatchObject({ options: { threadId: thread, silent: true }, content: { text: CLOSE_NOTICE } });
    expect(w.tg.ops("closeTopic")).toEqual([[GROUP, thread]]);
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.topic_state).toBe("closed");
    await closeExpired(w.deps);
    expect(w.tg.ops("closeTopic")).toHaveLength(1);
  });

  it("reopens if the customer wrote while it was closing", async () => {
    const { thread } = await w.arrive();
    w.clock = NOW + 86_400;
    const close = w.tg.closeTopic.bind(w.tg);
    w.tg.closeTopic = async (chat, id) => {
      await close(chat, id);
      await w.deps.repo.inboundContext({
        groupId: GROUP, connectionId: "conn-1", chatId: CUSTOMER, user: { id: CUSTOMER, first_name: "Dara" },
        messageTs: w.clock, customerMsgId: 555, replyTo: null, floodLimit: 30, now: w.clock,
      });
    };
    await closeExpired(w.deps);
    expect(w.tg.ops("reopenTopic")).toEqual([[GROUP, thread]]);
  });

  it("forgets a topic the team deleted", async () => {
    await w.arrive();
    w.clock = NOW + 86_400;
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message thread not found"));
    await closeExpired(w.deps);
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBeNull();
  });

  it("retries stuck updates between the closing runs", async () => {
    await enqueue(1, "q1");
    await runScheduled(at(10, 5), w.deps);
    expect(relayed()).toEqual([]);
    await runScheduled(at(10, 6), w.deps);
    expect(relayed()).toEqual(["q1"]);
  });

  it("purges once a day", async () => {
    await runScheduled(at(20, 1), w.deps);
    expect(w.logs).toContain("purged");
  });
});

describe("worker entry", () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

  it("answers /health without any configuration", async () => {
    const response = await worker.fetch(new Request("https://x/health"), {}, ctx);
    expect(await response.text()).toBe("ok");
  });

  it("says nothing about why it failed", async () => {
    const response = await worker.fetch(new Request("https://x/webhook/a", { method: "POST" }), {}, ctx);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npm test`
Expected: FAIL, cannot find `../src/jobs/close-expired`.

- [ ] **Step 3: Implement**

`src/jobs/close-expired.ts`:

```ts
import type { Deps } from "../relay/deps";
import { textContent } from "../telegram/content";
import { describeError, isNotModified, isRateLimit, isThreadMissing } from "../telegram/port";

export const CLOSE_NOTICE = "🔒 24 h window closed — topic reopens when the customer writes";
/** 3 subrequests each; keeps one cron run well under 50. */
export const CLOSE_BATCH = 12;

export async function closeExpired(deps: Deps): Promise<void> {
  const { config, repo, tg, now, log } = deps;
  const group = config.teamGroupId;
  for (const customer of await repo.expiredCustomers(group, now(), CLOSE_BATCH)) {
    const threadId = customer.thread_id!;
    try {
      await tg.send(group, textContent(CLOSE_NOTICE), { threadId, silent: true });
      await tg.closeTopic(group, threadId).catch((e) => {
        if (!isNotModified(e)) throw e;
      });
      // The customer may have written while we were closing.
      if (!(await repo.markClosed(customer.id, now()))) await tg.reopenTopic(group, threadId);
    } catch (e) {
      // A deleted topic is forgotten; the next customer message creates a new one.
      if (isThreadMissing(e)) await repo.setTopic(customer.id, null, "creating");
      else log("warn", "close_failed", { customer_id: customer.id, error: describeError(e) });
      if (isRateLimit(e)) break;
    }
  }
}
```

`src/jobs/scheduled.ts`:

```ts
import { DRAIN_LIMIT, drainChat } from "../queue/drain";
import type { Deps } from "../relay/deps";
import { closeExpired } from "./close-expired";

export async function retryDue(deps: Deps): Promise<void> {
  let budget = DRAIN_LIMIT;
  for (const key of await deps.repo.dueChatKeys(deps.now(), budget)) {
    if (budget <= 0) break;
    budget -= Math.max(1, await drainChat(key, deps, { limit: budget, busyWaits: 0 }));
  }
}

/**
 * Runs every minute. The two jobs alternate so each gets the full subrequest
 * budget: closing every 5th minute, retries the other four.
 */
export async function runScheduled(scheduledTimeMs: number, deps: Deps): Promise<void> {
  const time = new Date(scheduledTimeMs);
  const minute = time.getUTCMinutes();
  if (minute % 5 === 0) await closeExpired(deps);
  else await retryDue(deps);
  // Once a day, 20:01 UTC (03:01 in Cambodia).
  if (time.getUTCHours() === 20 && minute === 1) {
    const removed = await deps.repo.purge(deps.now());
    deps.log("info", "purged", removed);
  }
}
```

`src/index.ts`:

```ts
import { parseConfig } from "./config";
import { Repo } from "./db/repo";
import { supabaseRpc } from "./db/supabase";
import { runScheduled } from "./jobs/scheduled";
import { consoleLogger } from "./log";
import type { Deps } from "./relay/deps";
import { createTelegram } from "./telegram/api";
import { describeError } from "./telegram/port";
import { handleWebhook } from "./webhook";

type Env = Record<string, unknown>;

export function buildDeps(env: Env): Deps {
  const config = parseConfig(env);
  return {
    config,
    repo: new Repo(supabaseRpc(config.supabaseUrl, config.supabaseKey)),
    tg: createTelegram(config.botToken),
    log: consoleLogger,
    now: () => Math.floor(Date.now() / 1000),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/health") return new Response("ok");
    try {
      return await handleWebhook(request, buildDeps(env), (work) => ctx.waitUntil(work));
    } catch (e) {
      // Nothing about the failure leaves the Worker.
      consoleLogger("error", "request_failed", {
        error: describeError(e),
        detail: e instanceof Error && e.message.startsWith("Invalid configuration") ? e.message : undefined,
      });
      return new Response(null, { status: 500 });
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runScheduled(controller.scheduledTime, buildDeps(env));
  },
};
```

- [ ] **Step 4: Verify**

Run: `npm test` → 118 passed. `npm run typecheck` → no output. `npx wrangler deploy --dry-run` → builds without errors.

- [ ] **Step 5: Boot it locally**

Run `npx wrangler dev --port 8799` in the background, then `curl -s -w " %{http_code}" http://127.0.0.1:8799/health` and `curl -s -w "%{http_code}" -X POST http://127.0.0.1:8799/webhook/x`.
Expected: `ok 200` and `404`. Stop the dev server. Do not send test webhooks with the real `.env`: that would write to the real database.

- [ ] **Step 6: Commit**

```bash
git add src tests/jobs.test.ts
git commit -m "feat: close expired topics, retry, purge, and Worker entry point"
```

---

### Task 11: Setup scripts

**Files:**
- Create: `scripts/push-secrets.ts`, `scripts/set-webhook.ts`, `scripts/check-setup.ts`

**Interfaces:**
- Consumes: `parseConfig`, `buildDeps`, `alertInternal`, `internalKey`, `ALLOWED_UPDATES`, `required`.
- Produces: `npm run secrets:push`, `npm run webhook:set [-- --drop-pending | --delete]`, `npm run check [-- --init]`.

- [ ] **Step 1: Write the scripts**

`scripts/push-secrets.ts`:

```ts
/** Copies the Worker's settings from .env to Cloudflare. Values go over stdin, never argv. */
import { spawnSync } from "node:child_process";
import { parseConfig } from "../src/config";

const NAMES = [
  "BOT_TOKEN", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "WEBHOOK_SECRET", "WEBHOOK_PATH_TOKEN",
  "TEAM_GROUP_ID", "OWNER_USER_ID", "TEAM_USER_IDS", "ALLOWED_CUSTOMER_IDS",
] as const;

const config = parseConfig(process.env); // refuse to push anything the Worker would reject
const body = JSON.stringify(Object.fromEntries(NAMES.map((name) => [name, process.env[name]!.trim()])));

console.log(config.allowedCustomerIds === "*"
  ? "Mode: LIVE (every customer is relayed)"
  : `Mode: TEST (only ${config.allowedCustomerIds.length} customer id(s) are relayed)`);

const result = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "secret", "bulk"], {
  input: body,
  stdio: ["pipe", "inherit", "inherit"],
});
process.exit(result.status ?? 1);
```

`scripts/set-webhook.ts`:

```ts
/**
 * npm run webhook:set                     register the webhook
 * npm run webhook:set -- --drop-pending   ...and discard updates Telegram has queued
 * npm run webhook:set -- --delete         remove the webhook
 */
import { Api } from "grammy";
import { parseConfig } from "../src/config";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { required } from "./env";

const api = new Api(required("BOT_TOKEN"));

if (process.argv.includes("--delete")) {
  await api.deleteWebhook();
  console.log("Webhook removed.");
  process.exit(0);
}

const config = parseConfig(process.env);
const base = required("WORKER_URL").replace(/\/$/, "");
if (!base.startsWith("https://")) throw new Error("WORKER_URL must start with https://");
const health = await fetch(`${base}/health`);
if (!health.ok) throw new Error(`${base}/health answered ${health.status}. Deploy first.`);

await api.setWebhook(`${base}/webhook/${config.webhookPathToken}`, {
  secret_token: config.webhookSecret,
  allowed_updates: ALLOWED_UPDATES,
  drop_pending_updates: process.argv.includes("--drop-pending"),
  max_connections: 10,
});
const info = await api.getWebhookInfo();
console.log(`Webhook set on ${base}/webhook/<hidden> · pending: ${info.pending_update_count}`);
```

`scripts/check-setup.ts`:

```ts
/**
 * Verifies Telegram, Supabase and Cloudflare are wired up.
 * `npm run check -- --init` also creates the Internal topic and posts a hello there.
 */
import { Api } from "grammy";
import { buildDeps } from "../src/index";
import { alertInternal, internalKey } from "../src/relay/internal";
import { ALLOWED_UPDATES } from "../src/telegram/updates";
import { describeError } from "../src/telegram/port";

const deps = buildDeps(process.env);
const { config, repo } = deps;
const api = new Api(config.botToken);
let failures = 0;

async function check(label: string, run: () => Promise<string>) {
  try {
    console.log(`✅ ${label}: ${await run()}`);
  } catch (e) {
    failures++;
    console.log(`❌ ${label}: ${e instanceof Error && e.name === "Error" ? e.message : describeError(e)}`);
  }
}
function ensure(condition: unknown, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

console.log(config.allowedCustomerIds === "*" ? "Mode: LIVE" : `Mode: TEST (${config.allowedCustomerIds.length} customer id(s))`);

await check("Bot", async () => {
  const me = await api.getMe();
  ensure(me.can_connect_to_business, "Business Mode is off. BotFather > /mybots > Bot Settings > Business Mode");
  return `@${me.username}`;
});
await check("Group", async () => {
  const chat = await api.getChat(config.teamGroupId);
  ensure(chat.type === "supergroup" && chat.is_forum, "not a supergroup with Topics turned on");
  return `"${chat.title}"`;
});
await check("Bot rights", async () => {
  const member = await api.getChatMember(config.teamGroupId, config.botId);
  ensure(member.status === "administrator", "the bot is not an administrator");
  ensure(member.can_manage_topics, "missing right: Manage Topics");
  ensure(member.can_pin_messages, "missing right: Pin Messages");
  return "manage topics, pin messages";
});
await check("Database", async () => {
  const internal = await repo.configGet(internalKey(config.teamGroupId));
  return internal ? `reachable, Internal topic ${internal}` : "reachable, Internal topic not created yet";
});
await check("Worker", async () => {
  const base = process.env.WORKER_URL?.replace(/\/$/, "");
  ensure(base, "WORKER_URL is empty in .env");
  ensure((await fetch(`${base}/health`)).ok, "/health does not answer");
  return base;
});
await check("Webhook", async () => {
  const info = await api.getWebhookInfo();
  const expected = `${process.env.WORKER_URL?.replace(/\/$/, "")}/webhook/${config.webhookPathToken}`;
  ensure(info.url === expected, "not set to this Worker. Run npm run webhook:set");
  const missing = ALLOWED_UPDATES.filter((u) => !info.allowed_updates?.includes(u));
  ensure(missing.length === 0, `missing update types: ${missing.join(", ")}`);
  const recent = info.last_error_date && Date.now() / 1000 - info.last_error_date < 3600;
  ensure(!recent, `Telegram reported an error in the last hour: ${info.last_error_message}`);
  return `ok, ${info.pending_update_count} pending`;
});

if (process.argv.includes("--init") && failures === 0) {
  await alertInternal("✅ TelegramHub is connected.", deps);
  console.log("Sent a hello to the Internal topic.");
}
process.exit(failures ? 1 : 0);
```

- [ ] **Step 2: Verify they refuse an incomplete configuration**

Run: `npm run typecheck` → no output. Run `npm run secrets:push` while at least one required value in `.env` is still empty: expected `Invalid configuration. <NAME>: ...` and nothing sent to Cloudflare. (If `.env` is already complete, skip this check: running it would push for real.)

- [ ] **Step 3: Commit**

```bash
git add scripts
git commit -m "chore: add secret push, webhook registration and setup check"
```

---

### Task 12: Apply the migration to the owner's Supabase project

**Files:** none (remote change). Confirm with the owner before running it.

- [ ] **Step 1: Identify the project**

Read only the `SUPABASE_URL` line of `.env` (it is not a secret); the subdomain is the project ref. Compare it with `list_projects` on the Supabase connection.

- [ ] **Step 2: Make sure it is awake and free of name clashes**

If listed: when status is `INACTIVE`, ask the owner before `restore_project`, then wait for `ACTIVE_HEALTHY`. Run `list_tables` on schema `public`: there must be no table starting with `th_`. If there is, stop and ask.
If not listed: ask the owner to open the project (restoring it if paused) and use its SQL Editor.

- [ ] **Step 3: Apply**

If listed: `apply_migration` with name `init` and the exact contents of `supabase/migrations/20261202000000_init.sql`.
If not listed: the owner pastes that file into SQL Editor and runs it once.
Expected: success with no error.

- [ ] **Step 4: Verify**

Run in SQL (connection or editor):

```sql
select relname, relrowsecurity from pg_class where relname like 'th\_%' and relkind = 'r' order by 1;
select has_table_privilege('anon', 'public.th_customers', 'select') as anon_table,
       has_function_privilege('anon', 'public.th_config_get(text)', 'execute') as anon_function,
       has_function_privilege('service_role', 'public.th_config_get(text)', 'execute') as service_function;
```

Expected: five tables with `relrowsecurity = true`; `false, false, true`.

- [ ] **Step 5: Advisors**

If listed, run `get_advisors` for security and performance. "RLS enabled, no policy" on `th_*` is intended. Fix anything else about `th_*` objects with a new migration file (and a test), never by editing the applied one. Report, but do not change, findings about the owner's other objects.

---

### Task 13: Deploy in test mode

- [ ] **Step 1: Pre-flight**

Run: `npm test`, `npm run typecheck`, `npm audit`, `npx wrangler whoami`, `git status --short`.
Expected: all pass, 0 vulnerabilities, logged in, clean tree. `.env` has the **test** group id and a tester id (not `*`) in `ALLOWED_CUSTOMER_IDS`.

- [ ] **Step 2: Deploy**

Run: `npm run deploy`
Expected: a `https://telegramhub.<subdomain>.workers.dev` URL and the cron trigger listed. If Wrangler asks to register a workers.dev subdomain, the owner picks the name. Put the URL in `.env` as `WORKER_URL`.

- [ ] **Step 3: Push settings**

Run: `npm run secrets:push`
Expected: first line `Mode: TEST (only 1 customer id(s) are relayed)`. **If it says LIVE, stop.**

- [ ] **Step 4: Register the webhook**

Run: `npm run webhook:set -- --drop-pending`
Expected: `Webhook set on .../webhook/<hidden>`. Dropping queued updates is right the first time: they predate test mode and are still in the owner's Telegram.

- [ ] **Step 5: Check everything**

Run: `npm run check -- --init`
Expected: ✅ on Bot, Group, Bot rights, Database, Worker, Webhook, then "TelegramHub is connected." in a new Internal topic.

- [ ] **Step 6: Watch the logs**

Run `npx wrangler tail --format pretty` in the background during Task 14. Confirm no log line contains message text.

- [ ] **Step 7: Record**

Update `docs/project-memory.md` (deployed date, URL host, test mode) and commit.

---

### Task 14: End-to-end acceptance on the disposable group (owner needed)

- [ ] **Step 1: Run the checklist**

Work through "End-to-end acceptance checklist" in `docs/owner-gates.md`, ticking each item only after seeing it.

For a quick look at topic closing without waiting, expire the tester's window in SQL, then wait up to 5 minutes:

```sql
update public.th_customers set window_expires_at = now() where chat_id = <tester id>;
```

This checks our closing logic only. Keep the real 24 h item for a real 24 h wait.

- [ ] **Step 2: Check the data**

```sql
select status, count(*) from public.th_inbound_updates group by 1;
select count(*) as kept_payloads from public.th_inbound_updates where status = 'done' and payload is not null;
select count(distinct chat_id) as customers from public.th_customers;
```

Expected: no `dead` rows, `kept_payloads = 0`, `customers = 1` (only the tester).

- [ ] **Step 3: Fix anything that failed**

For each failure use superpowers:systematic-debugging, add a failing test that reproduces it, fix, redeploy, re-run that item.

- [ ] **Step 4: Review before go-live**

Run /security-review and superpowers:requesting-code-review. Fix real findings. Commit.

---

### Task 15: Go live (owner needed)

- [ ] **Step 1: Prepare the real group**

Owner completes "Open: before go-live" in `docs/owner-gates.md` except the Chatbots change.

- [ ] **Step 2: Switch the settings**

In `.env`: set `TEAM_GROUP_ID` to the real group's id (to find it: `npm run webhook:set -- --delete`, then `npm run discover`, send any message in a topic of the real group, read the `GROUP` line with that group's title), set `ALLOWED_CUSTOMER_IDS=*`, and set `TEAM_USER_IDS` if only some members may reply.

Run: `npm run secrets:push` (expected `Mode: LIVE`), `npm run webhook:set`, `npm run check -- --init`.
Expected: all ✅ and a hello in the real group's new Internal topic.

Test records stay separate: they are keyed by the test group's id.

- [ ] **Step 3: Open the tap**

Owner changes Telegram → Business → Chatbots from "only the tester" to their customers, excluding family and personal chats. Owner removes the bot from the disposable group.

- [ ] **Step 4: Watch the first real conversation**

With `npx wrangler tail` running, confirm one real customer message creates a topic and one reply arrives.

- [ ] **Step 5: Know the kill switch**

Any of these stops the relay at once, and no customer message is lost from the owner's Telegram:
1. Telegram → Business → Chatbots → remove the bot.
2. `npm run webhook:set -- --delete`.

- [ ] **Step 6: Record and push**

Update `docs/project-memory.md`, tick the gates, commit, and push to `maxlexer/TelegramHub` when the owner says so.

---

## Spec coverage

| Spec | Tasks |
|---|---|
| §4 architecture, module layout | 1, 9, 10 |
| §5 data model | 5, 12 |
| §6.1 webhook handling | 4, 5, 9 |
| §6.2 customer to team | 6 |
| §6.3 team to customer | 7 |
| §6.4 edits, deletes, connection changes | 6, 8 |
| §6.5 scheduled job | 10 |
| §7 message types | 2, 14 |
| §8 reliability | 5, 6, 7, 9 |
| §9 security | 1, 2, 4, 5, 9, 12, 14 |
| §10 setup | 1, 11, 12, 13 |
| §11 testing | all, 14 |
| §12 operations | 9, 11, 13 |
| §13 spikes | 3 |
| §15 owner gates | 3, 12, 14, 15 |

## Known limits

- After go-live there is no separate Telegram test environment. Returning to test mode pauses relaying for real customers.
- A crash between creating a topic and saving its id leaves one empty topic behind.
- A crash after relaying a customer message but before recording it can repeat that message in the team group.
- If two updates of one chat reach the Worker out of order within milliseconds, they are relayed in arrival order.
- A bulk delete of more than 3 messages gets one summary note instead of one per message.
