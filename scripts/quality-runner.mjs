#!/usr/bin/env node

import path from 'node:path'
import process from 'node:process'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildQualityTasks, parseQualityOptions, selectQualityTasks, checkedTestCount } from './quality-policy.cjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const options = parseQualityOptions(process.argv.slice(2))
const releaseOnly = process.env.QUALITY_SKIP_LOCAL_SOURCE === '1'
const tasks = selectQualityTasks(buildQualityTasks(root, { skipLocal: releaseOnly }), options)
for (const task of tasks) {
  const result = spawnSync(task.command, task.args, {
    cwd: root, env: { ...process.env, ...task.env }, encoding: 'utf8', timeout: 300000,
    maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL',
  })
  if (result.error || result.status !== 0) {
    process.stderr.write(`quality FAIL: ${task.id}\n${result.stdout || ''}${result.stderr || ''}${result.error?.message || ''}\n`)
    process.exit(1)
  }
  checkedTestCount(task, result, { releaseOnly })
}
process.stdout.write(`quality: serial ${options.family || options.phase} passed tasks=${tasks.length}\n`)
