import { describe, expect, it } from "vitest";
import { resolvePaymentsEnabled } from "../../app/lib/payments/config";

describe("payments flag", () => {
  it("is off when the flag is missing (default off)", () => {
    expect(resolvePaymentsEnabled({ secretKey: "sk_test", publishableKey: "pk_test" })).toBe(false);
    expect(
      resolvePaymentsEnabled({ flag: "", secretKey: "sk_test", publishableKey: "pk_test" })
    ).toBe(false);
  });

  it("is off when the flag is false-ish", () => {
    expect(
      resolvePaymentsEnabled({ flag: "false", secretKey: "sk_test", publishableKey: "pk_test" })
    ).toBe(false);
    expect(resolvePaymentsEnabled({ flag: "0", secretKey: "sk_test", publishableKey: "pk_test" })).toBe(
      false
    );
  });

  it("stays off when a key is missing, even if the flag is true", () => {
    expect(resolvePaymentsEnabled({ flag: "true", publishableKey: "pk_test" })).toBe(false);
    expect(resolvePaymentsEnabled({ flag: "true", secretKey: "sk_test" })).toBe(false);
    expect(
      resolvePaymentsEnabled({ flag: "true", secretKey: "  ", publishableKey: "pk_test" })
    ).toBe(false);
  });

  it("is on when the flag is true and both keys are set", () => {
    for (const flag of ["true", "TRUE", "1", "yes"]) {
      expect(
        resolvePaymentsEnabled({ flag, secretKey: "sk_test", publishableKey: "pk_test" })
      ).toBe(true);
    }
  });
});
