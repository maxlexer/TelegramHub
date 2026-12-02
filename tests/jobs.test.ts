import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLOSE_NOTICE, closeExpired } from "../src/jobs/close-expired";
import { runScheduled } from "../src/jobs/scheduled";
import worker from "../src/index";
import { TelegramError } from "../src/telegram/port";
import { CUSTOMER, GROUP, NOW, customerMessage, testEnv } from "./helpers/fixtures";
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

  it("answers /health when the configuration is valid", async () => {
    const response = await worker.fetch(new Request("https://x/health"), testEnv, ctx);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("fails /health with an empty body when the configuration is missing or wrong", async () => {
    for (const env of [{}, { ...testEnv, ALLOWED_CUSTOMER_IDS: "" }]) {
      const response = await worker.fetch(new Request("https://x/health"), env, ctx);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("");
    }
  });

  it("says nothing about why it failed", async () => {
    const response = await worker.fetch(new Request("https://x/webhook/a", { method: "POST" }), {}, ctx);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });
});
