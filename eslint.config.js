"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sonarjs = require("eslint-plugin-sonarjs");
const globals = require("globals");
const maintainedRules = {
  "no-undef": "error",
  "max-lines": ["error", { "max": 1000, "skipBlankLines": true, "skipComments": true }],
  "sonarjs/cognitive-complexity": ["error", 45],
  "sonarjs/no-identical-functions": "error",
};

function latestReleaseGlob(root) {
  const releases = ["LocalFlowPlugins", "CommunityFlowPlugins"].flatMap((family) => {
    const relative = `FlowPlugins/${family}/audio/gpuNormalizeAudio`;
    const base = path.join(root, relative);
    if (!fs.existsSync(base)) return [];
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${relative}/${entry.name}`);
  }).sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }));
  return releases.length ? [`${releases.at(-1)}/**/*.js`] : [];
}

const latestReleaseFiles = latestReleaseGlob(__dirname);

module.exports = [
  ...(latestReleaseFiles.length ? [{
    files: latestReleaseFiles,
    ignores: ["**/node_modules/**"],
    languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: globals.node },
    plugins: { sonarjs },
    rules: {
      "max-lines": ["error", { "max": 1000, "skipBlankLines": true, "skipComments": true }],
      "sonarjs/cognitive-complexity": ["error", 75],
    },
  }] : []),
  {
    files: ["src/**/*.js", "scripts/**/*.js", "scripts/**/*.cjs", "work/**/*.js", "work/**/*.cjs", "tools/**/*.cjs"],
    languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: globals.node },
    plugins: { sonarjs },
    rules: maintainedRules,
  },
  {
    files: ["tools/**/*.mjs", "scripts/**/*.mjs", "work/*.mjs", "work/tests/*.mjs", "work/tdarr.d/**/*.mjs"],
    // Generated standard runner is qualified by its template SHA and standalone contracts.
    ignores: ["tools/fabrik/_runner.mjs"],
    languageOptions: {
      ecmaVersion: 2022, sourceType: "module",
      globals: { ...globals.nodeBuiltin, WebSocket: "readonly" },
    },
    plugins: { sonarjs },
    rules: maintainedRules,
  },
];
