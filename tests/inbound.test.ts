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

  it("makes the customer's name tappable on the info card and the Internal alert", async () => {
    const { thread } = await w.arrive();
    const card = w.tg.sent.find((s) => s.options.threadId === thread)!.content;
    expect(card.mention).toEqual({ offset: "👤 ".length, length: "Dara".length, userId: CUSTOMER });
    const alert = w.tg.sent.find((s) => s.content.text?.startsWith("🆕"))!.content;
    expect(alert.mention).toEqual({ offset: "🆕 New customer: ".length, length: "Dara".length, userId: CUSTOMER });
  });

  it("mentions a customer who has no username", async () => {
    await handleBusinessMessage(
      customerMessage({ from: { id: CUSTOMER, is_bot: false, first_name: "Dara", last_name: "Kim" } }), w.deps);
    const card = w.tg.sent.find((s) => s.content.text?.startsWith("👤"))!.content;
    expect(card.text).toMatch(/^👤 Dara Kim\nID: 555/);
    expect(card.mention).toEqual({ offset: "👤 ".length, length: "Dara Kim".length, userId: CUSTOMER });
  });

  it("falls back to plain text when Telegram refuses the mention", async () => {
    w.tg.failNext("send", new TelegramError(400, "Bad Request: can't parse entities"));
    const { thread } = await w.arrive();
    const cards = w.tg.sent.filter((s) => s.options.threadId === thread && s.content.text?.startsWith("👤"));
    expect(cards).toHaveLength(1);
    const [card] = cards as [(typeof cards)[number]];
    expect(card.content.mention).toBeUndefined();
    expect(w.tg.ops("pin")).toEqual([[GROUP, card.id]]);
    expect(w.tg.texts(GROUP)).toContain("hello");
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

  it("forgets a deleted topic instead of retrying, so the next customer message rebuilds it", async () => {
    await w.arrive();
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message thread not found"));
    await expect(handleBusinessMessage(ownerMessage(), w.deps)).resolves.toBeUndefined();
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBeNull();
    await handleBusinessMessage(customerMessage({ text: "still there?" }), w.deps);
    expect(w.tg.ops("createTopic").length).toBeGreaterThanOrEqual(2);
  });

  it("drops the copy on a definite refusal but retries a server error", async () => {
    await w.arrive();
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message is too long"));
    await expect(handleBusinessMessage(ownerMessage({ message_id: 701 }), w.deps)).resolves.toBeUndefined();
    w.tg.failNext("send", new TelegramError(500, "Internal Server Error"));
    await expect(handleBusinessMessage(ownerMessage({ message_id: 702 }), w.deps)).rejects.toThrow("tg:500");
    w.tg.failNext("send", new TelegramError(429, "Too Many Requests", 5));
    await expect(handleBusinessMessage(ownerMessage({ message_id: 703 }), w.deps)).rejects.toThrow("tg:429");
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
