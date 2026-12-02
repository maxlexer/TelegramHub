import { drainChat } from "./queue/drain";
import type { Deps } from "./relay/deps";
import { readWebhookRequest } from "./security/webhook";
import { describeError } from "./telegram/port";
import { routeUpdate } from "./telegram/route";

const ack = () => new Response("ok");

/** Verify, store, answer. The actual work runs after the answer via `defer`. */
export async function handleWebhook(request: Request, deps: Deps, defer: (work: Promise<unknown>) => void): Promise<Response> {
  const result = await readWebhookRequest(request, deps.config);
  if (!result.ok) return new Response(null, { status: result.status });
  if (!result.update) {
    deps.log("warn", "update_unparseable", {
      update_id: result.dropped?.updateId ?? null,
      issue: result.dropped?.issuePath ?? null,
    });
    return ack();
  }
  const chatKey = routeUpdate(result.update, deps.config);
  if (!chatKey) return ack();
  // If storing fails we answer 500 and Telegram delivers the update again.
  const isNew = await deps.repo.enqueueUpdate(result.update.update_id, chatKey, result.update, deps.now());
  if (isNew) {
    defer(drainChat(chatKey, deps).catch((e) => deps.log("error", "drain_failed", { error: describeError(e) })));
  }
  return ack();
}
