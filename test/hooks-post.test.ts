/**
 * Task 23b: the post-execute assembly.
 *
 * Every test group below pins one of the twelve review obligations. The
 * helpers build a real `registerHooks` assembly over the fake host: no seam is
 * faked except the host itself, so a wiring regression in production shows up
 * here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeHost } from './fakes/host.ts'
import { AnchorStore, PRUNE_MARKER } from '../src/gate/invalidate.ts'
import { PendingQueue, callIdFor } from '../src/hooks/pending.ts'
import { registerHooks, SUBSTITUTION_WHITELIST } from '../src/hooks/post-execute.ts'
import { rejectIfTampered } from '../src/hooks/execute.ts'
import type { HookDeps } from '../src/hooks/post-execute.ts'
import { StepBudget } from '../src/admission/ledger.ts'
import { RetrievalLedger } from '../src/admission/retrieval.ts'
import { UsageLedger } from '../src/admission/usage.ts'
import { TurnClock } from '../src/hooks/clock.ts'
import { DEFAULT_CONFIG } from '../src/config.ts'
import { ProjectionCounters } from '../src/projection/counters.ts'
import { receiptHash } from '../src/receipts/store.ts'
import { DEFAULT_SCOPE } from '../src/scope/doc.ts'
import type { AbortSignalLike } from '../src/types.ts'

const SESSION = 's1'
const WORKSPACE = 'w1'
const agent = { session: { header: { id: SESSION, cwd: '/w' } } }
const doc = (over: Record<string, unknown> = {}) => ({
  ...DEFAULT_SCOPE,
  mode: 'global',
  shadow: false,
  projection: 'off',
  ...over,
})

type Any = any

/** One hook assembly with recording stores; `over` replaces any dependency. */
function setup(over: { doc?: Any; deps?: Record<string, unknown> } = {}) {
  const host = fakeHost()
  const receipts: Any[] = []
  const anchors = new AnchorStore()
  const queue = new PendingQueue()
  const clock = new TurnClock()
  clock.onModelRequest(1, 0)
  const plans = new Map<string, Any>()
  const usage = new UsageLedger()
  usage.request({ input: 100_000, cacheRead: 100_000, output: 1 })
  const deps: Any = {
    config: DEFAULT_CONFIG,
    scope: {
      judgement: () => true,
      read: async () => ({ doc: over.doc ?? doc() }),
    },
    receipts: {
      append: async (r: Any) => {
        receipts.push(r)
      },
    },
    anchors,
    resolveSession: () => WORKSPACE,
    queue,
    budget: new StepBudget(8),
    usage,
    clock,
    plans,
    // Substitution now requires a token meter (design §9). The real host
    // profile loads `dsh-token-meter`; tests that need the degradation pass
    // `estimateText: undefined` explicitly.
    estimateText: (text: string) => Math.ceil(text.length / 4),
    ...over.deps,
  }
  registerHooks(host, deps)
  return { host, receipts, anchors, queue, clock, plans, usage, deps }
}

/**
 * The step's admission set, shaped like the host's `ResolvedToolSet`.
 *
 * `tools/post-execute` receives the host's `ToolExecution`, whose optional
 * `toolSet` is the step's resolved admission. The fixture admits the read-only
 * trio by default; a test that needs a restricted step overrides it, and one
 * that needs the legacy no-evidence path passes `toolSet: undefined`.
 */
function toolSetOf(names: readonly string[] = ['read', 'grep', 'glob']) {
  return {
    dispose: () => {},
    view: () => new Map(names.map((name) => [name, { name }])),
  }
}

/** One post-execute call with the real nested agent shape. */
function runPost(
  host: Any,
  text: string,
  decision: Any = { kind: 'accept' },
  execOver: Record<string, unknown> = {},
): Promise<Any> {
  return host.callHook(
    'tools/post-execute',
    [
      { name: 'read', callId: 'root-call', agent, toolSet: toolSetOf(), ...execOver },
      { content: [{ type: 'text', text }] },
    ],
    async () => decision,
  )
}

/** One candidate whose guard passes on any receipt containing `needle`. */
function candidate(id: string, needle: string, args: Record<string, unknown> = { file_path: '/x' }) {
  return { id, tool: 'read', args, guards: [{ text_contains: needle }] }
}

// ---------------------------------------------------------------------------
// Obligation 1: `step` comes from clock.step(), never a plugin counter
// ---------------------------------------------------------------------------

test('O1 commit 的 step/turn 取自 clock，callId 可用 clock 值复算', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  env.clock.onModelRequest(2, 7)

  await runPost(env.host, 'TRIGGER here')

  const entry = env.queue.peek(SESSION)
  assert.ok(entry, 'a non-shadow commit must enqueue')
  assert.equal(entry.step, 7, 'step must be the host step from clock.step()')
  assert.equal(entry.turn, 2)
  assert.equal(entry.callId, callIdFor(SESSION, 2, 7, 'A'))
  assert.equal(entry.candidateId, 'A')
  assert.equal(entry.name, 'read')
})

test('O1 没有 clock 时不伪造步号、不入队（fail-closed）', async () => {
  const env = setup({ deps: { clock: undefined } })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER here')

  assert.equal(env.queue.peek(SESSION), undefined)
  const skip = env.receipts.find((r) => r.code === 'substitution-unavailable')
  assert.ok(skip, 'missing clock must be recorded, not guessed')
  assert.equal(skip.reason, 'no-step')
  assert.equal(skip.kind, 'skip')
})

test('TurnClock.step() 记录宿主步号：新 turn 归零、同 turn 单调前进、非有限值忽略', () => {
  const c = new TurnClock()
  assert.equal(c.step(), 0)
  c.onModelRequest(1, 3)
  assert.equal(c.step(), 3)
  c.onModelRequest(1, 5)
  assert.equal(c.step(), 5)
  c.onModelRequest(1, 4) // backwards inside one turn must not reuse an older id
  assert.equal(c.step(), 5)
  c.onModelRequest(1, NaN)
  assert.equal(c.step(), 5)
  c.onModelRequest(2, 0)
  assert.equal(c.turn(), 2)
  assert.equal(c.step(), 0, 'a new turn restarts the host step index')
  c.onModelRequest(2, 9)
  assert.equal(c.step(), 9)
})

// ---------------------------------------------------------------------------
// Obligation 2: the receipt map keys `root` and executed candidate ids
// ---------------------------------------------------------------------------

test('O2 root 是刚到达的回执，后续调用看到的是最新一条', async () => {
  const env = setup()
  const templated = {
    id: 'A',
    tool: 'read',
    args: { file_path: { $public: { after: 'root', field: '$scalar' } } },
    guards: [{ text_contains: '/' }],
  }
  env.plans.set(SESSION, { goal: 'g', steps: [templated] })
  await runPost(env.host, '/first')
  assert.deepEqual(env.queue.peek(SESSION)?.args, { file_path: '/first' })

  env.queue.clear(SESSION)
  env.anchors.clear(SESSION)
  env.plans.set(SESSION, { goal: 'g', steps: [templated] })
  await runPost(env.host, '/second')
  assert.deepEqual(env.queue.peek(SESSION)?.args, { file_path: '/second' })
})

test('O2 被派发候选的回执按 candidateId 入图，后续步骤的 $public 可引用', async () => {
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      {
        id: 'A',
        tool: 'read',
        args: { file_path: { $public: { after: 'root', field: '$scalar' } } },
        guards: [{ text_contains: 'A-TRIGGER' }],
      },
      {
        id: 'B',
        tool: 'read',
        args: { file_path: { $public: { after: 'A', field: '$scalar' } } },
        guards: [{ text_contains: 'B-TRIGGER' }],
      },
    ],
  })

  // Step 1: the root receipt commits A.
  await runPost(env.host, 'A-TRIGGER')
  const first = env.queue.peek(SESSION)
  assert.equal(first?.candidateId, 'A')
  assert.deepEqual(first?.args, { file_path: 'A-TRIGGER' })

  // Step 2: the synthesized call is dispatched and accepted; the execute hook
  // records the callId -> candidate mapping and keeps the queue entry alive
  // until this point.
  const dispatched = await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: first?.callId, arguments: first?.args, agent }],
    async () => 'DISPATCHED',
  )
  assert.equal(dispatched, 'DISPATCHED')
  assert.equal(env.queue.peek(SESSION), undefined, 'execute clears on the accept path')

  // Step 3: A's own receipt arrives. The plan was spent when A was committed,
  // so this receipt is not a second decision; the receipt is still filed under A.
  await runPost(env.host, '/from-a', { kind: 'accept' }, { callId: first?.callId })
  assert.equal(env.plans.has(SESSION), false, 'the plan is one-shot per receipt')
  env.anchors.clear(SESSION)

  // Step 4: the model writes a fresh plan in its next response. B's template
  // must still bind A's receipt text, which the session state kept.
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      {
        id: 'B',
        tool: 'read',
        args: { file_path: { $public: { after: 'A', field: '$scalar' } } },
        guards: [{ text_contains: 'B-TRIGGER' }],
      },
    ],
  })
  await runPost(env.host, 'B-TRIGGER')
  const second = env.queue.peek(SESSION)
  assert.equal(second?.candidateId, 'B')
  assert.deepEqual(second?.args, { file_path: '/from-a' }, 'B bound the receipt filed under A')
})

// ---------------------------------------------------------------------------
// Obligation 3: executable args are the bound decision tree, never the plan's
// ---------------------------------------------------------------------------

test('O3 入队参数是绑定后的字面量，绝不重新读 plan.steps 里的 $public 模板', async () => {
  const env = setup()
  const templated = {
    id: 'A',
    tool: 'read',
    args: { file_path: { $public: { after: 'root', field: '$scalar' } } },
    guards: [{ text_contains: 'TRIGGER' }],
  }
  env.plans.set(SESSION, { goal: 'g', steps: [templated] })

  await runPost(env.host, 'TRIGGER')

  const entry = env.queue.peek(SESSION)
  assert.deepEqual(entry?.args, { file_path: 'TRIGGER' })
  assert.equal(JSON.stringify(entry?.args).includes('$public'), false)
  // The plan object still holds the template; the queue must not have used it.
  assert.ok(JSON.stringify(templated.args).includes('$public'))
})

// ---------------------------------------------------------------------------
// Obligation 4: a committed candidate is consumed from the plan
// ---------------------------------------------------------------------------

test('O4 计划按回执一次性使用：commit 后整份计划清空，后续回执不得复用', async () => {
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'IMPOSSIBLE')],
  })

  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION)?.candidateId, 'A')
  assert.equal(env.plans.has(SESSION), false, 'the plan is spent once its receipt was considered')

  // A second trigger must not re-commit A from a plan the model no longer owns.
  env.queue.clear(SESSION)
  env.anchors.clear(SESSION)
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION), undefined, 'A must not be committed twice')
  assert.equal(env.receipts.some((r) => r.code === 'no-candidate'), false, 'no plan, no decision')

  // The model's next response can write a fresh plan; this one has nothing viable
  // and is consumed without committing.
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('B', 'IMPOSSIBLE')] })
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.ok(env.receipts.some((r) => r.code === 'no-candidate'))
  assert.equal(env.plans.has(SESSION), false, 'a failing plan must not outlive its receipt')
})

test('O4 ask-selector 无 llm/route 时只记 selector-unavailable，不猜、不消费', async () => {
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.queue.peek(SESSION), undefined, 'without a selector seam nothing may be queued')
  assert.equal(
    env.plans.has(SESSION),
    false,
    'a plan considered once is spent even when the selector is unavailable',
  )
  assert.ok(
    env.receipts.some((r) => r.kind === 'skip' && r.code === 'selector-unavailable'),
    'the missing seam must be recorded, not guessed',
  )
})

test('O1 无 estimator 时拒绝替换：不入队、不调 selector、写 ERR_HOST_NO_TOKENMETER', async () => {
  const env = setup({ deps: { estimateText: undefined } })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER here')

  assert.equal(env.queue.peek(SESSION), undefined, 'no meter must never queue a replacement')
  const skip = env.receipts.find((receipt) => receipt.code === 'ERR_HOST_NO_TOKENMETER')
  assert.ok(skip, 'the refusal must carry the stable code')
  assert.equal(skip.kind, 'skip')
  assert.equal(skip.reason, 'no-token-meter')
})

// ---------------------------------------------------------------------------
// Obligation 5: one shadow flag drives decide and the record-only branch
// ---------------------------------------------------------------------------

test('O5 影子期 commit：shadow 与 projection 两账独立，队列/预算/usage 不动', async () => {
  let estimated = 0
  const big = 'T'.repeat(6000) + ' TRIGGER'
  const env = setup({
    doc: doc({ shadow: true, projection: 'shadow' }),
    deps: { estimateText: (t: string) => (estimated += 1, Math.ceil(t.length / 4)) },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [{ id: 'A', tool: 'bash', args: { command: 'ls' }, guards: [{ text_contains: 'TRIGGER' }] }],
  })

  const res = await runPost(env.host, big, { kind: 'accept' }, { arguments: { path: '/big' } })

  const shadow = env.receipts.find((r) => r.kind === 'shadow' && r.code === 'ok')
  assert.ok(shadow, 'a shadow commit writes a shadow receipt')
  assert.equal(shadow.decision, 'commit')
  assert.equal(shadow.candidateId, 'A')
  assert.equal(shadow.candidateTool, 'bash', 'byFamily keys on the candidate, not the executed call')
  assert.equal(typeof shadow.admitted, 'boolean')
  assert.equal(shadow.whitelisted, false, 'shadow records families outside the whitelist')

  // §5.2-5: the two switches are independent. A shadow substitution must not
  // hide the projection ledger on exactly the receipts the gate acts on.
  const projection = env.receipts.find(
    (r) => r.kind === 'shadow' && r.code === 'projection-shadow',
  )
  assert.ok(projection, 'the shadow commit must still write projection accounting')
  assert.equal(projection.unit, 'raw')
  assert.equal(typeof projection.before, 'number')
  assert.equal(typeof projection.after, 'number')
  assert.equal(typeof projection.saved_projection_tokens, 'number')
  assert.equal(projection.estimate, 'unknown', 'no estimateKind wired means unknown')
  assert.ok(estimated > 0, 'projection accounting prices the receipt')

  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.deps.budget.count(), 0, 'shadow must not take budget')
  assert.equal(env.deps.usage.pendingCandidateId(), undefined, 'shadow must not mark a substitution')
  assert.equal(env.receipts.filter((r) => r.kind === 'projection').length, 0, 'shadow projection applies nothing')
  assert.equal(Object.hasOwn(res, 'content'), false, 'projection-shadow must not replace content')
})

test('O5 shadow 替换 + projection on：两开关独立，投影仍然生效', async () => {
  const big = 'T'.repeat(6000) + ' TRIGGER'
  const env = setup({
    doc: doc({ shadow: true, projection: 'on' }),
    deps: {
      spill: {
        saveText: async () => ({ locator: '/spill/read.txt', retrievalHint: 'read it' }),
      },
      hasSpillNotice: () => false,
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [{ id: 'A', tool: 'bash', args: { command: 'ls' }, guards: [{ text_contains: 'TRIGGER' }] }],
  })

  const res = await runPost(env.host, big)

  assert.ok(env.receipts.some((r) => r.kind === 'shadow' && r.decision === 'commit'))
  assert.ok(env.receipts.some((r) => r.kind === 'projection' && r.code === 'projected'))
  assert.ok(res.content[0].text.length < big.length, 'projection on replaces content')
  assert.equal(env.queue.peek(SESSION), undefined, 'the substitution side stays record-only')
  assert.equal(env.deps.budget.count(), 0)
})

test('O5 同一 shadow flag 也传给 decide：bash 在影子期 commit，非影子期被白名单拒绝', async () => {
  const bashPlan = (env: ReturnType<typeof setup>) =>
    env.plans.set(SESSION, {
      goal: 'g',
      steps: [{ id: 'A', tool: 'bash', args: { command: 'ls' }, guards: [{ text_contains: 'TRIGGER' }] }],
    })

  const shadowEnv = setup({ doc: doc({ shadow: true }) })
  bashPlan(shadowEnv)
  await runPost(shadowEnv.host, 'TRIGGER')
  assert.equal(shadowEnv.receipts.find((r) => r.kind === 'shadow')?.candidateId, 'A')

  const realEnv = setup()
  bashPlan(realEnv)
  await runPost(realEnv.host, 'TRIGGER')
  assert.equal(realEnv.queue.peek(SESSION), undefined)
  assert.ok(realEnv.receipts.some((r) => r.code === 'tool-not-whitelisted'))
})

// ---------------------------------------------------------------------------
// Row 7: a synthesized call must be admitted by this step's ResolvedToolSet
// ---------------------------------------------------------------------------

test('row 7 候选不在本步 ResolvedToolSet 中即弃权（present 时过滤）', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  // The step admits `grep` only. A `read` candidate is whitelisted, but the
  // host would reject its dispatch with UNKNOWN_TOOL after the plugin had
  // already parked the entry and written a receipt.
  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, { toolSet: toolSetOf(['grep']) })

  assert.equal(env.queue.peek(SESSION), undefined, 'an unadmitted tool must not be parked')
  assert.equal(env.deps.budget.count(), 0, 'no step is spent on a call the host rejects')
  assert.ok(
    env.receipts.some((r) => r.kind === 'skip' && r.code === 'no-candidate'),
    'an emptied candidate list takes the ordinary no-candidate path',
  )
  assert.equal(
    env.receipts.some((r) => r.code === 'substitute-skipped:no-toolset'),
    false,
    'the absence note is for a missing tool set, not for a filtered candidate',
  )
})

test('row 7 admission 过滤在 selector 之前：只剩 B 时不付 selector', async () => {
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      candidate('A', 'TRIGGER'),
      { id: 'B', tool: 'grep', args: { pattern: 'x' }, guards: [{ text_contains: 'TRIGGER' }] },
    ],
  })

  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, { toolSet: toolSetOf(['grep']) })

  assert.equal(env.queue.peek(SESSION)?.candidateId, 'B', 'the admitted candidate is the only survivor')
  assert.equal(
    env.receipts.some((r) => r.code === 'selector-unavailable'),
    false,
    'a single admitted survivor commits without paying for a selector',
  )
})

test('0.3.0 宿主：admission 从 toolStep.declarations 读，不依赖 toolSet', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  // 0.3.0-rc.1 removed `toolSet`; the step's declared tools are the same
  // evidence under a new name. `read` is declared, so the candidate is admitted.
  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, {
    toolSet: undefined,
    toolStep: { declarations: [{ name: 'read' }] },
  })

  assert.equal(env.queue.peek(SESSION)?.candidateId, 'A')
  assert.equal(
    env.receipts.some((r) => r.code === 'substitute-skipped:no-toolset'),
    false,
    'declarations are evidence; the absence note is for no evidence at all',
  )
})

test('0.3.0 宿主：declarations 不含该工具时同样弃权', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  // Same shape as the 0.2.x filter: a `read` candidate in a step that declared
  // only `grep` must not be parked, or the host would reject the dispatch.
  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, {
    toolSet: undefined,
    toolStep: { declarations: [{ name: 'grep' }] },
  })

  assert.equal(env.queue.peek(SESSION), undefined)
  assert.ok(env.receipts.some((r) => r.kind === 'skip' && r.code === 'no-candidate'))
})

test('row 7 取不到 toolSet 时照常替换，但写 substitute-skipped:no-toolset', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  // The host omits `toolSet` on paths where no step admission exists (embedded
  // dispatch, older call sites). We cannot tell "unrestricted" from "unknown",
  // so the substitution proceeds and the missing evidence is recorded.
  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, { toolSet: undefined })

  assert.equal(env.queue.peek(SESSION)?.candidateId, 'A', 'absent admission evidence is not a refusal')
  const note = env.receipts.find((r) => r.code === 'substitute-skipped:no-toolset')
  assert.ok(note, 'the operator must see a commit made without admission evidence')
  assert.equal(note.kind, 'skip')
  assert.equal(note.candidateId, 'A')
})

test('row 7 toolSet.view 抛错按不可验证处理：照常替换并记 no-toolset', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  const toolSet = {
    dispose: () => {},
    view: () => {
      throw new Error('view boom')
    },
  }

  await runPost(env.host, 'TRIGGER here', { kind: 'accept' }, { toolSet })

  assert.equal(env.queue.peek(SESSION)?.candidateId, 'A', 'a foreign view must not break substitution')
  assert.ok(env.receipts.some((r) => r.code === 'substitute-skipped:no-toolset'))
})

test('row 24 decide 抛错写 substitute-skipped:gate-error，替换可见地关闭', async () => {
  const env = setup()
  // A plan whose `tool` read throws makes `decide` throw. That is a wiring bug,
  // not a policy answer: the listener must survive, enqueue nothing, and leave
  // a line `status.counts` can count.
  const broken = {
    id: 'A',
    args: { file_path: '/x' },
    guards: [{ text_contains: 'TRIGGER' }],
    get tool(): string {
      throw new Error('gate boom')
    },
  }
  env.plans.set(SESSION, { goal: 'g', steps: [broken] })

  const decision = await runPost(env.host, 'TRIGGER here')

  assert.equal(decision.kind, 'accept', 'a throwing gate must not lose the tool output')
  assert.equal(env.queue.peek(SESSION), undefined, 'a gate error enqueues nothing')
  const note = env.receipts.find((r) => r.code === 'substitute-skipped:gate-error')
  assert.ok(note, 'the broken gate must be visible in status.counts')
  assert.equal(note.kind, 'skip')
  assert.equal(note.stepId, 'root')
})

test('row 11 block 决定不入队、不写 substitute 收据，但计划仍一次性消费', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  const decision = await runPost(env.host, 'TRIGGER here', { kind: 'block' })

  assert.equal(decision.kind, 'block', 'the inner listener decision is returned untouched')
  assert.equal(env.queue.peek(SESSION), undefined, 'a hidden receipt must not justify a substitution')
  assert.equal(env.usage.pendingCandidateId(), undefined, 'no usage mark is taken')
  assert.equal(
    env.receipts.some((r) => r.kind === 'substitute' || r.code === 'substituted'),
    false,
    'no substitution receipt may be written',
  )
  assert.equal(env.plans.has(SESSION), false, 'the one-shot plan is consumed even when hidden')
})

test('row 11 accept 带 replacement value 也不得替换', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER here', { kind: 'accept', value: { replaced: true } })

  assert.equal(env.queue.peek(SESSION), undefined, 'the model sees the value, not the guarded text')
  assert.equal(env.usage.pendingCandidateId(), undefined)
  assert.equal(env.receipts.some((r) => r.code === 'substituted'), false)
  assert.equal(env.plans.has(SESSION), false)
})

test('O5 影子期也走 live visibility：越权会话不记影子（F2 复核）', async () => {
  const env = setup({
    doc: doc({ shadow: true }),
    deps: { resolveSession: () => undefined },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.receipts.some((r) => r.kind === 'shadow'), false)
  assert.ok(env.receipts.some((r) => r.code === 'skip:no-scope'))
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.plans.has(SESSION), false, 'the plan was considered and is spent')
})

// ---------------------------------------------------------------------------
// Obligation 6: worthSubstituting, then budget.take(); never budget for a
// call that is not substituted
// ---------------------------------------------------------------------------

test('O6 没有决定时不扣预算；准入通过后才 take（顺序颠倒则预算先耗尽）', async () => {
  const budget = new StepBudget(1)
  const env = setup({ deps: { budget } })
  // A plan whose single guard fails: decide returns no-candidate.
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'IMPOSSIBLE')],
  })
  await runPost(env.host, 'TRIGGER')
  assert.ok(env.receipts.some((r) => r.code === 'no-candidate'))
  assert.equal(budget.count(), 0, 'a fallback must not take budget')
  assert.equal(env.plans.has(SESSION), false, 'a failing plan must not outlive its receipt')

  // A viable candidate that is admitted: only now may the budget be spent.
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'IMPOSSIBLE')],
  })
  await runPost(env.host, 'TRIGGER')
  const entry = env.queue.peek(SESSION)
  assert.equal(entry?.candidateId, 'A')
  assert.equal(budget.count(), 1)
  assert.equal(env.deps.usage.pendingCandidateId(), 'A', 'commit marks the usage pairing')
})

test('O6 预算耗尽：不覆盖已有条目，写 steps-exhausted', async () => {
  const budget = new StepBudget(8)
  for (let i = 0; i < 8; i += 1) budget.take()
  const env = setup({ deps: { budget } })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'IMPOSSIBLE')],
  })
  // A live entry from another call in the same step: this invocation enqueued
  // nothing, so it must not cancel it (review F2).
  env.queue.set(SESSION, {
    callId: 'live-call',
    candidateId: 'LIVE',
    name: 'read',
    args: { file_path: '/live' },
    turn: 1,
    step: 0,
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.queue.peek(SESSION)?.callId, 'live-call', 'the live entry survives')
  assert.ok(env.receipts.some((r) => r.code === 'steps-exhausted'))
})

test('O6 准入不过时不入队（worthSubstituting 为假）', async () => {
  const env = setup({
    deps: {
      config: { ...DEFAULT_CONFIG, admission: { thresholdTokens: 10 ** 6 } },
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'IMPOSSIBLE')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.queue.peek(SESSION), undefined)
  assert.ok(env.receipts.some((r) => r.code === 'not-admitted'))
})

test('O6 fallback 不清空另一调用的 pending 条目（F2）', async () => {
  const env = setup()
  env.queue.set(SESSION, {
    callId: 'live-call',
    candidateId: 'LIVE',
    name: 'read',
    args: { file_path: '/live' },
    turn: 1,
    step: 0,
  })
  // A plan whose only guard fails: decide returns no-candidate (a fallback).
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })

  await runPost(env.host, 'TRIGGER')

  assert.ok(env.receipts.some((r) => r.code === 'no-candidate'))
  assert.equal(env.queue.peek(SESSION)?.callId, 'live-call', 'the live entry survives')
  assert.equal(env.deps.budget.count(), 0, 'the fallback itself spends nothing')
})

// ---------------------------------------------------------------------------
// Row 21: a refused shared-budget loan is "exhausted", not "no budget"
// ---------------------------------------------------------------------------

test('row 21 共享预算借给别的会话时按耗尽处理，不当作无上限', async () => {
  const shared = new StepBudget(2)
  const env = setup({ deps: { budget: shared } })
  const { sessionBudget } = await import('../src/hooks/llm-stream.ts')

  // Another session owns the one shared instance. Every `sessionBudget` call
  // for SESSION now returns `undefined`, which used to read as "no cap" and let
  // the commit through without ever incrementing the live budget.
  assert.equal(sessionBudget(env.deps, 'other-session'), shared, 'the other session holds the loan')

  for (let attempt = 0; attempt < 10; attempt += 1) {
    env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
    await runPost(env.host, 'TRIGGER here')
  }

  assert.equal(env.queue.peek(SESSION), undefined, 'a refused loan must never park a substitution')
  assert.equal(shared.count(), 0, 'nothing was spent on the shared budget')
  assert.equal(
    env.receipts.filter((r) => r.code === 'steps-exhausted').length,
    10,
    'each refused attempt is the exhausted path, not a silent commit',
  )
  assert.equal(env.deps.usage.pendingCandidateId(), undefined, 'no usage mark without a substitution')
})

test('row 21 完全没接线预算时仍是无上限', async () => {
  const env = setup({ deps: { budget: undefined } })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER here')

  assert.equal(env.queue.peek(SESSION)?.candidateId, 'A', 'no budget wired means no cap')
  assert.equal(env.receipts.some((r) => r.code === 'steps-exhausted'), false)
})

// ---------------------------------------------------------------------------
// Obligation 7: the execute hook peeks, compares callId, and clears both paths
// ---------------------------------------------------------------------------

test('O7 callId 不同是普通调用：直通、不写收据、条目保留（F2）', async () => {
  const env = setup()
  env.queue.set(SESSION, {
    callId: 'decided-call',
    candidateId: 'A',
    name: 'read',
    args: { file_path: '/a' },
    turn: 1,
    step: 0,
  })
  let dispatched = 0
  const out: Any = await env.host.callHook(
    'tools/execute',
    [{ name: 'grep', callId: 'someone-else', arguments: { pattern: 'x' }, agent }],
    async () => {
      dispatched += 1
      return 'OTHER'
    },
  )

  // The host assigns call ids; a call with a different id is not our dispatch.
  assert.equal(out, 'OTHER')
  assert.equal(dispatched, 1, 'the ordinary call must reach its tool')
  assert.equal(env.queue.peek(SESSION)?.callId, 'decided-call', 'the entry survives')
  assert.equal(env.receipts.some((r) => r.code === 'dispatch-rejected'), false)
})

test('O7 名/参不符走 rejectIfTampered，且同样清队列', async () => {
  const env = setup()
  env.queue.set(SESSION, {
    callId: 'decided-call',
    candidateId: 'A',
    name: 'read',
    args: { file_path: '/a' },
    turn: 1,
    step: 0,
  })
  const out: Any = await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: 'decided-call', arguments: { file_path: '/b' }, agent }],
    async () => 'DISPATCHED',
  )

  assert.equal(out.isError, true)
  assert.equal(out.error.info.code, 'dispatch-rejected')
  assert.equal(env.queue.peek(SESSION), undefined)

  const rejected = env.receipts.find((r) => r.code === 'dispatch-rejected')
  assert.ok(rejected)
  assert.deepEqual(rejected.args, { file_path: '/b' }, 'the executed (tampered) args are evidence')
  assert.match(rejected.preview, /read/)
  assert.match(rejected.preview, /\/b/)
  assert.ok(Array.from(rejected.preview).length <= 256)
})

test('O7 accept 路径清队列（条目完成使命后不得残留）', async () => {
  const env = setup()
  env.queue.set(SESSION, {
    callId: 'decided-call',
    candidateId: 'A',
    name: 'read',
    args: { file_path: '/a' },
    turn: 1,
    step: 0,
  })

  const first = await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: 'decided-call', arguments: { file_path: '/a' }, agent }],
    async () => 'DISPATCHED',
  )
  assert.equal(first, 'DISPATCHED')

  // A later call with a different callId now passes through either way; the
  // pinning observation is that the accepted entry did not survive.
  const second = await env.host.callHook(
    'tools/execute',
    [{ name: 'grep', callId: 'other-call', arguments: { pattern: 'x' }, agent }],
    async () => 'DISPATCHED-2',
  )
  assert.equal(second, 'DISPATCHED-2')
  assert.equal(env.queue.peek(SESSION), undefined, 'the accept path must clear too')
})

test('O7 queue.peek 抛错时 tools/execute 不抛、直通', async () => {
  const env = setup({
    deps: {
      queue: {
        peek: () => {
          throw new Error('queue boom')
        },
        clear: () => {},
      },
    },
  })
  const out = await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: 'c1', arguments: { file_path: '/a' }, agent }],
    async () => 'DISPATCHED',
  )
  assert.equal(out, 'DISPATCHED')
})

test('row 30 tools/execute 跳过 PTC 内层调用（parent 存在）', async () => {
  const env = setup()
  env.queue.set(SESSION, {
    callId: 'decided-call',
    candidateId: 'A',
    name: 'read',
    args: { file_path: '/a' },
    turn: 1,
    step: 0,
  })
  let dispatched = 0
  const out: Any = await env.host.callHook(
    'tools/execute',
    [
      {
        name: 'read',
        callId: 'decided-call',
        arguments: { file_path: '/inner' },
        agent,
        parent: { token: 'outer-run-code' },
      },
    ],
    async () => {
      dispatched += 1
      return 'INNER'
    },
  )

  // A PTC inner call's result belongs to the enclosing `run_code` step. Its
  // call id is host-assigned, so even a collision must not be read as our
  // root dispatch: the inner call passes through and the decision survives.
  assert.equal(out, 'INNER')
  assert.equal(dispatched, 1, 'the inner call must reach its tool')
  assert.equal(env.queue.peek(SESSION)?.callId, 'decided-call', 'the root decision is not consumed')
  assert.equal(env.receipts.some((r) => r.code === 'dispatch-rejected'), false)
})

// ---------------------------------------------------------------------------
// Obligation 8: the whitelist is exactly read/grep/glob
// ---------------------------------------------------------------------------

test('O8 白名单常量恰为 read/grep/glob（decide 与收据共用同一常量）', async () => {
  assert.deepEqual([...SUBSTITUTION_WHITELIST].sort(), ['glob', 'grep', 'read'])

  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [{ id: 'A', tool: 'bash', args: { command: 'ls' }, guards: [{ text_contains: 'TRIGGER' }] }],
  })
  await runPost(env.host, 'TRIGGER')
  assert.ok(env.receipts.some((r) => r.code === 'tool-not-whitelisted'))

  env.plans.set(SESSION, {
    goal: 'g',
    steps: [{ id: 'A', tool: 'glob', args: { pattern: '*.x' }, guards: [{ text_contains: 'TRIGGER' }] }],
  })
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION)?.name, 'glob')
})

// ---------------------------------------------------------------------------
// Obligation 9: usage.markSubstituted(candidateId) on a commit
// ---------------------------------------------------------------------------

test('O9 非影子 commit 标记 usage；settle 仍由 23c 写（本钩子不写 substitute 收据）', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.deps.usage.pendingCandidateId(), 'A')
  assert.equal(env.receipts.some((r) => r.kind === 'substitute'), false)
})

// ---------------------------------------------------------------------------
// Obligation 10: anchors on commit, cleared at turn end
// ---------------------------------------------------------------------------

test('O10 commit 写 anchors（stepId root + root 文本），新 turn 清空', async () => {
  const text = 'TRIGGER/a'
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      {
        id: 'A',
        tool: 'read',
        args: { file_path: { $public: { after: 'root', field: '$scalar' } } },
        guards: [{ text_contains: 'TRIGGER' }],
      },
    ],
  })

  await runPost(env.host, text)
  const anchors = env.anchors.get(SESSION)
  assert.ok(anchors, 'a commit records anchors')
  assert.equal(anchors.stepId, 'root')
  assert.deepEqual(anchors.anchors, { root: text })

  // Same text on the next turn: only the turn-end clear can remove the anchors
  // (an equal anchor would otherwise survive invalidate).
  env.clock.onModelRequest(2, 0)
  await runPost(env.host, text)
  assert.equal(env.anchors.get(SESSION), undefined, 'turn end clears the session anchors')
  assert.equal(env.queue.peek(SESSION), undefined, 'turn end clears the pending entry too (F2)')
  assert.equal(env.receipts.some((r) => r.kind === 'reset'), false)
})

test('O10 anchors 同时记录候选引用的历史回执 id', async () => {
  const env = setup()
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      {
        id: 'A',
        tool: 'read',
        args: { file_path: { $public: { after: 'root', field: '$scalar' } } },
        guards: [{ text_contains: 'A-TRIGGER' }],
      },
      {
        id: 'B',
        tool: 'read',
        args: { file_path: { $public: { after: 'A', field: '$scalar' } } },
        guards: [{ text_contains: 'B-TRIGGER' }],
      },
    ],
  })

  await runPost(env.host, 'A-TRIGGER')
  const first = env.queue.peek(SESSION)
  // Execute and file A's receipt under its candidate id (the execute hook
  // consumes the entry; clearing it here would lose the dispatch mapping).
  await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: first?.callId, arguments: first?.args, agent }],
    async () => 'DISPATCHED',
  )
  await runPost(env.host, '/from-a', { kind: 'accept' }, { callId: first?.callId })
  env.anchors.clear(SESSION)

  // The plan is one-shot, so B arrives in the model's next response and still
  // binds the receipt cached under A.
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [
      {
        id: 'B',
        tool: 'read',
        args: { file_path: { $public: { after: 'A', field: '$scalar' } } },
        guards: [{ text_contains: 'B-TRIGGER' }],
      },
    ],
  })
  await runPost(env.host, 'B-TRIGGER')
  const anchors = env.anchors.get(SESSION)
  assert.deepEqual(anchors?.anchors, { root: 'B-TRIGGER', A: '/from-a' })
  assert.equal(anchors?.stepId, 'root')
})

// ---------------------------------------------------------------------------
// Review F1: post-execute runs the marker branch only, never the anchor compare
// ---------------------------------------------------------------------------

test('F1 commit 后的下一条回执不触发 compaction-reset，anchors 保留', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')
  assert.ok(env.queue.peek(SESSION), 'the commit is live')
  assert.notEqual(env.anchors.get(SESSION), undefined, 'the commit sets anchors')

  // The substituted call's own result (or any unrelated result) is a different
  // call's text: the anchor comparison cannot establish identity here and would
  // always fire a false compaction-reset (review F1).
  await runPost(env.host, 'a different tool result')

  assert.equal(env.receipts.some((r) => r.kind === 'reset'), false, 'no false reset')
  assert.notEqual(env.anchors.get(SESSION), undefined, 'anchors must survive for 23c')
  assert.ok(env.queue.peek(SESSION), 'the pending entry must survive too')
})

test('F2 重置清空 pending 条目并写真实 turn（设计 §5.2-7）', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')
  assert.ok(env.queue.peek(SESSION), 'the commit is pending')

  env.plans.set(SESSION, { goal: 'late', steps: [candidate('B', 'tail')] })
  await runPost(env.host, `head${PRUNE_MARKER}tail`)

  assert.equal(env.queue.peek(SESSION), undefined, 'a reset empties pending')
  assert.equal(env.plans.has(SESSION), false, 'a reset also drops the plan it invalidated')
  assert.equal(env.anchors.get(SESSION), undefined)
  const reset = env.receipts.find((r) => r.kind === 'reset')
  assert.equal(reset?.code, 'pruned-reset')
  assert.equal(reset?.turn, 1, 'the reset receipt carries the clock turn')
})

// ---------------------------------------------------------------------------
// Row 1 (P0): an invalidated decision settles its usage mark
// ---------------------------------------------------------------------------

test('P0 reset 结算决策期的 usage mark：下一条真实请求不写 substitute-settled', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')
  assert.equal(env.usage.pendingCandidateId(), 'A', 'the commit marked the usage pairing')

  // A later receipt carrying the pruner literal triggers the reset path.
  await runPost(env.host, `head${PRUNE_MARKER}tail`)
  assert.equal(env.queue.peek(SESSION), undefined, 'the reset emptied pending')
  assert.equal(
    env.usage.pendingCandidateId(),
    undefined,
    'the abandoned decision must settle its mark, like applyAbandon',
  )

  // The next real request must not report a saving for a substitution that
  // never ran.
  for await (const _chunk of env.host.stream(SESSION)) {
    // drain
  }
  assert.equal(
    env.receipts.some((r) => r.kind === 'substitute-settled'),
    false,
    'a reset is not a measurement',
  )
})

// ---------------------------------------------------------------------------
// Rows 2 and 36: the selector is paid for only when it is affordable and the
// admission charge covers everything the call sends
// ---------------------------------------------------------------------------

test('row 2：预算耗尽时先记 steps-exhausted，选择器一次也不调用', async () => {
  let selectorCalls = 0
  const env = setup({
    deps: {
      budget: new StepBudget(0),
      llm: {
        stream: async function* () {
          selectorCalls += 1
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      selectorRoute: () => ({ provider: 'p', model: 'm' }),
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(selectorCalls, 0, 'an exhausted budget must not pay for a selector call')
  assert.ok(env.receipts.some((r) => r.code === 'steps-exhausted'))
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.receipts.some((r) => r.code.startsWith('selector-')), false)
})

test('row 36：选择器准入按它真正发送的 system prompt 与模板计价', async () => {
  const priced: string[] = []
  const env = setup({
    deps: {
      estimateText: (text: string) => {
        priced.push(text)
        return Math.ceil(text.length / 4)
      },
      llm: {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      selectorRoute: () => ({ provider: 'p', model: 'm' }),
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  const selectorText = priced.find((text) => text.includes('Candidates:'))
  assert.ok(selectorText, 'the selector input must be priced before the call')
  assert.ok(selectorText.includes('You are a selector'), 'the system prompt is input too')
  assert.ok(selectorText.includes('Latest receipt:'), 'the user template is input too')
  assert.ok(selectorText.includes('TRIGGER'), 'the receipt text is input too')
  assert.ok(selectorText.includes('A: read'), 'the candidate list is input too')
})

test('row 73 下游 decision 已带 spill footer：二次投影守卫必须拦下投影', async () => {
  const big = 'x'.repeat(4000)
  const downstream = `SPILLED-NOTICE ${big}`
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      estimateText: (text: string) => Math.ceil(text.length / 4),
      hasSpillNotice: (text: string) => text.includes('SPILLED-NOTICE'),
      spill: {
        saveText: async () => ({ locator: '/spill/x', retrievalHint: 'read it' }),
      },
    },
  })
  const decision = { kind: 'accept', content: [{ type: 'text', text: downstream }] }

  // The receiver is clean; only the downstream decision carries the footer an
  // inner listener already wrote. A second projection would hide it twice.
  const res = await runPost(env.host, 'original receipt', decision)

  assert.equal(res.content[0].text, downstream, 'the downstream decision is returned untouched')
  assert.equal(
    env.receipts.some((r) => r.kind === 'projection'),
    false,
    'the downstream double-projection check must stop the projection',
  )
})

test('row 74 savedTokensOf 拒绝非有限/负样本：不得把 Infinity 当节省', async () => {
  const env = setup()
  // A finite-looking request sample containing a non-finite count must not be
  // admitted: without the guard, input+cacheRead is Infinity and clears any
  // threshold.
  env.usage.request({ input: -1, cacheRead: Number.POSITIVE_INFINITY, output: 0 })
  env.plans.set(SESSION, {
    goal: 'g',
    // Two steps: not the deterministic-single exemption, so the threshold runs.
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'NEVER')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(env.queue.peek(SESSION), undefined, 'an unusable sample saves nothing')
  assert.ok(env.receipts.some((r) => r.code === 'not-admitted'))
})

// ---------------------------------------------------------------------------
// Obligation 11: projection receipts carry the design's field names
// ---------------------------------------------------------------------------

test('O11 投影收据：kind=projection、unit=raw、before/after 为数字、带 saved_projection_tokens', async () => {
  const estimate = (t: string) => Math.ceil(t.length / 4)
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      estimateText: estimate,
      spill: {
        saveText: async (_input: { content: string }) => ({
          locator: '/spill/read.txt',
          retrievalHint: 'read it',
        }),
      },
    },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })

  const res = await runPost(env.host, big, { kind: 'accept' }, { arguments: { file_path: '/big' } })

  const projection = env.receipts.find((r) => r.kind === 'projection')
  assert.ok(projection, 'projection mode on writes a projection receipt')
  assert.equal(projection.unit, 'raw')
  assert.equal(projection.code, 'projected')
  assert.equal(projection.preview, big.slice(0, 256))
  assert.deepEqual(projection.args, { file_path: '/big' }, 'the applied call args are evidence')
  assert.equal(typeof projection.before, 'number')
  assert.equal(typeof projection.after, 'number')
  assert.equal(projection.before, estimate(big))
  assert.equal(projection.saved_projection_tokens, projection.before - projection.after)
  assert.ok(res.content[0].text.length < big.length, 'the decision carries the projected text')
})

test('O11 投影 shadow 只记账：kind=shadow、before/after、decision 不被替换', async () => {
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'shadow' }),
    deps: { estimateText: (t: string) => Math.ceil(t.length / 4) },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })

  const res = await runPost(env.host, big)

  assert.equal(Object.hasOwn(res, 'content'), false)
  const shadow = env.receipts.find((r) => r.kind === 'shadow' && r.code === 'projection-shadow')
  assert.ok(shadow)
  assert.equal(shadow.unit, 'raw')
  assert.equal(typeof shadow.before, 'number')
  assert.equal(typeof shadow.after, 'number')
  assert.equal(env.receipts.some((r) => r.kind === 'projection'), false)
})

test('F1 缺 spill notice 模块：只记一条降级日志，收据保持原样', async () => {
  const warnings: string[] = []
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      estimateText: (text: string) => Math.ceil(text.length / 4),
      logger: { warn: (message: string) => warnings.push(message) },
      // The host package is a devDependency here; this seam is how a test
      // states "the notice module resolved nothing" without uninstalling it.
      resolveFooter: () => undefined,
      spill: {
        saveText: async () => ({ locator: '/spill/read.txt', retrievalHint: 'read it' }),
      },
    },
  })

  const first = await runPost(env.host, big, { kind: 'accept' }, { arguments: { file_path: '/big' } })
  const second = await runPost(
    env.host,
    big,
    { kind: 'accept' },
    { arguments: { file_path: '/big' }, callId: 'root-call-2' },
  )

  assert.equal(Object.hasOwn(first, 'content'), false, 'a missing footer must leave the receipt alone')
  assert.equal(Object.hasOwn(second, 'content'), false)
  assert.equal(
    env.receipts.filter((r) => r.code === 'projection-skipped:no-footer').length,
    2,
    'each skipped projection is receipted',
  )
  assert.equal(
    warnings.filter((message) => message.includes('ERR_HOST_NO_SPILL_NOTICE')).length,
    1,
    `one log line, not one per receipt: ${JSON.stringify(warnings)}`,
  )
})

test('F4 投影收据记录决策时的 horizon_steps，而不是留给 status 用当前值复算', async () => {
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      config: { ...DEFAULT_CONFIG, horizonSteps: 7 },
      estimateText: (text: string) => Math.ceil(text.length / 4),
      spill: {
        saveText: async () => ({ locator: '/spill/read.txt', retrievalHint: 'read it' }),
      },
    },
  })

  await runPost(env.host, big, { kind: 'accept' }, { arguments: { file_path: '/big' } })

  const projection = env.receipts.find((r) => r.kind === 'projection' && r.code === 'projected')
  assert.ok(projection, 'the applied projection is receipted')
  assert.equal(projection.horizon_steps, 7, 'the receipt pins the horizon its saving was measured under')
})

test('F4 装配提供 per-session 运行期 horizon 时，收据记录它而不是配置值', async () => {
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      config: { ...DEFAULT_CONFIG, horizonSteps: 7 },
      // Design §5.3: min(config, session mean). The assembly owns the runtime
      // instance, so the decision path must ask for *this* session's value.
      horizonFor: (sessionId: string) => (sessionId === SESSION ? 3 : 99),
      estimateText: (text: string) => Math.ceil(text.length / 4),
      spill: {
        saveText: async () => ({ locator: '/spill/read.txt', retrievalHint: 'read it' }),
      },
    },
  })

  await runPost(env.host, big, { kind: 'accept' }, { arguments: { file_path: '/big' } })

  const projection = env.receipts.find((r) => r.kind === 'projection' && r.code === 'projected')
  assert.ok(projection, 'the applied projection is receipted')
  assert.equal(projection.horizon_steps, 3, 'the runtime horizon wins over the configured one')
})

test('F4 取回收据同样记录 horizon_steps：它的内容也参与回放', async () => {
  const big = 'x'.repeat(4000)
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      config: { ...DEFAULT_CONFIG, horizonSteps: 4 },
      estimateText: (text: string) => Math.ceil(text.length / 4),
      retrievals: new RetrievalLedger(),
      spill: {
        saveText: async () => ({ locator: '/spill/read.txt', retrievalHint: 'read it' }),
      },
    },
  })

  await runPost(env.host, big, { kind: 'accept' }, { arguments: { file_path: '/big' } })
  await runPost(
    env.host,
    'the omitted middle',
    { kind: 'accept' },
    { arguments: { file_path: '/spill/read.txt' }, callId: 'retrieval-1' },
  )

  const retrieval = env.receipts.find((r) => r.code === 'projection-retrieval')
  assert.ok(retrieval, 'a read of the spill locator is a counted retrieval')
  assert.equal(retrieval.horizon_steps, 4)
})

test('O11 projection off 不投影、不写投影收据', async () => {
  const env = setup({ doc: doc({ projection: 'off' }), deps: { estimateText: () => 1 } })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })
  const res = await runPost(env.host, 'y'.repeat(4000))
  assert.equal(Object.hasOwn(res, 'content'), false)
  assert.equal(env.receipts.some((r) => r.kind === 'projection' || r.kind === 'shadow'), false)
})

test('O11 缺 spill 时 on 模式原样放行并写 projection-skipped:no-spill', async () => {
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: { estimateText: () => 10 },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })
  const res = await runPost(env.host, 'z'.repeat(4000))
  assert.equal(Object.hasOwn(res, 'content'), false)
  assert.ok(env.receipts.some((r) => r.code === 'projection-skipped:no-spill'))
})

// ---------------------------------------------------------------------------
// Obligation 12: nothing throws out of either listener
// ---------------------------------------------------------------------------

test('O12 外来依赖抛错时 post-execute 不抛、decision 原样返回', async () => {
  const decision = { kind: 'accept' }
  const env = setup({
    doc: doc({ projection: 'shadow' }),
    deps: {
      anchors: {
        get: () => {
          throw new Error('anchors boom')
        },
        set: () => {
          throw new Error('anchors set boom')
        },
        clear: () => {
          throw new Error('anchors clear boom')
        },
      },
      resolveSession: () => {
        throw new Error('resolve boom')
      },
      receipts: {
        append: async () => {
          throw new Error('receipt boom')
        },
      },
      estimateText: () => {
        throw new Error('estimate boom')
      },
      queue: {
        peek: () => undefined,
        set: () => {
          throw new Error('queue set boom')
        },
        clear: () => {},
      },
      usage: {
        last: () => ({ input: 1, cacheRead: 1, output: 1 }),
        markSubstituted: () => {
          throw new Error('usage boom')
        },
      },
    },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  const res = await runPost(env.host, 'TRIGGER', decision)

  assert.equal(res, decision)
})

test('O12 无 agent 时 next() 只调一次并写 skip:no-scope（计划第五条）', async () => {
  const env = setup()
  const res = await env.host.callHook(
    'tools/post-execute',
    [{ name: 'read', agent: undefined }, { content: [{ type: 'text', text: 'x' }] }],
    async () => ({ kind: 'accept' }),
  )
  assert.equal(res.kind, 'accept')
  assert.equal(env.host.nextCalls, 1)
  assert.ok(env.receipts.some((r) => r.code === 'skip:no-scope'))
})

test('O12 越权会话（judgement 假）整条决策链都不跑', async () => {
  let estimated = 0
  const env = setup({
    deps: {
      scope: {
        judgement: () => false,
        read: async () => ({ doc: doc({ projection: 'on' }) }),
      },
      estimateText: () => (estimated += 1, 1),
    },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.receipts.length, 1)
  assert.equal(env.receipts[0]?.code, 'skip:no-scope')
  assert.equal(estimated, 0)
})

// ---------------------------------------------------------------------------
// Gate 3 review: lifecycle and measurement defects
// ---------------------------------------------------------------------------

test('I3 守卫失败后计划按回执作废：下一条回执不得复用旧计划', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })

  await runPost(env.host, 'TRIGGER')
  assert.ok(env.receipts.some((r) => r.code === 'no-candidate'))
  assert.equal(env.plans.has(SESSION), false, 'the considered plan must be dropped')

  // The model omitted the block; this receipt must not fire the old candidate.
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.receipts.some((r) => r.kind === 'shadow'), false)
  assert.equal(env.receipts.filter((r) => r.code === 'no-candidate').length, 1)
})

test('I2 PTC 内层回执不是 root：不决策、不入队、不写收据、不动 anchors', async () => {
  const env = setup({ doc: doc({ shadow: true, projection: 'off' }) })
  const previous = { stepId: 'root', anchors: { root: 'OLD-ANCHOR' } }
  env.anchors.set(SESSION, previous)
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  const innerAgent = { session: { header: { id: SESSION, cwd: '/w' } } }

  const res = await runPost(
    env.host,
    'TRIGGER',
    { kind: 'accept' },
    { parent: { token: 'outer-step' }, agent: innerAgent },
  )

  assert.equal(res.kind, 'accept')
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(env.receipts.length, 0, 'an inner result is not a decision receipt')
  assert.deepEqual(env.anchors.get(SESSION), previous, 'anchors belong to the outer step')
  assert.ok(env.plans.get(SESSION), 'an inner receipt must not consume the outer plan')
  assert.equal(env.deps.sessionState.receiptsFor(SESSION, 1).size, 0, 'no root receipt is filed')

  // The following outer receipt still decides normally.
  await runPost(env.host, 'TRIGGER')
  assert.ok(env.receipts.some((r) => r.kind === 'shadow' && r.decision === 'commit'))
})

test('I3 被 pre-execute 拒绝的替换调用在 post-execute 清 pending（无 dispatch 映射）', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')
  const entry = env.queue.peek(SESSION)
  assert.ok(entry)

  // A denied substituted call never reaches tools/execute, so this post-execute
  // is the only place that can see the matching callId.
  await runPost(env.host, 'Error: approval denied', { kind: 'accept' }, { callId: entry.callId })

  assert.equal(env.queue.peek(SESSION), undefined, 'the denied dispatch must not survive')
})

test('I4 receipts.stopped()：替换在 selector/准入/预算之前 fail-closed', async () => {
  let selectorCalls = 0
  const receipts: Any[] = []
  const env = setup({
    deps: {
      receipts: {
        append: async (r: Any) => {
          receipts.push(r)
        },
        stopped: () => true,
      },
      llm: {
        stream: async function* () {
          selectorCalls += 1
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      selectorRoute: () => ({ provider: 'p', model: 'm' }),
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(selectorCalls, 0, 'a stopped receipt store must not pay for a selector call')
  assert.equal(env.deps.budget.count(), 0, 'a stopped store must not spend budget')
  assert.equal(env.deps.usage.pendingCandidateId(), undefined)
  assert.equal(env.queue.peek(SESSION), undefined)
  assert.equal(receipts.length, 0, 'no receipt can be recorded while the store is stopped')
})

test('I5 projection 收据带 preview 与 args：同 tool/同 turn 的不同调用 hash 不同', async () => {
  const text = 'x'.repeat(4000)
  const env = setup({ doc: doc({ projection: 'shadow' }) })

  await runPost(
    env.host,
    text,
    { kind: 'accept' },
    { callId: 'call-a', arguments: { file_path: '/a' } },
  )
  await runPost(
    env.host,
    text,
    { kind: 'accept' },
    { callId: 'call-b', arguments: { file_path: '/b' } },
  )

  const projections = env.receipts.filter((r) => r.code === 'projection-shadow')
  assert.equal(projections.length, 2)
  const expectedPreview = Array.from(text).slice(0, 256).join('')
  for (const projection of projections) {
    assert.equal(projection.preview, expectedPreview, 'preview is the canonical receipt head')
  }
  assert.deepEqual(projections[0].args, { file_path: '/a' })
  assert.deepEqual(projections[1].args, { file_path: '/b' })
  assert.notEqual(
    receiptHash(projections[0]),
    receiptHash(projections[1]),
    'args must distinguish two calls of the same tool in one turn',
  )
})

test('I5 shadow commit 收据带 preview 与绑定后的 args', async () => {
  const env = setup({ doc: doc({ shadow: true, projection: 'off' }) })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER', { kind: 'accept' }, { arguments: { file_path: '/exec' } })

  const shadow = env.receipts.find((r) => r.kind === 'shadow' && r.code === 'ok')
  assert.ok(shadow)
  assert.deepEqual(shadow.args, { file_path: '/x' }, 'args are the bound decision tree')
  assert.equal(shadow.preview, 'TRIGGER')
})

test('I10 projection_unknown_tools 只计装饰名（mcp__*），普通未配置工具不冒充 mapper gap', async () => {
  const counters = new ProjectionCounters()
  const env = setup({
    doc: doc({ projection: 'shadow' }),
    deps: { projectionCounters: counters },
  })

  await runPost(env.host, 'x'.repeat(4000), { kind: 'accept' }, { name: 'edit' })
  assert.equal(counters.unknownFamilies(), 0, 'edit is a by-design pass, not a mapper gap')

  await runPost(env.host, 'y'.repeat(4000), { kind: 'accept' }, { name: 'mcp__custom__do-thing' })
  assert.equal(counters.unknownFamilies(), 1)
  assert.deepEqual(counters.unknownToolCounts(), { 'mcp__custom__do-thing': 1 })
})

test('I10 selector 调用抛错记 selector-error，而不是 selector-abstain(error)', async () => {
  const env = setup({
    deps: {
      llm: {
        stream: async function* () {
          throw new Error('selector boom')
        },
      },
      selectorRoute: () => ({ provider: 'p', model: 'm' }),
    },
  })
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  const error = env.receipts.find((r) => r.code === 'selector-error')
  assert.ok(error, 'a throwing selector call is a selector-error, not an abstention')
  assert.equal(error.kind, 'skip')
  assert.equal(env.receipts.some((r) => r.code === 'selector-abstain'), false)
})

// ---------------------------------------------------------------------------
// Mutation re-review: each test below must redden when its fix is removed
// ---------------------------------------------------------------------------

test('M1 stopped 早退也清计划：库恢复后旧计划不得驱动后续回执', async () => {
  const env = setup()
  let stopped = true
  // The store keeps recording, it only reports that it is not writing.
  env.deps.receipts.stopped = () => stopped
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })

  await runPost(env.host, 'TRIGGER')
  assert.equal(
    env.plans.has(SESSION),
    false,
    'the plan belongs to this receipt alone; a stopped store cannot use it, so it must be consumed',
  )

  stopped = false
  await runPost(env.host, 'TRIGGER')
  assert.equal(env.queue.peek(SESSION), undefined, 'the recovered store must not consume the earlier plan')
  assert.equal(env.receipts.some((r) => r.kind === 'shadow'), false)
  assert.equal(env.receipts.some((r) => r.code === 'no-candidate'), false)
})

test('M3 stopped 检查先于准入：停止的库上不读准入计量', async () => {
  let lastCalls = 0
  const env = setup({
    deps: {
      receipts: {
        append: async () => {},
        stopped: () => true,
      },
      selectorRoute: () => ({ provider: 'p', model: 'm' }),
      llm: {
        stream: async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
  })
  // `admittedFor` has exactly one measurement: `savedTokensOf` -> `usage.last`.
  // A deps-level spy there observes admission having been entered, which the
  // queue/budget/selector assertions cannot while the store is stopped.
  const usage = env.deps.usage
  const realLast = usage.last.bind(usage)
  usage.last = () => {
    lastCalls += 1
    return realLast()
  }
  env.plans.set(SESSION, {
    goal: 'g',
    steps: [candidate('A', 'TRIGGER'), candidate('B', 'TRIGGER')],
  })

  await runPost(env.host, 'TRIGGER')

  assert.equal(lastCalls, 0, 'admission must not run on a stopped store')
  assert.equal(env.deps.budget.count(), 0)
  assert.equal(env.queue.peek(SESSION), undefined)
})

test('M4 两次 read 的 projection-retrieval 收据 preview/args 必须可区分', async () => {
  const retrievals = new RetrievalLedger()
  retrievals.record(SESSION, '/spill/a')
  retrievals.record(SESSION, '/spill/b')
  const env = setup({ deps: { retrievals } })

  await runPost(
    env.host,
    'alpha retrieval body',
    { kind: 'accept' },
    { callId: 'read-a', arguments: { file_path: '/spill/a' } },
  )
  await runPost(
    env.host,
    'beta retrieval body',
    { kind: 'accept' },
    { callId: 'read-b', arguments: { file_path: '/spill/b' } },
  )

  const receipts = env.receipts.filter((r) => r.code === 'projection-retrieval')
  assert.equal(receipts.length, 2, 'both reads retrieve a projected artifact')
  assert.equal(receipts[0].locator, '/spill/a')
  assert.equal(receipts[1].locator, '/spill/b')
  assert.equal(receipts[0].preview, 'alpha retrieval body')
  assert.equal(receipts[1].preview, 'beta retrieval body')
  assert.deepEqual(receipts[0].args, { file_path: '/spill/a' })
  assert.deepEqual(receipts[1].args, { file_path: '/spill/b' })
  assert.notEqual(
    receiptHash(receipts[0]),
    receiptHash(receipts[1]),
    'two same-tool same-turn retrievals must not hash identically',
  )
})

test('M6 投影前重读 live scope：装配后禁用的 workspace 不得投影', async () => {
  let saves = 0
  const env = setup({
    // The judgement cache says visible (assembly happened before the disable);
    // the live document no longer lists the workspace.
    doc: doc({ mode: 'selected', workspaceIds: [], projection: 'on' }),
    deps: {
      spill: {
        saveText: async () => {
          saves += 1
          return { locator: '/spill/read.txt', retrievalHint: 'read it' }
        },
      },
      hasSpillNotice: () => false,
    },
  })
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'IMPOSSIBLE')] })

  const res = await runPost(
    env.host,
    'x'.repeat(4000),
    { kind: 'accept' },
    { arguments: { file_path: '/big' } },
  )

  assert.equal(saves, 0, 'a disabled workspace must not spill the receipt')
  assert.equal(Object.hasOwn(res, 'content'), false, 'the decision must stay untouched')
  assert.equal(
    env.receipts.some((r) => r.kind === 'projection' || r.kind === 'shadow'),
    false,
    'no projection accounting for a workspace the live document excludes',
  )
})

test('M5 estimateKind 只有 host/unknown：chars/4 的类型关已封死', () => {
  // A type-level pin. `chars/4` was removed from `HookDeps.estimateKind` so no
  // future producer can present a fixed-density guess as a meter reading.
  // @ts-expect-error -- if the arm is re-added this directive becomes unused
  // and `npm run typecheck` fails, which is the red state for this item.
  const removed: NonNullable<HookDeps['estimateKind']> = 'chars/4'
  assert.equal(removed, 'chars/4')
})

// ---------------------------------------------------------------------------
// D1: a result that lands after the turn advanced must not leave the mark
// ---------------------------------------------------------------------------

test('D1 rollover settles the mark and drops the stale plan before a parallel result', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'turn-1', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  assert.ok(env.queue.peek(SESSION), 'turn 1 committed a pending substitution')
  assert.equal(env.usage.pendingCandidateId(), 'A')

  // A plan parsed from a turn-1 response is still parked when the host advances;
  // the first llm/stream of turn 2 has not run yet, so nothing has reconciled it.
  env.plans.set(SESSION, { goal: 'stale', steps: [candidate('B', 'STALE')] })
  env.clock.onModelRequest(2, 0)

  // A parallel tool result lands after the turn advanced.
  await runPost(env.host, 'STALE parallel result', { kind: 'accept' }, { callId: 'parallel' })
  assert.equal(env.queue.peek(SESSION), undefined, 'the previous turn entry is dead')
  assert.equal(
    env.usage.pendingCandidateId(),
    undefined,
    'the rollover must settle the mark, not leave it for the new turn',
  )
  assert.equal(env.plans.has(SESSION), false, 'the stale plan must not fire on the new-turn receipt')

  // The first real request of turn 2 carries a usage sample. A mark left behind
  // would settle here and report a numeric saving for a substitution that never
  // ran; with the rollover settled it has nothing to pair.
  env.usage.request({ input: 41, cacheRead: 1, output: 1 })
  for await (const _chunk of env.host.stream(SESSION)) {
    // drain
  }
  assert.equal(
    env.receipts.some((r) => r.kind === 'substitute-settled'),
    false,
    'a rollover is not a measurement',
  )
})

test('D1 rollover keeps a plan the new turn already parsed', async () => {
  // The stream hook reconciles the plan map on the first real request of a turn.
  // When that has happened, `notePlanTurn` reports false and the parked plan is
  // this turn's: clearing it would discard a valid decision.
  const env = setup({ deps: { sessions: { notePlanTurn: () => false } } })
  env.plans.set(SESSION, { goal: 'turn-1', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  env.plans.set(SESSION, { goal: 'turn-2', steps: [candidate('B', 'NEW-TURN')] })
  env.clock.onModelRequest(2, 0)

  await runPost(env.host, 'NEW-TURN receipt', { kind: 'accept' }, { callId: 'parallel' })

  const entry = env.queue.peek(SESSION)
  assert.equal(entry?.candidateId, 'B', 'a plan parsed for this turn must still fire')
  assert.equal(env.plans.has(SESSION), false, 'the plan remains one-shot after it fires')
  assert.equal(env.usage.pendingCandidateId(), 'B', 'the new decision marks its own usage')
})

// ---------------------------------------------------------------------------
// Round 3: post-execute findings (rows 22, 28, 33, 36)
// ---------------------------------------------------------------------------

test('row 33: AbortSignalLike accepts the host AbortSignal', () => {
  // The declaration is structural so a DOM-free consumer can read it; a real
  // host signal must still satisfy it. This assertion is compiled by
  // `tsconfig.test.json`, so a signature drift fails typecheck, not just this
  // runtime no-op.
  const signal: AbortSignalLike = new AbortController().signal
  assert.equal(signal.aborted, false)
})

test('row 22: a malformed foreign exec is skipped, not thrown out of the hook', async () => {
  // `AgentLike` declares `session/header/id`, but `exec` crosses the host
  // boundary: a foreign host can hand us an agent object without them. The
  // hook must fail closed with a skip receipt, never throw — a throw here
  // would turn the real tool output into an error result.
  const env = setup()
  const res = await runPost(env.host, 'x', { kind: 'accept' }, { agent: {} })

  assert.equal(res.kind, 'accept')
  assert.equal(env.host.nextCalls, 1, 'the waterfall must still have run once')
  assert.ok(
    env.receipts.some((r) => r.code === 'skip:no-scope'),
    'an unreadable agent shape must be the same no-scope pass, not a throw',
  )
})

test('row 28: a rollover after the dispatch was accepted reports the skipped round', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  const entry = env.queue.peek(SESSION)
  assert.ok(entry, 'the decision committed a substitution')
  assert.equal(env.usage.pendingCandidateId(), 'A')

  // The host dispatched the synthesized call and `tools/execute` accepted it:
  // the queue entry is gone, so the substitution really ran. Its result has not
  // arrived yet.
  const dispatched = await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: entry.callId, arguments: entry.args, agent }],
    async () => 'DISPATCHED',
  )
  assert.equal(dispatched, 'DISPATCHED')
  assert.equal(env.queue.peek(SESSION), undefined, 'execute clears on the accept path')

  // A late parallel tool result rolls the turn before the next real request.
  env.clock.onModelRequest(2, 0)
  await runPost(env.host, 'late parallel result', { kind: 'accept' }, { callId: 'parallel' })

  assert.equal(env.usage.pendingCandidateId(), undefined, 'the mark is consumed')
  const settled = env.receipts.find((r) => r.kind === 'substitute-settled')
  assert.ok(settled, 'a dispatched substitution must not be discarded as if it never ran')
  assert.equal(settled.code, 'substitute-settled')
  assert.equal(settled.candidateId, 'A')
  assert.equal(
    settled.saved_input_tokens,
    'unknown',
    'no after-mark sample exists; the line reports the skip without inventing a measurement',
  )
  assert.equal(settled.plan, 'g', 'the settled line keeps the plan evidence')
  assert.deepEqual(settled.guards, [{ text_contains: 'TRIGGER' }])
  assert.equal(
    settled.avoided_total_tokens,
    200_001,
    'row 7: the lower estimate comes from the request that produced the plan (100000 + 100000 + 1)',
  )
})

test('row 26 翻转结算沿用派发回合，而不是翻转回合', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  const entry = env.queue.peek(SESSION)
  assert.ok(entry, 'the decision committed a substitution')
  assert.equal(entry.turn, 1)

  // The host dispatches the synthesized call in turn 1.
  await env.host.callHook(
    'tools/execute',
    [{ name: 'read', callId: entry.callId, arguments: entry.args, agent }],
    async () => 'DISPATCHED',
  )

  // A late parallel result rolls the turn before the next real request.
  env.clock.onModelRequest(2, 0)
  await runPost(env.host, 'late parallel result', { kind: 'accept' }, { callId: 'parallel' })

  const settled = env.receipts.find((r) => r.kind === 'substitute-settled')
  assert.ok(settled)
  assert.equal(
    settled.turn,
    1,
    'a turn-1 substitution must not pair with a turn-2 settled line',
  )
})

test('row 27 pre-execute 拒绝的合成派发在翻转时仍报告被跳过的模型回合', async () => {
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  await runPost(env.host, 'TRIGGER')
  const entry = env.queue.peek(SESSION)
  assert.ok(entry, 'the decision committed a substitution')

  // The model round really is skipped: llm/stream answers with the synthesized
  // call, so a `substitute` receipt is written.
  for await (const _chunk of env.host.stream(SESSION, {
    messages: [{ role: 'tool', content: [{ type: 'text', text: 'TRIGGER' }] }],
  })) {
    // drain
  }
  assert.equal(env.receipts.filter((r) => r.kind === 'substitute').length, 1)

  // `tools/pre-execute` denies the call, so `tools/execute` never runs. The
  // host still runs post-execute for the denied result, and its call id matches
  // the pending entry: that is how the plugin learns the call is over.
  await runPost(env.host, 'denied by pre-execute', { kind: 'accept' }, { callId: entry.callId })
  assert.equal(env.queue.peek(SESSION), undefined, 'the denied call consumes the pending entry')

  // A late parallel result rolls the turn before the next real request.
  env.clock.onModelRequest(2, 0)
  await runPost(env.host, 'late parallel result', { kind: 'accept' }, { callId: 'parallel' })

  const settled = env.receipts.find((r) => r.kind === 'substitute-settled')
  assert.ok(
    settled,
    'a synthesized turn whose dispatch was denied still skipped a model round',
  )
  assert.equal(settled.candidateId, 'A')
  assert.equal(settled.turn, 1, 'the settled line pairs with the synthesis turn')
  assert.equal(
    settled.saved_input_tokens,
    'unknown',
    'the denial produced no after-mark sample; the line must not invent one',
  )
})

test('row 36: an aborted exec.signal returns before projection', async () => {
  let saves = 0
  const controller = new AbortController()
  controller.abort()
  const env = setup({
    doc: doc({ projection: 'on' }),
    deps: {
      spill: {
        saveText: async () => {
          saves += 1
          return { locator: '/spill/read.txt', retrievalHint: 'read it' }
        },
      },
      hasSpillNotice: () => false,
    },
  })
  const decision = { kind: 'accept' }

  const res = await runPost(env.host, 'x'.repeat(4000), decision, { signal: controller.signal })

  assert.equal(res, decision, 'the decision must be returned untouched')
  assert.equal(env.host.nextCalls, 1, 'the waterfall must still have run once')
  assert.equal(saves, 0, 'a cancelled call must not pay the spill write')
  assert.equal(env.receipts.length, 0, 'a cancelled call must not write projection receipts')
})

test('cod#2 a plan arg of -0 or a non-finite number still dispatches', async () => {
  // `JSON.stringify` turns `-0` into `0` and `Infinity` into `null`, so the host
  // hands back a tree that differs from the plan's. Normalising the pending args
  // through the same round trip keeps `sameLiteral` from calling it tampering,
  // which would spend the synthesised turn and run nothing.
  for (const odd of [-0, Number.POSITIVE_INFINITY]) {
    const args = { file_path: '/x', n: odd }
    const env = setup()
    env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER', args)] })
    env.clock.onModelRequest(2, 7)

    await runPost(env.host, 'TRIGGER here')

    const entry = env.queue.peek(SESSION)
    assert.ok(entry, 'a non-shadow commit must enqueue')
    // Exactly what the host will hand back after the synthesised turn is parsed.
    const arrived = JSON.parse(JSON.stringify(entry.args)) as Record<string, unknown>
    const verdict = rejectIfTampered({ name: entry.name, arguments: arrived }, entry)
    assert.equal(verdict.reject, false, `n=${String(odd)} must not read as tampering`)
  }
})

test('qr5#3 an accept carrying its own content does not commit a substitution', async () => {
  // The plan's guards and literals were checked against `ctx.receipt.text`, but
  // an `accept` with its own `content` shows the model different text. Committing
  // would substitute on evidence the model cannot see.
  const env = setup()
  env.plans.set(SESSION, { goal: 'g', steps: [candidate('A', 'TRIGGER')] })
  env.clock.onModelRequest(2, 7)

  // The receipt says "TRIGGER here" (so the guard passes); the model is shown
  // different text. That difference is the whole point of the test.
  const decision = { kind: 'accept', content: [{ type: 'text', text: 'TRIGGER replaced' }] }
  await runPost(env.host, 'TRIGGER here', decision)

  assert.equal(env.queue.peek(SESSION), undefined, 'a rewritten accept must not enqueue')
})

// ---------------------------------------------------------------------------
// Ticket #10: distillation in the projection path
// ---------------------------------------------------------------------------

/** A long bash receipt whose useful line is in the middle the windows cut. */
function bashReceipt(tag = ''): string {
  const line = (index: number) => `${tag}./step-${index}.sh: running checks (${'ok '.repeat(60)})\n`
  const head = Array.from({ length: 20 }, (_, i) => line(i)).join('')
  const tail = Array.from({ length: 20 }, (_, i) => line(100 + i)).join('')
  return `${head}npm ERR! Test failed: expected 3 got 4\nexit code 1\n${tail}`
}

/** A distillation config switched on for bash. */
function distillConfig(over: Partial<Any> = {}): Any {
  return {
    ...DEFAULT_CONFIG,
    distillation: { ...DEFAULT_CONFIG.distillation, enabled: true, ...over },
  }
}

/**
 * The recording `DistillFn`.
 *
 * It answers with a short body quoting the real error line, and counts its
 * calls: "the table won" is proven by the counter not moving.
 */
function distillSeam() {
  const calls: Any[] = []
  const answer = (request: Any) => ({
    text: '`npm test` failed on the assertion:\nnpm ERR! Test failed: expected 3 got 4',
    quotes: ['npm ERR! Test failed: expected 3 got 4'],
    model: request.model,
    tokens: 30,
  })
  return {
    calls,
    distill: {
      async call(request: Any) {
        calls.push(request)
        return answer(request)
      },
    },
    answer,
  }
}

/** One bash post-execute with apply projection, a spill recorder and the fake LLM. */
async function distillSetup(over: { cfg?: Any; doc?: Any; deps?: Record<string, unknown> } = {}) {
  const { DistillStore } = await import('../src/distill/store.ts')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const saved: Any[] = []
  const seam = distillSeam()
  const env = setup({
    doc: doc({ projection: 'on', ...(over.doc ?? {}) }),
    deps: {
      estimateText: (text: string) => Math.ceil(text.length / 4),
      spill: {
        saveText: async (input: Any) => {
          saved.push(input)
          return { locator: '/spill/bash-1.txt', retrievalHint: 'read the full result' }
        },
      },
      formatFooter: (omitted: Any, ref: Any) =>
        `(Omitted ${omitted.count} bytes. Full formatted result stored at: ${ref.locator}. ${ref.retrievalHint}.)`,
      hasSpillNotice: () => false,
      distill: seam.distill,
      distillRoute: () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
      distillStore: new DistillStore(await mkdtemp(join(tmpdir(), 'dsh-distill-post-'))),
      config: over.cfg ?? distillConfig(),
      ...over.deps,
    },
  })
  return { ...env, saved, seam }
}

const runBash = (host: Any, text: string, execOver: Record<string, unknown> = {}) =>
  host.callHook(
    'tools/post-execute',
    [
      { name: 'bash', callId: 'bash-call-1', agent, toolSet: toolSetOf(), ...execOver },
      { content: [{ type: 'text', text }] },
    ],
    async () => ({ kind: 'accept' }),
  )

test('#10 回本预判接进生产装配：horizon 为 0 时不调模型，记 not-worth-it', async () => {
  // The gate is only useful if the wiring feeds it. A `horizonFor` that answers
  // 0 means no further replay is expected, so the cheapest possible answer still
  // cannot cover the call: the receipt must not pay for one.
  const env = await distillSetup({ deps: { horizonFor: () => 0 } })
  const res = await runBash(env.host, bashReceipt(), { arguments: { command: 'npm test' } })

  assert.equal(env.seam.calls.length, 0, 'no model call when the call cannot pay back')
  // Exactly one spill artifact: the projection's own, for the original receipt.
  // A distillation that never ran must not write a second one.
  assert.equal(env.saved.length, 1, 'only the projection spilled; no distillation artifact')
  const receipts = env.receipts
  const receipt = receipts.find((r: Any) => r.code === 'distill-rejected:not-worth-it')
  assert.ok(receipt, `expected a not-worth-it receipt, got ${JSON.stringify(receipts.map((r: Any) => r.code))}`)
  assert.equal(receipt.distill_calls, 0)
  // The ordinary truncation still applies: refusing to distil must not cost the
  // receipt its projection.
  assert.ok(res.content[0].text.startsWith('[output '), res.content[0].text.slice(0, 40))
})

test('#10 没有 horizonFor 时回本预判弃权：不拿配置 horizon 顶替', async () => {
  // The gate must abstain when the host cannot say how many replays are left,
  // rather than falling back to `config.horizonSteps`. The configured horizon is
  // 0 here on purpose: a fallback would then refuse (the call cannot pay back in
  // zero replays) while abstaining calls. With the default horizon of 20 both
  // paths call, and this test would pass either way.
  const env = await distillSetup({ cfg: { ...distillConfig(), horizonSteps: 0 } })
  assert.equal(env.deps.horizonFor, undefined)
  assert.equal(env.deps.config.horizonSteps, 0, 'the fallback this test rules out would refuse')
  const res = await runBash(env.host, bashReceipt(), { arguments: { command: 'npm test' } })

  assert.equal(env.seam.calls.length, 1, 'gate abstains, so the call runs')
  const codes = env.receipts.map((r: Any) => r.code)
  assert.equal(codes.includes('distill-rejected:not-worth-it'), false)
  assert.ok(res.content[0].text.startsWith('[distilled from '), res.content[0].text.slice(0, 40))
})

test('#10 超阈值 bash 回执：历史里是蒸馏正文 + 页脚，spill 里是原文，收据 distill 与页脚字节自洽', async () => {
  const env = await distillSetup()
  const text = bashReceipt()
  const res = await runBash(env.host, text, { arguments: { command: 'npm test' } })

  const body = res.content[0].text
  const total = Array.from(text).length
  assert.ok(body.startsWith(`[distilled from ${total} chars; bash]\n`), body.slice(0, 80))
  assert.ok(body.includes('npm ERR! Test failed: expected 3 got 4'))
  assert.ok(body.includes('(Omitted '))
  assert.ok(body.includes('Full formatted result stored at: /spill/bash-1.txt'))
  assert.equal(env.saved.length, 1, 'the original is spilled')
  assert.equal(env.saved[0].content, text, 'the spill artifact is the original, never the distillation')
  assert.equal(env.saved[0].source.toolName, 'bash')

  const receipt = env.receipts.find((r) => r.code === 'projected')
  assert.ok(receipt, JSON.stringify(env.receipts.map((r) => r.code)))
  assert.equal(receipt.kind, 'projection')
  assert.equal(receipt.mode, 'adopted')
  assert.equal(receipt.distill_tokens, 30)
  assert.equal(receipt.distill_calls, 1)
  // The footer's byte count is the receipt's: original − distilled body.
  const distilled = env.seam.answer({ model: 'x' }).text
  const omitted = Buffer.byteLength(text, 'utf8') - Buffer.byteLength(distilled, 'utf8')
  assert.equal(receipt.omitted_bytes, omitted)
  assert.equal(receipt.distill_omitted_bytes, omitted)
  assert.ok(body.includes(`(Omitted ${omitted} bytes.`), 'the footer names the same byte count')
  assert.equal(receipt.distill_bytes, Buffer.byteLength(distilled, 'utf8'))
  assert.equal(omitted + receipt.distill_bytes, Buffer.byteLength(text, 'utf8'), 'the two halves close the byte account')
  // `saved_projection_tokens` is the meter's `before − after` over the pair the
  // projection always prices: the original and the receipt that enters
  // history. The pairing matches every other projection receipt (`before` =
  // estimator, `after` = code-point length). `distill_saved_tokens` is the
  // distillation's own pair, against the truncation view it replaced.
  // (The receipt deliberately pairs the estimator's `before` with the
  // code-point `after`, exactly as the pre-#10 projection does; the sum is the
  // field, not a recomputation.)
  assert.equal(typeof receipt.before, 'number')
  assert.equal(typeof receipt.after, 'number')
  assert.ok(typeof receipt.distill_saved_tokens === 'number' && receipt.distill_saved_tokens > 0)
})

test('#10 基线含页脚：同一个回执换一个更长的页脚，蒸馏省下的量随之变化', async () => {
  // A one-sided bound cannot catch a dropped footer (the baseline only gets
  // shorter, so any "no more than" assertion still holds). The footer's
  // participation is only observable by changing it: the adopted body is
  // identical in both runs, so `before` — and therefore the saving — must move
  // by exactly the footer's delta.
  // The footer comes from `resolveFooter`, not `deps.formatFooter`: that is the
  // seam the production path resolves through.
  const short = await distillSetup({
    deps: { resolveFooter: () => (o: Any, ref: Any) => `(${o.count}b ${ref.locator})` },
  })
  const long = await distillSetup({
    deps: {
      resolveFooter: () => (o: Any, ref: Any) =>
        `(${o.count} bytes omitted. The full formatted result is stored at ${ref.locator}. ${ref.retrievalHint}. Read that file again if you need the middle of the output.)`,
    },
  })
  const text = bashReceipt()
  await runBash(short.host, text)
  await runBash(long.host, text)

  const a = short.receipts.find((r) => r.mode === 'adopted')
  const b = long.receipts.find((r) => r.mode === 'adopted')
  assert.ok(a !== undefined && b !== undefined)
  assert.ok(
    a.before !== b.before,
    `baseline must move with the footer: ${String(a.before)} vs ${String(b.before)}`,
  )
  assert.ok(
    (b.before as number) - (a.before as number) >= 10,
    'the difference is the footer delta in tokens, not rounding',
  )
})

test('#10 同一回执重放两次：字节相同、数值相同，假 DistillFn 只被调用一次', async () => {
  const env = await distillSetup()
  const text = bashReceipt()
  const first = await runBash(env.host, text, { arguments: { command: 'npm test' } })
  const second = await runBash(env.host, text, { arguments: { command: 'npm test' } })
  assert.equal(first.content[0].text, second.content[0].text, 'same receipt → same bytes')
  assert.equal(env.seam.calls.length, 1, 'the pinned product replaces the second call')

  const adopted = env.receipts.filter((r) => r.code === 'projected')
  assert.equal(adopted.length, 2)
  assert.equal(adopted[0].omitted_bytes, adopted[1].omitted_bytes)
  assert.equal(adopted[1].distill_calls, 0, 'a hit is charged nothing')
  assert.equal(adopted[1].distill_tokens, undefined)
  assert.equal(adopted[0].saved_projection_tokens, adopted[1].saved_projection_tokens)
})

test('#10 伪造引用 → distill-rejected:unverifiable，历史里是截断视图', async () => {
  const env = await distillSetup({
    deps: {
      distill: {
        async call() {
          return { text: 'made up', quotes: ['this line never existed'], model: 'm' }
        },
      },
    },
  })
  const text = bashReceipt()
  const res = await runBash(env.host, text)
  // #9: a refusal falls back to the deterministic truncation, so enabling
  // distillation can never be worse than plain projection. The body is the
  // projection's head/tail view, not the raw receipt.
  assert.ok(res?.content?.[0]?.text.includes('[output '), 'the refusal falls back to the truncation view')
  const receipt = env.receipts.find((r) => r.code === 'distill-rejected:unverifiable')
  assert.ok(receipt, JSON.stringify(env.receipts.map((r) => r.code)))
  assert.equal(receipt.kind, 'skip')
  // This fake reports no token count, so none is claimed.
  assert.equal(receipt.distill_tokens, undefined)
  assert.equal(receipt.mode, 'rejected')
  assert.equal(env.receipts.some((r) => r.code === 'distilled'), false)
})

test('#10 蒸馏比截断长 → distill-rejected:not-smaller', async () => {
  const env = await distillSetup({
    deps: {
      distill: {
        async call(request: Any) {
          // A "summary" as long as the receipt itself, quoting a real line.
          return {
            text: request.text,
            quotes: ['npm ERR! Test failed: expected 3 got 4'],
            model: 'm',
          }
        },
      },
    },
  })
  const text = bashReceipt()
  const res = await runBash(env.host, text)
  assert.ok(res?.content?.[0]?.text.includes('[output '), 'a refusal falls back to the truncation view')
  const receipt = env.receipts.find((r) => r.code === 'distill-rejected:not-smaller')
  assert.ok(receipt)
  assert.equal(receipt.mode, 'rejected')
  assert.equal(receipt.reason, 'not-smaller')
  // This is the one refusal that lands after the original was spilled: the
  // size comparison needs the real footer, and the footer names the artifact.
  // The host backend has no delete, so the artifact stays — report its size
  // rather than letting every refusal add an invisible file.
  assert.equal(receipt.distill_spilled_bytes, Buffer.byteLength(text, 'utf8'))
})

test('#10 status 把蒸馏自己的节省与拒绝留下的原文分别记账', async () => {
  const { runBoost } = await import('../src/tools/boost.ts')
  const env = await distillSetup()
  await runBash(env.host, bashReceipt('a'))
  // A second receipt whose "summary" is as long as the input: refused after
  // its original was spilled, so it contributes spilled bytes but no saving.
  const long = await distillSetup({
    deps: {
      distill: {
        async call(request: Any) {
          return { text: request.text, quotes: ['npm ERR! Test failed: expected 3 got 4'], model: 'm' }
        },
      },
    },
  })
  await runBash(long.host, bashReceipt('b'))

  const status = (await runBoost({
    args: { cmd: 'status' },
    scope: env.deps.scope,
    receipts: {
      scan: async function* () {
        yield* [...env.receipts, ...long.receipts] as Any[]
      },
      readErrors: () => 0,
      scanTruncated: () => false,
      stopped: () => false,
    } as Any,
  }) as Any).data

  assert.ok(status.distill.saved_tokens > 0, 'the adopted receipt reports what distillation saved')
  assert.ok(status.distill.spilled_bytes > 0, 'the refused receipt reports the original it left behind')
})

test('#10 挂起超过 timeoutMs → distill-rejected:timeout，不抛', async () => {
  let attempts = 0
  const env = await distillSetup({
    cfg: distillConfig({ timeoutMs: 100 }),
    deps: {
      distill: {
        call: () => {
          attempts += 1
          return new Promise(() => {})
        },
      },
    },
  })
  const text = bashReceipt()
  const res = await runBash(env.host, text)
  assert.ok(res?.content?.[0]?.text.includes('[output '), 'a refusal falls back to the truncation view')
  const receipt = env.receipts.find((r) => r.code === 'distill-rejected:timeout')
  assert.ok(receipt)
  assert.equal(receipt.distill_calls, 1)
  // A timeout is the one refusal that is not pinned, so a replay tries again.
  // (The spill above is the *projection's* — the truncation view always writes
  // its original — not a distilled product.)
  const before = attempts
  await runBash(env.host, text)
  assert.equal(attempts, before + 1, 'an unanswered timeout pins nothing')
})

test('#10 DistillFn 抛错 → distill-failed，返回正常', async () => {
  const env = await distillSetup({
    deps: {
      distill: {
        async call() {
          throw new Error('provider exploded')
        },
      },
    },
  })
  const res = await runBash(env.host, bashReceipt())
  assert.ok(res?.content?.[0]?.text.includes('[output '), 'a refusal falls back to the truncation view')
  assert.ok(env.receipts.some((r) => r.code === 'distill-failed' && r.kind === 'skip'))
})

test('#10 没有 LLM 或没有路由 → distill-failed（不报新的降级码）', async () => {
  for (const deps of [{ distill: undefined }, { distillRoute: () => undefined }]) {
    const env = await distillSetup({ deps })
    const res = await runBash(env.host, bashReceipt())
    assert.ok(res?.content?.[0]?.text.includes('[output '), 'a refusal falls back to the truncation view')
    const receipt = env.receipts.find((r) => r.code === 'distill-failed')
    assert.ok(receipt)
    assert.equal(receipt.distill_calls, 0)
    assert.equal(receipt.mode, 'fallback')
  }
})

test('#10 enabled:false 或族不在列表 → 与 0.2.7 完全一致：不调模型、无 distill 收据、字节相同', async () => {
  const text = bashReceipt()
  const baseline = await (async () => {
    const env = await distillSetup({ deps: { distill: undefined }, cfg: { ...DEFAULT_CONFIG, distillation: { ...DEFAULT_CONFIG.distillation, enabled: false } } })
    const res = await runBash(env.host, text)
    return { body: res.content[0].text, receipts: env.receipts.map((r) => r.code) }
  })()
  assert.ok(baseline.receipts.includes('projected'))

  for (const cfg of [distillConfig({ enabled: false }), distillConfig({ families: ['ssh'] })]) {
    const env = await distillSetup({ cfg })
    const res = await runBash(env.host, text)
    assert.equal(res.content[0].text, baseline.body, 'byte-identical to the 0.2.7 projection')
    assert.equal(env.seam.calls.length, 0, 'the model is never called')
    assert.deepEqual(env.receipts.map((r) => r.code), baseline.receipts)
  }
})

test('#10 ssh 族同样可蒸馏；read 族永不蒸馏', async () => {
  const env = await distillSetup({ cfg: distillConfig({ families: ['bash', 'ssh'] }) })
  const text = bashReceipt()
  const res = await env.host.callHook(
    'tools/post-execute',
    [{ name: 'ssh', callId: 'ssh-1', agent, toolSet: toolSetOf() }, { content: [{ type: 'text', text }] }],
    async () => ({ kind: 'accept' }),
  )
  assert.match(res.content[0].text, /\[distilled from [\d,]+ chars; ssh\]/)

  const readEnv = await distillSetup({ cfg: distillConfig({ families: ['bash', 'ssh', 'read'] }) })
  const big = 'r'.repeat(9000)
  const readRes = await runPost(readEnv.host, big)
  assert.match(readRes.content[0].text, /^\[output /)
  assert.ok(readEnv.receipts.some((r) => r.code === 'projected' && r.mode === undefined), 'an ordinary projection')
  assert.equal(readEnv.seam.calls.length, 0)
})

test('#10 投影 shadow 模式不蒸馏：只记 projection-shadow', async () => {
  const env = await distillSetup({ doc: doc({ projection: 'shadow' }) })
  const res = await runBash(env.host, bashReceipt())
  assert.equal(res?.content, undefined, 'shadow mode replaces nothing')
  assert.ok(env.receipts.some((r) => r.code === 'projection-shadow'))
  assert.equal(env.receipts.some((r) => r.mode !== undefined), false, 'no distillation receipt in shadow mode')
  // The receipt is the only observable a user sees; the call itself is the
  // cost. Shadow mode must not pay for a model call, spill the original or pin
  // a product (design §5.4: shadow writes nothing).
  assert.equal(env.seam.calls.length, 0, 'shadow mode must not call the distiller')
  assert.equal(env.saved.length, 0, 'shadow mode must not spill')
})

test('#10 蒸馏收据带 distill_mode，status 据此计 calls/tokens/adopted/rejected/fallback', async () => {
  const { runBoost } = await import('../src/tools/boost.ts')
  const env = await distillSetup()
  await runBash(env.host, bashReceipt('a'))
  await runBash(env.host, bashReceipt('b'))
  const result = await runBoost({
    args: { cmd: 'status' },
    scope: env.deps.scope,
    receipts: {
      scan: async function* () {
        yield* env.receipts as Any[]
      },
      readErrors: () => 0,
      scanTruncated: () => false,
      stopped: () => false,
    } as Any,
  })
  assert.equal(result.ok, true)
  const status = (result as Any).data
  assert.deepEqual(Object.keys(status.distill).sort(), [
    'adopted',
    'calls',
    'fallback',
    'input_chars',
    'rejected',
    'saved_tokens',
    'spilled_bytes',
    'tokens',
  ])
  // The only per-method measurement of what distillation bought: adopted
  // receipts record it, everything else contributes nothing.
  assert.ok(status.distill.saved_tokens > 0, 'an adopted receipt reports its saving here')
  // Two receipts: each called the model (a different receipt is a different
  // pinned product) and each was adopted. `calls` counts the model calls;
  // `adopted` counts the decisions; `tokens` sums only what the model reported.
  assert.equal(status.distill.calls, 2)
  assert.equal(status.distill.adopted, 2)
  assert.equal(status.distill.tokens, 60)
  // The prompt is the receipt body, and an auxiliary request never enters the
  // usage ledger — this sum is the only record of that half of the cost.
  assert.ok(status.distill.input_chars > 0)
  assert.equal(status.distill.rejected, 0)
  assert.equal(status.distill.fallback, 0)
})

test('#10 mode=late 的收据只加 token：不算 calls、不算任何结局', async () => {
  // A timed-out call writes its own receipt (calls: 1, tokens: absent). When its
  // answer lands afterwards it writes a second line; if that line also counted a
  // call the two would disagree with the one model request that happened.
  const { runBoost } = await import('../src/tools/boost.ts')
  const env = await distillSetup()
  const late = [
    { kind: 'skip', code: 'distill-late', mode: 'late', distill_calls: 0, distill_tokens: 42, distill_input_chars: 9000 },
  ]
  const result = await runBoost({
    args: { cmd: 'status' },
    scope: env.deps.scope,
    receipts: {
      scan: async function* () {
        yield* late as Any[]
      },
      readErrors: () => 0,
      scanTruncated: () => false,
      stopped: () => false,
    } as Any,
  })
  assert.equal(result.ok, true)
  const status = (result as Any).data
  assert.equal(status.distill.tokens, 42, 'the late call\'s cost is now visible')
  assert.equal(status.distill.calls, 0, 'no extra call is claimed')
  assert.equal(status.distill.adopted, 0)
  assert.equal(status.distill.rejected, 0)
  assert.equal(status.distill.fallback, 0)
})
