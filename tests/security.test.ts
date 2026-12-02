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
  ])("rejects %s", async (_name, over, status) => {
    expect(await readWebhookRequest(request(over), testConfig)).toEqual({ ok: false, status });
  });

  it("acknowledges but ignores a shape it does not understand", async () => {
    expect(await readWebhookRequest(request({ body: '{"update_id":"x"}' }), testConfig)).toEqual({
      ok: true,
      update: null,
      dropped: { updateId: null, issuePath: "update_id" },
    });
  });

  it("reports a dropped update with its id and issue path, never its text", async () => {
    const body = JSON.stringify({
      update_id: 7,
      message: { message_id: 1, date: 1, text: "SECRET-TEXT-123", chat: "broken" },
    });
    const result = await readWebhookRequest(request({ body }), testConfig);
    expect(result).toMatchObject({ ok: true, update: null, dropped: { updateId: 7 } });
    if (!result.ok || !result.dropped) throw new Error("expected a dropped update");
    expect(result.dropped.issuePath).not.toBe("");
    expect(JSON.stringify(result)).not.toContain("SECRET-TEXT-123");
  });

  it("acknowledges broken JSON as dropped with issuePath json", async () => {
    expect(await readWebhookRequest(request({ body: "{" }), testConfig)).toEqual({
      ok: true,
      update: null,
      dropped: { updateId: null, issuePath: "json" },
    });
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
