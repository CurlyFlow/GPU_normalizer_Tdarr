"use strict";

const path = require("node:path");
const assert = require("node:assert/strict");
const { runVerificationProcess, serveVerificationWorker, persistentModuleEvidence } = require("./media/evidence/mediaVerificationProcess");
const { confirmFileDigestAsync, readRetainedReceipt, sameFileGeneration, writePrivateReceipt } = require("./media/evidence/mediaEvidenceFiles");
const { decoderIdentity } = require("./media/evidence/mediaEvidenceTools");
const { moduleEvidence } = require("./media/audio/mediaReferenceProof");
const { finishProducer, requireStageProducer } = require("./media/evidence/mediaStageProducer");
const { verifyVideoChain } = require("./finish/pipelineFinishChain");
const { finishInputs } = require("./finish/pipelineFinishInputs");
const { videoCarriers } = require("./finish/pipelineFinishCarriers");
const { SCHEMA, SCOPE, finishHops, hopScope, validateFinishRequest, validateFinishReceipt, validateHopReceipt } = require("./finish/pipelineFinishProtocol");
require("./finish/pipelineFinishHopWorker");

function expectedFinishDigests(request) {
  const known = new Map();
  const record = (item) => {
    if (item?.file && item?.identity && !known.has(item.file)) known.set(item.file, item.identity);
  };
  try {
    for (const item of readRetainedReceipt(request.audioHop).inputs || []) record(item);
  } catch (err) {
    // Non-fatal digest hint; admitAudioHop validates strictly below.
    void err;
  }
  for (const videoBinding of request.videos || []) {
    try {
      const video = readRetainedReceipt(videoBinding);
      for (const item of video.inputs || []) record(item);
      record(video.output);
    } catch (err) {
      // Non-fatal digest hint; verifyVideoChain validates strictly below.
      void err;
    }
  }
  return known;
}

// The audio hop receipt proved original -> prepared admission and prepared -> audio before
// the prepared copy was released. Admit it exactly; never re-read the prepared bytes.
function admitAudioHop(request, tools) {
  const hop = readRetainedReceipt(request.audioHop);
  validateHopReceipt(hop, { ...hopScope(request), directory: hop.request?.directory });
  if (hop.status !== "pass") throw Error("Finish lacks its passed audio hop proof");
  requireStageProducer(hop, require.resolve("./finish/pipelineFinishHopWorker"));
  assert.deepEqual(hop.decoder, tools.decoder, "Finish decoder generation differs from stage proof");
  assert.deepEqual(hop.prober, tools.prober, "Finish prober generation differs from stage proof");
  return hop;
}

// Media finish, after the video step: only the audio -> candidate hop is compared here.
async function verifyRequest(request) {
  validateFinishRequest(request);
  const producer = persistentModuleEvidence(moduleEvidence, module.filename);
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const tools = { ffmpeg: (decoder.native || decoder).executable, ffprobe: (prober.native || prober).executable, decoder, prober };
  const expectedDigests = expectedFinishDigests(request);
  let inputs = await Promise.all([...new Set([request.originalFile, request.audioFile, request.candidateFile])]
    .map(async file => ({ file, identity: await confirmFileDigestAsync(file, expectedDigests.get(file)) })));
  const startDigests = new Map(inputs.map(input => [input.file, input.identity]));
  let coverage = null;
  const errors = [];
  try {
    const hop = admitAudioHop(request, tools);
    const intent = readRetainedReceipt(request.preparation);
    const videos = verifyVideoChain(request, tools, intent, startDigests);
    const admitted = finishInputs(request, hop, videos, startDigests);
    if (inputs.some(input => !admitted.some(other => other.file === input.file && sameFileGeneration(input.identity, other.identity)))) {
      throw Error("Finish input changed before complete comparison");
    }
    inputs = admitted;
    coverage = { status: "pass", hops: finishHops(request, intent.carriers),
      preparation: readRetainedReceipt(intent.carriers).coverage, audio: hop.coverage.audio,
      videos: videoCarriers(videos, tools) };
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
