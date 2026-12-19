/** The academy website's CRM board. Contract: the website's docs/crm-ingest.md. */

export interface Lead {
  telegramUserId: number;
  firstName: string;
  lastName: string | null;
  username: string | null;
  message: string | null;
  /** Unix seconds. */
  messageAt: number;
  topicUrl: string | null;
}

export type CrmPort = (lead: Lead) => Promise<void>;

/** Short, so a slow website cannot hold up the customer's later messages for long. */
export const CRM_TIMEOUT_MS = 5000;

export class CrmError extends Error {
  constructor(readonly status: number) {
    super(`crm:${status}`);
    this.name = "CrmError";
  }
}

export function createCrm(url: string, secret: string, send: typeof fetch = (input, init) => fetch(input, init)): CrmPort {
  return async (lead) => {
    const res = await send(url, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(CRM_TIMEOUT_MS),
    });
    if (!res.ok) throw new CrmError(res.status);
  };
}
