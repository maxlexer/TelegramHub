import type { Config } from "../config";
import { UpdateSchema, type TgUpdate } from "../telegram/schema";
import { constantTimeEqual } from "./equal";

export const MAX_BODY_BYTES = 1_000_000;

export type WebhookResult =
  | { ok: true; update: TgUpdate | null }
  | { ok: false; status: 400 | 401 | 404 | 413 };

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
    return { ok: false, status: 400 };
  }
  // The caller is authenticated Telegram. A shape we do not understand is
  // acknowledged and ignored, otherwise Telegram would redeliver it forever.
  const parsed = UpdateSchema.safeParse(json);
  return { ok: true, update: parsed.success ? parsed.data : null };
}
