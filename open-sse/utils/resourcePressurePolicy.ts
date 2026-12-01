const MB = 1024 * 1024;
const MAX_SUSTAINED_SAMPLES = 10_000;

export type PressureSeverity = "normal" | "high" | "critical";

export type PressureReason =
  | "none"
  | "v8_heap_ratio"
  | "v8_heap_absolute"
  | "cgroup_ratio"
  | "cgroup_high"
  | "psi_some"
  | "psi_full"
  | "oom_event";

export type ResourceMetricBytes = number | null;

export type ResourceSignals = {
  observedAtMs: number;
  v8: { heapUsedBytes: number; heapLimitBytes: number };
  process: {
    rssBytes: number;
    /** V8's total committed heap; optional so older fixtures keep compiling. */
    heapTotalBytes?: number;
    externalBytes: number;
    arrayBuffersBytes: number;
    availableBytes: ResourceMetricBytes;
    constrainedBytes: ResourceMetricBytes;
  };
  cgroup: {
    currentBytes: ResourceMetricBytes;
    maxBytes: ResourceMetricBytes;
    highBytes: ResourceMetricBytes;
    fileBytes: ResourceMetricBytes;
    shmemBytes?: ResourceMetricBytes;
    /** Resident anonymous memory from memory.stat (native + V8 committed pages). */
    anonBytes?: ResourceMetricBytes;
    /** memory.swap.current; 0 is a valid reading. */
    swapBytes?: ResourceMetricBytes;
    events: {
      low: ResourceMetricBytes;
      high: ResourceMetricBytes;
      max: ResourceMetricBytes;
      oom: ResourceMetricBytes;
      oom_kill: ResourceMetricBytes;
    } | null;
  };
  psi: {
    someAvg10: number | null;
    someAvg60: number | null;
    someAvg300: number | null;
    fullAvg10: number | null;
    fullAvg60: number | null;
    fullAvg300: number | null;
    /** Which PSI file the sample came from; null when no sample was read. */
    psiSource?: "cgroup" | "host" | null;
  } | null;
};

export type ResourcePressureState = {
  severity: PressureSeverity;
  reason: PressureReason;
  elevatedStreak: number;
  recoveryStreak: number;
  lastTransitionAtMs: number;
  observedAtMs: number;
};

export type ResourcePressureThresholds = {
  highRatio: number;
  criticalRatio: number;
  recoveryRatio: number;
  highPsiAvg10: number;
  criticalPsiAvg10: number;
  recoveryPsiAvg10: number;
  sustainedSamplesHigh: number;
  sustainedSamplesCritical: number;
  sustainedSamplesRecovery: number;
  /**
   * How long a critical state must hold with the working set BELOW
   * criticalRatio before it downgrades to high (or normal when below
   * recoveryRatio). Sample-count recovery alone can never fire when the
   * process's resident floor sits above recoveryRatio: measured 2026-12-01,
   * anon 2611 MiB / cap 3328 MiB = 0.785 > 0.75, so a tripped guard latched
   * every chat request at 503 indefinitely.
   */
  criticalHoldMs: number;
  heapAbsoluteThresholdMb: number | null;
};

export const DEFAULT_RESOURCE_PRESSURE_THRESHOLDS: ResourcePressureThresholds = {
  highRatio: 0.85,
  criticalRatio: 0.92,
  // Raised from 0.75 (2026-12-02): 0.75 sat below this workload's measured
  // resident anon floor (0.785 of the cap), so recovery was unreachable.
  recoveryRatio: 0.82,
  highPsiAvg10: 20,
  criticalPsiAvg10: 40,
  recoveryPsiAvg10: 10,
  sustainedSamplesHigh: 2,
  sustainedSamplesCritical: 2,
  sustainedSamplesRecovery: 3,
  criticalHoldMs: 30_000,
  heapAbsoluteThresholdMb: null,
};

type RawLevel = { severity: PressureSeverity; reason: PressureReason };
type OomCounters = { oom: number | null; oomKill: number | null };

function requireFiniteRange(name: string, value: number, minimum: number, maximum: number): void {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be finite and between ${minimum} and ${maximum}`);
  }
}

function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_SUSTAINED_SAMPLES) {
    throw new RangeError(`${name} must be an integer between 1 and ${MAX_SUSTAINED_SAMPLES}`);
  }
}

function envRatio(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    console.warn(`[resourcePressure] Ignoring invalid ${name}; using ${fallback}`);
    return fallback;
  }
  if (parsed === 0) {
    console.warn(
      `[resourcePressure] ${name}=0 makes ratio recovery unreachable; use a value above the resident floor`
    );
  }
  return parsed;
}

function envHoldMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3_600_000) {
    console.warn(`[resourcePressure] Ignoring invalid ${name}; using ${fallback}`);
    return fallback;
  }
  if (parsed === 0) {
    console.warn(`[resourcePressure] ${name}=0 disables the critical hold window`);
  }
  return parsed;
}

export function resolveResourcePressureThresholds(
  partial: Partial<ResourcePressureThresholds> = {}
): ResourcePressureThresholds {
  const resolved = {
    ...DEFAULT_RESOURCE_PRESSURE_THRESHOLDS,
    recoveryRatio: envRatio(
      "OMNIROUTE_PRESSURE_RECOVERY_RATIO",
      DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.recoveryRatio
    ),
    criticalHoldMs: envHoldMs(
      "OMNIROUTE_PRESSURE_CRITICAL_HOLD_MS",
      DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.criticalHoldMs
    ),
    ...partial,
  };
  // A bad env value must never crash module evaluation: the default runtime is
  // constructed at import, so a typo like 0.9 would throw the ordering error
  // below and take every chat route down. Fall back instead; explicit partial
  // overrides (code/tests) still throw on invalid values.
  if (
    partial.recoveryRatio === undefined &&
    process.env.OMNIROUTE_PRESSURE_RECOVERY_RATIO !== undefined &&
    !(resolved.recoveryRatio < resolved.highRatio && resolved.highRatio < resolved.criticalRatio)
  ) {
    console.warn(
      "[resourcePressure] Ignoring OMNIROUTE_PRESSURE_RECOVERY_RATIO; it violates recovery < high < critical"
    );
    resolved.recoveryRatio = DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.recoveryRatio;
  }
  requireFiniteRange("recoveryRatio", resolved.recoveryRatio, 0, 1);
  requireFiniteRange("highRatio", resolved.highRatio, 0, 1);
  requireFiniteRange("criticalRatio", resolved.criticalRatio, 0, 1);
  if (!(
    resolved.recoveryRatio < resolved.highRatio && resolved.highRatio < resolved.criticalRatio
  )) {
    throw new RangeError("ratio thresholds must satisfy recovery < high < critical");
  }

  requireFiniteRange("recoveryPsiAvg10", resolved.recoveryPsiAvg10, 0, 100);
  requireFiniteRange("highPsiAvg10", resolved.highPsiAvg10, 0, 100);
  requireFiniteRange("criticalPsiAvg10", resolved.criticalPsiAvg10, 0, 100);
  if (!(
    resolved.recoveryPsiAvg10 < resolved.highPsiAvg10 &&
    resolved.highPsiAvg10 < resolved.criticalPsiAvg10
  )) {
    throw new RangeError("PSI thresholds must satisfy recovery < high < critical");
  }

  requirePositiveInteger("sustainedSamplesHigh", resolved.sustainedSamplesHigh);
  requirePositiveInteger("sustainedSamplesCritical", resolved.sustainedSamplesCritical);
  requirePositiveInteger("sustainedSamplesRecovery", resolved.sustainedSamplesRecovery);
  if (
    !Number.isInteger(resolved.criticalHoldMs) ||
    resolved.criticalHoldMs < 0 ||
    resolved.criticalHoldMs > 3_600_000
  ) {
    throw new RangeError("criticalHoldMs must be an integer between 0 and 3600000");
  }
  if (
    resolved.heapAbsoluteThresholdMb !== null &&
    (!Number.isFinite(resolved.heapAbsoluteThresholdMb) || resolved.heapAbsoluteThresholdMb <= 0)
  ) {
    throw new RangeError("heapAbsoluteThresholdMb must be positive and finite or null");
  }
  return resolved;
}

function severityRank(severity: PressureSeverity): number {
  return severity === "critical" ? 2 : severity === "high" ? 1 : 0;
}

function maxLevel(current: RawLevel, candidate: RawLevel | null): RawLevel {
  if (!candidate || severityRank(candidate.severity) <= severityRank(current.severity)) {
    return current;
  }
  return candidate;
}

function ratioLevel(
  used: number | null,
  limit: number | null,
  thresholds: ResourcePressureThresholds,
  reason: PressureReason
): RawLevel | null {
  if (used == null || limit == null || used < 0 || limit <= 0) return null;
  const ratio = used / limit;
  if (ratio >= thresholds.criticalRatio) return { severity: "critical", reason };
  if (ratio >= thresholds.highRatio) return { severity: "high", reason };
  return null;
}

function psiLevel(
  value: number | null,
  thresholds: ResourcePressureThresholds,
  reason: Extract<PressureReason, "psi_some" | "psi_full">
): RawLevel | null {
  if (value == null || !Number.isFinite(value)) return null;
  if (value >= thresholds.criticalPsiAvg10) return { severity: "critical", reason };
  if (value >= thresholds.highPsiAvg10) return { severity: "high", reason };
  return null;
}

export function classifyAdaptiveResourcePressure(
  signals: ResourceSignals,
  thresholds: ResourcePressureThresholds
): RawLevel {
  let best: RawLevel = { severity: "normal", reason: "none" };
  best = maxLevel(
    best,
    ratioLevel(signals.v8.heapUsedBytes, signals.v8.heapLimitBytes, thresholds, "v8_heap_ratio")
  );
  // memory.current includes reclaimable page cache; the kernel drops those
  // pages under allocation pressure (memory.events high/max stay 0). Ratio the
  // working set (current minus file cache) so cache-heavy-but-healthy hosts do
  // not trip the guard. Without memory.stat, fall back to the raw ratio.
  // memory.high keeps the raw current: the kernel throttles on TOTAL charge
  // (file cache included) when crossing high, so a workingset ratio there
  // would miss kernel-side reclaim stalls.
  const cgroupWorkingSetBytes = workingSetBytes(signals.cgroup);
  best = maxLevel(
    best,
    ratioLevel(cgroupWorkingSetBytes, signals.cgroup.maxBytes, thresholds, "cgroup_ratio")
  );
  best = maxLevel(
    best,
    ratioLevel(signals.cgroup.currentBytes, signals.cgroup.highBytes, thresholds, "cgroup_high")
  );
  best = maxLevel(best, psiLevel(signals.psi?.someAvg10 ?? null, thresholds, "psi_some"));
  return maxLevel(best, psiLevel(signals.psi?.fullAvg10 ?? null, thresholds, "psi_full"));
}

export function workingSetBytes(cgroup: ResourceSignals["cgroup"]): number | null {
  if (cgroup.currentBytes == null) return null;
  if (cgroup.fileBytes == null || cgroup.fileBytes <= 0) return cgroup.currentBytes;
  // memory.current and memory.stat are separate, non-atomic reads; under churn
  // file can momentarily exceed a fresher current. Treat that as a bad sample
  // and fall back to the raw ratio rather than clamping to 0, which would
  // read as zero pressure and could force a premature recovery.
  if (cgroup.fileBytes > cgroup.currentBytes) return cgroup.currentBytes;
  // cgroup v2 `file` includes tmpfs/shared memory, which is reclaimable only
  // to swap — not freely. Keep shmem in the working set and subtract only the
  // reclaimable page-cache portion, otherwise a shmem-heavy container can be
  // pinned at memory.max while the ratio reads low. shmem unavailable =>
  // legacy (upstream) behavior.
  const reclaimableFile = Math.max(0, cgroup.fileBytes - (cgroup.shmemBytes ?? 0));
  return cgroup.currentBytes - reclaimableFile;
}

function workingSetRatio(signals: ResourceSignals): number | null {
  const workingSet = workingSetBytes(signals.cgroup);
  const max = signals.cgroup.maxBytes;
  if (workingSet == null || max == null || max <= 0) return null;
  return workingSet / max;
}

function hasPsiAbove(signals: ResourceSignals, limit: number): boolean {
  return [signals.psi?.someAvg10, signals.psi?.fullAvg10].some(
    (value) => value != null && value > limit
  );
}

function isRecovered(signals: ResourceSignals, thresholds: ResourcePressureThresholds): boolean {
  const cgroupWorkingSetBytes = workingSetBytes(signals.cgroup);
  const ratios: Array<readonly [number | null, number | null]> = [
    [signals.v8.heapUsedBytes, signals.v8.heapLimitBytes],
    [cgroupWorkingSetBytes, signals.cgroup.maxBytes],
    [signals.cgroup.currentBytes, signals.cgroup.highBytes],
  ];
  if (
    ratios.some(
      ([used, limit]) =>
        used != null && limit != null && limit > 0 && used / limit > thresholds.recoveryRatio
    )
  ) {
    return false;
  }
  if (
    thresholds.heapAbsoluteThresholdMb != null &&
    signals.v8.heapUsedBytes / MB > thresholds.heapAbsoluteThresholdMb * thresholds.recoveryRatio
  ) {
    return false;
  }
  return !hasPsiAbove(signals, thresholds.recoveryPsiAvg10);
}

function hasCounterIncrease(previous: OomCounters, current: OomCounters): boolean {
  return (
    (previous.oom != null && current.oom != null && current.oom > previous.oom) ||
    (previous.oomKill != null && current.oomKill != null && current.oomKill > previous.oomKill)
  );
}

function countersReset(previous: OomCounters, current: OomCounters): boolean {
  return (
    (previous.oom != null && current.oom != null && current.oom < previous.oom) ||
    (previous.oomKill != null && current.oomKill != null && current.oomKill < previous.oomKill)
  );
}

function initialState(): ResourcePressureState {
  return {
    severity: "normal",
    reason: "none",
    elevatedStreak: 0,
    recoveryStreak: 0,
    lastTransitionAtMs: 0,
    observedAtMs: 0,
  };
}

export type ResourcePressureTracker = {
  observe: (signals: ResourceSignals) => ResourcePressureState;
  getState: () => ResourcePressureState;
};

export function createResourcePressureTracker(
  partialThresholds: Partial<ResourcePressureThresholds> = {}
): ResourcePressureTracker {
  const thresholds = resolveResourcePressureThresholds(partialThresholds);
  let state = initialState();
  let pending: RawLevel | null = null;
  let previousOom: OomCounters | null = null;
  /** First sample of the current run with the working set below criticalRatio. */
  let belowCriticalSinceMs: number | null = null;

  return {
    observe(signals) {
      const events = signals.cgroup.events;
      const currentOom = events ? { oom: events.oom, oomKill: events.oom_kill } : null;
      let oomEvent = false;
      if (currentOom) {
        if (previousOom && !countersReset(previousOom, currentOom)) {
          oomEvent = hasCounterIncrease(previousOom, currentOom);
        }
        previousOom = currentOom;
      } else {
        previousOom = null;
      }

      const raw = oomEvent
        ? ({ severity: "critical", reason: "oom_event" } as const)
        : classifyAdaptiveResourcePressure(signals, thresholds);
      let { severity, reason, elevatedStreak, recoveryStreak } = state;

      if (oomEvent) {
        severity = "critical";
        reason = "oom_event";
        elevatedStreak = 0;
        recoveryStreak = 0;
        pending = null;
        belowCriticalSinceMs = null;
      } else if (severity === "normal") {
        recoveryStreak = 0;
        belowCriticalSinceMs = null;
        if (raw.severity === "normal") {
          pending = null;
          elevatedStreak = 0;
          reason = "none";
        } else {
          const samePending = pending?.severity === raw.severity && pending.reason === raw.reason;
          pending = raw;
          elevatedStreak = samePending ? elevatedStreak + 1 : 1;
          const needed =
            raw.severity === "critical"
              ? thresholds.sustainedSamplesCritical
              : thresholds.sustainedSamplesHigh;
          if (elevatedStreak >= needed) {
            severity = raw.severity;
            reason = raw.reason;
            elevatedStreak = 0;
            pending = null;
          }
        }
      } else if (severity === "high" && raw.severity === "critical") {
        recoveryStreak = 0;
        const samePending = pending?.severity === "critical" && pending.reason === raw.reason;
        pending = raw;
        elevatedStreak = samePending ? elevatedStreak + 1 : 1;
        if (elevatedStreak >= thresholds.sustainedSamplesCritical) {
          severity = "critical";
          reason = raw.reason;
          elevatedStreak = 0;
          pending = null;
        }
      } else if (raw.severity === severity) {
        reason = raw.reason;
        pending = null;
        elevatedStreak = 0;
        recoveryStreak = 0;
        belowCriticalSinceMs = null;
      } else if (severity === "critical") {
        if (isRecovered(signals, thresholds)) {
          // Legacy sample-count recovery stays authoritative when the working set
          // is genuinely back under recoveryRatio.
          pending = null;
          elevatedStreak = 0;
          recoveryStreak += 1;
          belowCriticalSinceMs = null;
          if (recoveryStreak >= thresholds.sustainedSamplesRecovery) {
            severity = "normal";
            reason = "none";
            recoveryStreak = 0;
          }
        } else {
          // PERM-1: time-decayed downgrade. A latched critical must clear after a
          // sustained below-critical window even when the working set can never
          // reach recoveryRatio (measured 2026-12-01: 0.785 anon of cap vs a
          // 0.75 recovery line, i.e. an unreachable recovery target).
          const ratio = workingSetRatio(signals);
          const psiBelowRecovery = !hasPsiAbove(signals, thresholds.recoveryPsiAvg10);
          if (ratio != null && ratio < thresholds.criticalRatio && psiBelowRecovery) {
            if (belowCriticalSinceMs == null) belowCriticalSinceMs = signals.observedAtMs;
            pending = null;
            elevatedStreak = 0;
            recoveryStreak = 0;
            if (signals.observedAtMs - belowCriticalSinceMs >= thresholds.criticalHoldMs) {
              // `normal` only when the raw classifier agrees: if another
              // dimension (e.g. the V8 heap ratio) is still elevated, downgrade
              // to `high` instead of masking it as normal.
              severity =
                raw.severity === "normal" && ratio <= thresholds.recoveryRatio ? "normal" : "high";
              reason = severity === "normal" ? "none" : raw.reason;
              belowCriticalSinceMs = null;
            }
          } else {
            belowCriticalSinceMs = null;
            pending = null;
            elevatedStreak = 0;
            recoveryStreak = 0;
          }
        }
      } else if (isRecovered(signals, thresholds)) {
        pending = null;
        elevatedStreak = 0;
        recoveryStreak += 1;
        if (recoveryStreak >= thresholds.sustainedSamplesRecovery) {
          severity = "normal";
          reason = "none";
          recoveryStreak = 0;
        }
      } else {
        pending = null;
        elevatedStreak = 0;
        recoveryStreak = 0;
      }

      const transitioned = severity !== state.severity || reason !== state.reason;
      state = {
        severity,
        reason,
        elevatedStreak,
        recoveryStreak,
        lastTransitionAtMs: transitioned ? signals.observedAtMs : state.lastTransitionAtMs,
        observedAtMs: signals.observedAtMs,
      };
      return state;
    },
    getState: () => state,
  };
}
