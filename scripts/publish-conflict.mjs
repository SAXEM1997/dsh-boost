#!/usr/bin/env node
/**
 * Classifies a failed `npm publish` from its output.
 *
 * `npm publish` runs `prepublishOnly` first, so the captured output contains
 * the whole gate — test names included, and a test name may well mention a
 * status code. A bare substring search for "409" therefore matches *every*
 * failure, and an expired token or a red gate would be mistaken for "already
 * published", costing the full wait before failing anyway.
 *
 * Only npm's own error lines are evidence: the version-conflict message is
 * `npm error code E409` / `409 Conflict` / `EPUBLISHCONFLICT` /
 * `You cannot publish over the previously published versions`.
 *
 * stdin: the captured output. Exit 0 for a conflict, 1 for anything else.
 */
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const output = Buffer.concat(chunks).toString('utf8')
const CONFLICT =
  /^npm (?:error|ERR!) .*(?:E409|409 Conflict|EPUBLISHCONFLICT|cannot publish over)/m
process.exit(CONFLICT.test(output) ? 0 : 1)
