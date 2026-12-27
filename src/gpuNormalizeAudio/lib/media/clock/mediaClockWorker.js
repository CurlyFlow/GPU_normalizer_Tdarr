"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { inspectMedia, inspectStreams } = require("../evidence/mediaSourceProbe");
const { runVerificationProcess, serveVerificationWorker, persistentModuleEvidence } = require("../evidence/mediaVerificationProcess");
const { fileDigestAsync, confirmFileDigest, confirmFileDigestAsync, readRetainedReceipt, sameFileGeneration } = require("../evidence/mediaEvidenceFiles");
const { decoderIdentity } = require("../evidence/mediaEvidenceTools");
const { verifyClockFiles, createEvidenceCache, prewarmClockEvidence } = require("./mediaClockVerification");
const { verifyCopiedAudio } = require("../audio/mediaCopiedAudio");
const { moduleEvidence } = require("../audio/mediaReferenceProof");
const { finishProducer, requireStageProducer } = require("../evidence/mediaStageProducer");
const { SCHEMA, SCOPE, validateRequest, validateReceipt } = require("./mediaClockProtocol");
const { validateTransportReceipt } = require("../audio/mediaAudioTransportProtocol");
const { readNormalizedEofContextForWorker, assertAudioMapMatchesEofContext } = require("../audio/mediaAudioEofContext");

async function tryReuseVerifiedTransportClock(request, { audioMap, decoder, prober, hasEof, hasTick }) {
  if (!Object.hasOwn(request, "verifiedTransport")) return null;
  try {
    const transport = readRetainedReceipt(request.verifiedTransport);
    validateTransportReceipt(transport, transport.request);
    requireStageProducer(transport, require.resolve("../audio/mediaAudioTransportWorker"));
    if (transport.status !== "pass" || !transport.clock || transport.clock.errors.length
        || transport.request.sourceFile !== request.sourceFile
        || transport.output?.file !== request.candidateFile
        || JSON.stringify(transport.decoder) !== JSON.stringify(decoder)
        || JSON.stringify(transport.prober) !== JSON.stringify(prober)
        || JSON.stringify(transport.request.eofContext ?? null) !== JSON.stringify(hasEof ? request.eofContext : null)
        || JSON.stringify(transport.request.sourceClockTick ?? null) !== JSON.stringify(hasTick ? request.sourceClockTick : null)
        || JSON.stringify(transport.request.videoMap) !== JSON.stringify(request.videoMap)
        || JSON.stringify(transport.request.audioMap.map(({ rate, ...map }) => map))
          !== JSON.stringify(audioMap.map(({ rate, ...map }) => map))) {
      return null;
    }
    const expectedMap = new Map(transport.clock.inputs.map(item => [item.file, item.identity]));
    const uniqueFiles = [...new Set([request.sourceFile, request.candidateFile])];
    const confirmed = await Promise.all(uniqueFiles.map(async file => {
      const expected = expectedMap.get(file);
      if (!expected) throw Error("Missing transport input identity");
      const actual = await confirmFileDigestAsync(file, expected);
      if (!sameFileGeneration(expected, actual)) throw Error("Transport input generation changed");
      return { file, identity: actual };
    }));
    const confirmedMap = new Map(confirmed.map(item => [item.file, item.identity]));
    const before = [request.sourceFile, request.candidateFile].map(file => ({ file, identity: confirmedMap.get(file) }));
    return { before, clock: { ...transport.clock, inputs: confirmed, errors: [] } };
  } catch {
    return null;
  }
}

async function verifyRequest(request) {
  validateRequest(request, { allowVerifiedTransport: true });
  const producer = persistentModuleEvidence(moduleEvidence, module.filename);
  const directory = fs.mkdtempSync(path.join(request.directory, ".media-clock-"));
  const decoder = decoderIdentity(request.ffmpegPath), prober = decoderIdentity(request.ffprobePath);
  const native = decoder.native || decoder;
  const sourceStreams = inspectStreams(request.sourceFile, (prober.native || prober).executable);
  const candidateStreams = inspectStreams(request.candidateFile, (prober.native || prober).executable);
  const candidateAudio = candidateStreams.filter(stream => stream.type === "audio");
  // A clock-only caller may request the observed native rate. This does not
  // establish the intended encoder rate or normalized-value equality.
  const audioMap = request.audioMap.map(map => ({ ...map,
    rate: map.rate === null ? Number(candidateAudio[map.candidateIndex]?.sample_rate) : map.rate }));
  const hasEof = Object.hasOwn(request, "eofContext");
  const hasTick = Object.hasOwn(request, "sourceClockTick");
  const reused = await tryReuseVerifiedTransportClock(request, { audioMap, decoder, prober, hasEof, hasTick });
  const evidenceCache = createEvidenceCache(directory);
  let before, clock, clockErrors, copiedAudio;
  try {
    if (reused) {
      before = reused.before;
      clock = reused.clock;
      clockErrors = [];
      copiedAudio = await verifyCopiedAudio({ ...request, audioMap, sourceStreams, candidateStreams, ffmpegPath: native.executable, directory, evidenceCache, allowPacketCopyFastPath: true });
    } else {
      const uniqueFiles = [...new Set([request.sourceFile, request.candidateFile])];
      const beforePromise = Promise.all(uniqueFiles.map(async file => [file, await fileDigestAsync(file)]));
      const eofContext = hasEof ? readNormalizedEofContextForWorker(request.eofContext, {
        sourceFile: request.sourceFile, directory: request.directory, decoder, prober, ffprobePath: request.ffprobePath,
      }) : null;
      if (eofContext) assertAudioMapMatchesEofContext(audioMap, eofContext);
      const clockSpec = { ...request, directory, ffmpegPath: native.executable, ffprobePath: (prober.native || prober).executable,
        sourceStreams, candidateStreams, audioMap, eofContext, sourceClockTick: hasTick ? request.sourceClockTick : null,
        evidenceCache, deferPostDigest: true };
      const [resolvedBefore, , resolvedCopied] = await Promise.all([
        beforePromise,
        prewarmClockEvidence(clockSpec, evidenceCache),
        verifyCopiedAudio({ ...request, audioMap, sourceStreams, candidateStreams, ffmpegPath: native.executable, directory, evidenceCache, allowPacketCopyFastPath: true }),
      ]);
      const initialDigests = new Map(resolvedBefore);
      before = [request.sourceFile, request.candidateFile].map(file => ({ file, identity: initialDigests.get(file) }));
      copiedAudio = resolvedCopied;
      clock = verifyClockFiles({ ...clockSpec, initialDigests });
      clockErrors = [...clock.errors];
    }
  } finally {
    evidenceCache.dispose();
  }
  clock.errors.push(...copiedAudio.flatMap(item => item.errors.map(error => `${item.map_id}: ${error}`)));
  if (before.some(input => !clock.inputs.some(actual => actual.file === input.file
      && sameFileGeneration(input.identity, actual.identity))
      || !sameFileGeneration(input.identity, confirmFileDigest(input.file, input.identity)))) clock.errors.push("Input changed during media verification");
  if (JSON.stringify(decoderIdentity(request.ffmpegPath)) !== JSON.stringify(decoder)
      || JSON.stringify(decoderIdentity(request.ffprobePath)) !== JSON.stringify(prober)) clock.errors.push("Clock verification tool changed");
  const receipt = { schema: SCHEMA, scope: SCOPE, status: clock.errors.length ? "held" : "pass", clockErrors, copiedAudio,
    sourceFile: request.sourceFile, candidateFile: request.candidateFile, audioMap,
    ...(hasEof ? { eofContext: request.eofContext } : {}),
    ...(hasTick ? { sourceClockTick: request.sourceClockTick } : {}),
    workerPid: process.pid, decoder, prober, ...clock, producer: finishProducer(producer, module.filename), receiptPath: path.join(directory, "receipt.json") };
  fs.writeFileSync(receipt.receiptPath, `${JSON.stringify(receipt)}\n`, { flag: "wx", mode: 0o600 });
  return receipt;
}

async function verifyClockInWorker(request, options) {
  return await runVerificationProcess(path.join(__dirname, "mediaClockWorker.js"), request, validateReceipt, options);
}

serveVerificationWorker(module, verifyRequest);

// Installed stream-contract consumers also use this worker's metadata API.
module.exports = { verifyClockInWorker, inspectStreams, inspectMedia };
