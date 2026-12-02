import type { Config } from "../config";
import { UpdateSchema, type TgUpdate } from "../telegram/schema";
import { constantTimeEqual } from "./equal";

export const MAX_BODY_BYTES = 1_000_000;

/**
 * `dropped` is set only when an authenticated body could not be turned into an update.
 * It carries ids and the issue path, never values or message text, so it is safe to log.
 */
export type WebhookResult =
  | { ok: true; update: TgUpdate | null; dropped?: { updateId: number | null; issuePath: string } }
  | { ok: false; status: 400 | 401 | 404 | 413 };

function rawUpdateId(json: unknown): number | null {
  if (typeof json !== "object" || json === null) return null;
  const id = (json as { update_id?: unknown }).update_id;
  return typeof id === "number" ? id : null;
}

export async function readWebhookRequest(request: Request, config: Config): Promise<WebhookResult> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || !(await constantTimeEqual(path, `/webhook/${config.webhookPathToken}`))) {
    return { ok: false, status: 404 };
  }
  const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!(await constantTimeEqual(header, config.webhookSecret))) return { ok: false, status: 401 };

  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return { ok: false, status: 413 };
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return { ok: false, status: 413 };

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    // Acknowledged, not rejected: a non-200 would make Telegram redeliver it forever.
    return { ok: true, update: null, dropped: { updateId: null, issuePath: "json" } };
  }
  // The caller is authenticated Telegram. A shape we do not understand is
  // acknowledged and ignored, otherwise Telegram would redeliver it forever.
  const parsed = UpdateSchema.safeParse(json);
  if (parsed.success) return { ok: true, update: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: true,
    update: null,
    dropped: { updateId: rawUpdateId(json), issuePath: issue ? issue.path.map(String).join(".") : "" },
  };
}
