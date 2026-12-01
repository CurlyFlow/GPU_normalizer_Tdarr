"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { buildQualityTasks, parseQualityOptions, selectQualityTasks } = require("./quality-policy.cjs");
const { productSourceRoots, sourceFilesBelow, tdarrGeneratedArtifacts } = require("./source-inventory.cjs");

const root = path.resolve(__dirname, "..");

test("one policy covers both product roots and all maintained tooling", () => {
  const tasks = buildQualityTasks(root);
  const lint = tasks.find(task => task.id === "lint");
  const structure = tasks.find(task => task.id === "structure-maintained");
  const architecture = tasks.find(task => task.id === "architecture-products");
  for (const source of productSourceRoots) {
    for (const task of [lint, structure, architecture]) assert.ok(task.args.includes(source), `${task.id}: ${source}`);
  }
  for (const source of ["scripts/quality-policy.cjs", "tools/tdarr-local-check.mjs",
    "work/tdarr.d/dev_native_runtime.mjs", "work/compare/main.js"]) {
    if (!fs.existsSync(path.join(root, source))) continue;
    assert.ok(lint.args.includes(source), source);
    assert.ok(structure.args.includes(source), source);
  }
  assert.ok(structure.args.includes("install.sh"));
  assert.ok(tasks.some(task => task.family === "syntax" && task.args.includes("install.sh")));
  assert.ok(tasks.filter(task => task.family === "syntax").every(task => task.args.length === 2));
});

test("maintained-tooling admission never traverses relocated runtime fixtures", t => {
  const directory = fs.mkdtempSync(path.join(root, "work", "quality-inventory-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const release = "FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio/1.0.0";
  for (const name of [release, "scripts", "tools/fabrik", "work/tdarr.d", "work/compare"]) {
    fs.mkdirSync(path.join(directory, name), { recursive: true });
  }
  const source = "work/tdarr.d/owner.mjs";
  fs.writeFileSync(path.join(directory, source), "export const owner = true;\n");
  const fixture = path.join(directory, "work/tdarr.d/two plugins relocated/generated");
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, "not-maintained.js"), "unresolvedGeneratedFixture();\n");
  const tasks = buildQualityTasks(directory);
  for (const id of ["lint", "structure-maintained", "architecture-operators", "dup-tooling"]) {
    const args = tasks.find(task => task.id === id).args;
    assert.ok(args.includes(source), `${id} must name the actual maintained file`);
    assert.ok(!args.includes("work/tdarr.d"), `${id} must not discover runtime output recursively`);
    assert.ok(!args.some(arg => arg.includes("relocated")), `${id} must exclude generated runtime fixtures`);
  }
  fs.rmSync(path.dirname(fixture), { recursive: true });
  assert.deepEqual(buildQualityTasks(directory), tasks, "Deleting owned fixture output cannot change static inputs");
});

test("every expensive quality contract waits for every static admission check", () => {
  const tasks = buildQualityTasks(root);
  const staticIds = tasks.filter(task => task.family !== "contracts").map(task => task.id);
  assert.ok(staticIds.length > 0);
  for (const task of tasks.filter(item => item.family === "contracts")) {
    assert.deepEqual(task.needs, staticIds);
  }
  const selected = selectQualityTasks(tasks, parseQualityOptions(["--phase", "contracts"]));
  assert.ok(selected.length);
  assert.ok(selected.every(task => task.needs.length === 0 && task.family === "contracts"));
  assert.ok(selectQualityTasks(tasks, parseQualityOptions(["--phase", "static"]))
    .every(task => task.family !== "contracts"));
});

test("artifact preflight may remove exact builder scratch without changing maintained input identity", t => {
  const directory = fs.mkdtempSync(path.join(root, "work", "artifact-inputs-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = "src/gpuNormalizeAudio";
  const retained = [];
  for (const output of tdarrGeneratedArtifacts) {
    const parent = path.dirname(output), name = path.basename(output);
    fs.mkdirSync(path.join(directory, parent), { recursive: true });
    const scratch = path.posix.join(parent, `.${name}.a1b2c3d4`);
    fs.writeFileSync(path.join(directory, scratch), "", { mode: 0o600 });
    for (const adjacent of [`.${name}.source.js`, `.${name}.bad`, `${name}.c`]) {
      const file = path.posix.join(parent, adjacent);
      fs.writeFileSync(path.join(directory, file), "retain");
      retained.push(file);
    }
  }
  assert.deepEqual(sourceFilesBelow(directory, source), retained.sort());
  const link = path.join(directory, "src/gpuNormalizeAudio/runtime/bin/.aac_encode_mt.abc12345");
  fs.symlinkSync(path.join(directory, retained[0]), link);
  assert.throws(() => sourceFilesBelow(directory, source), /symlink/);
});

test("standalone families use the same descriptors and reject invalid selectors", () => {
  const tasks = buildQualityTasks(root);
  for (const family of ["lint", "architecture", "source-policy", "cuda-abi"]) {
    const selected = selectQualityTasks(tasks, parseQualityOptions(["--family", family]));
    assert.ok(selected.every(task => task.family === family));
    for (const task of selected) assert.deepEqual(task.args, tasks.find(item => item.id === task.id).args);
  }
  for (const args of [["--unknown"], ["--phase"], ["--phase", "watch"],
    ["--phase", "all", "--phase", "static"], ["--family", "lint", "--phase", "static"]]) {
    assert.throws(() => parseQualityOptions(args));
  }
  assert.throws(() => selectQualityTasks([], parseQualityOptions([])), /no runnable/);
});

test("release-only quality keeps archived validation without claiming source checks", () => {
  const tasks = buildQualityTasks(root, { skipLocal: true });
  assert.ok(tasks.find(task => task.id === "structure-release"));
  assert.equal(tasks.some(task => task.id === "architecture-products"), false);
  assert.equal(tasks.some(task => task.id === "cuda-abi"), false);
  assert.equal(tasks.some(task => task.id === "pictures-sync"), false);
  assert.ok(tasks.find(task => task.id === "contracts-quality"));
});

test("tooling clone checks detect complete duplicated ESM files", t => {
  const directory = fs.mkdtempSync(path.join(root, "work", "clone-contract-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const body = Array.from({ length: 30 }, (_, index) => `export const value${index} = ${index} + ${index + 1};`).join("\n");
  for (const name of ["first.mjs", "second.mjs"]) fs.writeFileSync(path.join(directory, name), body);
  const task = buildQualityTasks(root).find(item => item.id === "dup-tooling");
  const flags = task.args.slice(task.args.indexOf("--no-gitignore"));
  const result = spawnSync(task.command, [directory, ...flags], {
    cwd: root, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /clone|duplication/i);
});
