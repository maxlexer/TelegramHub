import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";
import { CrmError, createCrm } from "../src/crm";
import { handleBusinessMessage } from "../src/relay/inbound";
import { CUSTOMER, NOW, customerMessage, ownerMessage, testEnv } from "./helpers/fixtures";
import { createWorld, type World } from "./helpers/world";

const URL_ = "https://www.example.com/api/crm/ingest";
const SECRET = "k".repeat(64);

describe("CRM settings", () => {
  it("is off when neither value is set, or both are blank", () => {
    expect(parseConfig(testEnv).crm).toBeUndefined();
    expect(parseConfig({ ...testEnv, CRM_INGEST_URL: "", CRM_INGEST_SECRET: " " }).crm).toBeUndefined();
  });

  it("reads both values", () => {
    expect(parseConfig({ ...testEnv, CRM_INGEST_URL: URL_, CRM_INGEST_SECRET: SECRET }).crm).toEqual({ url: URL_, secret: SECRET });
  });

  it.each([
    [{ CRM_INGEST_URL: URL_ }, /CRM_INGEST_SECRET/],
    [{ CRM_INGEST_SECRET: SECRET }, /CRM_INGEST_URL/],
    [{ CRM_INGEST_URL: "http://www.example.com", CRM_INGEST_SECRET: SECRET }, /CRM_INGEST_URL/],
  ])("rejects %j", (values, problem) => {
    expect(() => parseConfig({ ...testEnv, ...values })).toThrow(problem);
  });
});

describe("createCrm", () => {
  const lead = { telegramUserId: 1, firstName: "A", lastName: null, username: null, message: "hi", messageAt: NOW, topicUrl: null };

  it("posts the lead with the bearer secret", async () => {
    let seen: { url: unknown; init?: RequestInit } | undefined;
    await createCrm(URL_, SECRET, async (url, init) => {
      seen = { url, init };
      return new Response("{}");
    })(lead);
    expect(seen!.url).toBe(URL_);
    expect(seen!.init!.headers).toMatchObject({ authorization: `Bearer ${SECRET}` });
    expect(JSON.parse(seen!.init!.body as string)).toEqual(lead);
  });

  it("fails with the status only", async () => {
    const send = createCrm(URL_, SECRET, async () => new Response("nope", { status: 401 }));
    await expect(send(lead)).rejects.toEqual(new CrmError(401));
  });
});

describe("sending customers to the CRM", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  beforeEach(async () => {
    await w.reset();
  });

  it("sends who wrote, what they wrote and their topic, on every message", async () => {
    await handleBusinessMessage(customerMessage(), w.deps);
    await handleBusinessMessage(customerMessage({ text: "how much?", date: NOW + 60 }), w.deps);
    expect(w.leads).toHaveLength(2);
    expect(w.leads[0]).toEqual({
      telegramUserId: CUSTOMER, firstName: "Dara", lastName: null, username: "dara", message: "hello",
      messageAt: NOW, topicUrl: expect.stringMatching(/^https:\/\/t\.me\/c\/1234567890\/\d+$/),
    });
    expect(w.leads[1]).toMatchObject({ message: "how much?", messageAt: NOW + 60 });
  });

  it("sends nothing for the owner's messages or a repeated delivery", async () => {
    const message = customerMessage();
    await handleBusinessMessage(message, w.deps);
    await handleBusinessMessage(message, w.deps);
    await handleBusinessMessage(ownerMessage(), w.deps);
    expect(w.leads).toHaveLength(1);
  });

  it("still relays the message when the website fails", async () => {
    w.crmFailure = new CrmError(500);
    await handleBusinessMessage(customerMessage(), w.deps);
    expect(w.tg.sent.some((s) => s.content.text === "hello")).toBe(true);
    expect(w.logs).toContain("crm_failed");
  });

  it("works with the CRM turned off", async () => {
    w.deps.crm = undefined;
    await handleBusinessMessage(customerMessage(), w.deps);
    expect(w.leads).toEqual([]);
    expect(w.tg.sent.some((s) => s.content.text === "hello")).toBe(true);
  });
});
