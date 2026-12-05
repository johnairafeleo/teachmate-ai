import type { Worker } from "node:worker_threads";

import { MEMORY_LIMITS, type MemoryLimits } from "../isolated-extract.ts";

const MiB = 1024 * 1024;

/**
 * Fake process memory driven by PHASES, never by wall-clock time, so network or CPU latency can't
 * move the spike to another phase (a 150 ms timer fired before the claim on the hosted project).
 *
 * RSS reads happen in a fixed order: read 1 = admission (before the claim), read 2 = the watchdog's
 * baseline (worker started), read 3+ = watchdog samples while the worker runs.
 *  - "admission":  high from read 1 (refused before any claim)
 *  - "baseline":   high from read 2 (rose between admission and worker start)
 *  - "extraction": high once the worker's memory has been sampled at least twice; with
 *                  `stats: "unavailable"` (no sample ever arrives) from read 3
 */
export function phasedMemory(options: {
  spike: "admission" | "baseline" | "extraction";
  /** Fixed value, or a reader (e.g. the real worker.getHeapStatistics(), or a changing value). */
  workerBytes?: number | ((worker: Worker, sample: number) => Promise<number>);
  minSamples?: number;
  stats?: "ok" | "unavailable";
  lowBytes?: number;
  highBytes?: number;
}): MemoryLimits & { reads: () => number } {
  let reads = 0;
  let samples = 0;
  const low = options.lowBytes ?? 300 * MiB;
  const high = options.highBytes ?? 1400 * MiB;
  const spiking = () => {
    if (options.spike === "admission") return true;
    if (options.spike === "baseline") return reads >= 2;
    return reads >= 3 && (options.stats === "unavailable" || samples >= (options.minSamples ?? 2));
  };
  return {
    ...MEMORY_LIMITS,
    readRss: () => {
      reads += 1;
      return spiking() ? high : low;
    },
    readWorkerBytes: async (worker) => {
      if (options.stats === "unavailable") throw new Error("statistics unavailable (simulated)");
      const bytes = typeof options.workerBytes === "function" ? await options.workerBytes(worker, samples + 1) : (options.workerBytes ?? 20 * MiB);
      samples += 1; // delivered to the watchdog before the next RSS read can spike
      return bytes;
    },
    reads: () => reads,
  };
}
