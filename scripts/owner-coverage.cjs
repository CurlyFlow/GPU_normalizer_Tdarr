#!/usr/bin/env node
"use strict";

// Two-way owner registry gate: every maintained source file on disk belongs to
// exactly one domain, and every registered file exists as a maintained source.
const fs = require("node:fs");
const path = require("node:path");
const { productSourceRoots, maintainedToolingFiles, sourceFilesBelow } = require("./source-inventory.cjs");

const SCHEMA = "tdarr-owners.v1";

function maintainedSources(root) {
  return [...productSourceRoots.filter(dir => fs.existsSync(path.join(root, dir)))
    .flatMap(dir => sourceFilesBelow(root, dir)), ...maintainedToolingFiles(root)].sort();
}

function ownerFindings(registry, files) {
  const findings = [];
  if (registry?.schema !== SCHEMA || !registry.domains || typeof registry.domains !== "object") {
    return [`owners: schema ${SCHEMA} with a domains object is required`];
  }
  const owner = new Map();
  for (const [domain, entry] of Object.entries(registry.domains)) {
    if (!/^[a-z][a-z0-9-]*$/.test(domain) || typeof entry?.purpose !== "string" || !entry.purpose
        || !Array.isArray(entry.files) || !entry.files.length) {
      findings.push(`owners: domain ${domain} needs a purpose and files`);
      continue;
    }
    for (const file of entry.files) {
      if (owner.has(file)) findings.push(`owners: ${file} is owned by ${owner.get(file)} and ${domain}`);
      else owner.set(file, domain);
    }
  }
  const onDisk = new Set(files);
  for (const file of owner.keys()) if (!onDisk.has(file)) findings.push(`owners: ${file} is registered but not a maintained source on disk`);
  for (const file of files) if (!owner.has(file)) findings.push(`owners: ${file} has no owner domain`);
  return findings;
}

function main([registryPath, root = process.cwd()] = process.argv.slice(2)) {
  if (!registryPath) throw Error("usage: owner-coverage.cjs <owners.json> [repo-root]");
  const files = maintainedSources(root);
  const findings = ownerFindings(JSON.parse(fs.readFileSync(registryPath, "utf8")), files);
  for (const finding of findings) console.error(finding);
  if (findings.length) process.exit(1);
  console.log(`owner-coverage passed: files=${files.length}`);
}

if (require.main === module) main();

module.exports = { SCHEMA, maintainedSources, ownerFindings };
