"use strict";

const outputDataLayer = "^src/gpuNormalizeAudio/lib/(?:(?:audio/)?(?:audioChannelHelpers|audioInputDefaults)|(?:output/)?(?:outputAudioSpecs|outputMux|outputValidation|containerPromotionPolicy|movieClockMath)|commandRenderer|common)\\.js$";

module.exports = {
  forbidden: [
    {
      name: "normalizer-must-not-import-helper-policy",
      severity: "error",
      from: { path: "^src/gpuNormalizeAudio/" },
      to: { path: "^src/mediaPipelineHelper/" },
    },
    {
      name: "no-circular-js-dependencies",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "release-code-must-not-import-local-source",
      severity: "error",
      from: { path: "^FlowPlugins/" },
      to: { path: "^src/" },
    },
    {
      name: "output-data-and-command-policy-stay-below-orchestration",
      severity: "error",
      from: { path: outputDataLayer },
      to: {
        path: "^src/gpuNormalizeAudio/lib/",
        pathNot: `${outputDataLayer}|^src/gpuNormalizeAudio/lib/(?:pluginPaths\\.js|media/container/)`,
      },
    },
    {
      name: "stats-does-not-own-processing-or-publication",
      severity: "error",
      from: { path: "^src/gpuNormalizeAudio/lib/(cpuLoudnorm|splitStats)" },
      to: { path: "^src/gpuNormalizeAudio/lib/(plugin|pairedApply|outputFinalizer|streamProcessor)" },
    },
    {
      name: "paired-apply-does-not-own-stats-scheduling",
      severity: "error",
      from: { path: "^src/gpuNormalizeAudio/lib/pairedApply" },
      to: {
        path: "^src/gpuNormalizeAudio/lib/(cpuLoudnorm|splitStats)",
        pathNot: "^src/gpuNormalizeAudio/lib/(cpuLoudnormTelemetry|splitStatsPolicy)\\.js$",
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    moduleSystems: ["cjs", "es6"],
  },
};
