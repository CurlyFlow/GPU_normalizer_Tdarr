"use strict";

const { envFlag, loudnormNumber } = require("../common");

function envNumber(name, fallback = 0) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function createGpuFirstPassPolicy() {
  const mixedStereoOffsetEps = envNumber("LOUDNORM_GPU_FIRST_PASS_MIXED_STEREO_OFFSET_EPS", 0);
  const inputBias = envNumber("LOUDNORM_GPU_FIRST_PASS_STEREO_INPUT_BIAS_DB");
  const lraBias = envNumber("LOUDNORM_GPU_FIRST_PASS_STEREO_LRA_BIAS_DB");
  const originalBias = envNumber("LOUDNORM_GPU_FIRST_PASS_ORIGINAL_OFFSET_BIAS_DB", 0);
  const minSeconds = envNumber("LOUDNORM_GPU_FIRST_PASS_ORIGINAL_OFFSET_BIAS_MIN_SECONDS", 120);
  const mixedInputDelayMs = Math.max(0, Math.min(60000, envNumber("LOUDNORM_GPU_FIRST_PASS_MIXED_INPUT_DELAY_MS")));
  const mixedInputNice = Math.max(0, Math.min(19, Math.trunc(envNumber("LOUDNORM_GPU_FIRST_PASS_MIXED_INPUT_NICE"))));

  const applyMixedStereoOffsetEps = (plan, values) => {
    if (!plan.stereoFallback) return values;
    if (mixedStereoOffsetEps !== 0) {
      values.target_offset = (loudnormNumber(values, "target_offset") + mixedStereoOffsetEps).toFixed(2);
      values.output_i = (loudnormNumber(values, "output_i") - mixedStereoOffsetEps).toFixed(2);
      values._gpuFirstPassMixedStereoOffsetEps = mixedStereoOffsetEps;
    }
    if (inputBias !== 0) {
      values.input_i = (loudnormNumber(values, "input_i") + inputBias).toFixed(2);
      values.input_thresh = (loudnormNumber(values, "input_thresh") + inputBias).toFixed(2);
      values._gpuFirstPassStereoInputBiasDb = inputBias;
    }
    if (lraBias !== 0) {
      values.input_lra = (loudnormNumber(values, "input_lra") + lraBias).toFixed(2);
      values._gpuFirstPassStereoLraBiasDb = lraBias;
    }
    return values;
  };

  const applyOriginalOffsetBias = (plan, values) => {
    if (plan.stereoFallback || originalBias === 0) return values;
    const planSeconds = plan.channels > 0 ? Number(plan.work || 0) / plan.channels : 0;
    if (minSeconds > 0 && planSeconds > 0 && planSeconds < minSeconds) return values;
    values.target_offset = (loudnormNumber(values, "target_offset") + originalBias).toFixed(2);
    values.output_i = (loudnormNumber(values, "output_i") - originalBias).toFixed(2);
    values._gpuFirstPassOriginalOffsetBiasDb = originalBias;
    if (minSeconds > 0) values._gpuFirstPassOriginalOffsetBiasMinSeconds = minSeconds;
    return values;
  };

  return Object.freeze({
    sourceRate: envFlag("LOUDNORM_GPU_FIRST_PASS_SOURCE_RATE"),
    fused: envFlag("LOUDNORM_GPU_FUSED_FIRST_PASS"),
    mixedSourceOutput: envFlag("LOUDNORM_GPU_FIRST_PASS_MIXED_SOURCE_OUTPUT", true),
    mixedParallel: envFlag("LOUDNORM_GPU_FIRST_PASS_MIXED_PARALLEL", true),
    mixedInputDelayMs,
    mixedInputNice,
    mixedStereoOffsetEps,
    apply(plan, values) {
      applyMixedStereoOffsetEps(plan, values);
      applyOriginalOffsetBias(plan, values);
      return values;
    },
  });
}

module.exports = { createGpuFirstPassPolicy };
