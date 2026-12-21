"use strict";

const path = require("node:path");
const { audioSelectionInputs } = require("../audio/audioValueSelection");
const { confirmFileDigest, sameFileGeneration, retainedReceipt, writePrivateReceipt } = require("../media/evidence/mediaEvidenceFiles");
const { PREPARATION_INTENT_SCHEMA } = require("./pipelinePreparationEvidence");

// Checked before the GPU run and again at retention: an intent of another schema never
// reaches normalization, so no full run ends in a refused outcome.
function requirePreparationIntent(args, inputId) {
  const prepared = args.variables.mediaPipelinePreparationIntent;
  if (!prepared || prepared.schema !== PREPARATION_INTENT_SCHEMA || prepared.status !== "pass"
      || prepared.preparedId !== inputId) throw Error("Audio outcome lacks its admitted preparation intent");
  return prepared;
}

function retainAudioIntent(args, inputId, result) {
  const prepared = requirePreparationIntent(args, inputId);
  const preparation = retainedReceipt(prepared);
  const expectedSource = prepared.inputs.find(input => input.file === inputId)?.identity;
  const source = { file: inputId, identity: confirmFileDigest(inputId, expectedSource) };
  if (!sameFileGeneration(expectedSource, source.identity)) {
    throw Error("Prepared audio input changed before outcome retention");
  }
  const outputId = result.outputFileObj._id;
  const handoff = result.variables?.gpuNormalizeAudioHandoff;
  if (outputId !== inputId && (!handoff || handoff.source?.file !== inputId || handoff.candidate?.file !== outputId)) {
    throw Error("Changed audio output lacks its verified rename handoff");
  }
  const expectedCandidate = outputId === inputId ? source.identity : handoff.candidate.identity;
  const candidate = { file: outputId, identity: confirmFileDigest(outputId, expectedCandidate) };
  if (outputId !== inputId && (!sameFileGeneration(handoff.source.identity, source.identity)
      || !sameFileGeneration(handoff.candidate.identity, candidate.identity))) throw Error("Audio handoff generation changed");
  // Passthrough may still point at the download itself. Evidence belongs to
  // the preparation worker's cache, never inside an importer-visible package.
  const directory = path.dirname(path.dirname(preparation.file));
  const packageDirectory = path.dirname(args.originalLibraryFile._id);
  if (directory === packageDirectory || directory.startsWith(`${packageDirectory}${path.sep}`)) {
    throw Error("Audio intent storage must be outside the media package");
  }
  return writePrivateReceipt(directory, "media-audio-intent", {
    schema: "media-audio-intent.v1", scope: "executed-audio-policy-and-handoff", status: "pass",
    source, candidate, inputs: audioSelectionInputs(args), preparation,
    handoff: outputId === inputId ? null : retainedReceipt(handoff) });
}

module.exports = { requirePreparationIntent, retainAudioIntent };
