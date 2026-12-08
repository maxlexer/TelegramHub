import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUSY_WAITS, DRAIN_LIMIT, MAX_ATTEMPTS, drainChat } from "../src/queue/drain";
import { UPDATE_RESERVE } from "../src/relay/budget";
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

  it("answers 200 and stores nothing for an authenticated body it cannot parse, logging only ids", async () => {
    const logged: { level: string; event: string; fields: unknown }[] = [];
    const deps = { ...w.deps, log: (level: "info" | "warn" | "error", event: string, fields?: object) => void logged.push({ level, event, fields }) };
    const bodies = [
      JSON.stringify({ update_id: 77, business_message: { text: "SECRET-CUSTOMER-TEXT" } }),
      "{ not json SECRET-CUSTOMER-TEXT",
    ];
    for (const body of bodies) {
      const work: Promise<unknown>[] = [];
      const response = await handleWebhook(
        new Request(`https://x/webhook/${testConfig.webhookPathToken}`, {
          method: "POST",
          headers: { "X-Telegram-Bot-Api-Secret-Token": testConfig.webhookSecret },
          body,
        }),
        deps, (p) => void work.push(p));
      await Promise.all(work);
      expect(response.status).toBe(200);
    }
    expect(await w.deps.repo.dueChatKeys(w.clock, 10)).toEqual([]);
    const dropped = logged.filter((l) => l.event === "update_unparseable");
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toMatchObject({ level: "warn", fields: { update_id: 77 } });
    expect(dropped[1]!.fields).toEqual({ update_id: null, issue: "json" });
    expect(JSON.stringify(logged)).not.toContain("SECRET-CUSTOMER-TEXT");
    expect(w.tg.calls).toEqual([]);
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

  it("fits the costliest single update in the reserve", async () => {
    // A new customer on a connection we never stored, before the Internal topic exists.
    await enqueue(1, "q1");
    const deps = w.invocation();
    expect(await drainChat(KEY, deps)).toBe(1);
    // The last claim finds the queue empty and is not part of the update.
    expect(deps.budget.used() - 1).toBeLessThanOrEqual(UPDATE_RESERVE);
  });

  it("fits a refused customer mention in the reserve", async () => {
    await enqueue(1, "q1");
    w.tg.failNext("send", new TelegramError(400, "Bad Request: can't parse entities"));
    const deps = w.invocation();
    expect(await drainChat(KEY, deps)).toBe(1);
    expect(relayed()).toEqual(["q1"]);
    expect(deps.budget.used() - 1).toBeLessThanOrEqual(UPDATE_RESERVE);
  });

  it("starts no update it might not finish within the invocation's budget", async () => {
    await w.arrive();
    for (let i = 1; i <= DRAIN_LIMIT; i++) await enqueue(i, `q${i}`);
    const deps = w.invocation(UPDATE_RESERVE + 5);
    expect(await drainChat(KEY, deps)).toBe(1);
    expect(relayed()).toEqual(["q1"]);
    expect(deps.budget.used()).toBeLessThanOrEqual(UPDATE_RESERVE + 5);
    // The rest waits for the next invocation.
    expect(await drainChat(KEY, w.invocation())).toBe(DRAIN_LIMIT - 1);
    expect(relayed()).toEqual(["q1", "q2", "q3", "q4"]);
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

  it("marks an update dead once its lease expired too many times, and moves on", async () => {
    await w.arrive();
    await enqueue(1, "q1");
    await enqueue(2, "q2");
    // The Worker keeps dying mid-update: each claim's lease runs out without a result.
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      expect(await w.deps.repo.claimNext(KEY, w.clock)).toMatchObject({ update_id: 1, attempts: i + 1 });
      w.clock += 61;
    }
    await drainChat(KEY, w.deps);
    expect(w.tg.texts(GROUP).some((t) => t?.includes("could not be relayed after 5 tries (update 1)"))).toBe(true);
    expect(relayed()).toEqual(["q2"]);
    expect(await w.deps.repo.dueChatKeys(w.clock + 1000, 10)).toEqual([]);
  });
});
