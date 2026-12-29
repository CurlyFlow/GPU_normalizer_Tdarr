"use strict";

const path = require("node:path");
const { confirmFileDigest, sameFileGeneration, sameEvidence, retainedReceipt, writePrivateReceipt } = require("../media/evidence/mediaEvidenceFiles");
const { PREPARATION_INTENT_SCHEMA, requirePreparationEvidence } = require("../pipeline/pipelinePreparationEvidence");
const { inspectStreams } = require("../media/evidence/mediaSourceProbe");
const { decoderIdentity } = require("../media/evidence/mediaEvidenceTools");
const { isValidCp1252SubtitleList, planPreparation } = require("./pipelinePreparation");
const { mediaTools } = require("../media/evidence/mediaTools");
const { pipelineSettings } = require("../pipelineSettings");
const { bindSubtitleExtractions } = require("./pipelineSubtitleEvidence");
const { verifyPreparationInWorker } = require("./pipelinePreparationWorker");

async function retainPreparationIntent(args, settings, directory) {
  const contract = { originalId: args.originalLibraryFile._id, preparedId: args.inputFileObj._id };
  const proof = requirePreparationEvidence(args, contract), mapping = args.variables.mediaPipelinePreparation;
  const actual = args.variables.mediaPipelinePreparationPlan;
  const actualKeys = actual ? Object.keys(actual).sort().join() : "";
  const validActualShape = actualKeys === "extractionFailed,sourceId,subtitles"
    || (actualKeys === "cp1252Subtitles,extractionFailed,sourceId,subtitles"
      && isValidCp1252SubtitleList(actual.cp1252Subtitles) && actual.cp1252Subtitles.length > 0);
  if (!validActualShape
      || typeof actual.extractionFailed !== "boolean" || actual.sourceId !== mapping.sourceId
      || JSON.stringify(settings) !== JSON.stringify(pipelineSettings(args.inputs))) {
    throw Error("Preparation lacks its executed policy manifest");
  }
  const prober = decoderIdentity(mediaTools(args).ffprobe);
  const expectedSource = proof.inputs.find(input => input.file === mapping.sourceId)?.identity;
  const sourceInput = { file: mapping.sourceId, identity: confirmFileDigest(mapping.sourceId, expectedSource) };
  if (JSON.stringify(prober) !== JSON.stringify(proof.prober)
      || JSON.stringify(decoderIdentity(mediaTools(args).ffmpeg)) !== JSON.stringify(proof.decoder)) {
    throw Error("Preparation tools changed before policy retention");
  }
  const original = { _id: contract.originalId, container: path.extname(contract.originalId).slice(1),
    ffProbeData: { streams: inspectStreams(contract.originalId, (prober.native || prober).executable) } };
  const plan = planPreparation(original, original._id, settings, undefined, actual.cp1252Subtitles || []);
  if (!sameEvidence(actual.subtitles, bindSubtitleExtractions(plan.subtitleTargets, actual.extractionFailed))) {
    throw Error("Preparation subtitle bindings differ from their executed inventory");
  }
  if (JSON.stringify(plan.retainedStreamIndices) !== JSON.stringify(mapping.streams.map(stream => stream.sourceIndex))) {
    throw Error("Prepared streams differ from the admitted cleanup policy");
  }
  // The only comparison of this hop, in its own worker; later stages admit its receipt instead of re-reading it.
  const carriers = await verifyPreparationInWorker({ originalFile: contract.originalId, preparedFile: contract.preparedId,
    directory, ffmpegPath: mediaTools(args).ffmpeg, ffprobePath: mediaTools(args).ffprobe,
    clock: retainedReceipt(proof), mapping, actual }, {
    onProgress: () => args.jobLog("Preparation comparison is still running; original remains unchanged.") });
  if (carriers.status !== "pass") throw Error(`Preparation comparison held: ${carriers.errors.slice(0, 3).join("; ")}`);
  if (JSON.stringify(carriers.decoder) !== JSON.stringify(proof.decoder) || JSON.stringify(carriers.prober) !== JSON.stringify(proof.prober)) {
    throw Error("Preparation tools changed during its comparison");
  }
  if ([...proof.inputs, sourceInput].some(input => !sameFileGeneration(input.identity, confirmFileDigest(input.file, input.identity)))) {
    throw Error("Preparation changed before intent retention");
  }
  const receipt = writePrivateReceipt(directory, "media-preparation-intent", {
    schema: PREPARATION_INTENT_SCHEMA, scope: "admitted-policy-and-preparation", status: "pass",
    originalId: contract.originalId, preparedId: contract.preparedId, settings, actual, carriers: retainedReceipt(carriers),
    mapping, sourceInput, inputs: proof.inputs, evidence: retainedReceipt(proof), decoder: proof.decoder, prober: proof.prober });
  args.variables.mediaPipelinePreparationIntent = receipt;
  return receipt;
}

module.exports = { retainPreparationIntent };
