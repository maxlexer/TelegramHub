import { parseConfig } from "./config";
import { createCrm } from "./crm";
import { Repo } from "./db/repo";
import { supabaseRpc } from "./db/supabase";
import { runScheduled } from "./jobs/scheduled";
import { consoleLogger } from "./log";
import { createMeter } from "./relay/budget";
import type { Deps } from "./relay/deps";
import { createTelegram } from "./telegram/api";
import { describeError } from "./telegram/port";
import { handleWebhook } from "./webhook";

type Env = Record<string, unknown>;

export function buildDeps(env: Env): Deps {
  const config = parseConfig(env);
  // Built per fetch or scheduled invocation, so each gets its own count.
  const budget = createMeter();
  return {
    config,
    repo: new Repo(budget.rpc(supabaseRpc(config.supabaseUrl, config.supabaseKey))),
    tg: budget.telegram(createTelegram(config.botToken)),
    crm: config.crm && budget.crm(createCrm(config.crm.url, config.crm.secret)),
    budget,
    log: consoleLogger,
    now: () => Math.floor(Date.now() / 1000),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

const configProblem = (e: unknown) =>
  e instanceof Error && e.message.startsWith("Invalid configuration") ? e.message : undefined;

/** Healthy only with a valid configuration, so a deploy with bad secrets fails the setup check. */
function health(env: Env): Response {
  try {
    parseConfig(env);
    return new Response("ok");
  } catch (e) {
    // Names and rules only, never values; nothing about it leaves the Worker.
    consoleLogger("error", "health_failed", { detail: configProblem(e) });
    return new Response(null, { status: 503 });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/health") return health(env);
    try {
      return await handleWebhook(request, buildDeps(env), (work) => ctx.waitUntil(work));
    } catch (e) {
      // Nothing about the failure leaves the Worker.
      consoleLogger("error", "request_failed", {
        error: describeError(e),
        detail: configProblem(e),
      });
      return new Response(null, { status: 500 });
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await runScheduled(controller.scheduledTime, buildDeps(env));
  },
};
