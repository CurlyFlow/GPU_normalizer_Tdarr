"use strict";

const path = require("node:path");
const { fileDigest } = require("./mediaEvidenceFiles");
const { moduleEvidence } = require("../audio/mediaReferenceProof");
const { enclosingLibRoot, installedLibRoot } = require("../../pluginPaths");
const { persistentModuleEvidence } = require("./mediaVerificationProcess");

function unchangedModules(evidence) {
  if (!evidence || !Array.isArray(evidence.modules) || !evidence.modules.length || evidence.modules.length > 4096
      || new Set(evidence.modules.map(entry => entry[0])).size !== evidence.modules.length) throw Error("Incomplete stage source generation");
  for (const [file, identity] of evidence.modules) {
    // Tdarr Node periodically re-extracts identical LocalFlowPlugins with fresh
    // inodes/mtimes. Bind stage modules by exact cryptographic content bytes.
    const current = fileDigest(file);
    if (current.sha256 !== identity.sha256 || current.bytes !== identity.bytes) {
      throw Error("Stage source changed after verification");
    }
  }
}

function finishProducer(initial, worker) {
  if (process.argv.length === 3 && process.argv[2] === "--persistent") {
    return persistentModuleEvidence(moduleEvidence, worker);
  }
  unchangedModules(initial);
  return moduleEvidence([worker]);
}

// worker: resolved path of this library's stage worker module.
function requireStageProducer(receipt, worker) {
  const root = require.resolve(worker);
  const owner = enclosingLibRoot(root), producer = receipt.producer, current = moduleEvidence([root], owner);
  if (!producer || !Array.isArray(producer.roots) || producer.roots.length !== 1) throw Error("Foreign stage producer");
  const installed = installedLibRoot(producer.roots[0], path.relative(owner, root));
  unchangedModules(producer);
  // Audio and helper bundles install identical shared code in distinct folders.
  // Bind each required library-relative module to exact bytes, not those folder names.
  for (const [file, identity] of current.modules) {
    const relative = path.relative(owner, file);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Unbounded stage producer dependency");
    const actual = producer.modules.find(([name]) => name === path.join(installed, relative))?.[1];
    if (!actual || actual.sha256 !== identity.sha256 || actual.bytes !== identity.bytes) throw Error("Stage producer differs from finish verifier generation");
  }
}

module.exports = { finishProducer, requireStageProducer };
