/**
 * The page's read and write paths, at the seam where a status code becomes a
 * stable code (spec S-3).
 *
 * 0.3.0 authenticates a route in the host, before the handler runs, and
 * answers plain text. A body-first reader turns that into a network error, so
 * the status mapping is pinned here rather than inferred from the page.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchState, saveScope } from '../ui/src/api.ts'

const original = globalThis.fetch

function jsonResponse(status: number, value: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => value,
  } as unknown as Response
}

function textResponse(status: number, text: string): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      throw new SyntaxError(`Unexpected token ${text[0] ?? ''}`)
    },
  } as unknown as Response
}

function stub(response: Response): void {
  globalThis.fetch = async () => response
}

test.afterEach(() => {
  globalThis.fetch = original
})

test('401 with a plain-text body is an auth failure, not a network one', async () => {
  stub(textResponse(401, 'unauthorized'))
  assert.deepEqual(await fetchState(), { ok: false, code: 'ERR_HTTP_UNAUTHORIZED' })
})

test('403 with a plain-text body keeps its own code', async () => {
  stub(textResponse(403, 'forbidden'))
  assert.deepEqual(await fetchState(), { ok: false, code: 'ERR_HTTP_FORBIDDEN' })
})

test('401 with a JSON body still reports the auth code, not the body code', async () => {
  // A body code that differs from the status makes the two implementations
  // distinguishable: a body-first reader would report ERR_SCOPE_LOCKED here.
  stub(jsonResponse(401, { error: 'ERR_SCOPE_LOCKED' }))
  assert.deepEqual(await fetchState(), { ok: false, code: 'ERR_HTTP_UNAUTHORIZED' })
})

test('a non-auth status still reports the body code', async () => {
  stub(jsonResponse(500, { error: 'ERR_HTTP_INTERNAL' }))
  assert.deepEqual(await fetchState(), { ok: false, code: 'ERR_HTTP_INTERNAL' })
})

test('a readable payload is accepted', async () => {
  const payload = { workspaces: { available: true, entries: [] } }
  stub(jsonResponse(200, payload))
  const result = await fetchState()
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok && result.data, payload)
})

test('a save is refused by the same status mapping', async () => {
  stub(textResponse(401, 'unauthorized'))
  assert.deepEqual(await saveScope({}, 0), { ok: false, code: 'ERR_HTTP_UNAUTHORIZED' })
})

test('a save returns the document the host wrote', async () => {
  stub(jsonResponse(200, { data: { revision: 3 } }))
  assert.deepEqual(await saveScope({}, 2), { ok: true, data: { revision: 3 } })
})
