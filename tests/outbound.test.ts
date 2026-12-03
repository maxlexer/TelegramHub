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
const lastNote = () => (w.tg.sent.at(-1)?.content.text ?? "").split("\n")[0];

describe("team to customer", () => {
  it("sends through the business connection, with no reaction and no note", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toHaveLength(1);
    expect(toCustomer()[0]).toMatchObject({ options: { businessConnectionId: CONN }, content: { text: "hi, how can we help?" } });
    expect(toCustomer()[0]?.options.replyTo).toBeUndefined();
    expect(w.tg.sent.at(-1)?.chatId).toBe(CUSTOMER);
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
    const before = w.tg.sent.length;
    await handleTeamMessage(teamMessage(thread, over), w.deps);
    expect(w.tg.sent.slice(before)).toEqual([]);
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
  it("reports a failure in Internal with a link to the team message, not in the topic", async () => {
    const { thread } = await w.arrive();
    const msg = teamMessage(thread, { text: undefined, poll: {} });
    const before = w.tg.sent.length;
    await handleTeamMessage(msg, w.deps);
    const notes = w.tg.sent.slice(before);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.options.threadId).not.toBe(thread);
    expect(notes[0]!.options.replyTo).toBeUndefined();
    const chat = String(GROUP).replace(/^-100/, "");
    expect(notes[0]!.content.text).toBe(`${NOTE_UNSUPPORTED}\nhttps://t.me/c/${chat}/${thread}/${msg.message_id}`);
  });

  it("drops a send just inside the safety margin", async () => {
    const { thread } = await w.arrive();
    w.clock = NOW + 86_400 - WINDOW_MARGIN;
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(toCustomer()).toEqual([]);
    expect(lastNote()).toBe(NOTE_WINDOW);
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
    expect(lastNote()).toBe(NOTE_REPLIES_OFF);
  });

  it("refuses unsupported types", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread, { text: undefined, poll: {} }), w.deps);
    expect(lastNote()).toBe(NOTE_UNSUPPORTED);
  });

  it("explains a Telegram refusal without leaking details", async () => {
    const { thread } = await w.arrive();
    w.tg.failNext("send", new TelegramError(403, "Forbidden: bot was blocked by the user"));
    await handleTeamMessage(teamMessage(thread), w.deps);
    expect(lastNote()).toBe(NOTE_REFUSED);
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
    expect(lastNote()).toBe(NOTE_UNKNOWN);
  });

  it("reports an interrupted earlier attempt instead of sending again", async () => {
    const { customer, thread } = await w.arrive();
    const msg = teamMessage(thread);
    await w.deps.repo.reserveOutbound({
      customerId: customer.id, groupMsgId: msg.message_id, senderId: TEAMMATE, kind: "text", text: "x", fileId: null, now: NOW,
    });
    await handleTeamMessage(msg, w.deps);
    expect(toCustomer()).toEqual([]);
    expect(lastNote()).toBe(NOTE_UNKNOWN);
  });
});
