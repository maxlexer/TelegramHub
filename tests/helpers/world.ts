import type { Config } from "../../src/config";
import type { Lead } from "../../src/crm";
import { Repo } from "../../src/db/repo";
import { SUBREQUEST_LIMIT, createMeter, type Meter } from "../../src/relay/budget";
import type { Deps } from "../../src/relay/deps";
import { handleBusinessMessage } from "../../src/relay/inbound";
import { createTestDb } from "./db";
import { FakeTelegram } from "./fake-telegram";
import { CUSTOMER, GROUP, NOW, customerMessage, testConfig } from "./fixtures";

/** Real SQL, fake Telegram, controllable clock. */
export async function createWorld() {
  const database = await createTestDb();
  // Counts database round trips: each one is a Cloudflare subrequest in production.
  const rpc = (fn: string, args: Record<string, unknown>) => {
    world.dbCalls++;
    return database.rpc(fn, args);
  };
  const crm = async (lead: Lead) => {
    if (world.crmFailure) throw world.crmFailure;
    world.leads.push(lead);
  };
  /** Deps metered the way buildDeps meters production: every DB and Telegram call spends. */
  const metered = (meter: Meter): Deps => ({
    ...world.deps,
    repo: new Repo(meter.rpc(rpc)),
    tg: meter.telegram(world.tg),
    crm: meter.crm(crm),
    budget: meter,
  });
  const world = {
    database,
    tg: new FakeTelegram(),
    clock: NOW,
    logs: [] as string[],
    leads: [] as Lead[],
    crmFailure: undefined as Error | undefined,
    dbCalls: 0,
    deps: undefined as unknown as Deps,
    async reset(config: Partial<Config> = {}) {
      await database.reset();
      world.tg = new FakeTelegram();
      world.clock = NOW;
      world.logs = [];
      world.leads = [];
      world.crmFailure = undefined;
      world.dbCalls = 0;
      world.deps = {
        config: { ...testConfig, ...config },
        repo: new Repo(rpc),
        tg: world.tg,
        crm,
        // Test setup is not one invocation, so the default deps never run out.
        budget: createMeter(Infinity),
        log: (_level, event) => void world.logs.push(event),
        now: () => world.clock,
        // Short but real, so waiting invocations still take turns.
        sleep: () => new Promise((resolve) => setTimeout(resolve, 20)),
      };
    },
    /** Deps for one Worker invocation, with its own subrequest budget. */
    invocation(limit = SUBREQUEST_LIMIT): Deps {
      return metered(createMeter(limit));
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
