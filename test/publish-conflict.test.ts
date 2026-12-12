/**
 * The classifier that decides whether a failed `npm publish` may be retried.
 *
 * `prepublishOnly` runs the whole gate, so the captured output includes test
 * names. A classifier that searches the text for "409" would call every
 * failure a conflict — including an expired token and a red gate — and spend
 * the full wait before failing anyway. These cases pin the boundary.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/publish-conflict.mjs', import.meta.url))

function isConflict(output: string): boolean {
  try {
    execFileSync(process.execPath, [script], { input: output, stdio: ['pipe', 'ignore', 'ignore'] })
    return true
  } catch {
    return false
  }
}

test('a 409 from npm is a conflict', () => {
  const output = [
    'npm error code E409',
    'npm error 409 Conflict - PUT https://registry.npmjs.org/dsh-boost - cannot publish over 0.5.2',
    'npm error You cannot publish over the previously published versions: 0.5.2.',
  ].join('\n')
  assert.equal(isConflict(output), true)
})

test('the older E403 wording for an existing version is a conflict', () => {
  const output = [
    'npm ERR! code E403',
    'npm ERR! You cannot publish over the previously published versions: 0.5.2.',
  ].join('\n')
  assert.equal(isConflict(output), true)
})

test('an expired token is not a conflict, even with a test name that says 409', () => {
  // The gate prints every test name; this one is real (test/http-state.test.ts).
  const output = [
    '✔ 写：过期的 baseRevision → 409 且文件不动 (2.1ms)',
    'npm error code E401',
    'npm error need auth This command requires you to be logged in.',
  ].join('\n')
  assert.equal(isConflict(output), false)
})

test('a red gate is not a conflict', () => {
  const output = [
    '✔ 写：过期的 baseRevision → 409 且文件不动 (2.1ms)',
    'npm error code ELIFECYCLE',
    'npm error command failed',
  ].join('\n')
  assert.equal(isConflict(output), false)
})

test('a network failure is not a conflict', () => {
  assert.equal(isConflict('npm error code ECONNRESET\nnpm error network aborted'), false)
})
