"use strict";

const assert = require("node:assert/strict");
const { readRetainedReceipt, confirmFileDigest, sameFileGeneration } = require("../evidence/mediaEvidenceFiles");
const { validateTransportReceipt } = require("./mediaAudioTransportProtocol");
const { requireStageProducer } = require("../evidence/mediaStageProducer");
const { encodeClockPlan } = require("../../audio/audioClockPlan");
const { requireCarrierEvidence } = require("../container/mediaCarrierEvidence");
require("./mediaAudioTransportWorker");

function requireAudioTransport(handoff, clock, tools) {
  const transport = readRetainedReceipt(handoff.transport);
  validateTransportReceipt(transport, transport.request);
  requireStageProducer(transport, require.resolve("./mediaAudioTransportWorker"));
  assert.equal(transport.status, "pass");
  assert.equal(transport.request.sourceFile, handoff.source.file);
  assert.equal(transport.output.file, handoff.temporary);
  assert.ok(sameFileGeneration(transport.output.identity, handoff.candidate.identity), "Transport output changed before handoff");
  assert.deepEqual(transport.decoder, tools.decoder); assert.deepEqual(transport.prober, tools.prober);
  assert.deepEqual(transport.request.eofContext ?? null, clock.eofContext ?? null, "Transport and clock bind different EOF contexts");
  assert.deepEqual(transport.request.sourceClockTick ?? null, clock.sourceClockTick ?? null, "Transport and clock bind different source ticks");
  assert.deepEqual(transport.request.audioMap.map(({ rate, ...map }) => map), clock.audioMap.map(({ rate, ...map }) => map));
  for (const input of transport.inputs) {
    if (input.file === transport.output.file) continue; // This exact generation was renamed by the handoff.
    assert.ok(sameFileGeneration(input.identity, confirmFileDigest(input.file, input.identity)), "Transport input changed before finish");
  }
  if (transport.operation === "retimed") {
    requireCarrierEvidence(transport.carrier, transport.plan, transport.producer, encodeClockPlan(transport.plans));
  }
  return transport;
}

module.exports = { requireAudioTransport };
