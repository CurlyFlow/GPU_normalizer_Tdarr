"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { runVerificationProcess, serveVerificationWorker, persistentModuleEvidence } = require("./media/evidence/mediaVerificationProcess");
const { decoderIdentity } = require("./media/evidence/mediaEvidenceTools");
const { fileDigest, fileDigestAsync, confirmFileDigestAsync, sameFileGeneration } = require("./media/evidence/mediaEvidenceFiles");
const { verifyVideoStage } = require("./pipelineVideoEvidence");
const { moduleEvidence } = require("./media/audio/mediaReferenceProof");
const { finishProducer } = require("./media/evidence/mediaStageProducer");
const { SCHEMA, SCOPE, validateVideoRequest, validateVideoReceipt } = require("./pipelineVideoProtocol");

async function verifyRequest(request) {
  validateVideoRequest(request);
  const producer = persistentModuleEvidence(moduleEvidence, module.filename);
  const directory = fs.mkdtempSync(path.join(request.directory, ".media-video-"));
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const files = [...new Set([request.sourceFile, request.candidateFile, ...request.sidecars.map(sidecar => sidecar.file)])];
  const inputs = await Promise.all(files.map(async file => ({ file, identity: await fileDigestAsync(file) })));
  const initialDigests = new Map(inputs.map(input => [input.file, input.identity]));
  let proof = { errors: [] };
  try {
    proof = await verifyVideoStage(request, directory, { ffmpeg: (decoder.native || decoder).executable,
      ffprobe: (prober.native || prober).executable }, { initialDigests });
  } catch (error) { proof.errors.push(error.message); }
  const postArtifacts = [proof.output, proof.transport?.carrier.snapshot, proof.transport?.plan].filter(Boolean);
  const expectedPost = new Map(initialDigests);
  for (const artifact of postArtifacts) expectedPost.set(artifact.file, artifact.identity);
  const postUnique = [...new Set([...postArtifacts.map(artifact => artifact.file), ...inputs.map(input => input.file)])];
  const postMap = new Map(await Promise.all(postUnique.map(async file => [file, await confirmFileDigestAsync(file, expectedPost.get(file))])));
  postArtifacts.forEach((artifact) => {
    if (!sameFileGeneration(artifact.identity, postMap.get(artifact.file))) proof.errors.push("Video transport generation changed");
  });
  if (proof.transport?.carrier.installed) {
    const installedNow = fileDigest(proof.transport.carrier.installed.file);
    if (installedNow.sha256 !== proof.transport.carrier.installed.identity.sha256
        || installedNow.bytes !== proof.transport.carrier.installed.identity.bytes) {
      proof.errors.push("Video transport generation changed");
    }
  }
  inputs.forEach((input) => {
    if (!sameFileGeneration(input.identity, postMap.get(input.file))) {
      proof.errors.push("Video stage input changed during verification");
    }
  });
  if (JSON.stringify(decoderIdentity(request.ffmpegPath)) !== JSON.stringify(decoder)
      || JSON.stringify(decoderIdentity(request.ffprobePath)) !== JSON.stringify(prober)) proof.errors.push("Video reference tool changed");
  const receipt = { schema: SCHEMA, scope: SCOPE, request, ...proof, status: proof.errors.length ? "held" : "pass",
    inputs, decoder, prober, producer: finishProducer(producer, module.filename), workerPid: process.pid, receiptPath: path.join(directory, "receipt.json") };
  validateVideoReceipt(receipt, request);
  fs.writeFileSync(receipt.receiptPath, `${JSON.stringify(receipt)}\n`, { flag: "wx", mode: 0o600 });
  return receipt;
}

async function verifyVideoInWorker(request, options) {
  return await runVerificationProcess(path.join(__dirname, "pipelineVideoWorker.js"), request, validateVideoReceipt, options);
}

serveVerificationWorker(module, verifyRequest);

module.exports = { verifyVideoInWorker };
