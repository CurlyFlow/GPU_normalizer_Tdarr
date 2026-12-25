"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { fileDigest, sameFileGeneration } = require("../evidence/mediaEvidenceFiles");
const { enclosingLibRoot, libRoot, runtimeBin } = require("../../pluginPaths");

function requireCarrierEvidence(carrier, plan, producer, expectedPlan) {
  const ownerLib = enclosingLibRoot(producer.roots[0]);
  const installed = path.resolve(ownerLib, "../runtime/bin/audio_clock_mux");
  const shared = runtimeBin("audio_clock_mux");
  const expected = fs.existsSync(installed) ? installed
    : ownerLib !== libRoot && fs.existsSync(shared) ? shared : installed;
  assert.equal(carrier.installed.file, expected);
  const installedNow = fileDigest(carrier.installed.file);
  assert.ok(installedNow.sha256 === carrier.installed.identity.sha256
    && installedNow.bytes === carrier.installed.identity.bytes, "Transport artifact changed before finish");
  for (const artifact of [carrier.snapshot, plan]) {
    assert.ok(sameFileGeneration(artifact.identity, fileDigest(artifact.file)), "Transport artifact changed before finish");
  }
  const current = fileDigest(shared);
  assert.equal(carrier.installed.identity.sha256, current.sha256);
  assert.equal(carrier.installed.identity.bytes, current.bytes);
  assert.equal(carrier.installed.identity.sha256, carrier.snapshot.identity.sha256);
  assert.equal(carrier.installed.identity.bytes, carrier.snapshot.identity.bytes);
  assert.equal(fs.readFileSync(plan.file, "utf8"), expectedPlan);
}

module.exports = { requireCarrierEvidence };
