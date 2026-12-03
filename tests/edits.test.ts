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

  it("forgets a deleted topic instead of retrying the edit", async () => {
    await w.arrive();
    const { msg } = await mirrored();
    w.tg.failNext("editText", new TelegramError(400, "Bad Request: message thread not found"));
    await expect(handleBusinessEdit({ ...msg, text: "v2" }, w.deps)).resolves.toBeUndefined();
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBeNull();
  });

  it("gives up on an edit Telegram refuses, but retries a server error", async () => {
    const { thread } = await w.arrive();
    const { msg } = await mirrored();
    w.tg.failNext("editText", new TelegramError(400, "Bad Request: message to edit not found"));
    await expect(handleBusinessEdit({ ...msg, text: "v2" }, w.deps)).resolves.toBeUndefined();
    expect(w.logs).toContain("mirror_dropped");
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBe(thread);
    w.tg.failNext("editText", new TelegramError(500, "Internal Server Error"));
    await expect(handleBusinessEdit({ ...msg, text: "v3" }, w.deps)).rejects.toThrow("tg:500");
  });

  it("forgets a deleted topic when the owner's edit note cannot be posted", async () => {
    const { thread } = await w.arrive();
    await handleTeamMessage(teamMessage(thread), w.deps);
    const sentToCustomer = w.tg.sent.find((s) => s.chatId === CUSTOMER)!.id;
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message thread not found"));
    await expect(handleBusinessEdit(ownerMessage({ message_id: sentToCustomer, text: "changed" }), w.deps)).resolves.toBeUndefined();
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBeNull();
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

  it("forgets a deleted topic instead of retrying the note", async () => {
    await w.arrive();
    const { msg } = await mirrored();
    w.tg.failNext("send", new TelegramError(400, "Bad Request: message thread not found"));
    await expect(handleBusinessDelete(deletion(msg.message_id), w.deps)).resolves.toBeUndefined();
    expect((await w.deps.repo.findCustomerByChat(GROUP, CUSTOMER))?.thread_id).toBeNull();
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
    expect(w.tg.sent.at(-1)?.content.text?.split("\n")[0]).toBe(NOTE_EDIT_WINDOW);
  });

  it("reports a refused edit", async () => {
    const { msg } = await delivered();
    w.tg.failNext("editText", new TelegramError(400, "Bad Request: message can't be edited"));
    await handleTeamEdit({ ...msg, text: "x" }, w.deps);
    expect(w.tg.sent.at(-1)?.content.text?.split("\n")[0]).toBe(NOTE_EDIT_FAILED);
  });

  it("ignores edits of messages that were never delivered", async () => {
    const { thread } = await w.arrive();
    await handleTeamEdit(teamMessage(thread), w.deps);
    expect(w.tg.ops("editText")).toEqual([]);
  });
});
