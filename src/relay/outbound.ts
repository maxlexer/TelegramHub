import { extractContent } from "../telegram/content";
import { describeError, isRateLimit, isRefusal } from "../telegram/port";
import type { TgMessage } from "../telegram/schema";
import { resolveConnection } from "./connection";
import type { Deps } from "./deps";
import { react, reject, teamContext, windowClosed } from "./team";

export const NOTE_WINDOW = "Not sent — customer hasn't written in 24 h. This topic reopens when they do.";
export const NOTE_REPLIES_OFF = "Not sent — replies are currently off for the business connection.";
export const NOTE_UNSUPPORTED = "Not sent — this message type can't be sent to customers.";
export const NOTE_REFUSED = "Not sent — Telegram refused it. The customer may have blocked the account.";
export const NOTE_UNKNOWN = "⚠️ Delivery unknown — check the customer chat before sending again.";

/**
 * Team -> customer is at-most-once: a row is reserved before sending, so no retry
 * can make a customer receive the same message twice.
 */
export async function handleTeamMessage(msg: TgMessage, deps: Deps): Promise<void> {
  const { repo, tg, now, log } = deps;
  const customer = await teamContext(msg, deps);
  if (!customer) return;
  const content = extractContent(msg);
  if (!content) return;

  // Everything that only reads happens before the reservation, so a failure here
  // is retried cleanly and never reported as "delivery unknown".
  const connection = await resolveConnection(customer.business_connection_id, deps);
  const replied = msg.reply_to_message?.message_id;
  // In a forum every message "replies" to the topic's first message; that is not a real reply.
  const target = replied && replied !== msg.message_thread_id ? await repo.findByGroupMsg(customer.id, replied) : null;

  const reservation = await repo.reserveOutbound({
    customerId: customer.id, groupMsgId: msg.message_id, senderId: msg.from!.id,
    kind: content.kind, text: content.text, fileId: content.fileId, now: now(),
  });
  const row = reservation.message;
  if (reservation.state === "exists") {
    // A previous attempt stopped between sending and recording.
    if (row.status === "sending") {
      await repo.finishOutbound(row.id, "failed", null, "delivery unknown");
      await reject(msg, NOTE_UNKNOWN, deps);
    }
    return;
  }

  const drop = async (reason: string, note: string) => {
    await repo.finishOutbound(row.id, "dropped", null, reason);
    await reject(msg, note, deps);
  };
  if (content.kind === "unsupported") return drop("unsupported", NOTE_UNSUPPORTED);
  if (windowClosed(customer, now())) return drop("window closed", NOTE_WINDOW);
  if (!connection?.is_enabled || !connection.can_reply) return drop("replies off", NOTE_REPLIES_OFF);

  let sentId: number;
  try {
    sentId = await tg.send(customer.chat_id, content, {
      businessConnectionId: connection.id,
      replyTo: target?.customer_msg_id ?? undefined,
    });
  } catch (e) {
    if (isRateLimit(e)) {
      // Definitely not sent: free the reservation and let the queue retry.
      await repo.releaseOutbound(row.id);
      throw e;
    }
    log("error", "outbound_failed", { customer_id: customer.id, kind: content.kind, error: describeError(e) });
    await repo.finishOutbound(row.id, "failed", null, describeError(e));
    await reject(msg, isRefusal(e) ? NOTE_REFUSED : NOTE_UNKNOWN, deps);
    return;
  }
  await repo.finishOutbound(row.id, "sent", sentId, null);
  await react(msg, "👍", deps);
}
