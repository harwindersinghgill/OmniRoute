import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createResourcePressureTracker,
  type ResourceSignals,
} from "../../open-sse/utils/resourcePressurePolicy.ts";
import { createResourcePressureRuntime } from "../../open-sse/utils/resourcePressure.ts";

const MiB = 1024 ** 2;
const MAX = 1_000 * MiB;

function signals(at: number, workingSetBytes: number): ResourceSignals {
  return {
    observedAtMs: at,
    v8: { heapUsedBytes: 100 * MiB, heapLimitBytes: 1_000 * MiB },
    process: {
      rssBytes: 200 * MiB,
      externalBytes: 0,
      arrayBuffersBytes: 0,
      availableBytes: null,
      constrainedBytes: null,
    },
    cgroup: {
      currentBytes: workingSetBytes,
      maxBytes: MAX,
      highBytes: null,
      fileBytes: 0,
      shmemBytes: 0,
      events: null,
    },
    psi: null,
  };
}

const PERM1_THRESHOLDS = {
  highRatio: 0.85,
  criticalRatio: 0.92,
  recoveryRatio: 0.82,
  sustainedSamplesHigh: 1,
  sustainedSamplesCritical: 1,
  sustainedSamplesRecovery: 1,
  criticalHoldMs: 30_000,
};

describe("PERM-1 time-decayed critical recovery", () => {
  it("downgrades critical -> high after criticalHoldMs below criticalRatio", () => {
    const tracker = createResourcePressureTracker(PERM1_THRESHOLDS);
    assert.equal(tracker.observe(signals(0, 0.95 * MAX)).severity, "critical");
    // 0.85 is below critical (0.92) but above recovery (0.82): hold, then high.
    assert.equal(tracker.observe(signals(1_000, 0.85 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(30_999, 0.85 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(31_000, 0.85 * MAX)).severity, "high");
  });

  it("downgrades straight to normal when the hold ends below recoveryRatio", () => {
    const tracker = createResourcePressureTracker(PERM1_THRESHOLDS);
    // The V8 ratio (0.83) stays above recoveryRatio but below highRatio, so the
    // legacy sample-count path cannot fire and the raw classifier is normal;
    // only the time-decayed hold can clear this state.
    const mildHeap = (at: number, workingSet: number): ResourceSignals => ({
      ...signals(at, workingSet),
      v8: { heapUsedBytes: 830 * MiB, heapLimitBytes: 1_000 * MiB },
    });
    assert.equal(tracker.observe(mildHeap(0, 0.95 * MAX)).severity, "critical");
    assert.equal(tracker.observe(mildHeap(1_000, 0.8 * MAX)).severity, "critical");
    assert.equal(tracker.observe(mildHeap(31_000, 0.8 * MAX)).severity, "normal");
  });

  it("downgrades to high, not normal, when another dimension is elevated", () => {
    const tracker = createResourcePressureTracker(PERM1_THRESHOLDS);
    const highHeap = (at: number, workingSet: number): ResourceSignals => ({
      ...signals(at, workingSet),
      v8: { heapUsedBytes: 900 * MiB, heapLimitBytes: 1_000 * MiB },
    });
    assert.equal(tracker.observe(highHeap(0, 0.95 * MAX)).severity, "critical");
    assert.equal(tracker.observe(highHeap(1_000, 0.8 * MAX)).severity, "critical");
    assert.equal(tracker.observe(highHeap(31_000, 0.8 * MAX)).severity, "high");
  });

  it("never clears while the working set stays at or above criticalRatio", () => {
    const tracker = createResourcePressureTracker(PERM1_THRESHOLDS);
    assert.equal(tracker.observe(signals(0, 0.95 * MAX)).severity, "critical");
    for (const at of [1_000, 31_000, 61_000, 91_000]) {
      assert.equal(tracker.observe(signals(at, 0.93 * MAX)).severity, "critical");
    }
  });

  it("resets the hold window when the working set rises back above criticalRatio", () => {
    const tracker = createResourcePressureTracker(PERM1_THRESHOLDS);
    assert.equal(tracker.observe(signals(0, 0.95 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(1_000, 0.85 * MAX)).severity, "critical");
    // Breach again resets belowCriticalSinceMs.
    assert.equal(tracker.observe(signals(20_000, 0.95 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(21_000, 0.85 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(50_999, 0.85 * MAX)).severity, "critical");
    assert.equal(tracker.observe(signals(51_000, 0.85 * MAX)).severity, "high");
  });
});

describe("PERM-1 background refresh without request traffic", () => {
  it("recovers with zero check() calls", async () => {
    let samples = 0;
    const sample = async (): Promise<ResourceSignals> => {
      samples += 1;
      const at = Date.now();
      return samples <= 4 ? signals(at, 0.95 * MAX) : signals(at, 0.8 * MAX);
    };
    const runtime = createResourcePressureRuntime({
      sample,
      heapThresholdMb: null,
      backgroundRefreshMs: 10,
      telemetryIntervalMs: 0,
      thresholds: { ...PERM1_THRESHOLDS, criticalHoldMs: 20 },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const observation = runtime.getObservation();
      assert.ok(samples >= 5, "background timer must sample without any check() call");
      assert.notEqual(observation.state.severity, "critical");
    } finally {
      runtime.dispose();
    }
  });

  it("dispose() clears the background timer", async () => {
    let samples = 0;
    const runtime = createResourcePressureRuntime({
      sample: async () => {
        samples += 1;
        return signals(Date.now(), 0.5 * MAX);
      },
      heapThresholdMb: null,
      backgroundRefreshMs: 10,
      telemetryIntervalMs: 0,
    });
    runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(samples, 0);
  });

  it("creates no timers when both intervals are 0", async () => {
    let samples = 0;
    const runtime = createResourcePressureRuntime({
      sample: async () => {
        samples += 1;
        return signals(Date.now(), 0.5 * MAX);
      },
      heapThresholdMb: null,
      backgroundRefreshMs: 0,
      telemetryIntervalMs: 0,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(samples, 0);
    } finally {
      runtime.dispose();
    }
  });
});
