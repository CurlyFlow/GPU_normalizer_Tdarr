"use strict";

const { envFlag, intNum, num } = require("../common");

function boundedDelayMs(name) {
  return Math.max(0, Math.min(60000, intNum(process.env[name], 0)));
}

function createStreamPlanCapabilities({ processingPlans, canSplitStatsPlan, pairedFallbackApplyPartner }) {
  const planCapabilities = processingPlans.map((plan) => {
    const splitStats = typeof canSplitStatsPlan === "function" && canSplitStatsPlan(plan);
    const pairedApply = typeof pairedFallbackApplyPartner === "function" && !!pairedFallbackApplyPartner(plan);
    const parallelBlockers = [splitStats ? "split_stats" : "", pairedApply ? "paired_apply" : ""].filter(Boolean);
    return { parallelBlockers, pairedApply, plan, splitStats, supportsParallelStream: parallelBlockers.length === 0 };
  });
  const blockedParallelPlans = planCapabilities.filter((capability) => !capability.supportsParallelStream);
  return { blockedParallelPlans, planCapabilities, supportsParallelStream: blockedParallelPlans.length === 0 };
}

function createStreamRoutePolicy({ gpuFirstPassMeasure, gpuFirstPassOriginalOnly, processingPlans, canSplitStatsPlan, pairedFallbackApplyPartner }) {
  const streamParallelism = Math.max(1, intNum(process.env.LOUDNORM_GPU_STREAM_PARALLELISM, 2));
  const streamPlanCapabilities = createStreamPlanCapabilities({ processingPlans, canSplitStatsPlan, pairedFallbackApplyPartner });
  const supportsParallelSerialPair = processingPlans.length === 2
    && processingPlans.some((plan) => plan.stereoFallback)
    && processingPlans.some((plan) => !plan.stereoFallback)
    && processingPlans[0].sourceIdx === processingPlans[1].sourceIdx;
  const parallelSerialWithGpuFirstPass = gpuFirstPassMeasure && envFlag("LOUDNORM_GPU_PARALLEL_SERIAL_STREAMS_WITH_GPU_FIRST_PASS", true);
  const useStreamParallelism = !gpuFirstPassMeasure
    && processingPlans.length > 1
    && streamParallelism > 1
    && streamPlanCapabilities.supportsParallelStream;
  const useParallelSerialStreams = (!gpuFirstPassMeasure || parallelSerialWithGpuFirstPass)
    && processingPlans.length > 1
    && streamParallelism > 1
    && supportsParallelSerialPair
    && envFlag("LOUDNORM_GPU_PARALLEL_SERIAL_STREAMS", true)
    && streamPlanCapabilities.blockedParallelPlans.every((capability) => !capability.pairedApply);
  const streamRouteKind = useParallelSerialStreams ? "parallelSerialPair" : (useStreamParallelism ? "parallel" : "serial");

  // Capture once before prefetch or media work; strategies never reread ambient policy.
  return Object.freeze({
    streamRouteKind,
    streamPlanCapabilities,
    streamParallelism,
    useParallelSerialStreams,
    useStreamParallelism,
    cpuLoudnormHeadstartMs: boundedDelayMs("LOUDNORM_GPU_CPU_LOUDNORM_HEADSTART_MS"),
    fallbackStartDelayMs: boundedDelayMs("LOUDNORM_GPU_PARALLEL_SERIAL_FALLBACK_START_DELAY_MS"),
    fallbackApplyDelayMs: boundedDelayMs("LOUDNORM_GPU_PARALLEL_SERIAL_FALLBACK_APPLY_DELAY_MS"),
    fallbackApplyNice: Math.max(0, Math.min(19, intNum(process.env.LOUDNORM_GPU_PARALLEL_SERIAL_FALLBACK_APPLY_NICE, 0))),
    fallbackStartOriginalProgress: Math.max(0, Math.min(1, num(process.env.LOUDNORM_GPU_PARALLEL_SERIAL_FALLBACK_START_ORIGINAL_PROGRESS, 0))),
    prefetchFallbackMeasure: envFlag("LOUDNORM_GPU_PARALLEL_SERIAL_PREFETCH_DELAYED_FALLBACK_MEASURE", true) && gpuFirstPassOriginalOnly,
  });
}

module.exports = { createStreamRoutePolicy };
