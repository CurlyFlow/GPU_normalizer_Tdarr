"use strict";

const path = require("node:path");
const { runtimeBin } = require("../pluginPaths");
const {
  niceCommand,
  q,
} = require("../common");
const { canPromoteMkvToMp4 } = require("../output/containerPromotionPolicy");
const {
  buildDirectMuxCommand,
  buildDirectRawAudioEncodeCommand,
} = require("../output/outputMux");

const DEFAULT_RELAY_HELPER = runtimeBin("paired_apply_relay.py");
const DEFAULT_ORCHESTRATOR = runtimeBin("paired_apply_orchestrator.py");
const PAIRED_APPLY_PLAN_SCHEMA = "gpuNormalizeAudio.pairedApplyPlan.v1";

function relayHelperPath(helperPath) {
  return helperPath || DEFAULT_RELAY_HELPER;
}

function buildDirectMuxRelayCommand({ plan, pythonPath, helperPath = "", spliceRelay, outputPipeMiB = 0 }) {
  const pipeBytes = Math.max(0, Number(outputPipeMiB) || 0) * 1024 * 1024;
  if (spliceRelay) return [String(pythonPath), relayHelperPath(helperPath), "splice", plan.fifoOutput, String(4 * 1024 * 1024), String(pipeBytes)];
  if (pipeBytes > 0) return [String(pythonPath), relayHelperPath(helperPath), "fifo-write", String(pipeBytes), plan.fifoOutput, String(1024 * 1024)];
  return ["sh", "-lc", `cat > ${q(plan.fifoOutput)}`];
}

function buildOrchestratorFifoFdCommand(key) {
  return ["__loudnorm_open_fd_write__", `__loudnorm_fifo_fd_${key}__`];
}

function buildOrchestratorPipeFdCommand(key) {
  return ["__loudnorm_open_fd_write__", `__loudnorm_pipe_fd_${key}_write__`];
}

function buildDecodeRelayCommands({ enabled, pythonPath, helperPath = "", relayMiB, fallbackDecodeInput, originalDecodeInput, fallbackPlan, originalPlan }) {
  if (!enabled) return { fallbackDecodeRelayCommand: "", originalDecodeRelayCommand: "" };
  const bytes = String(relayMiB * 1024 * 1024);
  const helper = relayHelperPath(helperPath);
  return {
    fallbackDecodeRelayCommand: `${q(pythonPath)} ${q(helper)} decode ${bytes} ${q(fallbackDecodeInput)} ${q(fallbackPlan.fifoInput)}`,
    originalDecodeRelayCommand: `${q(pythonPath)} ${q(helper)} decode ${bytes} ${q(originalDecodeInput)} ${q(originalPlan.fifoInput)}`,
  };
}

function buildPipeSizerCommands({ pythonPath, helperPath = "", pipeMiB, fallbackPlan, originalPlan }) {
  const pipeSizerCommands = [];
  if (pipeMiB > 0) {
    pipeSizerCommands.push(`${q(pythonPath)} ${q(relayHelperPath(helperPath))} pipe-sizer ${String(pipeMiB * 1024 * 1024)} ${[fallbackPlan.fifoInput, originalPlan.fifoInput].map(q).join(" ")}`);
  }
  return pipeSizerCommands;
}

function buildDualDecodeCommand({
  ffmpegPath,
  sourceInput,
  sourceAudioIdx,
  originalRawFilter,
  originalFirstDecode,
  originalPlan,
  fallbackPlan,
  originalRate,
  fallbackRate,
  originalDecodeInput,
  fallbackDecodeInput,
  decodeFilterThreads,
}) {
  const filterGraph = `[0:a:${sourceAudioIdx}]asplit=2[orig_in][stereo_in];[orig_in]${originalRawFilter}[orig_raw];[stereo_in]aformat=channel_layouts=stereo[stereo_raw]`;
  const dualDecodeOutputs = originalFirstDecode ? [
    "-map", q("[orig_raw]"), "-ar", String(originalRate), "-f", q(originalPlan.rawInputFormat), q(originalDecodeInput),
    "-map", q("[stereo_raw]"), "-ar", String(fallbackRate), "-f", q(fallbackPlan.rawInputFormat), q(fallbackDecodeInput),
  ] : [
    "-map", q("[stereo_raw]"), "-ar", String(fallbackRate), "-f", q(fallbackPlan.rawInputFormat), q(fallbackDecodeInput),
    "-map", q("[orig_raw]"), "-ar", String(originalRate), "-f", q(originalPlan.rawInputFormat), q(originalDecodeInput),
  ];
  return [
    q(ffmpegPath), "-hide_banner", "-loglevel", "error", "-nostats", "-nostdin", "-y", "-i", q(sourceInput),
    ...(decodeFilterThreads > 0 ? ["-filter_threads", String(decodeFilterThreads)] : []),
    "-filter_complex", q(filterGraph),
    ...dualDecodeOutputs,
  ].join(" ");
}

function isMkvToMp4PromotionActive(args, outputPathConfig) {
  if (outputPathConfig) return Boolean(outputPathConfig.promoteMkvToMp4);
  const wrapped = Boolean(
    args?.variables?.mediaPipeline
    || args?.variables?.mediaPipelinePreparation
    || args?.variables?.mediaPipelinePreparationEvidence,
  );
  if (!wrapped) return false;
  const inputFile = args?.inputFileObj?._id || "";
  const inputContainer = args?.inputFileObj?.container || path.extname(String(inputFile)).slice(1);
  const streams = Array.isArray(args?.inputFileObj?.ffProbeData?.streams) ? args.inputFileObj.ffProbeData.streams : [];
  return canPromoteMkvToMp4(inputContainer, streams);
}

function resolvePairedApplyDirectMuxPlan({
  args,
  directMuxStrategy,
  fallbackPlan,
  originalPlan,
  audioPlans,
  outputPathConfig = null,
}) {
  const promoteMkvToMp4 = isMkvToMp4PromotionActive(args, outputPathConfig);
  const directMuxEnabled = directMuxStrategy.requested
    && !promoteMkvToMp4
    && audioPlans.length === 2
    && audioPlans.every((plan) => plan.idx === fallbackPlan.idx || plan.idx === originalPlan.idx);
  if (directMuxStrategy.requested && !directMuxEnabled) {
    args.jobLog(promoteMkvToMp4
      ? "GPU normalize paired direct mux requested but skipped: MKV to MP4 promotion requires standard final mux."
      : "GPU normalize paired direct mux requested but skipped: diagnostic currently requires exactly the paired original+stereo audio plans.");
  }
  const directMuxInputPlans = directMuxEnabled
    ? directMuxStrategy.originalOnly
      ? [originalPlan]
      : directMuxStrategy.fallbackFirst
        ? [fallbackPlan, originalPlan]
        : audioPlans
    : [];
  const encodedInputPlanIds = directMuxEnabled && directMuxStrategy.encodedFifoOriginal ? [originalPlan.idx] : [];
  const directMuxPlanEnabled = (plan) => directMuxEnabled && directMuxInputPlans.some((inputPlan) => inputPlan.idx === plan.idx);
  const fallbackDirectMux = directMuxPlanEnabled(fallbackPlan);
  const originalDirectMux = directMuxPlanEnabled(originalPlan);
  const directMuxFdWrites = directMuxEnabled && directMuxStrategy.orchestratorFifoFd ? {
    ...(fallbackDirectMux ? { fallback: { path: fallbackPlan.fifoOutput, token: "__loudnorm_fifo_fd_fallback__" } } : {}),
    ...(originalDirectMux ? { original: { path: originalPlan.fifoOutput, token: "__loudnorm_fifo_fd_original__" } } : {}),
  } : {};
  const directMuxPipeFds = directMuxEnabled && directMuxStrategy.osPipe ? {
    ...(fallbackDirectMux ? { fallback: { readToken: "__loudnorm_pipe_fd_fallback_read__", writeToken: "__loudnorm_pipe_fd_fallback_write__" } } : {}),
    ...(originalDirectMux ? { original: { readToken: "__loudnorm_pipe_fd_original_read__", writeToken: "__loudnorm_pipe_fd_original_write__" } } : {}),
  } : {};
  const directMuxRawInputPathFor = (plan) => {
    if (!directMuxStrategy.osPipe) return plan.fifoOutput;
    if (plan.idx === fallbackPlan.idx && directMuxPipeFds.fallback) return `pipe:${directMuxPipeFds.fallback.readToken}`;
    if (plan.idx === originalPlan.idx && directMuxPipeFds.original) return `pipe:${directMuxPipeFds.original.readToken}`;
    return plan.fifoOutput;
  };

  return {
    directMuxEnabled,
    directMuxFdWrites,
    directMuxInputPlans,
    directMuxPipeFds,
    directMuxPlanEnabled,
    directMuxRawInputPathFor,
    encodedInputPlanIds,
  };
}

function buildPairedApplyDirectMuxContext({
  args,
  pairedApplyStrategy,
  fallbackPlan,
  originalPlan,
  fallbackValues,
  originalValues,
  audioPlans,
  skippedAudioPlans,
  audioStreams,
  container,
  tmpOutputFilePath,
  pythonPath,
  audioBitrate,
  rawInputAudioArgs,
  encodeSampleRateArgsFor,
  encodeThreadArgs,
  buildStreamingEncodeCommand,
}) {
  const directMuxStrategy = pairedApplyStrategy.directMux;
  const directMuxPlan = resolvePairedApplyDirectMuxPlan({
    args,
    directMuxStrategy,
    fallbackPlan,
    originalPlan,
    audioPlans,
  });
  const {
    directMuxEnabled,
    directMuxFdWrites,
    directMuxInputPlans,
    directMuxPipeFds,
    directMuxPlanEnabled,
    directMuxRawInputPathFor,
    encodedInputPlanIds,
  } = directMuxPlan;
  const directMuxRelayCommandFor = (plan) => buildDirectMuxRelayCommand({
    plan,
    pythonPath,
    spliceRelay: directMuxStrategy.spliceRelay,
    outputPipeMiB: pairedApplyStrategy.pipes.outputMiB,
  });
  const valuesByPlan = new Map([
    [fallbackPlan.idx, fallbackValues],
    [originalPlan.idx, originalValues],
  ]);
  const directMuxCommand = directMuxStrategy.originalOnly ? buildDirectRawAudioEncodeCommand({
    enabled: directMuxEnabled,
    ffmpegPath: args.ffmpegPath,
    noProgress: directMuxStrategy.noProgress,
    quietLog: directMuxStrategy.quietLog,
    plan: originalPlan,
    values: originalValues,
    rawInputAudioArgs,
    rawInputPath: directMuxRawInputPathFor(originalPlan),
    encodeSampleRateArgsFor,
    encodeThreadArgs,
    audioBitrate,
  }) : buildDirectMuxCommand({
    enabled: directMuxEnabled,
    ffmpegPath: args.ffmpegPath,
    inputFile: args.inputFileObj._id,
    inputStreams: args.inputFileObj.ffProbeData.streams,
    noProgress: directMuxStrategy.noProgress,
    quietLog: directMuxStrategy.quietLog,
    directMuxInputPlans,
    audioPlans,
    skippedAudioPlans,
    valuesByPlan,
    threadQueueSize: directMuxStrategy.threadQueueSize,
    container,
    audioStreams,
    audioBitrate,
    tmpOutputFilePath,
    rawInputAudioArgs,
    rawInputPathFor: directMuxRawInputPathFor,
    encodedInputPlanIds,
    encodeSampleRateArgsFor,
    encodeThreadArgs,
  });

  const directMuxEncodeCommandFor = (plan, values, role) => {
    if (!directMuxPlanEnabled(plan)) return buildStreamingEncodeCommand(plan, values);
    if (directMuxStrategy.encodedFifoOriginal && plan.idx === originalPlan.idx) {
      return buildDirectRawAudioEncodeCommand({
        enabled: directMuxEnabled,
        ffmpegPath: args.ffmpegPath,
        noProgress: directMuxStrategy.noProgress,
        quietLog: directMuxStrategy.quietLog,
        plan,
        values,
        rawInputAudioArgs,
        rawInputPath: "pipe:0",
        outputFormat: "adts",
        outputPath: directMuxRawInputPathFor(plan),
        encodeSampleRateArgsFor,
        encodeThreadArgs,
        audioBitrate,
      });
    }
    if (directMuxStrategy.osPipe) return buildOrchestratorPipeFdCommand(role);
    if (directMuxStrategy.orchestratorFifoFd) return buildOrchestratorFifoFdCommand(role);
    if (directMuxStrategy.directFifoWrite) return ["__loudnorm_open_fifo_write__", plan.fifoOutput];
    return directMuxRelayCommandFor(plan);
  };
  const fallbackEncodeCommandFinal = directMuxEncodeCommandFor(fallbackPlan, fallbackValues, "fallback");
  const originalEncodeCommandFinal = directMuxEncodeCommandFor(originalPlan, originalValues, "original");

  return {
    directMuxCommand,
    directMuxCompletesOutput: directMuxEnabled && !directMuxStrategy.originalOnly,
    directMuxEnabled,
    directMuxFdWrites,
    directMuxInputPlans,
    directMuxPipeFds,
    fallbackEncodeCommand: fallbackEncodeCommandFinal,
    originalEncodeCommand: originalEncodeCommandFinal,
  };
}

function runtimeOrderFor({ runtimeOriginalFirst, runtimeStereoDelayMs }) {
  return runtimeOriginalFirst
    ? [
      { runtime: "original" },
      ...(runtimeStereoDelayMs > 0 ? [{ sleepMs: runtimeStereoDelayMs }] : []),
      { runtime: "fallback" },
    ]
    : [{ runtime: "fallback" }, { runtime: "original" }];
}

function buildPairedApplyOrchestratorPlan({
  singleRuntime,
  shellProfile,
  fallbackPlan,
  originalPlan,
  pairFifos,
  pipeSizerCommands,
  directMuxEnabled,
  directMuxCommand,
  directMuxFdWrites = {},
  directMuxPipeFds = {},
  runtimeNoTee,
  runtimeOriginalFirst,
  runtimeStereoDelayMs,
  singleRuntimeGpuPlan,
  dualDecode,
  decodeRelayEnabled,
  fallbackDecodeRelayCommand,
  originalDecodeRelayCommand,
  fallbackRuntimeCommand,
  originalRuntimeCommand,
}) {
  const profileFields = `stream=${fallbackPlan.idx} partner_stream=${originalPlan.idx} source_stream=${fallbackPlan.sourceIdx} channels=${fallbackPlan.channels}+${originalPlan.channels}`;
  const runtimeOrder = runtimeOrderFor({ runtimeOriginalFirst, runtimeStereoDelayMs });
  return {
    schema: PAIRED_APPLY_PLAN_SCHEMA,
    topology: singleRuntime ? "single_runtime" : "dual_runtime",
    decodeRelay: {
      enabled: decodeRelayEnabled,
      fallback: { command: fallbackDecodeRelayCommand, errPath: fallbackPlan.sourceErr },
      original: { command: originalDecodeRelayCommand, errPath: originalPlan.sourceErr },
    },
    directMux: {
      command: directMuxCommand,
      enabled: directMuxEnabled,
      errPath: fallbackPlan.sourceErr,
      fdWrites: directMuxFdWrites,
      pipeFds: directMuxPipeFds,
    },
    dualDecodeCommand: dualDecode,
    fifoPaths: pairFifos,
    pipeSizerCommands,
    profileFields,
    runtimeOrder,
    runtimes: singleRuntime ? {
      single: {
        command: singleRuntimeGpuPlan,
        emitStdout: true,
        teePaths: [fallbackPlan.sourceErr, originalPlan.sourceErr],
      },
    } : {
      fallback: {
        command: fallbackRuntimeCommand,
        emitStdout: !runtimeNoTee,
        teePaths: [fallbackPlan.sourceErr],
      },
      original: {
        command: originalRuntimeCommand,
        emitStdout: !runtimeNoTee,
        teePaths: [originalPlan.sourceErr],
      },
    },
    shellProfile,
    singleRuntime,
  };
}

function buildPairedApplyShellScript({
  singleRuntime,
  shellProfile,
  fallbackPlan,
  originalPlan,
  pairFifos,
  pipeSizerCommands,
  directMuxEnabled,
  directMuxCommand,
  directMuxFdWrites = {},
  directMuxPipeFds = {},
  pythonPath,
  orchestratorPath = DEFAULT_ORCHESTRATOR,
  runtimeNoTee,
  runtimeOriginalFirst,
  runtimeStereoDelayMs,
  singleRuntimeGpuPlan,
  dualDecode,
  decodeRelayEnabled,
  fallbackDecodeRelayCommand,
  originalDecodeRelayCommand,
  fallbackRuntimeCommand,
  originalRuntimeCommand,
}) {
  const plan = buildPairedApplyOrchestratorPlan({
    singleRuntime,
    shellProfile,
    fallbackPlan,
    originalPlan,
    pairFifos,
    pipeSizerCommands,
    directMuxEnabled,
    directMuxCommand,
    directMuxFdWrites,
    directMuxPipeFds,
    runtimeNoTee,
    runtimeOriginalFirst,
    runtimeStereoDelayMs,
    singleRuntimeGpuPlan,
    dualDecode,
    decodeRelayEnabled,
    fallbackDecodeRelayCommand,
    originalDecodeRelayCommand,
    fallbackRuntimeCommand,
    originalRuntimeCommand,
  });
  const planJson = JSON.stringify(plan);
  return [
    "set -o pipefail",
    "plan_file=$(mktemp \"${TMPDIR:-/tmp}/gpu-normalize-paired-apply.XXXXXX.json\")",
    "cleanup_plan(){ rm -f \"$plan_file\"; }",
    "trap cleanup_plan EXIT",
    "cat > \"$plan_file\" <<'__LOUDNORM_PAIRED_APPLY_PLAN__'",
    planJson,
    "__LOUDNORM_PAIRED_APPLY_PLAN__",
    `${q(pythonPath)} ${q(orchestratorPath)} "$plan_file"`,
    "code=$?",
    "trap - EXIT",
    "cleanup_plan",
    "exit $code",
  ].join("\n");
}

function pairedDecodeCommand(plan, decode) {
  return decode.directFifoDecode ? ["__loudnorm_open_fifo__", plan.fifoInput] : ["cat", plan.fifoInput];
}

function pairedStatsCacheInput(plan, prep) {
  return prep.splitStatsCacheInput || plan.statsCache;
}

function buildPairedApplyRuntimePlans({
  pairedApplyStrategy,
  fallbackPlan,
  originalPlan,
  fallbackValues,
  originalValues,
  fallbackPrep,
  originalPrep,
  fallbackEncodeCommand,
  originalEncodeCommand,
  processingSampleRateFor,
  buildStreamingGpuPlan,
  buildPairedStreamingGpuPlan,
  wrapRuntimeProfile,
}) {
  const { decode, nice, runtime } = pairedApplyStrategy;
  const fallbackRate = processingSampleRateFor(fallbackPlan, fallbackValues);
  const originalRate = processingSampleRateFor(originalPlan, originalValues);
  const fallbackDecodeCommand = pairedDecodeCommand(fallbackPlan, decode);
  const originalDecodeCommand = pairedDecodeCommand(originalPlan, decode);
  const fallbackStatsCacheInput = pairedStatsCacheInput(fallbackPlan, fallbackPrep);
  const originalStatsCacheInput = pairedStatsCacheInput(originalPlan, originalPrep);
  const fallbackGpuPlan = wrapRuntimeProfile(
    buildStreamingGpuPlan(fallbackPlan, fallbackValues, fallbackDecodeCommand, fallbackEncodeCommand, fallbackStatsCacheInput),
    fallbackPlan,
    "paired-apply",
  );
  const originalGpuPlan = wrapRuntimeProfile(
    buildStreamingGpuPlan(originalPlan, originalValues, originalDecodeCommand, originalEncodeCommand, originalStatsCacheInput),
    originalPlan,
    "paired-apply",
  );
  const singleRuntimeGpuPlan = runtime.single
    ? wrapRuntimeProfile(buildPairedStreamingGpuPlan(
      fallbackPlan,
      fallbackValues,
      fallbackDecodeCommand,
      fallbackEncodeCommand,
      fallbackStatsCacheInput,
      originalPlan,
      originalValues,
      originalDecodeCommand,
      originalEncodeCommand,
      originalStatsCacheInput,
    ), fallbackPlan, "paired-apply-single-runtime")
    : "";
  return {
    fallbackGpuPlanCommand: niceCommand(fallbackGpuPlan, nice.fallback),
    fallbackRate,
    originalGpuPlanCommand: niceCommand(originalGpuPlan, nice.original),
    originalRate,
    singleRuntimeGpuPlan,
  };
}

function buildPairedApplyRuntimeShellContext({
  args,
  pairedApplyStrategy,
  fallbackPlan,
  originalPlan,
  audioPlans,
  directMuxEnabled,
  directMuxCommand,
  directMuxFdWrites,
  directMuxPipeFds,
  fallbackRate,
  originalRate,
  fallbackGpuPlanCommand,
  originalGpuPlanCommand,
  singleRuntimeGpuPlan,
  canSkipOriginalAformat,
  pythonPath,
}) {
  const { decode, pipes, runtime } = pairedApplyStrategy;

  const fallbackDecodeInput = decode.relayEnabled ? `${fallbackPlan.fifoInput}.relay` : fallbackPlan.fifoInput;
  const originalDecodeInput = decode.relayEnabled ? `${originalPlan.fifoInput}.relay` : originalPlan.fifoInput;
  const originalRawFilter = canSkipOriginalAformat(originalPlan) ? "anull" : `aformat=channel_layouts=${originalPlan.channelLayout}`;
  const dualDecode = buildDualDecodeCommand({
    ffmpegPath: args.ffmpegPath,
    sourceInput: fallbackPlan.sourceInput,
    sourceAudioIdx: fallbackPlan.sourceAudioIdx,
    originalRawFilter,
    originalFirstDecode: decode.originalFirst,
    originalPlan,
    fallbackPlan,
    originalRate,
    fallbackRate,
    originalDecodeInput,
    fallbackDecodeInput,
    decodeFilterThreads: decode.filterThreads,
  });
  const pairFifos = directMuxEnabled
    ? [fallbackPlan.fifoInput, originalPlan.fifoInput, ...audioPlans.map((plan) => plan.fifoOutput)]
    : [fallbackPlan.fifoInput, originalPlan.fifoInput];
  if (decode.relayEnabled) pairFifos.push(fallbackDecodeInput, originalDecodeInput);
  const { fallbackDecodeRelayCommand, originalDecodeRelayCommand } = buildDecodeRelayCommands({
    enabled: decode.relayEnabled,
    pythonPath,
    relayMiB: decode.relayMiB,
    fallbackDecodeInput,
    originalDecodeInput,
    fallbackPlan,
    originalPlan,
  });
  const pipeSizerCommands = buildPipeSizerCommands({
    pythonPath,
    pipeMiB: pipes.inputMiB,
    fallbackPlan,
    originalPlan,
  });
  return buildPairedApplyShellScript({
    singleRuntime: runtime.single,
    shellProfile: runtime.shellProfile,
    fallbackPlan,
    originalPlan,
    pairFifos,
    pipeSizerCommands,
    directMuxEnabled,
    directMuxCommand,
    directMuxFdWrites,
    directMuxPipeFds,
    pythonPath,
    runtimeNoTee: runtime.noTee,
    runtimeOriginalFirst: runtime.originalFirst,
    runtimeStereoDelayMs: runtime.stereoDelayMs,
    singleRuntimeGpuPlan,
    dualDecode,
    decodeRelayEnabled: decode.relayEnabled,
    fallbackDecodeRelayCommand,
    originalDecodeRelayCommand,
    fallbackRuntimeCommand: fallbackGpuPlanCommand,
    originalRuntimeCommand: originalGpuPlanCommand,
  });
}

module.exports = {
  PAIRED_APPLY_PLAN_SCHEMA,
  buildDecodeRelayCommands,
  buildDirectMuxRelayCommand,
  buildDualDecodeCommand,
  buildOrchestratorFifoFdCommand,
  buildOrchestratorPipeFdCommand,
  buildPairedApplyDirectMuxContext,
  buildPairedApplyOrchestratorPlan,
  buildPairedApplyRuntimePlans,
  buildPairedApplyRuntimeShellContext,
  buildPairedApplyShellScript,
  buildPipeSizerCommands,
  resolvePairedApplyDirectMuxPlan,
};
