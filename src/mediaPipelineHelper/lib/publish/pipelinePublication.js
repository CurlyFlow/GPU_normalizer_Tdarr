"use strict";

const { runTerminalWorker } = require("./pipelineTerminalWorker");
const { mediaTools } = require("../media/evidence/mediaTools");
const { processingContext } = require("./pipelineDecisionAudit");

function configuredArrConnection(inputs) {
  const application = String(inputs?.arr || "").trim();
  const host = String(inputs?.arr_host || "").trim();
  const key = String(inputs?.arr_api_key || "").trim();
  if (!["radarr", "sonarr"].includes(application) || !host || !key) return null;
  return { application, host, "apiKey": key };
}

function logArrQueueObservation(jobLog, observation) {
  if (observation?.status === "held") {
    jobLog(`Rejected download still in Arr queue; left unchanged (${observation.matchedIds.length} rows).`);
  } else if (observation && !["absent", "unconfigured"].includes(observation.status)) {
    jobLog("Arr queue state after rejection could not be verified.");
  }
}

function logArrQueueBlocklist(jobLog, blocklist) {
  if (blocklist?.status === "blocklisted") {
    jobLog(`Rejected download blocklisted in Arr queue (${blocklist.matchedIds.length} rows); Arr regrab allowed.`);
  } else if (blocklist?.status === "ambiguous-held") {
    jobLog(`Rejected download matched ambiguous Arr queue rows (${blocklist.matchedIds.length}); left unchanged.`);
  } else if (blocklist?.status === "unavailable") {
    jobLog("Arr queue blocklist after rejection could not be completed.");
  }
}

function publicationRequest(args, rejection, resumeOnly, prepareRejection) {
  const beforeEvidence = args.variables?.mediaPipelineAudit?.beforeEvidence;
  const boundRejection = rejection && beforeEvidence ? { ...rejection,
    evidence: { ...rejection.evidence, processingBefore: beforeEvidence } } : rejection;
  if (resumeOnly && rejection) throw Error("Checkpoint admission cannot process an audio rejection");
  if (prepareRejection && !rejection) throw Error("Rejection evidence requires an actual rejection decision");
  if (rejection && args.variables.removeFromTdarr !== false) {
    throw Error("Download rejection requires deferred Tdarr removal");
  }
  const arrConnection = rejection && !prepareRejection ? configuredArrConnection(args.inputs) : null;
  const requireAck = Boolean(args.inputs?.requireDownloaderRejectionAck);
  const preserveDir = Boolean(args.inputs?.preserveReleaseDirectoryName);
  return {
    fileObjects: { inputFileObj: args.inputFileObj, originalLibraryFile: args.originalLibraryFile },
    stagingRoot: args.librarySettings.folder, completedRoot: args.inputs.outputDirectory,
    stateRoot: args.inputs.namingStateDirectory,
    ...(rejection ? { rejection: boundRejection } : mediaTools(args)),
    ...(rejection && !prepareRejection && requireAck ? { requireDownloaderAck: true } : {}),
    ...(!rejection && !resumeOnly && preserveDir ? { preserveDirectoryName: true } : {}),
    ...(arrConnection ? { arrConnection } : {}),
    ...(!rejection && !resumeOnly ? { replacement: args.variables?.mediaPipelineReplacement,
      processingAudit: processingContext(args) } : {}),
    ...(resumeOnly ? { resumeOnly: true } : {}),
    ...(prepareRejection ? { prepareRejection: true } : {}),
  };
}

async function publishPackage(args, { resumeOnly = false, prepareRejection = false } = {}) {
  const rejection = args.variables?.gpuNormalizeAudioRejection;
  const request = publicationRequest(args, rejection, resumeOnly, prepareRejection);
  args.jobLog(prepareRejection ? "Recording full input fingerprint and rejection evidence before cleanup."
    : rejection ? (request.requireDownloaderAck
      ? "Reporting rejected download before package and Tdarr removal."
      : "Recording rejection evidence and cleaning rejected package.")
      : "Verifying finished media and package ownership before rename and Move.");
  const result = await runTerminalWorker(args, request,
    prepareRejection ? "rejectionAudit" : rejection ? "rejection" : "publication");
  if (resumeOnly && result.awaitOriginal === true && Object.keys(result).length === 1) return result;
  const restoredOriginal = resumeOnly && result.restoredOriginal === true && typeof result.originalSource === "string";
  const valid = prepareRejection ? result.rejectionPrepared === true : rejection
    ? result.rejected === true && ((result.removedPackage === true && ["Failed", "LocalCleanup"].includes(result.nativeStatus))
      || (result.removedEpisode === true && result.nativeStatus === "SiblingDeferred"))
    : resumeOnly ? restoredOriginal || typeof result.resumeFinished === "boolean" : Boolean(result.fileObjects?.inputFileObj?._id);
  if (!valid) throw Error("Finished package worker returned an invalid result");
  if (prepareRejection) return result;
  if (restoredOriginal) {
    args.jobLog("Restored intact original from unpublished legacy replacement; awaiting fresh full-integrity processing.");
    return { outputFileObj: args.originalLibraryFile, outputNumber: 2,
      variables: { ...args.variables, removeFromTdarr: true } };
  }
  if (resumeOnly) {
    if (result.resumeFinished && (typeof result.output !== "string" || !result.replacement || !result.processingAudit)) {
      throw Error("Finished continuation lacks verified original retention");
    }
    args.jobLog(result.resumeFinished ? "Finished content checkpoint matched; skipping completed transcode and normalization."
      : "No matching finished checkpoint; normal processing continues.");
    return { outputFileObj: result.resumeFinished ? { ...args.inputFileObj, _id: result.output, file: result.output } : args.inputFileObj,
      outputNumber: result.resumeFinished ? 3 : 1,
      variables: result.resumeFinished ? { ...args.variables, mediaPipelineReplacement: result.replacement,
        mediaPipelineAudit: { beforeEvidence: result.processingAudit.beforeEvidence,
          processingAudit: result.processingAudit } } : args.variables };
  }
  if (rejection) {
    logArrQueueObservation(args.jobLog, result.arrQueueObservation);
    logArrQueueBlocklist(args.jobLog, result.arrQueueBlocklist);
    return { outputFileObj: args.originalLibraryFile, outputNumber: 2,
      variables: { ...args.variables, removeFromTdarr: true,
        ...(result.auditAfter ? { mediaPipelineRejectionAudit: { before: result.auditBefore, after: result.auditAfter } } : {}) } };
  }
  return { outputFileObj: result.fileObjects.inputFileObj, outputNumber: 1,
    variables: { ...args.variables, gpuNormalizeAudioNaming: result } };
}

module.exports = { publishPackage, logArrQueueObservation, logArrQueueBlocklist };
