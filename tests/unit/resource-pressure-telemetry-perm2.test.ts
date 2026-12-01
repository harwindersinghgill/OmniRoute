import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createResourcePressureRuntime } from "../../open-sse/utils/resourcePressure.ts";
import type { ResourceSignals } from "../../open-sse/utils/resourcePressurePolicy.ts";

const MiB = 1024 ** 2;
const MAX = 1_000 * MiB;

function telemetrySignals(at: number): ResourceSignals {
  return {
    observedAtMs: at,
    v8: { heapUsedBytes: 300 * MiB, heapLimitBytes: 2_400 * MiB },
    process: {
      rssBytes: 900 * MiB,
      heapTotalBytes: 320 * MiB,
      externalBytes: 120 * MiB,
      arrayBuffersBytes: 64 * MiB,
      availableBytes: null,
      constrainedBytes: null,
    },
    cgroup: {
      currentBytes: 990 * MiB,
      maxBytes: MAX,
      highBytes: null,
      fileBytes: 50 * MiB,
      shmemBytes: 0,
      anonBytes: 880 * MiB,
      swapBytes: 32 * MiB,
      events: null,
    },
    psi: null,
  };
}

const FIELDS = [
  "rssMiB",
  "heapTotalMiB",
  "heapUsedMiB",
  "externalMiB",
  "arrayBuffersMiB",
  "heapLimitMiB",
  "cgroupAnonMiB",
  "cgroupWorkingSetMiB",
  "cgroupMaxMiB",
  "swapMiB",
  "severity",
] as const;

async function capture<T>(run: () => Promise<T>): Promise<{ logs: string[]; result: T }> {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };
  try {
    const result = await run();
    return { logs, result };
  } finally {
    console.log = original;
  }
}

function parseAttribution(logs: string[]): Record<string, unknown> {
  const line = logs.find((entry) => entry.includes("[MemoryAttribution]"));
  assert.ok(line, "expected a [MemoryAttribution] line");
  return JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
}

describe("PERM-2 memory attribution telemetry", () => {
  it("emits every required field on a pressure transition", async () => {
    const runtime = createResourcePressureRuntime({
      sample: async () => telemetrySignals(Date.now()),
      heapThresholdMb: null,
      backgroundRefreshMs: 0,
      telemetryIntervalMs: 0,
      thresholds: { sustainedSamplesCritical: 1 },
    });
    const { logs } = await capture(async () => {
      try {
        runtime.check();
        await runtime.whenRefreshSettled();
      } finally {
        runtime.dispose();
      }
    });

    const payload = parseAttribution(logs);
    for (const field of FIELDS) {
      assert.ok(field in payload, `missing telemetry field: ${field}`);
    }
    assert.equal(payload.severity, "critical");
    assert.equal(payload.cgroupAnonMiB, 880);
    assert.equal(payload.heapUsedMiB, 300);
    assert.equal(payload.externalMiB, 120);
    assert.equal(payload.arrayBuffersMiB, 64);
    assert.equal(payload.swapMiB, 32);
  });

  it("emits periodically while the process is idle", async () => {
    const runtime = createResourcePressureRuntime({
      sample: async () => telemetrySignals(Date.now()),
      heapThresholdMb: null,
      backgroundRefreshMs: 0,
      telemetryIntervalMs: 10,
      thresholds: { sustainedSamplesCritical: 1 },
    });
    const { logs } = await capture(async () => {
      try {
        runtime.check();
        await runtime.whenRefreshSettled();
        await new Promise((resolve) => setTimeout(resolve, 80));
      } finally {
        runtime.dispose();
      }
    });
    const periodic = logs.filter((entry) => entry.includes("[MemoryAttribution]"));
    assert.ok(periodic.length >= 2, `expected periodic telemetry, saw ${periodic.length}`);
  });

  it("carries no credential-shaped content", async () => {
    const runtime = createResourcePressureRuntime({
      sample: async () => telemetrySignals(Date.now()),
      heapThresholdMb: null,
      backgroundRefreshMs: 0,
      telemetryIntervalMs: 0,
      thresholds: { sustainedSamplesCritical: 1 },
    });
    const { logs } = await capture(async () => {
      try {
        runtime.check();
        await runtime.whenRefreshSettled();
      } finally {
        runtime.dispose();
      }
    });
    const line = logs.find((entry) => entry.includes("[MemoryAttribution]")) ?? "";
    assert.ok(!/sk-ant|sk-proj|ghp_|Bearer|password|secret/i.test(line), line);
  });
});
