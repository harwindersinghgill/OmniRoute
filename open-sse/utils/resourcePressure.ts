import { HEAP_PRESSURE_THRESHOLD_MB } from "./heapPressure.ts";
import { buildErrorBody } from "./error.ts";
import {
  createResourcePressureTracker,
  resolveResourcePressureThresholds,
  workingSetBytes,
  type ResourcePressureState,
  type ResourcePressureThresholds,
  type ResourceSignals,
} from "./resourcePressurePolicy.ts";
import {
  sampleResourceSignals,
  type SampleResourceSignalsDeps,
} from "./resourcePressureSampler.ts";

const MB = 1024 * 1024;
const RETRY_AFTER_SECONDS = "5";
const PRESSURE_MESSAGE = "Service temporarily unavailable due to resource pressure. Retry shortly.";

export type ResourcePressureGuardResult = {
  success: false;
  status: 503;
  error: string;
  response: Response;
};

export type ResourcePressureObservation = {
  signals: ResourceSignals | null;
  state: ResourcePressureState;
};

export type ResourcePressureRuntimeOptions = {
  thresholds?: Partial<ResourcePressureThresholds>;
  heapThresholdMb?: number | null;
  immediateHeapUsedMb?: () => number;
  sample?: () => Promise<ResourceSignals>;
  nowMs?: () => number;
  schedule?: (refresh: () => void) => void;
  staleAfterMs?: number;
  maxStaleMs?: number;
  retryAfterMs?: number;
  /** PERM-1: background sampling cadence in ms; 0 disables the timer. */
  backgroundRefreshMs?: number;
  /** PERM-2: periodic attribution cadence in ms; 0 disables the timer. */
  telemetryIntervalMs?: number;
  samplerDeps?: SampleResourceSignalsDeps;
};

export type ResourcePressureRuntime = {
  check: () => ResourcePressureGuardResult | null;
  getObservation: () => ResourcePressureObservation;
  whenRefreshSettled: () => Promise<void>;
  dispose: () => void;
};

function emptyState(): ResourcePressureState {
  return {
    severity: "normal",
    reason: "none",
    elevatedStreak: 0,
    recoveryStreak: 0,
    lastTransitionAtMs: 0,
    observedAtMs: 0,
  };
}

function requireDuration(name: string, value: number): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 3_600_000) {
    throw new RangeError(`${name} must be an integer between 0 and 3600000`);
  }
  return value;
}

function formatSignalDetail(signals: ResourceSignals | null): string {
  if (!signals) return "";
  const { cgroup } = signals;
  return ` cgroup(current=${cgroup.currentBytes}, file=${cgroup.fileBytes}, shmem=${cgroup.shmemBytes ?? null}, workingSet=${workingSetBytes(cgroup)}, max=${cgroup.maxBytes}, high=${cgroup.highBytes})`;
}

export type MemoryAttribution = {
  rssMiB: number | null;
  heapTotalMiB: number | null;
  heapUsedMiB: number | null;
  externalMiB: number | null;
  arrayBuffersMiB: number | null;
  heapLimitMiB: number | null;
  cgroupAnonMiB: number | null;
  cgroupWorkingSetMiB: number | null;
  cgroupMaxMiB: number | null;
  swapMiB: number | null;
  severity: string;
  reason: string;
};

/**
 * PERM-2 / F8: one structured, secret-free line that separates the V8 heap from
 * native/runtime memory. The 2026-12-01 incident could not be attributed because
 * no runtime counter reported external/arrayBuffers; this closes that gap.
 */
export function describeMemoryAttribution(
  signals: ResourceSignals,
  state: ResourcePressureState
): MemoryAttribution {
  const toMiB = (bytes: number | null | undefined): number | null =>
    bytes == null ? null : Math.round(bytes / MB);
  return {
    rssMiB: toMiB(signals.process.rssBytes),
    heapTotalMiB: toMiB(signals.process.heapTotalBytes),
    heapUsedMiB: toMiB(signals.v8.heapUsedBytes),
    externalMiB: toMiB(signals.process.externalBytes),
    arrayBuffersMiB: toMiB(signals.process.arrayBuffersBytes),
    heapLimitMiB: toMiB(signals.v8.heapLimitBytes),
    cgroupAnonMiB: toMiB(signals.cgroup.anonBytes),
    cgroupWorkingSetMiB: toMiB(workingSetBytes(signals.cgroup)),
    cgroupMaxMiB: toMiB(signals.cgroup.maxBytes),
    swapMiB: toMiB(signals.cgroup.swapBytes),
    severity: state.severity,
    reason: state.reason,
  };
}

function buildCriticalGuard(): ResourcePressureGuardResult {
  return {
    success: false,
    status: 503,
    error: PRESSURE_MESSAGE,
    response: new Response(
      JSON.stringify(
        buildErrorBody(503, PRESSURE_MESSAGE, undefined, {
          type: "server_error",
          code: "resource_pressure",
        })
      ),
      {
        status: 503,
        headers: { "Content-Type": "application/json", "Retry-After": RETRY_AFTER_SECONDS },
      }
    ),
  };
}

function immediateHeapGuard(
  heapUsedMb: number,
  thresholdMb: number | null
): ResourcePressureGuardResult | null {
  if (thresholdMb == null) return null;
  // Emit ONE warning per rejection. Previously checkHeapPressureGuard logged
  // here AND buildCriticalGuard logged again, so one condition read as two
  // (924 vs 941 counts in the 2026-11-12 audit).
  if (heapUsedMb <= thresholdMb) return null;
  console.warn(
    `[resourcePressure] critical pressure guard tripped (reason=v8_heap_absolute, ` +
      `heap=${Math.round(heapUsedMb)}MB > ${thresholdMb}MB); returning 503`
  );
  return buildCriticalGuard();
}

export function createResourcePressureRuntime(
  options: ResourcePressureRuntimeOptions = {}
): ResourcePressureRuntime {
  const heapThresholdMb =
    options.heapThresholdMb === undefined ? HEAP_PRESSURE_THRESHOLD_MB : options.heapThresholdMb;
  if (heapThresholdMb !== null && (!Number.isFinite(heapThresholdMb) || heapThresholdMb <= 0)) {
    throw new RangeError("heapThresholdMb must be positive and finite or null");
  }
  const thresholds = resolveResourcePressureThresholds({
    ...options.thresholds,
    heapAbsoluteThresholdMb:
      options.thresholds?.heapAbsoluteThresholdMb === undefined
        ? null
        : options.thresholds.heapAbsoluteThresholdMb,
  });
  const staleAfterMs = requireDuration("staleAfterMs", options.staleAfterMs ?? 1_000);
  const maxStaleMs = requireDuration("maxStaleMs", options.maxStaleMs ?? 30_000);
  const retryAfterMs = requireDuration("retryAfterMs", options.retryAfterMs ?? 1_000);
  // PERM-1: keep observing while request traffic is paused. Without this the
  // state machine only advances inside check(), so a tripped guard stays frozen
  // at critical for as long as clients stay away (observed 2026-12-01).
  const backgroundRefreshMs = requireDuration(
    "backgroundRefreshMs",
    options.backgroundRefreshMs ?? 5_000
  );
  // PERM-2: periodic attribution, plus one line per severity transition.
  const telemetryIntervalMs = requireDuration(
    "telemetryIntervalMs",
    options.telemetryIntervalMs ?? 300_000
  );
  if (maxStaleMs < staleAfterMs) {
    throw new RangeError("maxStaleMs must be greater than or equal to staleAfterMs");
  }

  const nowMs = options.nowMs ?? Date.now;
  const immediateHeapUsedMb =
    options.immediateHeapUsedMb ?? (() => process.memoryUsage().heapUsed / MB);
  const sample = options.sample ?? (() => sampleResourceSignals(options.samplerDeps));
  const schedule =
    options.schedule ??
    ((refresh) => {
      const handle = setImmediate(refresh);
      handle.unref();
    });
  const tracker = createResourcePressureTracker(thresholds);

  let lastSignals: ResourceSignals | null = null;
  let state = emptyState();
  const emitAttribution = (signals: ResourceSignals | null): void => {
    if (signals == null) return;
    console.log(`[MemoryAttribution] ${JSON.stringify(describeMemoryAttribution(signals, state))}`);
  };
  let lastRefreshAtMs = Number.NEGATIVE_INFINITY;
  let nextRefreshAtMs = Number.NEGATIVE_INFINITY;
  /** Retry-after timestamp for the background timer (failed samples only). */
  let nextRetryAtMs = Number.NEGATIVE_INFINITY;
  let scheduled = false;
  let inFlight: Promise<void> | null = null;
  let disposed = false;
  let lastStatDegraded = false;
  let lastStatSkewed = false;

  const refresh = (): void => {
    if (disposed || inFlight) return;
    scheduled = false;
    inFlight = Promise.resolve()
      .then(sample)
      .then((signals) => {
        if (disposed) return;
        const settledAtMs = nowMs();
        lastSignals = signals;
        // memory.stat unavailable while memory.current is readable: the working-set
        // ratio silently degrades to raw memory.current (page cache included), which
        // is the pre-fix false-positive latch hazard. Warn once on entering the
        // degraded state so the fallback cannot be mistaken for the fix working.
        const statDegraded =
          signals.cgroup.currentBytes != null && signals.cgroup.fileBytes == null;
        if (statDegraded && !lastStatDegraded) {
          console.warn(
            "[resourcePressure] cgroup memory.stat unavailable (fileBytes=null); cgroup_ratio degraded to raw memory.current (page cache included) — false-positive latch possible"
          );
        }
        lastStatDegraded = statDegraded;
        // Transient read skew (file > current) also forces the raw-ratio
        // fallback for that sample. It is expected under churn, so warn once
        // per entry into the skewed state rather than on every sample.
        const statSkewed =
          signals.cgroup.currentBytes != null &&
          signals.cgroup.fileBytes != null &&
          signals.cgroup.fileBytes > signals.cgroup.currentBytes;
        if (statSkewed && !lastStatSkewed) {
          console.warn(
            "[resourcePressure] cgroup memory.stat file exceeded memory.current (read skew); sample fell back to the raw memory.current ratio"
          );
        }
        lastStatSkewed = statSkewed;
        const previousSeverity = state.severity;
        state = tracker.observe(signals);
        if (state.severity !== previousSeverity) emitAttribution(signals);
        lastRefreshAtMs = settledAtMs;
        nextRefreshAtMs = settledAtMs + staleAfterMs;
        nextRetryAtMs = Number.NEGATIVE_INFINITY;
      })
      .catch(() => {
        if (!disposed) {
          nextRefreshAtMs = nowMs() + retryAfterMs;
          nextRetryAtMs = nowMs() + retryAfterMs;
        }
      })
      .finally(() => {
        inFlight = null;
      });
  };

  const scheduleRefresh = (): void => {
    if (disposed || scheduled || inFlight) return;
    scheduled = true;
    schedule(refresh);
  };

  // unref() keeps both timers from holding the event loop open, so tests and
  // graceful shutdown are not blocked; dispose() clears them on reload.
  let backgroundTimer: ReturnType<typeof setInterval> | null = null;
  if (backgroundRefreshMs > 0) {
    backgroundTimer = setInterval(() => {
      // Respect retryAfterMs: a failed sample must not be retried faster than
      // the configured backoff just because the background tick fired.
      if (!disposed && nowMs() >= nextRetryAtMs) scheduleRefresh();
    }, backgroundRefreshMs);
    backgroundTimer.unref?.();
  }
  let telemetryTimer: ReturnType<typeof setInterval> | null = null;
  if (telemetryIntervalMs > 0) {
    telemetryTimer = setInterval(() => {
      if (!disposed) emitAttribution(lastSignals);
    }, telemetryIntervalMs);
    telemetryTimer.unref?.();
  }

  return {
    check() {
      let heapUsedMb = 0;
      try {
        heapUsedMb = immediateHeapUsedMb();
      } catch {
        heapUsedMb = 0;
      }
      const immediate = immediateHeapGuard(heapUsedMb, heapThresholdMb);
      const now = nowMs();
      if (now >= nextRefreshAtMs) scheduleRefresh();
      if (immediate) {
        state = {
          severity: "critical",
          reason: "v8_heap_absolute",
          elevatedStreak: 0,
          recoveryStreak: 0,
          lastTransitionAtMs: now,
          observedAtMs: now,
        };
        // PERM-2: the immediate heap guard bypasses the tracker, so log the
        // transition here; otherwise a real v8_heap_absolute incident produces
        // no critical line and the next sample reads as a false recovery.
        emitAttribution(lastSignals);
        return immediate;
      }
      const cacheAge = lastSignals ? Math.max(0, now - lastRefreshAtMs) : Number.POSITIVE_INFINITY;
      return cacheAge <= maxStaleMs && state.severity === "critical"
        ? (() => {
            console.warn(
              `[resourcePressure] critical pressure guard tripped (reason=${state.reason})` +
                `${formatSignalDetail(lastSignals)}; returning 503`
            );
            return buildCriticalGuard();
          })()
        : null;
    },
    getObservation: () => ({ signals: lastSignals, state }),
    whenRefreshSettled: async () => {
      if (scheduled) await new Promise<void>((resolve) => setImmediate(resolve));
      if (inFlight) await inFlight;
    },
    dispose() {
      disposed = true;
      scheduled = false;
      if (backgroundTimer) {
        clearInterval(backgroundTimer);
        backgroundTimer = null;
      }
      if (telemetryTimer) {
        clearInterval(telemetryTimer);
        telemetryTimer = null;
      }
    },
  };
}

let defaultRuntime = createResourcePressureRuntime();

export function checkResourcePressureGuard(): ResourcePressureGuardResult | null {
  return defaultRuntime.check();
}

export function getResourcePressureObservation(): ResourcePressureObservation {
  return defaultRuntime.getObservation();
}

/** Replaces and disposes the process singleton when configuration is reloaded. */
export function reloadResourcePressureRuntime(
  options: ResourcePressureRuntimeOptions = {}
): ResourcePressureRuntime {
  defaultRuntime.dispose();
  defaultRuntime = createResourcePressureRuntime(options);
  return defaultRuntime;
}

export type {
  PressureReason,
  PressureSeverity,
  ResourceMetricBytes,
  ResourcePressureState,
  ResourcePressureThresholds,
  ResourcePressureTracker,
  ResourceSignals,
} from "./resourcePressurePolicy.ts";
export {
  classifyAdaptiveResourcePressure as classifyResourcePressure,
  createResourcePressureTracker,
  resolveResourcePressureThresholds,
} from "./resourcePressurePolicy.ts";
export {
  sampleResourceSignals,
  sanitizeMemoryBytes,
  type ResourcePressureFs,
  type SampleResourceSignalsDeps,
} from "./resourcePressureSampler.ts";
