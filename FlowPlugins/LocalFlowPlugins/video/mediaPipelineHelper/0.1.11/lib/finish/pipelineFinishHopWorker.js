"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { runVerificationProcess, serveVerificationWorker, persistentModuleEvidence } = require("../media/evidence/mediaVerificationProcess");
const { confirmFileDigestAsync, readRetainedReceipt, sameFileGeneration, writePrivateReceipt } = require("../media/evidence/mediaEvidenceFiles");
const { decoderIdentity } = require("../media/evidence/mediaEvidenceTools");
const { moduleEvidence } = require("../media/audio/mediaReferenceProof");
const { finishProducer } = require("../media/evidence/mediaStageProducer");
const { verifyHopChain } = require("./pipelineFinishChain");
const { hopInputs } = require("./pipelineFinishInputs");
const { audioCarriers } = require("./pipelineFinishCarriers");
const { HOP_SCHEMA, HOP_SCOPE, validateHopRequest, validateHopReceipt } = require("./pipelineFinishProtocol");

// Generations the preparation and audio receipts already proved; large unchanged files confirm by stamp.
function expectedHopDigests(request) {
  const known = new Map();
  const record = item => {
    if (item?.file && item?.identity && !known.has(item.file)) known.set(item.file, item.identity);
  };
  try {
    const preparation = readRetainedReceipt(request.preparation);
    for (const item of preparation.inputs || []) record(item);
    record(preparation.sourceInput);
  } catch (err) {
    // Non-fatal digest hint; verifyHopChain admits or holds strictly below.
    void err;
  }
  try {
    const audio = readRetainedReceipt(request.audioIntent);
    record(audio.source);
    record(audio.candidate);
  } catch (err) {
    // Non-fatal digest hint; verifyHopChain admits or holds strictly below.
    void err;
  }
  return known;
}

// Media finish, before the video step: admit the preparation receipt (original -> prepared)
// and prove prepared -> audio, the only hop no earlier stage compared.
async function verifyHopRequest(request) {
  validateHopRequest(request);
  const producer = persistentModuleEvidence(moduleEvidence, module.filename);
  const directory = fs.mkdtempSync(path.join(request.directory, ".media-finish-hop-work-"));
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const tools = { ffmpeg: (decoder.native || decoder).executable, ffprobe: (prober.native || prober).executable, decoder, prober };
  const expected = expectedHopDigests(request);
  let inputs = await Promise.all([...new Set([request.originalFile, request.preparedFile, request.audioFile])]
    .map(async file => ({ file, identity: await confirmFileDigestAsync(file, expected.get(file)) })));
  const startDigests = new Map(inputs.map(input => [input.file, input.identity]));
  let coverage = null;
  const errors = [];
  try {
    const chain = verifyHopChain(request, tools, startDigests);
    const admitted = hopInputs(request, chain, startDigests);
    if (inputs.some(input => !admitted.some(other => other.file === input.file && sameFileGeneration(input.identity, other.identity)))) {
      throw Error("Audio hop input changed before its comparison");
    }
    inputs = admitted;
    coverage = { status: "pass", audio: audioCarriers(request, chain, tools, directory) };
    const afterDigests = await Promise.all(inputs.map(input => confirmFileDigestAsync(input.file, input.identity)));
    inputs.forEach((input, index) => {
      if (!sameFileGeneration(input.identity, afterDigests[index])) throw Error("Audio hop input changed during its comparison");
    });
    assert.deepEqual(decoderIdentity(request.ffmpegPath), decoder, "Finish decoder changed");
    assert.deepEqual(decoderIdentity(request.ffprobePath), prober, "Finish prober changed");
  } catch (error) { errors.push(error.message.slice(0, 1024)); }
  const receipt = writePrivateReceipt(request.directory, "media-finish-hop", {
    schema: HOP_SCHEMA, scope: HOP_SCOPE, status: errors.length ? "held" : "pass", errors,
    request, inputs, coverage, decoder, prober, producer: finishProducer(producer, module.filename), workerPid: process.pid });
  validateHopReceipt(receipt, request);
  return receipt;
}

async function verifyAudioHopInWorker(request, options) {
  return await runVerificationProcess(path.join(__dirname, "pipelineFinishHopWorker.js"), request, validateHopReceipt, options);
}

serveVerificationWorker(module, verifyHopRequest);

module.exports = { verifyAudioHopInWorker };
