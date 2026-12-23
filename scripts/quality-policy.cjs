"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { productSourceRoots, maintainedToolingFiles, sourceFilesBelow } = require("./source-inventory.cjs");

function filesIn(root, directory, pattern) {
  const location = path.join(root, directory);
  if (!fs.existsSync(location)) return [];
  return fs.readdirSync(location, { withFileTypes: true }).filter(entry => pattern.test(entry.name))
    .map(entry => {
      if (!entry.isFile()) throw Error(`Quality input is not a regular file: ${directory}/${entry.name}`);
      return path.posix.join(directory, entry.name);
    }).sort();
}

function latestReleaseRoot(root) {
  const releases = ["LocalFlowPlugins", "CommunityFlowPlugins"].flatMap(family => {
    const relative = `FlowPlugins/${family}/audio/gpuNormalizeAudio`;
    if (!fs.existsSync(path.join(root, relative))) return [];
    return fs.readdirSync(path.join(root, relative), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => `${relative}/${entry.name}`);
  }).sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }));
  if (!releases.length) throw Error("No tracked GPU Normalize Audio release snapshot found.");
  return releases.at(-1);
}

function buildQualityTasks(root, { skipLocal = false } = {}) {
  const exists = relative => fs.existsSync(path.join(root, relative));
  const release = latestReleaseRoot(root);
  const products = skipLocal ? [] : productSourceRoots.filter(exists);
  const tooling = maintainedToolingFiles(root).filter(file => /\.(?:js|mjs|cjs|py|c|h|cc|cpp|cu|cuh|sh)$/.test(file)
    || path.extname(file) === "");
  const javascript = tooling.filter(file => /\.(?:js|mjs|cjs)$/.test(file)
    && file !== "tools/fabrik/_runner.mjs");
  const maintained = [...products, ...tooling];
  const tasks = [];
  const add = (id, family, command, args, env = {}) => tasks.push({ id, family, command, args, env, needs: [] });
  const bin = name => path.join(root, "node_modules", ".bin", name);
  const jsTargets = [release, ...products, ...javascript];
  // Content-keyed results; ESLint discards entries when its config or version changes.
  add("lint", "lint", bin("eslint"), ["--cache", "--cache-strategy", "content",
    "--cache-location", "node_modules/.cache/eslint/", ...jsTargets]);
  add("structure-release", "source-policy", "python3", ["scripts/source-quality.py", release],
    { SOURCE_QUALITY_MAX_LINES: "1500", SOURCE_QUALITY_MAX_COMPLEXITY: "150" });
  add("structure-maintained", "source-policy", "python3", ["scripts/source-quality.py", ...maintained,
    ...["install.sh", "work/tdarr-owner"].filter(exists)]);
  const arch = (id, targets) => add(id, "architecture", bin("depcruise"),
    [...targets, "--config", ".dependency-cruiser.cjs", "--output-type", "err"]);
  arch("architecture-release", [release]);
  if (products.length) arch("architecture-products", products);
  if (products.length && exists("work/tdarr.d/artifact/plugin_artifacts.py")) {
    add("architecture-artifacts", "architecture", "python3",
      ["-B", "work/tdarr.d/artifact/test_plugin_ownership.py"]);
  }
  if (javascript.length) arch("architecture-operators", javascript);
  // Private checkouts keep the owner registry with their docs; it must cover every maintained source both ways.
  if (!skipLocal && exists("docs")) {
    add("architecture-owners", "architecture", process.execPath, ["scripts/owner-coverage.cjs", "docs/architecture/owners.json"]);
  }
  const clones = (id, targets, formats, lines, tokens, extra = []) => {
    if (!targets.length) throw Error(`Missing clone inputs: ${id}`);
    const args = [...targets, "--no-gitignore", "--format", formats, "--min-lines", String(lines),
      "--min-tokens", String(tokens), "--no-tips", "--fail-on-empty", "--workers", "1", ...extra];
    if (id === "dup-release-js") {
      add(id, "duplication", process.execPath, ["scripts/release-clones.cjs", ...args]);
    } else add(id, "duplication", bin("jscpd"), [...args, "--threshold", "0"]);
  };
  for (const [id, roots] of [["release", [release]], ["products", products]]) {
    if (!roots.length) continue;
    // v5 directory walks honor .ignore even with --no-gitignore. Name the
    // files explicitly so local search preferences cannot hide a product.
    const files = roots.flatMap(item => sourceFilesBelow(root, item));
    const js = files.filter(file => /\.[cm]?js$/.test(file) && !file.includes("/FlowHelpers/"));
    clones(`dup-${id}-js`, js, "javascript", 10, 80, ["--formats-exts", "javascript:js,mjs,cjs"]);
    const runtimes = files.filter(file => file.includes("/runtime/") && /(\.(py|c|h|sh)|\/loudnorm-gpu-source-port)$/.test(file));
    if (runtimes.length) clones(`dup-${id}-runtime`, runtimes, "python,c,bash", 30, 250,
      ["--formats-exts", "c:c,h", "--formats-names", "python:loudnorm-gpu-source-port"]);
    const cuda = files.filter(file => file.includes("/runtime/cuda/") && /\.(cu|cuh|cpp|cc|hpp)$/.test(file));
    if (cuda.length) clones(`dup-${id}-cuda`, cuda, "cpp", 180, 2500, ["--formats-exts", "cpp:cu,cuh,cpp,cc,hpp"]);
  }
  clones("dup-tooling", tooling, "python,bash,javascript", 20, 150,
    ["--ignore", "**/_runner.mjs", "--formats-exts", "javascript:js,mjs,cjs"]);
  const shells = ["scripts/quality-check", "scripts/quality-owner", "install.sh", "work/tdarr", "work/tdarr-owner"]
    .filter(exists).concat(filesIn(root, "work/tdarr.d", /\.sh$/));
  const batchCount = Math.min(4, Math.max(1, Math.ceil(shells.length / 8)));
  const chunkSize = Math.ceil(shells.length / batchCount);
  for (let index = 0; index < batchCount; index += 1) {
    const batch = shells.slice(index * chunkSize, (index + 1) * chunkSize);
    if (!batch.length) continue;
    add(`shell-syntax-${index}`, "syntax", "bash", [
      "-c", 'set -euo pipefail; for file in "$@"; do bash -n "$file"; done', "--", ...batch,
    ]);
  }
  const abi = "src/gpuNormalizeAudio/runtime/bin/gpu/cuda_abi_validation.py";
  if (!skipLocal && exists(abi)) add("cuda-abi", "cuda-abi", "python3", [abi]);
  if (!skipLocal && exists("scripts/generate_pictures.js")) {
    add("pictures-sync", "pictures", process.execPath, ["scripts/generate_pictures.js", "--check"]);
  }
  const staticIds = tasks.map(task => task.id);
  const contracts = (id, command, args, needs = staticIds) => {
    add(id, "contracts", command, args);
    tasks.at(-1).needs = [...needs];
  };
  // Self-contained policy/contract tests do not wait on unrelated slow static tasks.
  contracts("contracts-quality", process.execPath, ["--test", "scripts/quality-contracts.test.js", "scripts/quality-policy.test.cjs"], []);
  if (exists("tools/fabrik/_fabrik-tools.test.mjs")) {
    contracts("contracts-fabrik", process.execPath, ["--test", "tools/fabrik/_fabrik-tools.test.mjs"]);
    contracts("fabrik-package-smoke", "tools/fabrik/dev-smoke", []);
  }
  if (!skipLocal) {
    for (const name of ["audio-rejection", "mp4-chapter", "pipeline-lifecycle", "pipeline-in-place", "pipeline-media", "measurement-store"]) {
      const file = `work/${name}.test.mjs`;
      if (exists(file)) contracts(`contracts-${name}`, process.execPath, ["--test", file]);
    }
  }
  return tasks;
}

function parseQualityOptions(args) {
  const options = { phase: "all", family: null };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    if (seen.has(flag)) throw Error(`Duplicate quality selector: ${flag}`);
    seen.add(flag);
    if (flag === "--phase" && ["all", "static", "contracts"].includes(value)) options.phase = value;
    else if (flag === "--family" && ["lint", "architecture", "source-policy", "cuda-abi"].includes(value)) options.family = value;
    else throw Error("Expected --phase all|static|contracts or --family lint|architecture|source-policy|cuda-abi");
  }
  if (options.family && options.phase !== "all") throw Error("Quality family and phase are separate selectors");
  return options;
}

function selectQualityTasks(tasks, options) {
  const selected = tasks.filter(task => options.family ? task.family === options.family
    : options.phase === "all" || (task.family === "contracts") === (options.phase === "contracts"));
  if (!selected.length) throw Error("Quality selection has no runnable checks");
  const ids = new Set(selected.map(task => task.id));
  return selected.map(task => ({ ...task, needs: task.needs.filter(id => ids.has(id)) }));
}

function checkedTestCount(task, { stdout, stderr }, { releaseOnly = false } = {}) {
  if (task.args[0] === "--test") {
    const summary = /(?:^|\n)# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped (\d+)\n# todo 0\n# duration_ms [\d.]+\s*$/.exec(stdout);
    if (summary) {
      const [, tests, passed, skipped] = summary.map(Number);
      if (passed > 0 && passed + skipped === tests && (skipped === 0 || (releaseOnly && task.id === "contracts-quality"))) return passed;
    }
  } else if (task.args.includes("unittest") || task.id === "architecture-artifacts" || task.id.startsWith("py-test_")) {
    const summary = /(?:^|\n)Ran ([1-9]\d*) tests? in [\d.]+s\n\nOK\s*$/.exec(stderr);
    if (summary) return Number(summary[1]);
  } else return 0;
  throw Error(`${task.id}: empty, incomplete or skipped test result`);
}

exports.buildQualityTasks = buildQualityTasks;
exports.parseQualityOptions = parseQualityOptions;
exports.selectQualityTasks = selectQualityTasks;
exports.checkedTestCount = checkedTestCount;
