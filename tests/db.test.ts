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
    await t.repo.completeUpdate(1, 1);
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
    await t.repo.failUpdate(1, 1, "boom", NOW + 100, true, 5);
    expect(await t.repo.claimNext("c:1", NOW + 50)).toBeNull();
    expect(await t.repo.dueChatKeys(NOW + 50, 10)).toEqual([]);
    expect(await t.repo.dueChatKeys(NOW + 100, 10)).toEqual(["c:1"]);
  });

  it("declares an update dead after the last attempt and moves on", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.enqueueUpdate(2, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    expect(await t.repo.failUpdate(1, 1, "boom", NOW, true, 1)).toEqual({ dead: true });
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ update_id: 2 });
  });

  it("does not count a rate-limited attempt", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.failUpdate(1, 1, "429", NOW, false, 5);
    expect(await t.repo.claimNext("c:1", NOW)).toMatchObject({ attempts: 1 });
  });

  it("drops the payload once done", async () => {
    await t.repo.enqueueUpdate(1, "c:1", { private: "x" }, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.completeUpdate(1, 1);
    const rows = await t.db.query<{ payload: unknown }>("select payload from public.th_inbound_updates");
    expect(rows.rows[0]?.payload).toBeNull();
  });

  it("ignores a stale worker whose lease expired and whose update was reclaimed", async () => {
    await t.repo.enqueueUpdate(1, "c:1", { private: "x" }, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.claimNext("c:1", NOW + 61); // reclaimed: attempts is now 2
    await t.repo.completeUpdate(1, 1);
    expect(await t.repo.failUpdate(1, 1, "late", NOW + 100, true, 5)).toEqual({ dead: false });
    const row = await t.db.query<{ status: string; attempts: number; payload: unknown; last_error: string | null }>(
      "select status, attempts::int as attempts, payload, last_error from public.th_inbound_updates where update_id = 1",
    );
    expect(row.rows[0]).toEqual({ status: "processing", attempts: 2, payload: { private: "x" }, last_error: null });
  });

  it("lets the current claim finish after a stale one was ignored", async () => {
    await t.repo.enqueueUpdate(1, "c:1", {}, NOW);
    await t.repo.claimNext("c:1", NOW);
    await t.repo.claimNext("c:1", NOW + 61);
    await t.repo.completeUpdate(1, 2);
    const row = await t.db.query<{ status: string }>("select status from public.th_inbound_updates where update_id = 1");
    expect(row.rows[0]?.status).toBe("done");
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

  it("purges old finished updates only, never one still owed work", async () => {
    const old = NOW - 8 * 86_400;
    await t.repo.enqueueUpdate(1, "c:1", {}, old); // still pending: must survive
    await t.repo.enqueueUpdate(2, "c:2", {}, old);
    await t.repo.claimNext("c:2", old);
    await t.repo.completeUpdate(2, 1); // done and old: purged
    expect(await t.repo.purge(NOW)).toEqual({ messages: 0, updates: 1 });
    const left = await t.db.query<{ update_id: number }>(
      "select update_id::int as update_id from public.th_inbound_updates order by update_id",
    );
    expect(left.rows).toEqual([{ update_id: 1 }]);
  });

  it("denies anon and authenticated every th_ table, function and sequence", async () => {
    for (const role of ["anon", "authenticated"]) {
      await t.db.exec(`set role ${role}`);
      try {
        await expect(t.db.query("select * from public.th_customers")).rejects.toThrow(/permission denied/);
        await expect(t.db.query("select public.th_config_get('k')")).rejects.toThrow(/permission denied/);
        await expect(t.db.query("select nextval('public.th_messages_id_seq')")).rejects.toThrow(/permission denied/);
      } finally {
        await t.db.exec("reset role");
      }
    }
  });

  it("lets service_role run th_ functions", async () => {
    await t.db.exec("set role service_role");
    try {
      await expect(t.db.query("select public.th_config_get('k')")).resolves.toBeDefined();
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
