"use strict";

const { initializePluginInputs } = require("./plugin/pluginBootstrap");
const { createMediaRuntime } = require("./pipelineMediaRuntime");
const { prepareMedia, rollbackCreatedSubtitles } = require("./prepare/pipelinePreparation");
const { processVideo } = require("./video/pipelineVideo");
const { publishPackage } = require("./publish/pipelinePublication");
const { notifyPublishedPackage, isOrdinaryHandoffOutcome } = require("./import/pipelineImport");
const { runResourceTask } = require("./concurrencyLock");
const { rejectInput } = require("./inputRejection");
const { checkInputSize, pruneBelowMinimumCompanion } = require("./inputSize");
const { prepareContract, finishContract, holdUnprovenFinishedCheckpoint } = require("./pipeline/pipelineContract");
const { mediaTools } = require("./media/evidence/mediaTools");
const { rejectInferiorPublication } = require("./publish/pipelineQualityRejection");
const { recordProcessingDecision } = require("./publish/pipelineDecisionAudit");
const { parseInPlaceRejectionAction, pipelineSettings } = require("./pipelineSettings");
const { bindLibraryFile, handleInPlaceRejection, replaceFileInPlaceAtomic } = require("./publish/inPlaceReplacement");
const { setTimeout: delay } = require("node:timers/promises");

function pipelineContext(args, context, dependencies) {
  (dependencies.initialize || initializePluginInputs)(args, context.details);
  const inheritedConcurrency = args.inputs.phase === "finish" ? args.variables?.mediaPipelineConcurrency : null;
  const inputs = {
    ...args.inputs,
    ...(inheritedConcurrency?.maxConcurrentCpuJobs !== undefined ? { maxConcurrentCpuJobs: inheritedConcurrency.maxConcurrentCpuJobs } : {}),
    ...(inheritedConcurrency?.maxConcurrentJobs !== undefined ? { maxConcurrentJobs: inheritedConcurrency.maxConcurrentJobs } : {}),
    removeRejectedFromTdarr: false,
  };
  const settings = pipelineSettings(inputs);
  const inPlaceRejectionAction = parseInPlaceRejectionAction(inputs.inPlaceRejectionAction);
  const runtime = dependencies.runtime || createMediaRuntime(context.pluginRoot, mediaTools(args));
  const working = { ...args, inputs, variables: { ...args.variables, removeFromTdarr: false } };
  // Admitted once per job at the first phase: prepared copy + audio output, then audio output
  // + finished MP4. Companion embedding and a retimed audio transport each add one full-size
  // copy, but both are decided later (Media finish video plan, normalizer plan); not reserved.
  const runPhase = dependencies.runPhase || ((resource, task, cacheCopies = 2) => runResourceTask(working, resource, task, { cacheCopies }));
  return { working, settings, inPlaceRejectionAction, runtime, runPhase, publish: dependencies.publish || publishPackage };
}

async function finishRejection({ working, runPhase, publish }) {
  await runPhase("cpu", () => publish(working, { prepareRejection: true }));
  const rejected = await publish(working);
  working.variables = rejected.variables;
  if (working.variables.mediaPipelineAudit?.beforeEvidence && working.variables.mediaPipelineRejectionAudit?.after) {
    await recordProcessingDecision(working, "rejected");
  }
  return { ...rejected, variables: working.variables };
}

async function admitCheckpoint({ working, publish, runPhase }, wait = delay) {
  const inspect = () => runPhase("cpu", () => publish(working, { resumeOnly: true }));
  let result = await inspect();
  if (!result.awaitOriginal) return result;
  // Never occupy a CPU slot or namespace lease needed by the original job.
  // Four hours in rounds, not clock time: both jobs stand still while Tdarr is paused.
  for (let rounds = 1440; result.awaitOriginal; rounds -= 1) {
    if (rounds === 0) throw Error("Original job did not release its replacement");
    working.jobLog("Waiting for the original job to release its verified replacement.");
    await wait(10000);
    result = await inspect();
  }
  if (result.outputNumber !== 3) throw Error("Waiting replacement lost its verified continuation");
  return result;
}

async function preparePipeline(args, context, dependencies = {}) {
  const phase = pipelineContext(args, context, dependencies);
  const { working, settings, runtime, runPhase } = phase;
  // A new prepare invocation must not borrow any prior job's continuation.
  delete working.variables.mediaPipeline;
  delete working.variables.mediaPipelineInPlace;
  delete working.variables.mediaPipelineAudio;
  delete working.variables.mediaPipelineAudioIntent;
  delete working.variables.mediaPipelineAudioHop;
  delete working.variables.mediaPipelineIntegrity;
  delete working.variables.mediaPipelineReplacement;
  delete working.variables.gpuNormalizeAudioRejection;
  delete working.variables.gpuNormalizeAudioInputRecovery;
  delete working.variables.gpuNormalizeAudioNaming;
  delete working.variables.gpuNormalizeAudioImport;
  delete working.variables.mediaPipelineAudioExpectation;
  delete working.variables.mediaPipelineAudit;
  delete working.variables.mediaPipelinePreparation;
  delete working.variables.mediaPipelinePreparationEvidence;
  delete working.variables.mediaPipelinePreparationIntent;
  delete working.variables.mediaPipelinePreparationPlan;
  delete working.variables.mediaPipelineCreatedSubtitleTargets;
  delete working.variables.mediaPipelineConcurrency;
  delete working.variables.mediaPipelineCpuValueAudit;
  delete working.variables.gpuNormalizeAudioClock;
  delete working.variables.gpuNormalizeAudioValues;
  delete working.variables.gpuNormalizeAudioTransport;
  delete working.variables.gpuNormalizeAudioHandoff;
  delete working.variables.mediaPipelineVideo;
  // Tdarr's own library setting decides the job: a library without an output folder
  // replaces files in place. Keep mediaPipeline unset so GPU Normalize Audio stays in
  // standalone/in-place mode (skip/targeted refresh), and finish atomically replaces it.
  if (working.librarySettings?.folderToFolderConversion === false) {
    const originalId = working.originalLibraryFile?._id || working.inputFileObj._id;
    working.variables.mediaPipelineInPlace = {
      schema: "media-in-place.v1",
      originalId,
      // Reserves for the whole job: in place, only the audio output is a full-size copy.
      identity: await runPhase("cpu", () => bindLibraryFile(working.inputFileObj, originalId, runtime.probe), 1),
    };
    working.jobLog("Library replaces files in place: routing to audio normalization and atomic in-place finish.");
    return { outputFileObj: working.inputFileObj, outputNumber: 1, variables: working.variables };
  }
  const prune = dependencies.pruneSmallCompanion || pruneBelowMinimumCompanion;
  const possibleReplacement = (working.originalLibraryFile?._id || working.inputFileObj._id).endsWith(".mp4");
  if (!possibleReplacement) {
    const pruned = await prune(working);
    if (pruned) return pruned;
  }
  const checkpoint = await admitCheckpoint(phase, dependencies.waitForOriginal);
  const inheritedConcurrency = {
    maxConcurrentCpuJobs: working.inputs.maxConcurrentCpuJobs,
    maxConcurrentJobs: working.inputs.maxConcurrentJobs,
  };
  if (checkpoint.outputNumber === 2 && checkpoint.variables?.removeFromTdarr === true) {
    return checkpoint;
  }
  if (checkpoint.outputNumber === 3) {
    if (!checkpoint.variables?.mediaPipelineReplacement) holdUnprovenFinishedCheckpoint();
    working.variables = { ...checkpoint.variables, mediaPipelineConcurrency: inheritedConcurrency };
    // The owned terminal consumer verified the retained generation. Its logical
    // source name may already have moved through the publication journal.
    working.inputFileObj = checkpoint.outputFileObj;
    prepareContract(working, "finished");
    return { outputFileObj: working.inputFileObj, outputNumber: 3, variables: working.variables };
  }
  if (checkpoint.outputNumber !== 1) throw new Error("Unsupported checkpoint admission outcome");
  if (possibleReplacement) {
    const pruned = await prune(working);
    if (pruned) return pruned;
  }
  // Owned restart restores the original before its path or size is inspected.
  // A sealed publication is a handoff, not a new normalization input.
  const inputRejection = await (dependencies.checkSize || checkInputSize)(working);
  if (inputRejection) {
    working.variables = inputRejection.variables;
    return await finishRejection(phase);
  }
  await runPhase("cpu", () => (dependencies.audit || recordProcessingDecision)(working, "admission", {
    container: "mp4", video: { codec: "HEVC", preset: settings.videoPreset, quality: settings.videoQuality },
    streamPolicy: settings, audio: "explicit following audio node; its effective input plan is captured before execution",
  }));
  let prepared;
  try {
    prepared = await runPhase("cpu", () => prepareMedia(working, settings, runtime));
  } catch (error) {
    rollbackCreatedSubtitles(working.variables.mediaPipelineCreatedSubtitleTargets);
    delete working.variables.mediaPipelineCreatedSubtitleTargets;
    if (error.code !== "UNRECOVERABLE_MEDIA_INPUT") throw error;
    working.variables = rejectInput(working, "unreadableMedia").variables;
    working.variables.gpuNormalizeAudioRejection.evidence = error.evidence;
    return await finishRejection(phase);
  }
  working.inputFileObj = prepared;
  try {
    await runPhase("cpu", () => runtime.verifyPreparation(working, settings));
  } catch (error) {
    rollbackCreatedSubtitles(working.variables.mediaPipelineCreatedSubtitleTargets);
    delete working.variables.mediaPipelineCreatedSubtitleTargets;
    throw error;
  }
  delete working.variables.mediaPipelineCreatedSubtitleTargets;
  working.variables = {
    ...working.variables,
    mediaPipelineConcurrency: inheritedConcurrency,
    mediaPipelineCpuValueAudit: settings.verifyAudioWithCpuOracle,
  };
  prepareContract(working, "prepared");
  return { outputFileObj: working.inputFileObj, outputNumber: 1, variables: working.variables };
}

async function finishPipeline(args, context, dependencies = {}) {
  const phase = pipelineContext(args, context, dependencies);
  const { working, settings, runtime, runPhase, publish } = phase;
  if (working.variables.mediaPipelineInPlace) {
    const { originalId, identity } = working.variables.mediaPipelineInPlace;
    if (typeof originalId !== "string" || !originalId) {
      throw new Error("In-place finish requires original file identity");
    }
    if (working.variables.gpuNormalizeAudioRejection) {
      return await runPhase("cpu", () => (dependencies.rejectInPlace || handleInPlaceRejection)({
        args: working,
        originalPath: originalId,
        identity,
        rejection: working.variables.gpuNormalizeAudioRejection,
        action: phase.inPlaceRejectionAction,
      }));
    }
    return await runPhase("cpu", () => (dependencies.replaceInPlace || replaceFileInPlaceAtomic)({
      args: working,
      sourcePath: working.inputFileObj._id,
      originalPath: originalId,
      identity,
    }));
  }
  if (finishContract(working)) return await finishRejection(phase);
  if (working.variables.mediaPipeline.state === "prepared") {
    working.inputFileObj = await runPhase("cpu", () => runtime.probe(working.inputFileObj._id, working.inputFileObj));
    // Proves prepared -> audio and releases the prepared copy before the video step.
    await runPhase("cpu", () => runtime.verifyAudioHop(working, settings));
    working.inputFileObj = await processVideo(working, settings, runtime, runPhase);
    await runPhase("cpu", () => runtime.verifyFinish(working, settings));
    await runPhase("cpu", () => (dependencies.audit || recordProcessingDecision)(working, "beforeReplace"));
    working.inputFileObj = await runPhase("cpu", () => runtime.replace(working));
  }
  const published = await runPhase("cpu", () => publish(working));
  if (published.outputNumber !== 1) throw new Error("Publication did not return a committed package");
  working.inputFileObj = published.outputFileObj;
  working.variables = published.variables;
  if (published.variables.gpuNormalizeAudioNaming?.deferredPublication === true) {
    const rescan = published.variables.gpuNormalizeAudioNaming.deferredReason === "rescan";
    working.jobLog(rescan ? "Verified replacement in staging; leaving publication to its active rescan."
      : "Episode verified and replaced in staging; deferring multi-episode package publication until remaining siblings finish.");
    return { ...published, variables: { ...working.variables,
      gpuNormalizeAudioImport: { state: rescan ? "deferred-rescan" : "deferred-sibling", imported: false } } };
  }
  await runPhase("cpu", () => (dependencies.audit || recordProcessingDecision)(working, "published"));
  if (!String(working.inputs.arr_host || "").trim()) {
    working.jobLog("Package published; no application endpoint configured.");
    return { ...published, variables: { ...published.variables, gpuNormalizeAudioImport: { state: "published", imported: false } } };
  }
  const imported = await (dependencies.notify || notifyPublishedPackage)(working);
  working.variables = imported.variables;
  if (imported.variables.gpuNormalizeAudioImport?.imported !== true) {
    const rejected = await (dependencies.rejectQuality || rejectInferiorPublication)(working);
    if (rejected) return rejected;
    const importState = imported.variables.gpuNormalizeAudioImport;
    if (String(working.inputs.recovery_receipt_directory || "").trim() && !isOrdinaryHandoffOutcome(importState)) {
      const rawReason = importState?.status || importState?.pendingReason;
      const reason = typeof rawReason === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(rawReason)
        ? rawReason : "unverified";
      throw new Error(`Published package not imported by Arr (reason=${reason})`);
    }
  }
  return { outputFileObj: imported.outputFileObj, outputNumber: 1,
    variables: imported.variables };
}

module.exports = { pipelineSettings, preparePipeline, finishPipeline };
