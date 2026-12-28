"use strict";

const { confirmFileDigest, sameFileGeneration } = require("../media/evidence/mediaEvidenceFiles");
const { audioReferenceInputs } = require("../media/audio/mediaAudioReference");
const { releasesPreparedCopy } = require("./pipelineFinishProtocol");

function generations(digestCache) {
  const collected = new Map();
  function add(input) {
    if (!input?.file) throw Error("Finish evidence generation changed");
    let actual = digestCache?.get(input.file);
    if (!actual) {
      actual = confirmFileDigest(input.file, input.identity);
      digestCache?.set(input.file, actual);
    }
    if (!sameFileGeneration(input.identity, actual)) throw Error("Finish evidence generation changed");
    if (collected.has(input.file) && !sameFileGeneration(collected.get(input.file).identity, input.identity)) throw Error("Contradictory finish generations");
    collected.set(input.file, input);
  }
  return { add, sorted: () => [...collected.values()].sort((left, right) => left.file.localeCompare(right.file)) };
}

// Every generation the preparation and audio receipts bind, while the prepared copy still exists.
function hopInputs(request, chain, digestCache = null) {
  const { add, sorted } = generations(digestCache);
  [request.preparation, request.audioIntent, chain.preparation.intent.carriers].forEach(add);
  chain.preparation.intent.inputs.forEach(add);
  chain.preparation.carriers.inputs.forEach(add);
  add(chain.preparation.intent.sourceInput);
  chain.preparation.intent.actual.subtitles.forEach(({ file, identity }) => add({ file, identity }));
  add(chain.preparation.intent.evidence);
  [chain.audio.intent.source, chain.audio.intent.candidate].forEach(add);
  if (chain.audio.handoff) {
    add(chain.audio.intent.handoff);
    chain.audio.handoff.evidence.forEach(add);
    add(chain.audio.handoff.transport);
    const transport = chain.audio.transport;
    transport.inputs.filter(input => input.file !== transport.output.file).forEach(add);
    if (transport.operation === "retimed") {
      [transport.carrier.snapshot, transport.plan].forEach(add);
    }
    if (chain.audio.values) {
      chain.audio.values.results.flatMap(audioReferenceInputs).forEach(add);
    }
    if (chain.audio.valueBasis) {
      add(chain.audio.values.request.basis);
      // Only the already verified current-candidate rename replaces its old path.
      chain.audio.valueBasis.inputs.filter(input => input.file !== chain.audio.handoff.temporary).forEach(add);
    }
    if (chain.audio.handoff.eofContext) add(chain.audio.handoff.eofContext);
  }
  return sorted();
}

// The audio hop receipt stands for the released prepared copy; everything else it bound
// must still be the same generation after the video step.
function finishInputs(request, hop, videos, digestCache = null) {
  const { add, sorted } = generations(digestCache);
  const released = releasesPreparedCopy(request);
  add(request.audioHop);
  hop.inputs.filter(input => !released || input.file !== request.preparedFile).forEach(add);
  request.videos.forEach(add);
  videos.forEach(receipt => {
    receipt.inputs.forEach(add);
    add(receipt.output);
    if (receipt.transport) [receipt.transport.carrier.snapshot, receipt.transport.plan].forEach(add);
    if (receipt.reference) add({ file: receipt.reference.file, identity: receipt.reference.identity });
  });
  return sorted();
}

module.exports = { hopInputs, finishInputs };
