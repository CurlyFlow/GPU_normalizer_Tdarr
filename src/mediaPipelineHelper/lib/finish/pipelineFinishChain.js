"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { readRetainedReceipt, confirmFileDigest, sameFileGeneration, sameEvidence } = require("../media/evidence/mediaEvidenceFiles");
const { PREPARATION_INTENT_SCHEMA, requirePreparationEvidence } = require("../pipeline/pipelinePreparationEvidence");
const { bindPreparationMap, sourceClockTickForFile } = require("../pipeline/pipelinePreparationMap");
const { isValidCp1252SubtitleList, planPreparation } = require("../prepare/pipelinePreparation");
const { inspectStreams } = require("../media/evidence/mediaSourceProbe");
const { approveAudioSelectionIntent, audioSelectionInputs, planAudioValueSelection } = require("../audio/audioValueSelection");
const { validateReceipt } = require("../media/clock/mediaClockProtocol");
const { validateValueReceipt, CPU_PLUGIN_SHA256, normalizesAudio } = require("../media/audio/mediaAudioValueProtocol");
const { validateVideoRequest, validateVideoReceipt } = require("../video/pipelineVideoProtocol");
const { selectedVideoSidecars } = require("../video/pipelineVideo");
const { bindSubtitleExtractions } = require("../prepare/pipelineSubtitleEvidence");
const { requireStageProducer } = require("../media/evidence/mediaStageProducer");
const { requireAudioTransport } = require("../media/audio/mediaAudioTransportAdmission");
const { requireAudioValueBasis } = require("../media/audio/mediaAudioValueBasis");
const { validateNormalizedEofContext } = require("../media/audio/mediaAudioEofContext");
const { validatePreparationReceipt } = require("../prepare/pipelinePreparationWorker");
require("../media/audio/mediaAudioValueWorker");
require("../video/pipelineVideoWorker");

function unchanged(input, digestCache) {
  let actual = digestCache?.get(input.file);
  if (!actual) {
    actual = confirmFileDigest(input.file, input.identity);
    digestCache?.set(input.file, actual);
  }
  if (!sameFileGeneration(input.identity, actual)) throw Error("Finish input changed after its stage proof");
}

function stageTools(receipt, tools) {
  assert.deepEqual(receipt.decoder, tools.decoder, "Finish decoder generation differs from stage proof");
  assert.deepEqual(receipt.prober, tools.prober, "Finish prober generation differs from stage proof");
}

// Media prepare compared original -> prepared once in its own worker; finish admits that
// receipt and its producer, never re-reads the hop.
function preparationCarriersReceipt(request, intent, tools, digestCache) {
  if (!intent.carriers) throw Error("Preparation receipt lacks its complete original-to-prepared comparison");
  const carriers = readRetainedReceipt(intent.carriers);
  validatePreparationReceipt(carriers, carriers.request);
  if (carriers.status !== "pass") throw Error("Preparation receipt lacks its complete original-to-prepared comparison");
  assert.ok(sameEvidence([request.originalFile, request.preparedFile, intent.evidence, intent.mapping, intent.actual],
    [carriers.request.originalFile, carriers.request.preparedFile, carriers.request.clock, carriers.request.mapping,
      carriers.request.actual]), "Preparation comparison belongs to another preparation");
  requireStageProducer(carriers, require.resolve("../prepare/pipelinePreparationWorker"));
  stageTools(carriers, tools);
  for (const input of intent.inputs) {
    assert.ok(sameEvidence(input, carriers.inputs.find(item => item.file === input.file)), "Preparation comparison binds different bytes");
  }
  carriers.inputs.forEach(item => unchanged(item, digestCache));
  return carriers;
}

function preparationChain(request, tools, digestCache) {
  const intent = readRetainedReceipt(request.preparation);
  if (intent.schema !== PREPARATION_INTENT_SCHEMA || intent.scope !== "admitted-policy-and-preparation" || intent.status !== "pass"
      || intent.originalId !== request.originalFile || intent.preparedId !== request.preparedFile
      || intent.actual?.sourceId !== intent.mapping?.sourceId || intent.sourceInput?.file !== intent.mapping?.sourceId
      || typeof intent.actual.extractionFailed !== "boolean") {
    throw Error("Finish lacks admitted preparation policy");
  }
  assert.deepEqual(intent.settings, request.settings, "Finish changed admitted helper policy");
  stageTools(intent, tools);
  const clock = readRetainedReceipt(intent.evidence);
  requireStageProducer(clock, require.resolve("../media/clock/mediaClockWorker"));
  stageTools(clock, tools);
  const args = { variables: { mediaPipelinePreparation: intent.mapping, mediaPipelinePreparationEvidence: clock } };
  requirePreparationEvidence(args, { originalId: request.originalFile, preparedId: request.preparedFile });
  assert.deepEqual(intent.inputs, clock.inputs, "Preparation intent and proof bind different bytes");
  intent.inputs.forEach(item => unchanged(item, digestCache));
  unchanged(intent.sourceInput, digestCache);
  const source = { _id: intent.sourceInput.file, container: path.extname(request.originalFile).slice(1),
    ffProbeData: { streams: inspectStreams(request.originalFile, tools.ffprobe) } };
  const candidate = { _id: request.preparedFile, ffProbeData: { streams: inspectStreams(request.preparedFile, tools.ffprobe) } };
  if (intent.actual.cp1252Subtitles !== undefined
      && (!isValidCp1252SubtitleList(intent.actual.cp1252Subtitles) || intent.actual.cp1252Subtitles.length === 0)) {
    throw Error("Finish lacks valid preparation subtitle encoding manifest");
  }
  const plan = planPreparation(source, request.originalFile, request.settings, undefined, intent.actual.cp1252Subtitles || []);
  assert.ok(sameEvidence(intent.actual.subtitles, bindSubtitleExtractions(plan.subtitleTargets, intent.actual.extractionFailed)),
    "Subtitle extraction inventory changed after preparation");
  assert.deepEqual(bindPreparationMap(source, candidate, plan.retainedStreamIndices, request.originalFile), intent.mapping,
    "Finish preparation inventory differs from admitted cleanup");
  const carriers = preparationCarriersReceipt(request, intent, tools, digestCache);
  return { intent, clock, carriers, source, candidate };
}

function audioChain(request, tools, preparation, digestCache) {
  const intent = readRetainedReceipt(request.audioIntent);
  if (intent.schema !== "media-audio-intent.v1" || intent.scope !== "executed-audio-policy-and-handoff" || intent.status !== "pass"
      || intent.source?.file !== request.preparedFile || intent.candidate?.file !== request.audioFile) throw Error("Finish lacks executed audio policy");
  assert.ok(sameEvidence(intent.preparation, request.preparation), "Audio outcome belongs to another preparation");
  [intent.source, intent.candidate].forEach(item => unchanged(item, digestCache));
  const args = { inputs: intent.inputs, inputFileObj: { _id: request.preparedFile } };
  assert.deepEqual(audioSelectionInputs(args), intent.inputs, "Noncanonical audio policy");
  const streams = inspectStreams(request.preparedFile, tools.ffprobe);
  if (request.audioFile === request.preparedFile) {
    if (intent.handoff !== null || planAudioValueSelection(args, streams).planned.audioPlanSet.status.kind !== "passThrough") {
      throw Error("Unchanged audio does not satisfy its requested policy");
    }
    return { intent, clock: null, values: null, handoff: null };
  }
  const handoff = readRetainedReceipt(intent.handoff);
  const requireCpuValues = request.settings.verifyAudioWithCpuOracle !== false;
  const validEvidenceLength = Array.isArray(handoff.evidence)
    && (requireCpuValues ? handoff.evidence.length === 2 : [1, 2].includes(handoff.evidence.length));
  if (handoff.schema !== "media-audio-handoff.v2" || handoff.scope !== "configured-selection-and-verified-audio-rename" || handoff.status !== "pass"
      || !validEvidenceLength) throw Error("Incomplete audio rename proof: clock and value receipts required");
  assert.ok(sameEvidence(handoff.source, intent.source), "Audio handoff source differs from the audio outcome");
  assert.ok(sameEvidence(handoff.candidate, intent.candidate), "Audio handoff candidate differs from the audio outcome");
  const clock = readRetainedReceipt(handoff.evidence[0]);
  const values = handoff.evidence.length === 2 ? readRetainedReceipt(handoff.evidence[1]) : null;
  requireStageProducer(clock, require.resolve("../media/clock/mediaClockWorker"));
  if (values) requireStageProducer(values, require.resolve("../media/audio/mediaAudioValueWorker"));
  const expectedTick = sourceClockTickForFile(request.originalFile, tools.ffprobe);
  validateReceipt(clock, { sourceFile: request.preparedFile, candidateFile: handoff.temporary,
    audioMap: clock.audioMap, videoMap: clock.videoMap,
    ...(clock.eofContext ? { eofContext: clock.eofContext } : {}),
    ...(expectedTick ? { sourceClockTick: expectedTick } : {}) });
  if (clock.status !== "pass") throw Error("Incomplete audio clock acceptance");
  if (values) {
    validateValueReceipt(values, values.request);
    if (values.status !== "pass" || values.request.sourceFile !== request.preparedFile
        || values.request.candidateFile !== handoff.temporary
        || (values.request.maps.some(normalizesAudio) && values.request.plugin.sha256 !== CPU_PLUGIN_SHA256)) {
      throw Error("Incomplete independent normalized audio acceptance");
    }
  }
  for (const proof of values ? [clock, values] : [clock]) {
    stageTools(proof, tools);
    if (proof.inputs.length !== 2 || !sameFileGeneration(proof.inputs.find(input => input.file === request.preparedFile)?.identity, intent.source.identity)
        || !sameFileGeneration(proof.inputs.find(input => input.file === handoff.temporary)?.identity, intent.candidate.identity)) {
      throw Error("Audio proof changed its handoff generation");
    }
  }
  const expectedMaps = values ? values.request.maps : handoff.selection?.maps;
  if (!Array.isArray(expectedMaps) || clock.audioMap.length !== expectedMaps.length || expectedMaps.some((map, index) => {
    const timed = clock.audioMap[index];
    return timed.sourceIndex !== map.sourceIndex || timed.candidateIndex !== map.candidateIndex || timed.channels !== map.channels;
  })) throw Error("Audio values and clocks cover different original tracks");
  assert.deepEqual(approveAudioSelectionIntent(args, handoff.selection, streams), expectedMaps,
    "Audio proof differs from executed selection");
  const transport = requireAudioTransport(handoff, clock, tools);
  const valueBasis = values ? requireAudioValueBasis(values,
    transport.inputs.find(input => input.file === transport.request.candidateFile),
    { from: handoff.temporary, to: handoff.candidate.file }) : null;
  let eofContext = null;
  if (clock.eofContext || handoff.eofContext || transport.request.eofContext) {
    assert.ok(clock.eofContext && handoff.eofContext && transport.request.eofContext,
      "Normalized EOF context must bind clock, transport and handoff");
    assert.deepEqual(handoff.eofContext, clock.eofContext, "Handoff and clock bind different EOF contexts");
    assert.deepEqual(transport.request.eofContext, clock.eofContext, "Transport and clock bind different EOF contexts");
    if (values) assert.ok(valueBasis, "Normalized EOF finish requires the retained first-candidate value basis");
    const eofArgs = {
      inputs: intent.inputs,
      inputFileObj: { _id: request.preparedFile },
      originalLibraryFile: { _id: request.originalFile },
      ffmpegPath: tools.decoder.executable,
      ffprobePath: tools.prober.executable,
      variables: {
        mediaPipeline: true,
        mediaPipelinePreparation: preparation.intent.mapping,
        mediaPipelinePreparationEvidence: preparation.clock,
      },
    };
    eofContext = validateNormalizedEofContext(readRetainedReceipt(handoff.eofContext), {
      args: eofArgs, candidateFile: transport.request.candidateFile,
      expectedPluginSha256: values ? CPU_PLUGIN_SHA256 : null,
      renamed: { from: handoff.temporary, to: handoff.candidate.file },
    });
    if (values) assert.deepEqual(eofContext.valueBasis, values.request.basis, "Finish EOF basis differs from final values");
    else assert.equal(eofContext.valueBasis, null, "Fast-mode finish EOF must not carry an unverified value basis");
    assert.ok(sameEvidence(preparation.intent.evidence, eofContext.preparation?.evidence), "Finish EOF preparation differs");
  }
  return { intent, clock, values, handoff, transport, valueBasis, eofContext };
}

function videoChain(request, tools, intent, digestCache) {
  if (!Array.isArray(request.videos) || request.videos.length < 1 || request.videos.length > 2) throw Error("Missing final video stage coverage");
  const receipts = request.videos.map(readRetainedReceipt);
  let source = request.audioFile;
  receipts.forEach((receipt, index) => {
    validateVideoRequest(receipt.request);
    validateVideoReceipt(receipt, receipt.request);
    requireStageProducer(receipt, require.resolve("../video/pipelineVideoWorker"));
    if (receipt.status !== "pass" || receipt.request.sourceFile !== source
        || (index === 0 && receipt.request.sidecars.length) || (index === 1 && !receipt.request.sidecars.length)) {
      throw Error("Video stage chain is incomplete or reordered");
    }
    assert.deepEqual(receipt.request.settings, { videoPreset: request.settings.videoPreset, videoQuality: request.settings.videoQuality });
    stageTools(receipt, tools);
    receipt.inputs.forEach(item => unchanged(item, digestCache));
    if (receipt.reference) unchanged({ file: receipt.reference.file, identity: receipt.reference.identity }, digestCache);
    if (index === 1) assert.deepEqual(receipt.request.sidecars,
      selectedVideoSidecars(request.originalFile, request.settings.sidecars, intent.actual), "Companion selection changed");
    unchanged(receipt.output, digestCache);
    if (receipt.transport) {
      const { requireCarrierEvidence } = require("../media/container/mediaCarrierEvidence");
      const { encodeClockPlan } = require("../audio/audioClockPlan");
      requireCarrierEvidence(receipt.transport.carrier, receipt.transport.plan, receipt.producer, encodeClockPlan(receipt.transport.plans));
    }
    source = receipt.output.file;
  });
  if (source !== request.candidateFile) throw Error("Final candidate bypasses its verified video chain");
  return receipts;
}

// Before the video step: admit the preparation receipt and the audio stage receipts
// while the prepared copy still exists.
function verifyHopChain(request, tools, digestCache = new Map()) {
  const preparation = preparationChain(request, tools, digestCache);
  const audio = audioChain(request, tools, preparation, digestCache);
  return { preparation, audio };
}

module.exports = { verifyHopChain, verifyVideoChain: videoChain };
