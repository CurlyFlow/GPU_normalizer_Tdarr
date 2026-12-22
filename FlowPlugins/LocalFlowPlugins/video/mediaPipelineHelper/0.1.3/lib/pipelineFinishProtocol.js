"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { readRetainedReceipt, sameEvidence } = require("./media/evidence/mediaEvidenceFiles");
const SCHEMA = "media-finish-integrity.v2";
const SCOPE = "admitted-original-intended-transformations";
const HOP_SCHEMA = "media-finish-hop.v1";
const HOP_SCOPE = "admitted-preparation-and-prepared-to-audio";
// Request fields the audio hop proof and the final finish proof must share.
const HOP_BINDING = ["audioFile", "audioIntent", "ffmpegPath", "ffprobePath", "originalFile", "preparation", "preparedFile",
  "settings", "stagingRoot"];

function absolute(file) {
  return typeof file === "string" && !file.includes("\0") && path.isAbsolute(file) && path.resolve(file) === file;
}

function canonical(file) {
  return absolute(file) && fs.realpathSync(file) === file;
}

function validTools(request) {
  return [request.ffmpegPath, request.ffprobePath].every(value => typeof value === "string" && value.trim() && !value.includes("\0"));
}

function requireStagingScope(request) {
  if (path.dirname(request.originalFile) !== request.stagingRoot && !request.originalFile.startsWith(`${request.stagingRoot}${path.sep}`)) {
    throw Error("Admitted original is outside its staging scope");
  }
}

// Media prepare made a separate cache copy that neither is the original nor became the audio output.
function releasesPreparedCopy(request) {
  return request.preparedFile !== request.originalFile && request.preparedFile !== request.audioFile;
}

function hopScope(request) {
  return Object.fromEntries(HOP_BINDING.map(key => [key, request[key]]));
}

// original -> prepared (Media prepare), prepared -> audio (Media finish before video),
// audio -> candidate (video stages). Each hop names the receipts that proved it.
function finishHops(request, preparationCarriers) {
  return [
    { from: request.originalFile, to: request.preparedFile, receipts: [request.preparation, preparationCarriers], status: "pass" },
    { from: request.preparedFile, to: request.audioFile, receipts: [request.audioHop], status: "pass" },
    { from: request.audioFile, to: request.candidateFile, receipts: request.videos, status: "pass" },
  ];
}

function validateHopRequest(request) {
  if (!request || Object.keys(request).sort().join() !== [...HOP_BINDING, "directory"].sort().join()
      || !["originalFile", "preparedFile", "audioFile", "stagingRoot", "directory"].every(key => canonical(request[key]))
      || !validTools(request)) throw Error("Invalid audio hop request");
  requireStagingScope(request);
}

function validateFinishRequest(request) {
  const keys = "audioFile,audioHop,audioIntent,candidateFile,completedRoot,directory,ffmpegPath,ffprobePath,libraryId,originalFile,preparation,preparedFile,settings,stagingRoot,stateRoot,videos";
  // The prepared copy may already be released after its audio hop proof; it is named, not read.
  if (!request || Object.keys(request).sort().join() !== keys
      || !["originalFile", "audioFile", "candidateFile", "stagingRoot", "completedRoot", "stateRoot", "directory"]
        .every(key => canonical(request[key])) || !absolute(request.preparedFile) || request.originalFile === request.candidateFile
      || typeof request.libraryId !== "string" || !request.libraryId || !validTools(request)
      || !Array.isArray(request.videos) || request.videos.length < 1 || request.videos.length > 2) throw Error("Invalid complete finish request");
  requireStagingScope(request);
}

function validateGenerations(value, message) {
  if (!Array.isArray(value.inputs) || value.inputs.length > 4096
      || new Set(value.inputs.map(input => input.file)).size !== value.inputs.length) throw Error(message);
  value.inputs.forEach(input => {
    if (typeof input.file !== "string" || !/^[a-f0-9]{64}$/.test(input.identity?.sha256)
        || !Number.isSafeInteger(input.identity.bytes) || input.identity.bytes < 1
        || !/^\d+:\d+:\d+:-?\d+:-?\d+$/.test(input.identity.stamp)) throw Error("Incomplete finish generation");
  });
}

function validateEnvelope(value, request, schema, scope, message) {
  // Media finish takes its receipt bindings again after the audio hop; they are compared by content.
  if (!value || value.schema !== schema || value.scope !== scope || !sameEvidence(value.request, request)
      || !["pass", "held"].includes(value.status) || !Array.isArray(value.errors)
      || (value.status === "pass") !== (value.errors.length === 0)) throw Error(message);
  validateGenerations(value, message);
}

function requireBound(value, bindings, message) {
  for (const binding of bindings) assert.ok(sameEvidence(binding, value.inputs.find(input => input.file === binding.file)), message);
}

function validateHopReceipt(value, request) {
  validateEnvelope(value, request, HOP_SCHEMA, HOP_SCOPE, "Invalid audio hop receipt");
  if (value.status !== "pass") return;
  if ([request.originalFile, request.preparedFile, request.audioFile].some(file => !value.inputs.some(input => input.file === file))
      || value.coverage?.status !== "pass" || value.coverage.audio?.metadata?.status !== "pass"
      || !value.producer?.modules?.length || !value.decoder || !value.prober) throw Error("Incomplete audio hop acceptance");
  // The hop starts from the prepared generation Media prepare proved, not from a later one.
  const preparation = readRetainedReceipt(request.preparation);
  requireBound(value, [request.preparation, request.audioIntent, preparation.carriers], "Audio hop lacks its admitted stage receipts");
  requireBound(value, [...preparation.inputs, preparation.sourceInput], "Audio hop lacks the proven prepared generation");
}

function validateFinishReceipt(value, request) {
  validateEnvelope(value, request, SCHEMA, SCOPE, "Invalid complete finish receipt");
  if (value.status !== "pass") return;
  const released = releasesPreparedCopy(request);
  if ([request.originalFile, request.audioFile, request.candidateFile, ...(released ? [] : [request.preparedFile])]
    .some(file => !value.inputs.some(input => input.file === file))
      || (released && value.inputs.some(input => input.file === request.preparedFile))
      || value.coverage?.status !== "pass" || value.coverage.preparation?.metadata?.status !== "pass"
      || value.coverage.audio?.metadata?.status !== "pass" || !Array.isArray(value.coverage.videos)
      || value.coverage.videos.length !== request.videos.length || value.coverage.videos.some(item => item.status !== "pass")
      || !value.producer?.modules?.length || !value.decoder || !value.prober) throw Error("Incomplete admitted-original finish acceptance");
  const preparation = readRetainedReceipt(request.preparation);
  assert.ok(sameEvidence(finishHops(request, preparation.carriers), value.coverage.hops), "Incomplete finish hop chain");
  requireBound(value, [request.preparation, preparation.carriers, request.audioIntent, request.audioHop, ...request.videos],
    "Missing admitted stage receipt");
  assert.deepEqual(value.coverage.preparation, readRetainedReceipt(preparation.carriers).coverage, "Finish restated another preparation proof");
  assert.deepEqual(value.coverage.audio, readRetainedReceipt(request.audioHop).coverage?.audio, "Finish restated another audio hop proof");
  assert.ok(preparation.sourceInput?.file === preparation.mapping?.sourceId, "Missing preparation source generation");
  // A released prepared copy (possibly the repaired input itself) stays bound by its audio hop receipt.
  if (!released || preparation.sourceInput.file !== request.preparedFile) {
    assert.ok(sameEvidence(preparation.sourceInput, value.inputs.find(input => input.file === preparation.sourceInput.file)),
      "Missing admitted preparation source generation");
  }
  const subtitles = preparation.actual?.subtitles;
  if (!Array.isArray(subtitles) || subtitles.length > 256) throw Error("Missing admitted subtitle inventory");
  assert.deepEqual(value.coverage.preparation.extractions, subtitles.map(record => ({ ...record, status: "pass" })),
    "Incomplete subtitle extraction acceptance");
  for (const { file, identity } of subtitles) {
    assert.ok(sameEvidence({ file, identity }, value.inputs.find(input => input.file === file)), "Missing admitted subtitle generation");
  }
}

module.exports = { SCHEMA, SCOPE, HOP_SCHEMA, HOP_SCOPE, finishHops, hopScope, releasesPreparedCopy,
  validateHopRequest, validateHopReceipt, validateFinishRequest, validateFinishReceipt };
