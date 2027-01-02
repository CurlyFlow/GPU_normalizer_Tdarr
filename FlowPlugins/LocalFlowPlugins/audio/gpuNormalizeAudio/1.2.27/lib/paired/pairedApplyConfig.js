"use strict";

const {
  envFlag,
  intNum,
} = require("../common");

const PAIRED_APPLY_EXECUTION = {
  DISABLED: "disabled",
  FIRST_READY: "firstReady",
  PERSISTENT_FIRST_READY: "persistentFirstReady",
  RUNTIME: "runtime",
};

const PAIRED_APPLY_RUNTIME = {
  DUAL_RUNTIME: "dualRuntime",
  SINGLE_RUNTIME: "singleRuntime",
};

const PAIRED_APPLY_DIRECT_MUX = {
  NONE: "none",
  ORIGINAL_ONLY: "directMuxOriginalOnly",
  FULL: "directMuxFull",
};

function createPairedApplyConfig({ args }) {
  const enabled = envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY", false) && args.platform !== "win32";
  const singleRuntime = enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_SINGLE_RUNTIME");
  const originalOnly = enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_ORIGINAL_ONLY");
  const encodedFifoOriginal = enabled && String(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_ENCODED_FIFO_MUX || "").toLowerCase() === "original";
  const directMux = enabled && (envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX", false) || originalOnly || encodedFifoOriginal);
  const relayEnabled = enabled && !singleRuntime && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DECODE_RELAY");

  return {
    decode: {
      directFifo: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_FIFO_DECODE", true),
      filterThreads: enabled ? Math.max(0, Math.min(16, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DECODE_FILTER_THREADS, 0))) : 0,
      originalFirst: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_ORIGINAL_FIRST_DECODE", true),
      relayEnabled,
      relayMiB: relayEnabled ? Math.max(1, Math.min(2048, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DECODE_RELAY_MIB, 256))) : 0,
    },
    directMux: {
      directFifoWrite: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_FIFO_WRITE", true),
      encodedFifoOriginal,
      fallbackFirst: directMux && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_FALLBACK_FIRST", false),
      noProgress: directMux && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_NO_PROGRESS", true),
      originalOnly,
      orchestratorFifoFd: directMux && !singleRuntime && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_ORCHESTRATOR_FIFO_FD"),
      osPipe: directMux && !singleRuntime && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_OS_PIPE"),
      quietLog: directMux && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_QUIET_LOG"),
      requested: directMux,
      spliceRelay: directMux && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_SPLICE_RELAY"),
      threadQueueSize: directMux ? Math.max(0, Math.min(1048576, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_DIRECT_MUX_THREAD_QUEUE_SIZE, 0))) : 0,
    },
    enabled,
    nice: {
      fallback: enabled ? Math.max(0, Math.min(19, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_STEREO_NICE, 0))) : 0,
      original: enabled ? Math.max(0, Math.min(19, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_ORIGINAL_NICE, 0))) : 0,
    },
    pipes: {
      inputMiB: enabled ? Math.max(0, Math.min(1024, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_PIPE_MIB, 0))) : 0,
      outputMiB: directMux ? Math.max(0, Math.min(1024, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_OUTPUT_PIPE_MIB, 0))) : 0,
    },
    runtime: {
      firstReady: enabled && !singleRuntime && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_FIRST_READY", true),
      noTee: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_NO_TEE", true),
      originalFirst: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_ORIGINAL_FIRST_RUNTIME"),
      persistent: enabled && !singleRuntime && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_PERSISTENT_RUNTIME"),
      shellProfile: enabled && envFlag("LOUDNORM_GPU_PAIR_FALLBACK_APPLY_SHELL_PROFILE"),
      single: singleRuntime,
      stereoDelayMs: enabled ? Math.max(0, Math.min(10000, intNum(process.env.LOUDNORM_GPU_PAIR_FALLBACK_APPLY_STEREO_DELAY_MS, 0))) : 0,
    },
  };
}

function validatePairedApplyTopology(config, topology) {
  if (!topology.enabled && topology.executionKind !== PAIRED_APPLY_EXECUTION.DISABLED) {
    throw new Error("paired apply topology enabled mismatch");
  }
  if (topology.runtimeKind === PAIRED_APPLY_RUNTIME.SINGLE_RUNTIME && (config.runtime.firstReady || config.runtime.persistent)) {
    throw new Error("paired apply single runtime cannot also use first-ready runtime scheduling");
  }
  if (config.directMux.originalOnly && !config.directMux.requested) {
    throw new Error("paired apply direct mux original-only requires direct mux");
  }
  if ((config.directMux.orchestratorFifoFd || config.directMux.osPipe) && (!config.directMux.requested || config.runtime.single)) {
    throw new Error("paired apply direct mux fd modes require dual-runtime direct mux");
  }
}

function createPairedApplyTopology(config) {
  const enabled = config.enabled;
  const executionKind = !enabled
    ? PAIRED_APPLY_EXECUTION.DISABLED
    : config.runtime.persistent
      ? PAIRED_APPLY_EXECUTION.PERSISTENT_FIRST_READY
      : config.runtime.firstReady
        ? PAIRED_APPLY_EXECUTION.FIRST_READY
        : PAIRED_APPLY_EXECUTION.RUNTIME;
  const runtimeKind = config.runtime.single
    ? PAIRED_APPLY_RUNTIME.SINGLE_RUNTIME
    : PAIRED_APPLY_RUNTIME.DUAL_RUNTIME;
  const directMuxKind = !config.directMux.requested
    ? PAIRED_APPLY_DIRECT_MUX.NONE
    : config.directMux.originalOnly
      ? PAIRED_APPLY_DIRECT_MUX.ORIGINAL_ONLY
      : PAIRED_APPLY_DIRECT_MUX.FULL;
  const topology = {
    directMuxKind,
    enabled,
    executionKind,
    firstReady: executionKind === PAIRED_APPLY_EXECUTION.FIRST_READY,
    persistentRuntime: executionKind === PAIRED_APPLY_EXECUTION.PERSISTENT_FIRST_READY,
    runtimeKind,
    singleRuntime: runtimeKind === PAIRED_APPLY_RUNTIME.SINGLE_RUNTIME,
    usesRuntimeStage: executionKind === PAIRED_APPLY_EXECUTION.RUNTIME,
  };
  validatePairedApplyTopology(config, topology);
  return topology;
}

function resolvePairedApplyStrategy(config) {
  const topology = createPairedApplyTopology(config);
  return {
    decode: {
      directFifoDecode: config.decode.directFifo,
      filterThreads: config.decode.filterThreads,
      originalFirst: config.decode.originalFirst,
      relayEnabled: config.decode.relayEnabled,
      relayMiB: config.decode.relayMiB,
    },
    directMux: {
      ...config.directMux,
      kind: topology.directMuxKind,
      originalOnly: topology.directMuxKind === PAIRED_APPLY_DIRECT_MUX.ORIGINAL_ONLY,
    },
    nice: config.nice,
    pipes: config.pipes,
    runtime: {
      ...config.runtime,
      firstReady: topology.firstReady,
      kind: topology.runtimeKind,
      persistentRuntime: topology.persistentRuntime,
      single: topology.singleRuntime,
    },
    topology,
  };
}

module.exports = {
  createPairedApplyConfig,
  resolvePairedApplyStrategy,
};
