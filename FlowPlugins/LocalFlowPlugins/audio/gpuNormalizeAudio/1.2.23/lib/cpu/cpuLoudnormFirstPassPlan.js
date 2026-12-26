"use strict";

const FIRST_PASS_BACKEND = {
  MIXED: "mixed",
  PLAIN: "plain",
  FUSED: "fused",
};

function createGpuFirstPassPlan({
  plan,
  writeStatsCache,
  firstPassPolicy,
  processingSampleRateFor,
  statsCachePathFor,
  trackStatsCachePath,
}) {
  const processingSampleRate = processingSampleRateFor(plan, null);
  const statsSampleRate = firstPassPolicy.sourceRate && plan.sourceSampleRate > 0
    ? plan.sourceSampleRate
    : processingSampleRate;
  const writeCompatibleStatsCache = writeStatsCache && statsSampleRate === processingSampleRate;
  const statsCache = writeCompatibleStatsCache ? statsCachePathFor(plan, statsSampleRate).replace(/\.stats\.bin$/, ".first-pass.stats.bin") : "";
  if (writeCompatibleStatsCache) trackStatsCachePath(plan, statsCache);

  const useFused = firstPassPolicy.fused && !plan.stereoFallback;
  if (useFused) {
    return {
      backend: FIRST_PASS_BACKEND.FUSED,
      processingSampleRate,
      statsCache,
      statsSampleRate,
      writeCompatibleStatsCache,
      writeStatsCache,
    };
  }

  const allowMixedStereo = plan.stereoFallback && firstPassPolicy.mixedStereoOffsetEps !== 0;
  const useMixed = firstPassPolicy.mixedSourceOutput
    && (!plan.stereoFallback || allowMixedStereo)
    && plan.sourceSampleRate > 0
    && plan.sourceSampleRate !== processingSampleRate;
  if (!useMixed) {
    return {
      backend: FIRST_PASS_BACKEND.PLAIN,
      processingSampleRate,
      statsCache,
      statsSampleRate,
      writeCompatibleStatsCache,
      writeStatsCache,
    };
  }

  const mixedParallel = firstPassPolicy.mixedParallel;
  return {
    backend: FIRST_PASS_BACKEND.MIXED,
    mixedInputDelayMs: mixedParallel ? firstPassPolicy.mixedInputDelayMs : 0,
    mixedInputNice: mixedParallel ? firstPassPolicy.mixedInputNice : 0,
    mixedParallel,
    processingSampleRate,
    statsCache,
    statsSampleRate,
    writeCompatibleStatsCache,
    writeStatsCache,
  };
}

module.exports = {
  FIRST_PASS_BACKEND,
  createGpuFirstPassPlan,
};
