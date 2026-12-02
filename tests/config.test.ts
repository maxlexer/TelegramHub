import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config";
import { testEnv } from "./helpers/fixtures";

const env = testEnv;

describe("parseConfig", () => {
  it("reads a complete environment", () => {
    expect(parseConfig(env)).toMatchObject({ botId: 999, teamGroupId: -1001234567890, teamUserIds: "*", allowedCustomerIds: [555, 556] });
  });

  it.each(["", undefined, "everyone"])("fails closed when ALLOWED_CUSTOMER_IDS is %j", (value) => {
    expect(() => parseConfig({ ...env, ALLOWED_CUSTOMER_IDS: value })).toThrow(/ALLOWED_CUSTOMER_IDS/);
  });

  it("never echoes a secret in the error", () => {
    const secret = "short-secret-value";
    expect(() => parseConfig({ ...env, WEBHOOK_SECRET: secret })).toThrow(/WEBHOOK_SECRET/);
    try {
      parseConfig({ ...env, WEBHOOK_SECRET: secret });
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });
});
