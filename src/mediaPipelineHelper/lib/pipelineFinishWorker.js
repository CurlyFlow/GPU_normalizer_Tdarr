"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { runVerificationProcess, serveVerificationWorker } = require("./mediaVerificationProcess");
const { confirmFileDigestAsync, readRetainedReceipt, sameFileGeneration, writePrivateReceipt } = require("./mediaEvidenceFiles");
const { decoderIdentity } = require("./mediaEvidenceTools");
const { moduleEvidence } = require("./mediaReferenceProof");
const { finishProducer } = require("./mediaStageProducer");
const { verifyFinishChain } = require("./pipelineFinishChain");
const { finishInputs } = require("./pipelineFinishInputs");
const { verifyFinishCarriers } = require("./pipelineFinishCarriers");
const { SCHEMA, SCOPE, validateFinishRequest, validateFinishReceipt } = require("./pipelineFinishProtocol");

function expectedFinishDigests(request) {
  const known = new Map();
  const record = (item) => {
    if (item?.file && item?.identity && !known.has(item.file)) known.set(item.file, item.identity);
  };
  try {
    const prep = readRetainedReceipt(request.preparation);
    for (const item of prep.inputs || []) record(item);
    record(prep.sourceInput);
  } catch {}
  try {
    const audio = readRetainedReceipt(request.audioIntent);
    record(audio.source);
    record(audio.candidate);
  } catch {}
  for (const videoBinding of request.videos || []) {
    try {
      const video = readRetainedReceipt(videoBinding);
      for (const item of video.inputs || []) record(item);
      record(video.output);
    } catch {}
  }
  return known;
}

async function verifyRequest(request) {
  validateFinishRequest(request);
  const producer = moduleEvidence([module.filename]);
  const directory = fs.mkdtempSync(path.join(request.directory, ".media-finish-work-"));
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const tools = { ffmpeg: (decoder.native || decoder).executable, ffprobe: (prober.native || prober).executable, decoder, prober };
  const expectedDigests = expectedFinishDigests(request);
  let inputs = await Promise.all([...new Set([request.originalFile, request.preparedFile, request.audioFile, request.candidateFile])]
    .map(async file => ({ file, identity: await confirmFileDigestAsync(file, expectedDigests.get(file)) })));
  const startDigests = new Map(inputs.map(input => [input.file, input.identity]));
  let coverage = null;
  const errors = [];
  try {
    const chain = verifyFinishChain(request, tools, startDigests);
    const admitted = finishInputs(request, chain, startDigests);
    if (inputs.some(input => !admitted.some(other => other.file === input.file && sameFileGeneration(input.identity, other.identity)))) {
      throw Error("Finish input changed before complete comparison");
    }
    inputs = admitted;
    coverage = verifyFinishCarriers(request, chain, tools, directory);
    const afterDigests = await Promise.all(inputs.map(input => confirmFileDigestAsync(input.file, input.identity)));
    inputs.forEach((input, index) => {
      if (!sameFileGeneration(input.identity, afterDigests[index])) throw Error("Finish input changed during complete comparison");
    });
    assert.deepEqual(decoderIdentity(request.ffmpegPath), decoder, "Finish decoder changed");
    assert.deepEqual(decoderIdentity(request.ffprobePath), prober, "Finish prober changed");
  } catch (error) { errors.push(error.message.slice(0, 1024)); }
  const receipt = writePrivateReceipt(request.directory, "media-finish", {
    schema: SCHEMA, scope: SCOPE, status: errors.length ? "held" : "pass", errors,
    request, inputs, coverage, decoder, prober, producer: finishProducer(producer, module.filename), workerPid: process.pid });
  validateFinishReceipt(receipt, request);
  return receipt;
}

async function verifyFinishInWorker(request, options) {
  return await runVerificationProcess(path.join(__dirname, "pipelineFinishWorker.js"), request, validateFinishReceipt, options);
}

serveVerificationWorker(module, verifyRequest);

module.exports = { verifyFinishInWorker };
