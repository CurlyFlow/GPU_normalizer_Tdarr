"use strict";

const path = require("node:path");
const { runTerminalWorker } = require("./pipelineTerminalWorker");
const { mediaTools } = require("../media/evidence/mediaTools");
const { logArrQueueBlocklist, logArrQueueObservation } = require("./pipelinePublication");

async function rejectInferiorPublication(args) {
  const marker = args.variables.mediaPipeline;
  const requireAck = Boolean(args.inputs?.requireDownloaderRejectionAck);
  const result = await runTerminalWorker(args, {
    application: String(args.inputs.arr), file: args.inputFileObj._id,
    stagingRoot: path.dirname(path.dirname(marker.originalId)),
    completedRoot: String(args.inputs.outputDirectory), stateRoot: String(args.inputs.namingStateDirectory),
    activeJob: { source: marker.originalId, libraryId: marker.libraryId }, ffprobe: mediaTools(args).ffprobe,
    requireDownloaderAck: requireAck,
    ...(args.variables.gpuNormalizeAudioNaming?.publicationPlan
      ? { publicationPlan: args.variables.gpuNormalizeAudioNaming.publicationPlan } : {}),
    completedRejection: { application: String(args.inputs.arr), host: String(args.inputs.arr_host),
      "apiKey": String(args.inputs.arr_api_key) },
  }, "qualityRejection");
  if (result.qualityRejected !== true) return null;
  if (!["Failed", "LocalCleanup"].includes(result.nativeStatus) || result.removedPackage !== true || !result.auditAfter) {
    throw Error("Inferior publication cleanup was not acknowledged");
  }
  logArrQueueObservation(args.jobLog, result.arrQueueObservation);
  logArrQueueBlocklist(args.jobLog, result.arrQueueBlocklist);
  args.jobLog(result.nativeStatus === "Failed"
    ? "Inferior completed download rejected and cleaned after native acknowledgement; existing library preserved."
    : "Inferior completed download rejected and cleaned locally; existing library preserved.");
  return { outputFileObj: args.inputFileObj, outputNumber: 2, variables: { ...args.variables,
    removeFromTdarr: true, mediaPipelineRejection: result } };
}

module.exports = { rejectInferiorPublication };
