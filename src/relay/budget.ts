import type { RpcClient } from "../db/repo";
import type { TelegramPort } from "../telegram/port";

/** Cloudflare's free plan allows 50 subrequests (outgoing fetches) per invocation. */
export const SUBREQUEST_LIMIT = 50;

/**
 * The most one queued update can spend; a new update starts only when this much is left.
 * Measured (tests/queue.test.ts): an existing customer's message costs 6 and a new customer's
 * first message 13 (claim, connection, context, create + store topic, info card + store + pin,
 * Internal alert lookup + send, relay, record, complete). The first message ever also stores
 * an unknown connection and creates the Internal topic: 17. If Telegram refuses the customer
 * mention, the info card and the alert are each sent again as plain text: 19. A failing
 * new-customer update costs at most 15 + fail 1 + dead-letter alert 2 = 18.
 */
export const UPDATE_RESERVE = 19;

/** Subrequests spent by this invocation. One per database call and per Telegram call. */
export interface Budget {
  used(): number;
  remaining(): number;
}

export interface Meter extends Budget {
  rpc(inner: RpcClient): RpcClient;
  telegram(inner: TelegramPort): TelegramPort;
}

/** A fresh counter per invocation; wrap the database and Telegram clients with it. */
export function createMeter(limit = SUBREQUEST_LIMIT): Meter {
  let used = 0;
  return {
    used: () => used,
    remaining: () => limit - used,
    rpc: (inner) => (fn, args) => {
      used++;
      return inner(fn, args);
    },
    telegram: (inner) =>
      new Proxy(inner, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            used++;
            return value.apply(target, args);
          };
        },
      }),
  };
}
