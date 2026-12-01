import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveResourcePressureThresholds } from "../../open-sse/utils/resourcePressurePolicy.ts";

const ENV = "OMNIROUTE_PRESSURE_RECOVERY_RATIO";

function withEnv(value: string, run: () => void): void {
  const previous = process.env[ENV];
  process.env[ENV] = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[ENV];
    else process.env[ENV] = previous;
  }
}

describe("resource pressure env fallback", () => {
  it("falls back when the env recovery ratio violates recovery < high < critical", () => {
    withEnv("0.9", () => {
      // Must not throw: the default runtime is constructed at module import.
      assert.equal(resolveResourcePressureThresholds().recoveryRatio, 0.82);
    });
  });

  it("honours a valid env override", () => {
    withEnv("0.8", () => {
      assert.equal(resolveResourcePressureThresholds().recoveryRatio, 0.8);
    });
  });
});
