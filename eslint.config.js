"use strict";

const sonarjs = require("eslint-plugin-sonarjs");
const globals = require("globals");
const maintainedRules = {
  "no-undef": "error",
  "max-lines": ["error", { "max": 1000, "skipBlankLines": true, "skipComments": true }],
  "sonarjs/cognitive-complexity": ["error", 45],
  "sonarjs/no-identical-functions": "error",
};

module.exports = [
  {
    files: ["FlowPlugins/**/*.js"],
    ignores: ["**/node_modules/**"],
    languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: globals.node },
    plugins: { sonarjs },
    rules: {
      "max-lines": ["error", { "max": 1000, "skipBlankLines": true, "skipComments": true }],
      "sonarjs/cognitive-complexity": ["error", 75],
    },
  },
  {
    files: ["src/**/*.js", "scripts/**/*.js", "scripts/**/*.cjs", "work/**/*.js", "work/**/*.cjs", "tools/**/*.cjs"],
    languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: globals.node },
    plugins: { sonarjs },
    rules: maintainedRules,
  },
  {
    files: ["tools/**/*.mjs", "scripts/**/*.mjs", "work/*.mjs", "work/tdarr.d/**/*.mjs"],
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
