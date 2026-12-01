import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  sampleResourceSignals,
  type ResourcePressureFs,
} from "../../open-sse/utils/resourcePressureSampler.ts";

const MiB = 1024 ** 2;
const GiB = 1024 * MiB;

function mapFs(entries: ReadonlyArray<readonly [string, string]>): ResourcePressureFs {
  const files = new Map(entries);
  return { readText: async (filePath) => files.get(filePath) ?? null };
}

const BASE: ReadonlyArray<readonly [string, string]> = [
  ["/proc/self/cgroup", "0::/slice/service\n"],
  ["/proc/self/mountinfo", "43 34 0:35 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n"],
  ["/sys/fs/cgroup/slice/service/memory.current", `${800 * MiB}\n`],
  ["/sys/fs/cgroup/slice/service/memory.max", `${GiB}\n`],
  ["/sys/fs/cgroup/slice/service/memory.high", "966367641\n"],
  ["/sys/fs/cgroup/slice/service/memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n"],
  ["/sys/fs/cgroup/slice/service/memory.stat", "anon 268435456\nfile 0\n"],
  [
    "/proc/pressure/memory",
    "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  ],
];

describe("PERM-2 swap attribution", () => {
  it("keeps an explicit zero swap reading distinct from unavailable", async () => {
    const signals = await sampleResourceSignals({
      fs: mapFs([...BASE, ["/sys/fs/cgroup/slice/service/memory.swap.current", "0\n"]]),
    });
    assert.equal(signals.cgroup.swapBytes, 0);
  });

  it("parses a non-zero swap reading", async () => {
    const signals = await sampleResourceSignals({
      fs: mapFs([...BASE, ["/sys/fs/cgroup/slice/service/memory.swap.current", `${64 * MiB}\n`]]),
    });
    assert.equal(signals.cgroup.swapBytes, 64 * MiB);
  });
});
