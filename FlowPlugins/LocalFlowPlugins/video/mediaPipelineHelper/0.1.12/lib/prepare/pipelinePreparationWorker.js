"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { runVerificationProcess, serveVerificationWorker, persistentModuleEvidence } = require("../media/evidence/mediaVerificationProcess");
const { canonicalPath: canonical, confirmFileDigestAsync, readRetainedReceipt, sameFileGeneration, writePrivateReceipt } = require("../media/evidence/mediaEvidenceFiles");
const { decoderIdentity } = require("../media/evidence/mediaEvidenceTools");
const { inspectStreams } = require("../media/evidence/mediaSourceProbe");
const { moduleEvidence } = require("../media/audio/mediaReferenceProof");
const { finishProducer } = require("../media/evidence/mediaStageProducer");
const { preparationCarriers } = require("../finish/pipelineFinishCarriers");
const { verifySubtitleExtractions } = require("./pipelineSubtitleEvidence");

const SCHEMA = "media-preparation-carriers.v1";
const SCOPE = "original-to-prepared-carriers";

function validatePreparationRequest(request) {
  if (!request || Object.keys(request).sort().join() !== "actual,clock,directory,ffmpegPath,ffprobePath,mapping,originalFile,preparedFile"
      || !["originalFile", "preparedFile", "directory"].every(key => canonical(request[key]))
      || ![request.ffmpegPath, request.ffprobePath].every(value => typeof value === "string" && value.trim() && !value.includes("\0"))
      || !request.clock || Object.keys(request.clock).sort().join() !== "file,identity"
      || !Array.isArray(request.mapping?.streams) || !Array.isArray(request.actual?.subtitles)
      || request.actual.subtitles.length > 256) throw Error("Invalid preparation comparison request");
}

// One owner for what a complete original -> prepared comparison is.
function validatePreparationReceipt(value, request) {
  if (!value || value.schema !== SCHEMA || value.scope !== SCOPE || JSON.stringify(value.request) !== JSON.stringify(request)
      || !["pass", "held"].includes(value.status) || !Array.isArray(value.errors)
      || (value.status === "pass") !== (value.errors.length === 0) || !Array.isArray(value.inputs) || value.inputs.length > 512
      || new Set(value.inputs.map(input => input.file)).size !== value.inputs.length) throw Error("Invalid preparation comparison receipt");
  if (value.status !== "pass") return;
  const { coverage } = value, streams = request.mapping.streams;
  if (coverage?.status !== "pass" || coverage.metadata?.status !== "pass" || !Array.isArray(coverage.copies)
      || coverage.copies.length !== streams.length || coverage.copies.some((copy, index) => copy.status !== "pass"
        || copy.sourceIndex !== streams[index].sourceIndex || copy.candidateIndex !== streams[index].preparedIndex)) {
    throw Error("Preparation receipt lacks its complete original-to-prepared comparison");
  }
  assert.deepEqual(coverage.extractions, request.actual.subtitles.map(record => ({ ...record, status: "pass" })),
    "Preparation receipt lacks its subtitle companion comparison");
  const files = [request.originalFile, request.preparedFile, ...request.actual.subtitles.map(record => record.file)];
  if (files.some(file => !value.inputs.some(input => input.file === file))
      || !value.producer?.modules?.length || !value.decoder || !value.prober) throw Error("Incomplete preparation comparison");
}

// Media prepare, original -> prepared copy: stream metadata, text cues, chapters,
// other packet copies and SRT companions, compared once outside the Tdarr plugin process.
async function verifyRequest(request) {
  validatePreparationRequest(request);
  const producer = persistentModuleEvidence(moduleEvidence, module.filename);
  const directory = fs.mkdtempSync(path.join(request.directory, ".media-preparation-work-"));
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const tools = { ffmpeg: (decoder.native || decoder).executable, ffprobe: (prober.native || prober).executable };
  const errors = [];
  let inputs = [], coverage = null;
  try {
    const clock = readRetainedReceipt(request.clock);
    if (clock.status !== "pass" || clock.sourceFile !== request.originalFile || clock.candidateFile !== request.preparedFile
        || !Array.isArray(clock.inputs)) throw Error("Preparation comparison lacks its passed clock proof");
    const expected = new Map();
    for (const { file, identity } of [...clock.inputs, ...request.actual.subtitles]) if (!expected.has(file)) expected.set(file, identity);
    inputs = await Promise.all([...expected].map(async ([file, identity]) => ({ file, identity: await confirmFileDigestAsync(file, identity) })));
    if (inputs.some(input => !sameFileGeneration(expected.get(input.file), input.identity))) throw Error("Preparation changed before its comparison");
    const source = { ffProbeData: { streams: inspectStreams(request.originalFile, tools.ffprobe) } };
    const preparation = { clock, intent: { mapping: request.mapping, actual: request.actual }, source };
    coverage = request.originalFile === request.preparedFile
      ? {
        status: "pass",
        metadata: { status: "pass" },
        copies: request.mapping.streams.map(stream => ({
          sourceIndex: stream.sourceIndex,
          candidateIndex: stream.preparedIndex,
          status: "pass",
        })),
        extractions: verifySubtitleExtractions(request, preparation, tools, directory),
      }
      : { status: "pass", ...preparationCarriers(request, { preparation }, tools, directory) };
    const after = await Promise.all(inputs.map(input => confirmFileDigestAsync(input.file, input.identity)));
    if (inputs.some((input, index) => !sameFileGeneration(input.identity, after[index]))) throw Error("Preparation changed during its comparison");
    assert.deepEqual(decoderIdentity(request.ffmpegPath), decoder, "Preparation decoder changed");
    assert.deepEqual(decoderIdentity(request.ffprobePath), prober, "Preparation prober changed");
  } catch (error) {
    errors.push(error.message.slice(0, 1024));
    coverage = null;
  }
  const receipt = writePrivateReceipt(request.directory, "media-preparation-carriers", {
    schema: SCHEMA, scope: SCOPE, status: errors.length ? "held" : "pass", errors,
    request, inputs, coverage, decoder, prober, producer: finishProducer(producer, module.filename), workerPid: process.pid });
  validatePreparationReceipt(receipt, request);
  return receipt;
}

async function verifyPreparationInWorker(request, options) {
  return await runVerificationProcess(path.join(__dirname, "pipelinePreparationWorker.js"), request, validatePreparationReceipt, options);
}

serveVerificationWorker(module, verifyRequest);

module.exports = { SCHEMA, SCOPE, validatePreparationReceipt, verifyPreparationInWorker };
