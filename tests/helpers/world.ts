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
