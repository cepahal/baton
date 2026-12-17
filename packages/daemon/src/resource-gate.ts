import { spawnSync } from "node:child_process";
import { cpus, freemem, totalmem } from "node:os";

export type ModelClassification = "open" | "non-open" | "unknown";
export type ResourceMetric = {
  id: "system_memory" | "cpu" | "gpu_compute" | "gpu_memory";
  label: string;
  utilizationPercent: number;
};
export type ResourceSnapshot = { sampledAt: number; metrics: ResourceMetric[] };

export const RESOURCE_APPROVAL_THRESHOLD = 75;
export const RESOURCE_CHANGE_REAPPROVAL_DELTA = 5;

/** Unknown licenses remain gated; provider names do not determine model openness. */
export function needsResourceApproval(classification: ModelClassification): boolean {
  return classification !== "open";
}

export function overResourceThreshold(snapshot: ResourceSnapshot): ResourceMetric[] {
  return snapshot.metrics.filter(
    (metric) => metric.utilizationPercent > RESOURCE_APPROVAL_THRESHOLD,
  );
}

export function materiallyChangedResources(
  approved: ResourceSnapshot,
  current: ResourceSnapshot,
  delta = RESOURCE_CHANGE_REAPPROVAL_DELTA,
): boolean {
  const previous = new Map(
    approved.metrics.map((metric) => [metric.id, metric.utilizationPercent]),
  );
  return current.metrics.some((metric) => {
    const old = previous.get(metric.id);
    return old === undefined || Math.abs(old - metric.utilizationPercent) > delta;
  });
}

export type ResourceApprovalDecision = "yes" | "no";
export type ResourceApprovalOutcome = "start" | "denied" | "expired" | "reapprove";

/** Deterministic target-side decision used immediately before launching a gated model. */
export function evaluateResourceApproval(input: {
  decision: ResourceApprovalDecision;
  expiresAt: number;
  now: number;
  approvedSnapshot: ResourceSnapshot;
  currentSnapshot: ResourceSnapshot;
}): ResourceApprovalOutcome {
  if (input.decision === "no") return "denied";
  if (input.now >= input.expiresAt) return "expired";
  if (materiallyChangedResources(input.approvedSnapshot, input.currentSnapshot)) {
    return "reapprove";
  }
  return "start";
}

type CpuTimes = { idle: number; total: number };

function cpuTimes(): CpuTimes {
  const totals = cpus().map((cpu) => {
    const times = cpu.times;
    const total = Object.values(times).reduce((sum, value) => sum + value, 0);
    return { idle: times.idle, total };
  });
  return totals.reduce(
    (sum, cpu) => ({ idle: sum.idle + cpu.idle, total: sum.total + cpu.total }),
    { idle: 0, total: 0 },
  );
}

function gpuMetrics(env: NodeJS.ProcessEnv): ResourceMetric[] {
  const command = env.BATON_NVIDIA_SMI_BINARY ?? "nvidia-smi";
  const result = spawnSync(
    command,
    ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 1200, windowsHide: true, env },
  );
  if (result.error || result.status !== 0) return [];
  const samples = (result.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(",").map((value) => Number(value.trim())))
    .filter((values) => values.length === 3 && values.every(Number.isFinite));
  if (!samples.length) return [];
  const max = (index: number) => Math.max(...samples.map((values) => values[index] ?? 0));
  const used = samples.reduce((sum, values) => sum + (values[1] ?? 0), 0);
  const capacity = samples.reduce((sum, values) => sum + (values[2] ?? 0), 0);
  return [
    { id: "gpu_compute", label: "GPU compute", utilizationPercent: max(0) },
    ...(capacity > 0
      ? [
          {
            id: "gpu_memory" as const,
            label: "GPU memory",
            utilizationPercent: (used / capacity) * 100,
          },
        ]
      : []),
  ];
}

/** Samples CPU over a short interval and reports actual RAM/GPU metrics when available. */
export async function sampleLocalResources(
  env: NodeJS.ProcessEnv = process.env,
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now: () => number = Date.now,
): Promise<ResourceSnapshot> {
  const before = cpuTimes();
  const memoryTotal = totalmem();
  const memoryFree = freemem();
  await wait(200);
  const after = cpuTimes();
  const elapsed = Math.max(1, after.total - before.total);
  const idle = Math.max(0, after.idle - before.idle);
  const cpuUse = Math.max(0, Math.min(100, ((elapsed - idle) / elapsed) * 100));
  const memoryUse = memoryTotal > 0 ? ((memoryTotal - memoryFree) / memoryTotal) * 100 : 0;
  return {
    sampledAt: now(),
    metrics: [
      { id: "system_memory", label: "System memory", utilizationPercent: memoryUse },
      { id: "cpu", label: "CPU", utilizationPercent: cpuUse },
      ...gpuMetrics(env),
    ],
  };
}

/** Maximum utilization over a short rolling window; the caller controls time in tests. */
export async function sampleRollingResources(
  sample: () => Promise<ResourceSnapshot>,
  count = 3,
  gapMilliseconds = 250,
  wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
): Promise<ResourceSnapshot> {
  if (!Number.isInteger(count) || count < 1)
    throw new Error("At least one resource sample is required.");
  const snapshots: ResourceSnapshot[] = [];
  for (let index = 0; index < count; index += 1) {
    if (index > 0) await wait(gapMilliseconds);
    snapshots.push(await sample());
  }
  const metrics = new Map<string, ResourceMetric>();
  for (const snapshot of snapshots) {
    for (const metric of snapshot.metrics) {
      const previous = metrics.get(metric.id);
      if (!previous || metric.utilizationPercent > previous.utilizationPercent) {
        metrics.set(metric.id, metric);
      }
    }
  }
  return {
    sampledAt: snapshots.at(-1)?.sampledAt ?? Date.now(),
    metrics: [...metrics.values()],
  };
}
