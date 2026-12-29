"use strict";

const path = require("node:path");
const { runTerminalWorker } = require("./pipelineTerminalWorker");
const { mediaTools } = require("../media/evidence/mediaTools");

function processingContext(args) {
  const previous = args.variables.mediaPipelineAudit;
  if (args.variables.mediaPipeline?.state === "finished") {
    if (!previous?.processingAudit) throw Error("Finished continuation lacks its original processing context");
    return previous.processingAudit;
  }
  return {
    beforeEvidence: previous?.beforeEvidence,
    audioExpectation: args.variables.mediaPipelineAudioExpectation || null,
    audioOutcome: args.variables.mediaPipelineAudio || null,
  };
}

async function recordProcessingDecision(args, stage, expected) {
  const previous = args.variables.mediaPipelineAudit;
  const marker = args.variables.mediaPipeline;
  const decisionAudit = stage === "admission" ? { stage, expected }
    : { stage, ...processingContext(args),
      ...(stage === "published" && args.variables.gpuNormalizeAudioNaming?.publicationPlan
        ? { publicationPlan: args.variables.gpuNormalizeAudioNaming.publicationPlan } : {}),
      ...(stage === "rejected" ? { rejectionAfter: args.variables.mediaPipelineRejectionAudit?.after } : {}) };
  const { arr, arr_host, arr_api_key } = args.inputs;
  const canInspect = args.inputs.phase === "finish" && ["radarr", "sonarr"].includes(arr)
    && typeof arr_host === "string" && arr_host.trim() && typeof arr_api_key === "string"
    && /^[a-f0-9]{32}$/i.test(arr_api_key);
  const result = await runTerminalWorker(args, {
    fileObjects: { inputFileObj: args.inputFileObj, originalLibraryFile: args.originalLibraryFile },
    stagingRoot: path.dirname(path.dirname(marker?.originalId || args.originalLibraryFile._id)),
    completedRoot: String(args.inputs.outputDirectory), stateRoot: String(args.inputs.namingStateDirectory), decisionAudit,
    ...(canInspect && stage === "published" && decisionAudit.publicationPlan ? { enrollCleanup: arr } : {}),
    ...(canInspect && stage === "beforeReplace" ? { cleanup: { arr, arr_host, arr_api_key }, ffprobe: mediaTools(args).ffprobe } : {}),
  }, "processingAudit");
  if (result.audited !== true || !result.beforeEvidence) throw Error("Processing evidence was not retained");
  if (result.retired !== undefined) {
    args.jobLog(`Verified original cleanup: ${result.retired} removed.`);
    delete result.retired;
  }
  args.variables = { ...args.variables, mediaPipelineAudit: { ...previous, ...result } };
}

module.exports = { recordProcessingDecision, processingContext };
