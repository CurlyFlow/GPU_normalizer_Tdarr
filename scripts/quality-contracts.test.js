"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawn, spawnSync } = require("node:child_process");
const { productSourceRoots, tdarrToolDomains } = require("./source-inventory.cjs");

function spawnAsync(command, args, { cwd = repoRoot, input, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const repoRoot = path.resolve(__dirname, "..");
const sourceRoot = process.env.QUALITY_SKIP_LOCAL_SOURCE === "1"
  ? path.join(repoRoot, ".quality-source-not-present")
  : path.join(repoRoot, "src/gpuNormalizeAudio");

test("private operators, media evidence and docs stay outside public Git", () => {
  const paths = ["private/mediaPipelineHelper/fixture.js", "tools/private-fixture.mjs", "docs/private-fixture.md",
    "work/private-media-fixture.mkv", "work/rollout/private-fixture.json", ".agents/private-fixture.json"];
  const result = spawnSync("git", ["check-ignore", "--", ...paths],
    { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), paths);
});

test("release privacy scan does not skip binary artifacts", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-contract-"));
  const options = {
    cwd: repoRoot, encoding: "utf8",
    env: { ...process.env, PRIVACY_ENV_FILE: path.join(temporary, ".env.fixture"), PRIVACY_EXTRA_TERMS: "" },
  };
  try {
    const artifact = path.join(temporary, "fixture.so");
    fs.writeFileSync(artifact, Buffer.from("\0password=fixture-not-a-secret\0"));
    const result = spawnSync("python3", ["scripts/release_snapshot_policy.py", "scan", temporary], options);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /private-term scan failed/);
    fs.writeFileSync(artifact, Buffer.from("\0ordinary native payload\0"));
    const clean = spawnSync("python3", ["scripts/release_snapshot_policy.py", "scan", temporary], options);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("a source listing made while a build runs leaves compiler output in flight out", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "source-listing-contract-"));
  const list = () => spawnSync("python3", ["scripts/release_snapshot_policy.py", "list-source", temporary, "plugin"],
    { cwd: repoRoot, encoding: "utf8" });
  try {
    fs.mkdirSync(path.join(temporary, "runtime/bin"), { recursive: true });
    fs.writeFileSync(path.join(temporary, "index.js"), "");
    fs.writeFileSync(path.join(temporary, "runtime/bin/aac_encode_mt"), "");
    const settled = list();
    assert.equal(settled.status, 0, settled.stderr);
    // runtime_artifacts.temp_path_for: a sibling mkstemp name of a generated artifact.
    fs.writeFileSync(path.join(temporary, "runtime/bin/.aac_encode_mt.hwqc2ocd"), "");
    const building = list();
    assert.equal(building.status, 0, building.stderr);
    assert.equal(building.stdout, settled.stdout);
    for (const foreign of ["runtime/bin/.aac_encode_mt.bad", "runtime/bin/.notes.hwqc2ocd", ".aac_encode_mt.hwqc2ocd"]) {
      fs.writeFileSync(path.join(temporary, foreign), "");
      const refused = list();
      assert.equal(refused.status, 1, foreign);
      assert.match(refused.stderr, /outside release managed-file policy/);
      fs.rmSync(path.join(temporary, foreign));
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("release privacy scan blocks full release names and redacts local env terms", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-env-contract-"));
  const scanDir = path.join(temporary, "payload");
  const envFile = path.join(temporary, ".env.fixture");
  const payload = path.join(scanDir, "sample.txt");
  const runScan = (env) => spawnSync("python3", ["scripts/release_snapshot_policy.py", "scan", scanDir],
    { cwd: repoRoot, encoding: "utf8", env });
  try {
    fs.mkdirSync(scanDir, { recursive: true });
    fs.writeFileSync(envFile, "PRIVACY_EXTRA_TERMS=secretLocalHostFixture\n");
    const env = { ...process.env, PRIVACY_ENV_FILE: envFile, PRIVACY_EXTRA_TERMS: "" };
    fs.writeFileSync(payload, "Generic 2160p WEBRip and S01E02 notes are fine.\n");
    assert.equal(runScan(env).status, 0);
    fs.writeFileSync(payload, "Example.Title.2160p.WEBRip.H265-RLSGROUP\n");
    assert.equal(runScan(env).status, 1);
    fs.writeFileSync(payload, "connecting to secretLocalHostFixture\n");
    const envHit = runScan(env);
    assert.equal(envHit.status, 1);
    assert.doesNotMatch(envHit.stderr, /secretLocalHostFixture/);
    assert.match(envHit.stderr, /local-env-term \(redacted\)/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("release manifest producer stays pinned at the public validation boundary", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-manifest-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "index.js"), "module.exports = {};\n");
  const run = (...args) => spawnSync("python3", ["-B", ...args], {
    cwd: repoRoot, encoding: "utf8",
  });
  const location = "fixture/1.2.3";
  const manifestPath = path.join(root, "release-manifest.json");
  const write = run("scripts/release_manifest.py", "write", "1.2.3", location, root);
  assert.equal(write.status, 0, write.stderr);
  const validate = () => run("scripts/validate-release-manifest", manifestPath, "1.2.3", root, location, "0");
  const accepted = validate();
  assert.equal(accepted.status, 0, accepted.stderr);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.generatedBy = "another-producer.v1";
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const rejected = validate();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /generatedBy mismatch/);
});

test("a tuple release manifest names its proven helper root and refuses any other shape", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-manifest-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "index.js"), "module.exports = {};\n");
  const run = (...args) => spawnSync("python3", ["-B", ...args], { cwd: repoRoot, encoding: "utf8" });
  const manifestPath = path.join(root, "release-manifest.json");
  const helper = "FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/0.1.0";
  const write = run("scripts/release_manifest.py", "write", "1.2.3", "fixture/1.2.3", root, "--helper-root", helper);
  assert.equal(write.status, 0, write.stderr);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).helperRoot, helper);
  const validate = () => run("scripts/validate-release-manifest", manifestPath, "1.2.3", root, "fixture/1.2.3", "0");
  assert.equal(validate().status, 0);
  for (const invalid of ["../escape", `${helper}/..`, 7]) {
    fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, "utf8")), helperRoot: invalid }));
    assert.match(validate().stderr, /helperRoot is invalid/);
  }
  const refused = run("scripts/release_manifest.py", "write", "1.2.3", "fixture/1.2.3", root, "--helper-root", "../x");
  assert.notEqual(refused.status, 0);
});

test("owner registry gate refuses unowned, missing and doubly owned sources", () => {
  const { SCHEMA, ownerFindings } = require("./owner-coverage.cjs");
  const registry = (domains) => ({ schema: SCHEMA, domains });
  const files = ["src/a.js", "src/b.js"];
  assert.deepEqual(ownerFindings(registry({ core: { purpose: "core", files } }), files), []);
  assert.deepEqual(ownerFindings(registry({ core: { purpose: "core", files: ["src/a.js"] } }), files),
    ["owners: src/b.js has no owner domain"]);
  assert.deepEqual(ownerFindings(registry({ core: { purpose: "core", files: [...files, "src/gone.js"] } }), files),
    ["owners: src/gone.js is registered but not a maintained source on disk"]);
  assert.deepEqual(ownerFindings(registry({ a: { purpose: "a", files }, b: { purpose: "b", files: ["src/b.js"] } }), files),
    ["owners: src/b.js is owned by a and b"]);
  assert.match(ownerFindings({ domains: {} }, files)[0], /schema/);
  assert.match(ownerFindings(registry({ Bad: { purpose: "", files } }), files)[0], /needs a purpose and files/);
});

test.describe("concurrent static tool contracts", { concurrency: true }, () => {
  test("source lint rejects unresolved context fields and permits real Node globals", async () => {
    const eslint = path.join(repoRoot, "node_modules/eslint/bin/eslint.js");
    const cases = [
      ["module.exports = missingProcessingContext;", 1],
      ["module.exports = () => clearTimeout(setTimeout(() => {}, 1));", 0],
    ];
    const results = await Promise.all(cases.map(([input]) =>
      spawnAsync(process.execPath, [eslint, "--stdin", "--stdin-filename", "src/gpuNormalizeAudio/lib/lintFixture.js"],
        { cwd: repoRoot, input })));
    results.forEach((result, index) => {
      const expected = cases[index][1];
      assert.equal(result.status, expected, result.stdout + result.stderr);
      if (expected) assert.match(result.stdout, /no-undef/);
    });
  });

  test("maintained ESM lint rejects unresolved names and permits Node builtins", async () => {
    const eslint = path.join(repoRoot, "node_modules/eslint/bin/eslint.js");
    const files = ["tools/lintFixture.mjs", "scripts/lintFixture.mjs", "work/tdarr.d/lintFixture.mjs"];
    const inputs = [
      ["export const value = missingOperationContext;", 1],
      ["export const value = new URL('file:///'); clearTimeout(setTimeout(() => {}, 1));", 0],
    ];
    const cases = files.flatMap((file) => inputs.map(([input, expected]) => ({ file, input, expected })));
    const results = await Promise.all(cases.map(({ file, input }) =>
      spawnAsync(process.execPath, [eslint, "--stdin", "--stdin-filename", file], { cwd: repoRoot, input })));
    results.forEach((result, index) => {
      const { file, expected } = cases[index];
      assert.equal(result.status, expected, `${file}: ${result.stdout}${result.stderr}`);
      if (expected) assert.match(result.stdout, /no-undef/);
    });
  });

  test("dependency owner rules reject reverse imports but allow shared policy", { skip: !fs.existsSync(sourceRoot) }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ownership-contract-"));
    const depcruise = path.join(repoRoot, "node_modules/.bin/depcruise");
    const config = path.join(repoRoot, ".dependency-cruiser.cjs");
    const cases = [
      ["outputMux", "pluginProcessingContext", "output-data-and-command-policy-stay-below-orchestration"],
      ["outputMux", "audioInputDefaults", null],
      ["audioInputDefaults", "pluginProcessingContext", "output-data-and-command-policy-stay-below-orchestration"],
      ["splitStatsCoordinator", "pairedApplyCoordinator", "stats-does-not-own-processing-or-publication"],
      ["pairedApplyCoordinator", "cpuLoudnormScheduler", "paired-apply-does-not-own-stats-scheduling"],
      ["pairedApplyMeasurement", "cpuLoudnormTelemetry", null],
      ["pairedApplySplitStats", "splitStatsPolicy", null],
    ];
    try {
      const caseChecks = cases.map(async ([owner, dependency, violation], index) => {
        const caseRoot = path.join(root, `case-${index}`);
        const lib = path.join(caseRoot, "src/gpuNormalizeAudio/lib");
        fs.mkdirSync(lib, { recursive: true });
        fs.writeFileSync(path.join(lib, `${owner}.js`), `module.exports = require("./${dependency}");\n`);
        fs.writeFileSync(path.join(lib, `${dependency}.js`), "module.exports = {};\n");
        const result = await spawnAsync(process.execPath, [
          depcruise, "src/gpuNormalizeAudio/lib", "--config", config, "--output-type", "err",
        ], { cwd: caseRoot });
        assert.equal(result.status, violation ? 1 : 0, `${result.stdout}\n${result.stderr}`);
        if (violation) assert.match(`${result.stdout}\n${result.stderr}`, new RegExp(violation));
      });
      const helperCheck = async (includeForbidden) => {
        const caseRoot = path.join(root, includeForbidden ? "helper-rejected" : "helper-accepted");
        const lib = path.join(caseRoot, "src/gpuNormalizeAudio/lib");
        const helper = path.join(caseRoot, "src/mediaPipelineHelper/lib");
        const runtime = path.join(caseRoot, "src/gpuNormalizeAudio/runtime");
        fs.mkdirSync(lib, { recursive: true });
        fs.mkdirSync(helper, { recursive: true });
        fs.mkdirSync(runtime, { recursive: true });
        fs.writeFileSync(path.join(lib, "sharedPolicy.js"), "module.exports = {};\n");
        fs.writeFileSync(path.join(helper, "ordinaryPolicy.js"),
          "module.exports = require('../../gpuNormalizeAudio/lib/sharedPolicy');\n");
        if (includeForbidden) {
          fs.writeFileSync(path.join(runtime, "ordinaryConsumer.js"),
            "module.exports = require('../../mediaPipelineHelper/lib/ordinaryPolicy');\n");
        }
        const result = await spawnAsync(process.execPath, [
          depcruise, "src", "--config", config, "--output-type", "err",
        ], { cwd: caseRoot });
        if (includeForbidden) {
          assert.equal(result.status, 1, result.stdout + result.stderr);
          assert.match(result.stdout + result.stderr, /normalizer-must-not-import-helper-policy/);
        } else {
          assert.equal(result.status, 0, result.stdout + result.stderr);
        }
      };
      await Promise.all([...caseChecks, helperCheck(true), helperCheck(false)]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function filesBelow(root, extension) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function ownersOf(root, extension, pattern) {
  return filesBelow(root, extension)
    .filter((file) => pattern.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file));
}

// A stopwatch inside a test measures how busy the machine is. Whether something hangs is
// decided once, by the gate's limit per task; only an expiry that is itself under test stays.
test("tests carry no process stopwatch of their own", () => {
  const script = /\btimeout:\s*(\d[\d_]*)/g;
  const python = /(?:subprocess\.\w+\((?:[^()]|\([^()]*\))*?|\.(?:communicate|wait|join)\(\s*)timeout=(\d+)/g;
  const shallow = (root, extension) => {
    const dir = path.join(repoRoot, root);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith(extension)).map((name) => path.join(dir, name));
  };
  const offenders = [];
  // Scan declared test folders shallowly so sibling mkdtemp scratch folders under work/ never race ENOENT.
  const tdarrDirs = ["work/tdarr.d", ...tdarrToolDomains(repoRoot)];
  for (const [root, extension, isTest, limit, unit] of [
    ["scripts", ".js", /\.test\.js$/, script, 1],
    ["scripts", ".cjs", /\.test\.cjs$/, script, 1],
    ["tools", ".mjs", /\.test\.mjs$/, script, 1],
    ["work/tests", ".mjs", /\.test\.mjs$/, script, 1],
    ["work/tests", ".py", /test_[^/]+\.py$/, python, 1000],
    ...tdarrDirs.flatMap((dir) => [
      [dir, ".mjs", /test_[^/]+\.mjs$/, script, 1],
      [dir, ".py", /test_[^/]+\.py$/, python, 1000],
    ]),
  ]) {
    for (const file of shallow(root, extension)) {
      if (!isTest.test(file)) continue;
      for (const match of fs.readFileSync(file, "utf8").matchAll(limit)) {
        if (Number(match[1].replaceAll("_", "")) * unit > 200) offenders.push(`${path.relative(repoRoot, file)}: timeout ${match[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("every checked JavaScript tree is acyclic", () => {
  const candidates = [
    "FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio",
    "FlowPlugins/CommunityFlowPlugins/audio/gpuNormalizeAudio",
  ].flatMap((rel) => {
    const base = path.join(repoRoot, rel);
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ version: entry.name, dir: path.join(base, entry.name) }));
  }).sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  const latestReleaseDir = candidates.at(-1)?.dir;
  const currentRoots = process.env.QUALITY_SKIP_LOCAL_SOURCE === "1" ? []
    : productSourceRoots.map(relative => path.join(repoRoot, relative));
  for (const root of [latestReleaseDir, ...currentRoots].filter((dir) => dir && fs.existsSync(dir))) {
    const files = filesBelow(root, ".js");
    const graph = new Map(files.map((file) => [file, []]));
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/require\(["'](\.[^"']+)["']\)/g)) {
        const base = path.resolve(path.dirname(file), match[1]);
        const dependency = fs.existsSync(`${base}.js`) ? `${base}.js` : path.join(base, "index.js");
        if (graph.has(dependency)) graph.get(file).push(dependency);
      }
    }
    const visiting = new Set();
    const visited = new Set();
    function visit(file) {
      assert(!visiting.has(file), `JavaScript dependency cycle through ${path.relative(root, file)}`);
      if (visited.has(file)) return;
      visiting.add(file);
      graph.get(file).forEach(visit);
      visiting.delete(file);
      visited.add(file);
    }
    files.forEach(visit);
  }
});

test("local runtime policies and exact helpers have one owner", { skip: !fs.existsSync(sourceRoot) }, () => {
  const jsRoot = path.join(sourceRoot, "lib");
  const pyRoot = path.join(sourceRoot, "runtime/bin");
  const cudaRoot = path.join(sourceRoot, "runtime");
  assert.deepEqual(ownersOf(jsRoot, ".js", /LOUDNORM_GPU_ORIGINAL_STATS_AFTER_CPU/), ["split/splitStatsPolicy.js"]);
  assert.deepEqual(ownersOf(jsRoot, ".js", /LOUDNORM_GPU_FIRST_PASS_ORIGINAL_ONLY/), ["plugin/pluginConfig.js"]);
  assert.deepEqual(ownersOf(jsRoot, ".js", /^function intNum\(/m), ["common.js"]);
  assert.deepEqual(ownersOf(jsRoot, ".js", /^function niceCommand\(/m), ["common.js"]);
  assert.deepEqual(ownersOf(pyRoot, ".py", /^def copy_device_array\(/m), ["gpu/cuda_driver.py"]);
  assert.deepEqual(ownersOf(cudaRoot, ".py", /^def read_cuda_source_with_local_includes\(/m), ["bin/gpu/cuda_abi_validation.py"]);
});

test("local paired apply, feedback, and config boundaries stay structured", { skip: !fs.existsSync(sourceRoot) }, () => {
  const paired = fs.readFileSync(path.join(sourceRoot, "lib/paired/pairedApplyConfig.js"), "utf8");
  const feedback = fs.readFileSync(path.join(sourceRoot, "runtime/bin/feedback/feedback_modes.py"), "utf8");
  const runtimeConfig = fs.readFileSync(path.join(sourceRoot, "runtime/bin/config/runtime_config.py"), "utf8");
  assert.doesNotMatch(paired, /pairStereoFallbackApply[A-Z]/);
  assert.match(feedback, /class FeedbackLaunchPlan:/);
  assert.match(feedback, /class FeedbackApplyMode\(Enum\):/);
  assert.doesNotMatch(runtimeConfig, /setattr\(self,/);
  assert.doesNotMatch(runtimeConfig, /def __getattr__\(/);
});

test("installed Python runtime does not create updater-blocking bytecode", { skip: !fs.existsSync(sourceRoot) }, () => {
  const entrypoint = fs.readFileSync(path.join(sourceRoot, "runtime/bin/loudnorm-gpu-source-port"), "utf8");
  const disableBytecode = entrypoint.indexOf("sys.dont_write_bytecode = True");
  const firstLocalImport = entrypoint.indexOf("from cuda_buffers import");
  assert.ok(disableBytecode >= 0);
  assert.ok(firstLocalImport > disableBytecode);
});



test("source size gate checks explicit files and rejects missing inputs", { skip: !fs.existsSync(sourceRoot) }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-size-contract-"));
  const file = path.join(root, "fixture.mjs");
  const run = (...inputs) => spawnSync("python3", [path.join(repoRoot, "scripts/source-quality.py"), ...inputs], {
    cwd: repoRoot, encoding: "utf8",
    env: { ...process.env, SOURCE_QUALITY_MAX_LINES: "1000" },
  });
  try {
    fs.writeFileSync(file, "export const value = 1;\n");
    assert.equal(run(file).status, 0);
    assert.equal(run(file, path.join(root, "missing.js")).status, 1);
    fs.writeFileSync(file, "// fixture\n".repeat(1000));
    assert.equal(run(file).status, 0);
    fs.writeFileSync(file, "// fixture\n".repeat(1001));
    const oversized = run(file);
    assert.equal(oversized.status, 1);
    assert.match(oversized.stderr, /exceeds 1000/);
    const launcher = path.join(root, "launcher");
    fs.writeFileSync(launcher, "# fixture\n".repeat(1001));
    assert.equal(run(launcher).status, 1, "Explicit extensionless launchers must obey the same size ceiling");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pictures UI manifest detects audio/helper UI schema, version, and PNG drift selectively", { skip: !fs.existsSync(sourceRoot) }, () => {
  const {
    REQUIRED_TDARR_SCREENSHOTS,
    AUDIO_SCREENSHOTS,
    HELPER_SCREENSHOTS,
    inspectPicturesState,
    writeUiManifest,
  } = require("./generate_pictures");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pictures-manifest-contract-"));
  try {
    fs.copyFileSync(path.join(repoRoot, "pictures/performance.svg"), path.join(root, "performance.svg"));
    for (const name of REQUIRED_TDARR_SCREENSHOTS) {
      fs.writeFileSync(path.join(root, name), Buffer.alloc(2048, name.charCodeAt(6)));
    }
    const baseUi = { releaseVersion: "1.2.10", audioUiSha256: "a".repeat(64), helperUiSha256: "b".repeat(64) };
    writeUiManifest(null, { picturesDir: root, uiHashes: baseUi });

    const clean = inspectPicturesState(null, { picturesDir: root, uiHashes: baseUi });
    assert.equal(clean.screenshotsStale, false);
    assert.deepEqual(clean.staleScreenshots, []);

    const audioDrift = inspectPicturesState(null, {
      picturesDir: root, uiHashes: { ...baseUi, audioUiSha256: "c".repeat(64) },
    });
    assert.equal(audioDrift.screenshotsStale, true);
    assert.equal(audioDrift.audioUiChanged, true);
    assert.equal(audioDrift.helperUiChanged, false);
    assert.deepEqual(audioDrift.staleScreenshots, AUDIO_SCREENSHOTS);

    const helperDrift = inspectPicturesState(null, {
      picturesDir: root, uiHashes: { ...baseUi, helperUiSha256: "d".repeat(64) },
    });
    assert.equal(helperDrift.screenshotsStale, true);
    assert.equal(helperDrift.audioUiChanged, false);
    assert.equal(helperDrift.helperUiChanged, true);
    assert.deepEqual(helperDrift.staleScreenshots, HELPER_SCREENSHOTS);

    fs.writeFileSync(path.join(root, "tdarr-flow-standalone.png"), Buffer.alloc(2048, 0xff));
    const pngDrift = inspectPicturesState(null, { picturesDir: root, uiHashes: baseUi });
    assert.equal(pngDrift.screenshotsStale, true);
    assert.deepEqual(pngDrift.modifiedScreenshots, ["tdarr-flow-standalone.png"]);
    assert.deepEqual(pngDrift.staleScreenshots, ["tdarr-flow-standalone.png"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("performance.svg dynamically renders the README benchmark baseline column label", () => {
  const { parsePerformanceDeltaLabel, buildPictureMap } = require("./generate_pictures");
  const sampleReadme = [
    "[![Latest Release](https://example.invalid/badge/release-v1.2.13-blue)](release-notes/1.2.13.md)",
    "| Length | CPU Reference | GPU `1.2.13` | Speed vs CPU | vs `1.2.8` | Result |",
    "| --- | ---: | ---: | ---: | ---: | --- |",
    "| **60 min** | `1402.7s` | **`247.8s`** | **`5.660x`** | `-38.0%` | 466% faster |",
  ].join("\n");
  assert.equal(parsePerformanceDeltaLabel(sampleReadme), "vs 1.2.8");
  const svg = buildPictureMap(sampleReadme)["performance.svg"];
  assert.match(svg, /-38\.0% vs 1\.2\.8 · 100% parity/);
  assert.doesNotMatch(svg, /vs prev/);
  // A release without a new benchmark keeps the measured version on the chart.
  const later = buildPictureMap(sampleReadme.replace("release-v1.2.13-", "release-v1.2.14-"))["performance.svg"];
  assert.match(later, /GPU Normalize Audio v1\.2\.13 vs\. Tdarr CPU/);
  assert.doesNotMatch(later, /v1\.2\.14/);
});
