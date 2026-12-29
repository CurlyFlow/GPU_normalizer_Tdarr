"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { whileMoving, confirmFileDigest, sameFileGeneration, retainedReceipt } = require("../media/evidence/mediaEvidenceFiles");
const { verifyAudioHopInWorker } = require("./pipelineFinishHopWorker");
const { verifyFinishInWorker } = require("../pipelineFinishWorker");
const { hopScope, releasesPreparedCopy } = require("./pipelineFinishProtocol");

function held(error) {
  error.code = "MEDIA_INTEGRITY_HELD";
  error.preserveMediaEvidence = true;
  return error;
}

// Removes only proven job-owned unfinished work: the separate copy Media prepare wrote
// inside this Tdarr job's work root, still exactly the generation the audio hop proved.
// The original stays untouched, so a later hold or restart begins again from it.
function releasePreparedCopy(args, hop) {
  const { originalFile, preparedFile } = hop.request;
  if (!releasesPreparedCopy(hop.request)) return false;
  const root = typeof args.workDir === "string" && path.isAbsolute(args.workDir) ? fs.realpathSync(args.workDir) : null;
  if (!root || !preparedFile.startsWith(`${root}${path.sep}`) || originalFile.startsWith(`${root}${path.sep}`)) {
    args.jobLog("Prepared copy is not inside this job's work root; it is kept.");
    return false;
  }
  const proven = hop.inputs.find(input => input.file === preparedFile).identity;
  const current = whileMoving(() => fs.lstatSync(preparedFile, { bigint: true }));
  // The tiered work cache may have moved the closed copy: its bytes decide.
  const confirmed = current.isFile() ? confirmFileDigest(preparedFile, proven) : null;
  if (!confirmed || !sameFileGeneration(proven, confirmed)) {
    throw Error("Prepared copy changed after its audio hop proof");
  }
  const after = whileMoving(() => fs.lstatSync(preparedFile, { bigint: true }));
  if (!after.isFile() || after.size !== current.size || after.mtimeNs !== current.mtimeNs) {
    throw Error("Prepared copy changed after its audio hop proof");
  }
  // Another name for the same bytes: not provably this job's sole copy, so it is not removed.
  if (after.nlink > 1n) {
    args.jobLog("Prepared copy has another link; it is not provably this job's sole copy and is kept.");
    return false;
  }
  whileMoving(() => fs.unlinkSync(preparedFile));
  const parent = fs.openSync(path.dirname(preparedFile), "r");
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  args.jobLog("Prepared copy released after its verified audio hop; original unchanged.");
  return true;
}

// Before the video step: the prepared -> audio hop is proven once, then its prepared copy goes.
async function verifyAudioHop(args, settings, directory, tools) {
  try {
    delete args.variables.mediaPipelineAudioHop;
    const continuation = args.variables.mediaPipeline;
    if (!args.variables.mediaPipelineAudio?.outputId) throw Error("Audio hop requires the audio outcome");
    const request = { ...hopScope({ originalFile: continuation.originalId, preparedFile: continuation.preparedId,
      audioFile: args.variables.mediaPipelineAudio.outputId, stagingRoot: args.librarySettings.folder, settings,
      preparation: retainedReceipt(args.variables.mediaPipelinePreparationIntent),
      audioIntent: retainedReceipt(args.variables.mediaPipelineAudioIntent), ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe }),
    directory };
    args.jobLog("Verifying the audio output against its prepared copy before video processing.");
    const receipt = await verifyAudioHopInWorker(request, {
      onProgress: () => args.jobLog("Audio hop verification is still running; original remains unchanged.") });
    args.variables.mediaPipelineAudioHop = receipt;
    if (receipt.status !== "pass") throw Error(`Audio hop held: ${receipt.errors.slice(0, 3).join("; ")}`);
    releasePreparedCopy(args, receipt);
    return receipt;
  } catch (error) {
    throw held(error);
  }
}

async function verifyFinish(args, settings, directory, tools) {
  try {
    delete args.variables.mediaPipelineIntegrity;
    const continuation = args.variables.mediaPipeline;
    if (!args.variables.mediaPipelineAudio?.outputId || !args.variables.mediaPipelineAudioHop
        || !args.variables.mediaPipelineVideo?.length) {
      throw Error("Complete finish requires audio, audio hop and video evidence");
    }
    const request = { originalFile: continuation.originalId, preparedFile: continuation.preparedId,
      audioFile: args.variables.mediaPipelineAudio.outputId, candidateFile: args.inputFileObj._id,
      libraryId: continuation.libraryId, stagingRoot: args.librarySettings.folder,
      completedRoot: continuation.completedDirectory, stateRoot: continuation.stateDirectory,
      directory, settings, preparation: retainedReceipt(args.variables.mediaPipelinePreparationIntent),
      audioIntent: retainedReceipt(args.variables.mediaPipelineAudioIntent),
      audioHop: retainedReceipt(args.variables.mediaPipelineAudioHop),
      videos: args.variables.mediaPipelineVideo.map(retainedReceipt), ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe };
    args.jobLog("Verifying admitted-original transformations before replacement.");
    const receipt = await verifyFinishInWorker(request, {
      onProgress: () => args.jobLog("Complete finish verification is still running; original remains unchanged.") });
    args.variables.mediaPipelineIntegrity = receipt;
    if (receipt.status !== "pass") throw Error(`Complete integrity held: ${receipt.errors.slice(0, 3).join("; ")}`);
    return receipt;
  } catch (error) {
    throw held(error);
  }
}

module.exports = { releasePreparedCopy, verifyAudioHop, verifyFinish };
