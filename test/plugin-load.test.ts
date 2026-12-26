import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../src/index.ts'
import { resolveBoostRoot } from '../src/host/root.ts'

/** A stable workspace id for the visibility cases. */
const WORKSPACE = 'ws-vis'
import { ReceiptStore } from '../src/receipts/store.ts'
import { ScopeStore } from '../src/scope/store.ts'
import { fakeHost } from './fakes/host.ts'
import type { PluginContext } from '../src/types.ts'
import { DEFAULT_CONFIG } from '../src/config.ts'

test('插件导出 cordis 需要的元数据', () => {
  assert.equal(plugin.name, 'dsh-boost')
  // `llm` is deliberately absent: projection and admission need no LLM, and a
  // hard injection would leave the whole plugin pending on a composition
  // without the model runtime. The selector resolves it lazily and fails
  // closed with `selector-unavailable` (finding 6).
  assert.deepEqual([...plugin.inject], ['tools', 'systemPrompt'])
  assert.equal(typeof plugin.apply, 'function')
})

test('apply 接受 ctx 与 config 两个参数', () => {
  assert.equal(plugin.apply.length, 2)
})

test('patch 行的 id/name 与 plugin.name、包名三者一致（R50）', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const yml = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const rowId = yml.match(/^\s*-\s*id:\s*['"]?([^'"\s]+?)['"]?\s*$/m)?.[1]
  const rowName = yml.match(/^\s*name:\s*['"]?([^'"\s]+?)['"]?\s*$/m)?.[1]
  assert.equal(plugin.name, 'dsh-boost')
  assert.equal(pkg.name, plugin.name)
  assert.equal(rowId, plugin.name)
  assert.equal(rowName, plugin.name)
})

test('apply 用假 ctx 调用不抛错，并记录解析后的步数预算（T1 补测）', () => {
  const messages: string[] = []
  const ctx = {
    logger: {
      info: (msg: string) => messages.push(msg),
      warn: () => {},
    },
  } as unknown as PluginContext

  assert.doesNotThrow(() => plugin.apply(ctx, { stepsPerTurn: 4 }))
  assert.ok(
    messages.some((msg) => msg.includes('stepsPerTurn=4')),
    `missing resolved step budget in logs: ${JSON.stringify(messages)}`,
  )
})

test('apply 从 $DSH_HOME 装配挂载点与会话事件（R4 + G3）', () => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = join(tmpdir(), 'dsh-boost-apply')
  try {
    const host = fakeHost({
      get: () => {
        throw new Error('ctx.get must not be used to resolve the data root')
      },
    })

    assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
    assert.deepEqual(host.hooked().sort(), [
      'agent/pre-step',
      'agent/request',
      'llm/stream',
      'session/disposed',
      'session/event',
      'session/flush',
      'system-prompt/assemble',
      'systemPrompt',
      'tools/execute',
      'tools/post-execute',
    ])
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

test('apply 重复调用不重复挂载（重复 section 视为已装配）', () => {
  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, {})
  plugin.apply(host as unknown as PluginContext, {})
  assert.equal(host.hookCount('tools/post-execute'), 1)
  // Two llm/stream listeners: the frozen stream hook plus the deprecated-event
  // drift detector, which only watches and passes through.
  assert.equal(host.hookCount('llm/stream'), 2)
  assert.equal(host.hookCount('tools/execute'), 1)
  assert.equal(host.section('dsh-boost')?.name, 'dsh-boost')
  assert.equal(host.tools.definitions.length, 1)
})

test('apply 在 tools.resolve 存在时注册 boost 工具（注册无条件，可见性按 scope 判定）', async () => {
  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, {})
  assert.equal(host.tools.definitions.length, 1)
  const def = host.tools.definitions[0].def
  assert.equal(def.name, 'boost')
  assert.equal(typeof def.output.render, 'function')
  assert.equal(typeof def.execute, 'function')

  // Registration is unconditional — the definition is what the host lists and
  // what `boost status` reports — but visibility follows the scope judgement.
  // With no warmed judgement yet the tool is shown (fail-open); see the
  // dedicated tests below for the visible/invisible cases.
  assert.equal(
    await host.visible('boost', { session: { header: { id: 's1', cwd: '/not-in-scope' } } }),
    true,
    'an unwarmed session key falls open, so the control plane is never lost to a cold cache',
  )
})

test('没有 tools.register 时告警的是工具注册失败，不是已删除的 STEP_WHEN 声明', () => {
  const warnings: string[] = []
  const host = fakeHost()
  host.logger = { info: () => {}, warn: (msg: string) => warnings.push(msg) }
  host.tools = {
    register: undefined,
    resolve: () => [],
  }

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.equal(host.tools.definitions?.length ?? 0, 0)
  assert.ok(
    warnings.some(msg => msg.includes('ERR_BOOST_TOOL_REGISTER_FAILED')),
    JSON.stringify(warnings),
  )
  assert.equal(warnings.includes('ERR_HOST_NO_STEP_WHEN'), false, JSON.stringify(warnings))
})

test('有 tools.register、没有 tools.resolve 时 boost 工具仍注册（row 44）', () => {
  const warnings: string[] = []
  const host = fakeHost()
  host.logger = { info: () => {}, warn: (msg: string) => warnings.push(msg) }
  host.tools.resolve = undefined

  plugin.apply(host as unknown as PluginContext, {})
  assert.equal(host.tools.definitions.length, 1)
  assert.equal(host.tools.definitions[0].def.name, 'boost')
  assert.equal(warnings.includes('ERR_HOST_NO_STEP_WHEN'), false, JSON.stringify(warnings))
})

test('apply 从 config.dshHome 装配数据根（row 75）', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-boost-home-'))
  const envDir = await mkdtemp(join(tmpdir(), 'dsh-boost-env-'))
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(envDir, { recursive: true, force: true })]))
  await mkdir(join(dir, 'boost'), { recursive: true })
  await writeFile(
    join(dir, 'boost', 'scope.json'),
    JSON.stringify({ version: 2, revision: 7, mode: 'selected', workspaceIds: [], shadow: true, projection: 'shadow' }),
  )

  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = envDir
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  })

  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, { dshHome: dir })
  const registration = host.tools.definitions.find((entry: any) => entry.def?.name === 'boost')
  assert.ok(registration)
  const result = await registration.def.execute({ cmd: 'status' }, {})
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.data.scope.revision, 7)
})

test('真正的重复 section 才按已挂载处理，且不重复注册（row 46 / finding 8）', () => {
  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, {})
  const sectionBefore = host.section('dsh-boost')
  const postExecuteBefore = host.hookCount('tools/post-execute')

  const warnings: string[] = []
  host.logger = { info: () => {}, warn: (msg: string) => warnings.push(msg) }
  // The host exposes no duplicate code, so the plain Error's message is the
  // only evidence: it names our section and says it is already registered.
  host.systemPrompt.section = () => {
    throw new Error(
      'prompt section "dsh-boost" is already registered (for a per-agent override, register through that agent\'s `agent.ctx` instead)',
    )
  }

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.equal(host.section('dsh-boost'), sectionBefore)
  assert.equal(host.hookCount('tools/post-execute'), postExecuteBefore)
  assert.equal(host.tools.definitions.length, 1)
  assert.ok(
    warnings.some(msg => msg.includes('ERR_BOOST_ALREADY_MOUNTED')),
    JSON.stringify(warnings),
  )
})

test('非重复的 section 注册错误：独立码 + 原始错误，boost 工具仍然挂载（finding 8）', () => {
  const warnings: string[] = []
  const host = fakeHost()
  host.logger = { info: () => {}, warn: (msg: string) => warnings.push(msg) }
  host.systemPrompt.section = () => {
    throw new Error('EACCES: the prompt registry is read-only')
  }

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.ok(
    warnings.some(msg => msg.includes('ERR_BOOST_SECTION_REGISTER_FAILED')),
    JSON.stringify(warnings),
  )
  assert.ok(
    warnings.some(msg => msg.includes('EACCES: the prompt registry is read-only')),
    'the raw error must be logged, not swallowed',
  )
  assert.equal(
    warnings.some(msg => msg.includes('ERR_BOOST_ALREADY_MOUNTED')),
    false,
    'a non-duplicate must not be misdiagnosed as a duplicate mount',
  )
  // The control tool is the user's only way out: it must still register.
  assert.equal(host.tools.definitions.length, 1)
  assert.equal(host.tools.definitions[0].def.name, 'boost')
})

test('tools.register 抛错时独立告警带稳定码，不冒充 hook 注册失败', () => {
  const warnings: string[] = []
  const host = fakeHost()
  host.logger = { info: () => {}, warn: (msg: string) => warnings.push(msg) }
  host.tools.register = () => {
    throw new Error('duplicate tool name')
  }

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.ok(
    warnings.some(msg => msg.includes('ERR_BOOST_TOOL_REGISTER_FAILED')),
    JSON.stringify(warnings),
  )
  assert.equal(
    warnings.some(msg => msg.includes('hook registration skipped')),
    false,
    JSON.stringify(warnings),
  )
})

// ---------------------------------------------------------------------------
// Finding 3: the verified host line is declared and checked at runtime.
// ---------------------------------------------------------------------------

test('engines.dsh declares the verified host range, not a bare pin (row 2)', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  // The host's compatibility preflight runs `semver.satisfies(..., {includePrerelease:true})`,
  // so the range must admit every 0.2.2, 0.3.x and 0.4.x build this release
  // supports (0.3.0-rc.1 replaced toolSet/`when`/route admission; 0.4.0-rc.1
  // moved the un-injected-service error spelling), while still excluding the
  // next minor.
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.4 <0.5.0-0')
})

test('apply 记录解析到的宿主版本，匹配时只记 info', () => {
  const infos: string[] = []
  const warnings: string[] = []
  const host = fakeHost({
    get: (name: string) =>
      name === 'pluginPackages'
        ? { packageOf: () => ({ name: '@deepseek-ai/dsh-app-boot', version: '0.2.2-rc.4' }) }
        : undefined,
    logger: { info: (msg: string) => infos.push(msg), warn: (msg: string) => warnings.push(msg) },
  })

  plugin.apply(host as unknown as PluginContext, {})
  assert.ok(
    infos.some(msg => msg.includes('0.2.2-rc.4')),
    JSON.stringify(infos),
  )
  assert.equal(
    warnings.some(msg => msg.includes('ERR_HOST_VERSION_MISMATCH')),
    false,
    JSON.stringify(warnings),
  )
})

test('apply 在声明范围之外的宿主版本上告警 ERR_HOST_VERSION_MISMATCH，但不失败', () => {
  const infos: string[] = []
  const warnings: string[] = []
  const host = fakeHost({
    get: (name: string) =>
      name === 'pluginPackages'
        ? { packageOf: () => ({ name: '@deepseek-ai/dsh-app-boot', version: '0.5.0' }) }
        : undefined,
    logger: { info: (msg: string) => infos.push(msg), warn: (msg: string) => warnings.push(msg) },
  })

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.ok(
    warnings.some(
      msg => msg.includes('ERR_HOST_VERSION_MISMATCH') && msg.includes('0.5.0'),
    ),
    JSON.stringify(warnings),
  )
  // A warning, not a hard failure: the mounts still exist.
  assert.equal(host.hookCount('tools/post-execute'), 1)
  assert.equal(host.tools.definitions.length, 1)
})

// ---------------------------------------------------------------------------
// Round 3: auxiliary streams, partial mounts, home expansion, spill health.
// ---------------------------------------------------------------------------

/** A registry that resolves the test agent's cwd to one workspace. */
const TEST_REGISTRY = {
  list: () => [{ id: 'ws-1', path: '/real/w/a' }],
  resolveByPath: async (path: string) =>
    path.replace(/\/+$/, '') === '/real/w/a' ? { id: 'ws-1' } : undefined,
}

/** Apply the plugin against a fake host with a mutable soft-service map. */
async function appliedHost(
  t: TestContext,
  options: {
    services?: Map<string, unknown>
    beforeApply?: (host: any) => void
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-boost-load-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const services = options.services ?? new Map<string, unknown>()
  const warnings: string[] = []
  const infos: string[] = []
  const host = fakeHost({
    get: (name: string) => services.get(name),
    logger: {
      info: (message: string) => infos.push(message),
      warn: (message: string) => warnings.push(message),
    },
  })
  options.beforeApply?.(host)
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    plugin.apply(host as unknown as PluginContext, {})
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
  return { host, home, root: join(home, 'boost'), services, warnings, infos }
}

/** Run the registered `boost status` and return its data. */
async function statusOf(host: any): Promise<any> {
  const registration = host.tools.definitions.find((entry: any) => entry.def?.name === 'boost')
  assert.ok(registration, 'boost tool must be registered')
  const result = await registration.def.execute({ cmd: 'status' }, {})
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.data
}

/** Codes of every receipt in one session's shard. */
async function receiptCodes(root: string, sessionId: string): Promise<string[]> {
  const codes: string[] = []
  for await (const receipt of new ReceiptStore(root).scan(sessionId)) codes.push(receipt.code)
  return codes
}

/** The agent shape the hooks read. */
type TestAgent = { session: { header: { id: string; cwd: string } } }

/** Warm the visibility cache the way the host does: assemble before the step. */
async function assembleWarm(host: any, agent: TestAgent): Promise<void> {
  const assembly = { sections: [], contexts: [], variables: {} }
  await host.callHook('system-prompt/assemble', [assembly, { agent, scope: agent }], () => assembly)
}

test('row 1: purpose 标记的辅助流不是 complete-section 证据', async (t) => {
  const services = new Map<string, unknown>([['workspaceRegistry', TEST_REGISTRY]])
  const app = await appliedHost(t, { services })
  await new ScopeStore(app.root).write(doc => ({ ...doc, mode: 'global' }), 0)
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }
  await assembleWarm(app.host, agent)

  // The session-title provider sends its own system prompt, which never carries
  // <CHISEL_PLAN>; treating it as a swallow would poison the process counters
  // and disable the session's visibility for the rest of the step.
  app.host.stream('s1', {
    purpose: 'session-title',
    messages: [{ role: 'system', content: [{ type: 'text', text: 'write a title' }] }],
  })

  let status = await statusOf(app.host)
  assert.equal(status.protocol_suppressed, 0)
  assert.equal(status.degraded.includes('ERR_HOST_COMPLETE_SECTION'), false)
  assert.equal(
    app.warnings.some(message => message.includes('ERR_HOST_COMPLETE_SECTION')),
    false,
    JSON.stringify(app.warnings),
  )
  assert.equal(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), false)

  // The probe still runs for a real request. Detecting this one also proves the
  // auxiliary request did not flip the session's visibility off: a flipped
  // judgement would have skipped the probe entirely.
  app.host.stream('s1', {
    messages: [{ role: 'system', content: [{ type: 'text', text: 'persona only' }] }],
  })
  status = await statusOf(app.host)
  assert.equal(status.protocol_suppressed, 1)
  assert.ok(status.degraded.includes('ERR_HOST_COMPLETE_SECTION'), JSON.stringify(status.degraded))
  assert.ok(app.warnings.some(message => message.includes('ERR_HOST_COMPLETE_SECTION')))
})

test('row 2: 非重复 section 失败后其余三个挂载仍挂上，并报 ERR_BOOST_PARTIAL_MOUNT', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => {
      host.systemPrompt.section = () => {
        throw new Error('EACCES: the prompt registry is read-only')
      }
    },
  })

  // `registerHooks` aborts at the section mount; the three event mounts must
  // not silently disappear with it.
  assert.equal(app.host.hookCount('tools/post-execute'), 1)
  assert.equal(app.host.hookCount('llm/stream'), 2, 'synthesizer + drift detector')
  assert.equal(app.host.hookCount('tools/execute'), 1)
  assert.ok(app.warnings.some(message => message.includes('ERR_BOOST_SECTION_REGISTER_FAILED')))
  assert.ok(app.warnings.some(message => message.includes('ERR_BOOST_PARTIAL_MOUNT')))

  const status = await statusOf(app.host)
  assert.ok(
    status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'),
    JSON.stringify(status.degraded),
  )
})

test('row 2: 一个事件挂载失败不拖累其余挂载，status 报 ERR_BOOST_PARTIAL_MOUNT', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => {
      const on = host.on.bind(host)
      host.on = (name: string, handler: (...args: any[]) => unknown, options?: unknown) => {
        if (name === 'tools/post-execute') throw new Error('cordis: context is not active')
        return on(name, handler, options as never)
      }
    },
  })

  assert.equal(app.host.hookCount('tools/post-execute'), 0)
  assert.equal(app.host.hookCount('llm/stream'), 2)
  assert.equal(app.host.hookCount('tools/execute'), 1)
  assert.ok(app.warnings.some(message => message.includes('ERR_BOOST_PARTIAL_MOUNT')))

  const status = await statusOf(app.host)
  assert.ok(
    status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'),
    JSON.stringify(status.degraded),
  )
})

test('row 30: resolveBoostRoot 像宿主一样展开 ~（覆写与 env 都展开）', () => {
  const saved = process.env.DSH_HOME
  try {
    delete process.env.DSH_HOME
    assert.equal(resolveBoostRoot({ dshHome: '~' }), join(homedir(), 'boost'))
    assert.equal(resolveBoostRoot({ dshHome: '~/x' }), join(homedir(), 'x', 'boost'))
    process.env.DSH_HOME = '~/env-x'
    assert.equal(resolveBoostRoot(), join(homedir(), 'env-x', 'boost'))
    assert.equal(resolveBoostRoot({ dshHome: '/abs/x' }), join('/abs/x', 'boost'))
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

test('row 31: 坏掉的 spill store 首次失败后会重新解析服务', async (t) => {
  const broken = {
    async saveText(): Promise<never> {
      throw new Error('EIO: the spill store is read-only')
    },
  }
  const healthy = {
    async saveText() {
      return { locator: '/spill/read.txt', bytes: 1, retrievalHint: 'read it' }
    },
  }
  const services = new Map<string, unknown>([
    ['workspaceRegistry', TEST_REGISTRY],
    ['tokenMeter', { estimateMessage: () => 7 }],
    ['spillStore', broken],
  ])
  const app = await appliedHost(t, { services })
  await new ScopeStore(app.root).write(
    doc => ({ ...doc, mode: 'global', projection: 'on', shadow: false }),
    0,
  )
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }
  await assembleWarm(app.host, agent)

  const big = 'x'.repeat(5000)
  const exec = (callId: string) => ({
    name: 'read',
    callId,
    agent,
    arguments: { file_path: '/real/w/a/f' },
  })
  const result = { content: [{ type: 'text', text: big }] }

  await app.host.callHook('tools/post-execute', [exec('c1'), result], () => ({ kind: 'accept' }))
  let codes = await receiptCodes(app.root, 's1')
  assert.ok(codes.includes('projection-skipped:spill-failed'), JSON.stringify(codes))

  // Replace the provider before anything else reads it again; a memo that
  // trusted the first successful `ctx.get` forever would keep using the dead
  // backend and skip every later projection.
  services.set('spillStore', healthy)
  await app.host.callHook('tools/post-execute', [exec('c2'), result], () => ({ kind: 'accept' }))
  codes = await receiptCodes(app.root, 's1')
  assert.ok(codes.includes('projected'), JSON.stringify(codes))

  // The present-but-broken store must be visible even though `hasSpill` is
  // true: the failed write left `projection-skipped:spill-failed` behind. The
  // code is its own — a store that rejects writes is not an absent store.
  const status = await statusOf(app.host)
  assert.equal(status.counts.projected, 1)
  assert.ok(status.degraded.includes('ERR_HOST_SPILL_FAILING'), JSON.stringify(status.degraded))
})

test('row 34: build 元数据不触发 ERR_HOST_VERSION_MISMATCH', () => {
  const warnings: string[] = []
  const infos: string[] = []
  const host = fakeHost({
    get: (name: string) =>
      name === 'pluginPackages'
        ? {
            packageOf: () => ({
              name: '@deepseek-ai/dsh-app-boot',
              version: '0.2.2-rc.4+build.5',
            }),
          }
        : undefined,
    logger: {
      info: (message: string) => infos.push(message),
      warn: (message: string) => warnings.push(message),
    },
  })

  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  assert.equal(
    warnings.some(message => message.includes('ERR_HOST_VERSION_MISMATCH')),
    false,
    JSON.stringify(warnings),
  )
  assert.ok(infos.some(message => message.includes('0.2.2-rc.4+build.5')), JSON.stringify(infos))
})

// ---------------------------------------------------------------------------
// Row 51: the guard follows `engines.dsh`, not exact string equality.
// ---------------------------------------------------------------------------

/** Apply once against a host that reports `version`; return its log lines. */
function applyAtVersion(version: string): { warnings: string[]; infos: string[] } {
  const warnings: string[] = []
  const infos: string[] = []
  const host = fakeHost({
    get: (name: string) =>
      name === 'pluginPackages'
        ? { packageOf: () => ({ name: '@deepseek-ai/dsh-app-boot', version }) }
        : undefined,
    logger: { info: (message: string) => infos.push(message), warn: (message: string) => warnings.push(message) },
  })
  assert.doesNotThrow(() => plugin.apply(host as unknown as PluginContext, {}))
  return { warnings, infos }
}

test('row 51: the verified builds are inside engines.dsh — no mismatch warning', () => {
  for (const version of ['0.2.2-rc.4', '0.2.2-rc.5', '0.3.0-rc.1', '0.4.0-rc.1']) {
    const { warnings, infos } = applyAtVersion(version)
    assert.equal(
      warnings.some(message => message.includes('ERR_HOST_VERSION_MISMATCH')),
      false,
      `${version}: ${JSON.stringify(warnings)}`,
    )
    assert.ok(
      infos.some(message => message.includes(version) && message.includes('(verified)')),
      `${version}: ${JSON.stringify(infos)}`,
    )
  }
})

test('row 51: a host inside the range but not verified is a note, not a warning', () => {
  for (const version of ['0.2.2', '0.3.0', '0.3.0-rc.2', '0.4.0']) {
    const { warnings, infos } = applyAtVersion(version)
    assert.equal(
      warnings.some(message => message.includes('ERR_HOST_VERSION_MISMATCH')),
      false,
      `${version}: ${JSON.stringify(warnings)}`,
    )
    assert.ok(
      infos.some(
        message =>
          message.includes(version) &&
          message.includes('not one of the builds this was verified against'),
      ),
      `${version}: ${JSON.stringify(infos)}`,
    )
  }
})

test('row 51: a host outside engines.dsh still warns, including both bounds', () => {
  // `0.2.2-rc.3` is below the lower bound; `0.5.0-0` is the exclusive upper
  // bound itself, and `0.5.0` is above it.
  for (const version of ['0.2.2-rc.3', '0.5.0-0', '0.5.0']) {
    const { warnings } = applyAtVersion(version)
    assert.ok(
      warnings.some(
        message => message.includes('ERR_HOST_VERSION_MISMATCH') && message.includes(version),
      ),
      `${version}: ${JSON.stringify(warnings)}`,
    )
  }
})

// ---------------------------------------------------------------------------
// Row 6: a present-but-broken registry must reach `degraded`.
// ---------------------------------------------------------------------------

test('row 6: a throwing workspace registry is a stable degraded code, not a healthy plugin', async (t) => {
  const services = new Map<string, unknown>([
    [
      'workspaceRegistry',
      {
        list: () => {
          throw new Error('registry boom')
        },
      },
    ],
  ])
  const app = await appliedHost(t, { services })

  const status = await statusOf(app.host)
  // Presence is still true — the operator must not be told the registry is
  // absent. The broken capability is its own code.
  assert.equal(status.hasWorkspaceRegistry, true)
  assert.ok(
    status.degraded.includes('ERR_HOST_WORKSPACE_REGISTRY_BROKEN'),
    JSON.stringify(status.degraded),
  )
  assert.equal(status.degraded.includes('ERR_HOST_NO_WORKSPACE_REGISTRY'), false)

  // A malformed list is the same failure: every session resolves invisible.
  services.set('workspaceRegistry', { list: () => null })
  const malformed = await statusOf(app.host)
  assert.ok(
    malformed.degraded.includes('ERR_HOST_WORKSPACE_REGISTRY_BROKEN'),
    JSON.stringify(malformed.degraded),
  )

  // The probe is live: a repaired provider clears the code on the next status.
  services.set('workspaceRegistry', TEST_REGISTRY)
  const repaired = await statusOf(app.host)
  assert.equal(repaired.hasWorkspaceRegistry, true)
  assert.equal(repaired.degraded.includes('ERR_HOST_WORKSPACE_REGISTRY_BROKEN'), false)
})

// ---------------------------------------------------------------------------
// Row 50: spill presence is not spill capability.
// ---------------------------------------------------------------------------

test('row 50: a present spillStore without saveText is visible before the first projection', async (t) => {
  const services = new Map<string, unknown>([['spillStore', {}]])
  const app = await appliedHost(t, { services })
  await new ScopeStore(app.root).write(doc => ({ ...doc, projection: 'on' }), 0)

  const status = await statusOf(app.host)
  assert.equal(status.hasSpill, true)
  assert.ok(status.degraded.includes('ERR_HOST_SPILL_UNUSABLE'), JSON.stringify(status.degraded))
  assert.equal(status.degraded.includes('ERR_HOST_NO_SPILL'), false)

  // The probe re-reads the provider, so a repaired store clears the code
  // without waiting for the first projection to fail.
  services.set('spillStore', {
    async saveText() {
      return { locator: '/spill/x', bytes: 1, retrievalHint: 'read it' }
    },
  })
  const repaired = await statusOf(app.host)
  assert.equal(repaired.hasSpill, true)
  assert.equal(repaired.degraded.includes('ERR_HOST_SPILL_UNUSABLE'), false)
})

// ---------------------------------------------------------------------------
// Finding 7: the published entrypoint graph must not import host types.
// ---------------------------------------------------------------------------

test('公开 types 模块只含结构化宿主类型，模块增强留在发布图之外（finding 7）', async () => {
  const source = await readFile(new URL('../src/types.ts', import.meta.url), 'utf8')
  assert.equal(
    source.includes("from '@deepseek-ai/"),
    false,
    'src/types.ts is reachable from dist/index.d.ts; it must not import a host package',
  )
  assert.equal(
    source.includes('declare module'),
    false,
    'a module augmentation in src/types.ts leaks into the published declaration graph',
  )
  // The selector still needs the purpose key; it lives in an ambient input
  // file that tsc consumes but never emits.
  const augment = await readFile(new URL('../src/host-augment.d.ts', import.meta.url), 'utf8')
  assert.match(augment, /declare module '@deepseek-ai\/dsh-llm\/types'/)
})

// ---------------------------------------------------------------------------
// Round 4: per-listener attribution, service invalidation, event absence,
// foreign section ownership.
// ---------------------------------------------------------------------------

/** Replace `host.on` so one named mount throws, as a disposed cordis ctx would. */
function failMount(host: any, event: string): void {
  const on = host.on.bind(host)
  host.on = (name: string, handler: (...args: any[]) => unknown, options?: unknown) => {
    if (name === event) throw new Error('cordis: context is not active')
    return on(name, handler, options as never)
  }
}

/** The seven session listeners this plugin owns. */
const SESSION_EVENTS = [
  'system-prompt/assemble',
  'agent/pre-step',
  'agent/request',
  'llm/stream',
  'session/event',
  'session/flush',
  'session/disposed',
] as const

test('row 4: the first session listener failing does not drop the other six', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => failMount(host, 'system-prompt/assemble'),
  })

  assert.equal(app.host.hookCount('system-prompt/assemble'), 0)
  for (const event of SESSION_EVENTS) {
    if (event === 'system-prompt/assemble') continue
    assert.ok(app.host.hookCount(event) > 0, `${event} must still be mounted`)
  }
  assert.ok(
    app.warnings.some(
      message => message.includes('ERR_BOOST_PARTIAL_MOUNT') && message.includes('system-prompt/assemble'),
    ),
    JSON.stringify(app.warnings),
  )
  const status = await statusOf(app.host)
  assert.ok(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), JSON.stringify(status.degraded))
})

test('row 4: a middle session listener failing names itself and keeps the rest', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => failMount(host, 'agent/request'),
  })

  assert.equal(app.host.hookCount('agent/request'), 0)
  for (const event of SESSION_EVENTS) {
    if (event === 'agent/request') continue
    assert.ok(app.host.hookCount(event) > 0, `${event} must still be mounted`)
  }
  // The drift detector and the synthesizer both live on llm/stream; neither
  // may be lost because a different listener failed.
  assert.equal(app.host.hookCount('llm/stream'), 2)
  assert.ok(
    app.warnings.some(
      message => message.includes('ERR_BOOST_PARTIAL_MOUNT') && message.includes('agent/request'),
    ),
    JSON.stringify(app.warnings),
  )
  const status = await statusOf(app.host)
  assert.ok(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), JSON.stringify(status.degraded))
})

/** Assemble with one protocol section, as the host does before a step. */
async function assembleSection(host: any, agent: TestAgent): Promise<any> {
  const assembly = {
    sections: [{ name: 'dsh-boost', text: 'seed' }],
    contexts: [],
    variables: {},
  }
  return host.callHook(
    'system-prompt/assemble',
    [assembly, { agent, scope: agent }],
    () => assembly,
  )
}

test('row 6: a failing workspaceRegistry is re-resolved after the provider is replaced', async (t) => {
  const broken = {
    list: () => {
      throw new Error('the registry fiber was disposed')
    },
    resolveByPath: async () => {
      throw new Error('the registry fiber was disposed')
    },
  }
  const services = new Map<string, unknown>([['workspaceRegistry', broken]])
  const app = await appliedHost(t, { services })
  await new ScopeStore(app.root).write(doc => ({ ...doc, mode: 'global' }), 0)
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }

  const first = await assembleSection(app.host, agent)
  assert.equal(first.sections[0].text, '', 'a broken registry is invisible')

  // The provider is replaced by a healthy one. A memo that trusted its first
  // success would keep the dead binding for the process lifetime.
  services.set('workspaceRegistry', TEST_REGISTRY)
  const second = await assembleSection(app.host, agent)
  assert.match(second.sections[0].text, /<CHISEL_PLAN>/)
})

test('row 6: ctx.effect cleanup invalidates the soft service bindings', async (t) => {
  const services = new Map<string, unknown>([['workspaceRegistry', TEST_REGISTRY]])
  // Collect every effect, not just the last one: `apply` registers more than
  // one disposer (the service memos and the settings route), and cordis runs
  // them in reverse on unload.
  const cleanups: (() => void)[] = []
  const app = await appliedHost(t, {
    services,
    beforeApply: (host) => {
      host.effect = (run: () => () => void) => {
        cleanups.push(run())
      }
    },
  })
  await new ScopeStore(app.root).write(doc => ({ ...doc, mode: 'global' }), 0)
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }

  const first = await assembleSection(app.host, agent)
  assert.match(first.sections[0].text, /<CHISEL_PLAN>/)
  assert.ok(cleanups.length > 0, 'apply must register disposal effects')

  services.set('workspaceRegistry', { list: () => [], resolveByPath: async () => undefined })
  for (const dispose of [...cleanups].reverse()) dispose()
  const second = await assembleSection(app.host, agent)
  assert.equal(second.sections[0].text, '')
})

test('row 6: a spill write re-confirms the binding instead of trusting the memo', async (t) => {
  const firstSpill = {
    saved: [] as string[],
    async saveText(input: any) {
      firstSpill.saved.push(input.content)
      return { locator: '/spill/first.txt', bytes: input.content.length, retrievalHint: 'read it' }
    },
  }
  const secondSpill = {
    saved: [] as string[],
    async saveText(input: any) {
      secondSpill.saved.push(input.content)
      return { locator: '/spill/second.txt', bytes: input.content.length, retrievalHint: 'read it' }
    },
  }
  const services = new Map<string, unknown>([
    ['workspaceRegistry', TEST_REGISTRY],
    ['tokenMeter', { estimateMessage: () => 7 }],
    ['spillStore', firstSpill],
  ])
  const app = await appliedHost(t, { services })
  await new ScopeStore(app.root).write(
    doc => ({ ...doc, mode: 'global', projection: 'on', shadow: false }),
    0,
  )
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }
  await assembleWarm(app.host, agent)

  const big = 'x'.repeat(5000)
  const exec = (callId: string) => ({
    name: 'read',
    callId,
    agent,
    arguments: { file_path: '/real/w/a/f' },
  })
  const result = { content: [{ type: 'text', text: big }] }

  await app.host.callHook('tools/post-execute', [exec('c1'), result], () => ({ kind: 'accept' }))
  assert.equal(firstSpill.saved.length, 1)

  services.set('spillStore', secondSpill)
  await app.host.callHook('tools/post-execute', [exec('c2'), result], () => ({ kind: 'accept' }))
  assert.equal(secondSpill.saved.length, 1, 'the replaced spill store must receive the next write')
})

test('row 8: a never-observed system-prompt/assemble warns once at the first pre-step', async (t) => {
  const app = await appliedHost(t)
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }
  const preStep = () =>
    app.host.callHook(
      'agent/pre-step',
      [{ agent, turn: 1, step: 0, signal: new AbortController().signal }],
      async () => ({ kind: 'enter' }),
    )

  await preStep()
  await preStep()

  const warnings = app.warnings.filter(message => message.includes('ERR_HOST_NO_SYSTEM_PROMPT_ASSEMBLE'))
  assert.equal(warnings.length, 1, JSON.stringify(app.warnings))
  const status = await statusOf(app.host)
  assert.ok(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), JSON.stringify(status.degraded))
})

test('row 8: a never-observed agent/pre-step warns once at the first main request', async (t) => {
  const app = await appliedHost(t)

  // Auxiliary streams carry their own purpose and need no step clock: they
  // must not raise the warning.
  app.host.stream('s1', { purpose: 'session-title' })
  assert.equal(
    app.warnings.some(message => message.includes('ERR_HOST_NO_AGENT_PRE_STEP')),
    false,
    'an auxiliary stream is not evidence that the step seam is missing',
  )

  app.host.stream('s1', {})
  app.host.stream('s1', {})

  const warnings = app.warnings.filter(message => message.includes('ERR_HOST_NO_AGENT_PRE_STEP'))
  assert.equal(warnings.length, 1, JSON.stringify(app.warnings))
  const status = await statusOf(app.host)
  assert.ok(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), JSON.stringify(status.degraded))
})

test('row 32: a foreign owner of the section name does not skip this plugin', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => {
      // Another plugin registered the same section name first. The host's
      // duplicate message is generic, so it is not proof that OUR previous
      // apply ran.
      host.systemPrompt.section({ name: 'dsh-boost', order: 100, text: 'foreign' })
    },
  })

  // Every mount this plugin owns must still exist; only the section is lost.
  assert.equal(app.host.hookCount('tools/post-execute'), 1)
  assert.equal(app.host.hookCount('tools/execute'), 1)
  assert.equal(app.host.hookCount('llm/stream'), 2)
  assert.equal(app.host.tools.definitions.length, 1)
  assert.equal(
    app.warnings.some(message => message.includes('ERR_BOOST_ALREADY_MOUNTED')),
    false,
    'a foreign section must not be misdiagnosed as our own duplicate apply',
  )
  assert.ok(
    app.warnings.some(message => message.includes('ERR_BOOST_SECTION_REGISTER_FAILED')),
    JSON.stringify(app.warnings),
  )
  const status = await statusOf(app.host)
  assert.ok(status.degraded.includes('ERR_BOOST_PARTIAL_MOUNT'), JSON.stringify(status.degraded))

  // The foreign section is not ours to rewrite.
  const agent: TestAgent = { session: { header: { id: 's1', cwd: '/real/w/a' } } }
  const assembly = {
    sections: [{ name: 'dsh-boost', text: 'foreign' }],
    contexts: [],
    variables: {},
  }
  const patched = await app.host.callHook(
    'system-prompt/assemble',
    [assembly, { agent, scope: agent }],
    () => assembly,
  )
  assert.equal(patched.sections[0].text, 'foreign')
})

test('row 32: a second apply over a foreign-section host does not double-mount', async (t) => {
  const app = await appliedHost(t, {
    beforeApply: (host) => {
      host.systemPrompt.section({ name: 'dsh-boost', order: 100, text: 'foreign' })
    },
  })
  const hooksBefore = app.host.hookCount('tools/post-execute')
  const toolsBefore = app.host.tools.definitions.length

  // The first apply mounted the hooks despite the foreign section; the second
  // must recognise its own mounts through the marker, not the generic message.
  plugin.apply(app.host as unknown as PluginContext, {})

  assert.equal(app.host.hookCount('tools/post-execute'), hooksBefore)
  assert.equal(app.host.tools.definitions.length, toolsBefore)
})

test('cordis.patch.yml 的 distillation 段与 DEFAULT_CONFIG 逐键一致（票面三处同步）', async () => {
  const yaml = (await import(/* @vite-ignore */ 'js-yaml' as string)) as {
    default?: { load(text: string): unknown }
    load?: (text: string) => unknown
  }
  const load = yaml.load ?? yaml.default?.load
  assert.equal(typeof load, 'function')
  const yml = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const document = load?.(yml) as Array<{ insert: Array<{ config: Record<string, unknown> }> }>
  const config = document[0]?.insert[0]?.config
  assert.deepEqual(config?.distillation, DEFAULT_CONFIG.distillation)
})

test('boost 工具按 scope 判定可见：warm 出「不可见」后隐藏，可见时显示', async () => {
  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, {})
  // No workspace registry entry for this cwd, so the assemble that warms the
  // judgement resolves it as out of scope.
  const agent = { session: { header: { id: 's-out', cwd: '/not-in-scope' } } }

  // Cold cache: fail open, so the first steps never lose the control plane.
  assert.equal(await host.visible('boost', agent), true)

  await warm(host, agent)
  assert.equal(
    await host.visible('boost', agent),
    false,
    'an out-of-scope workspace must not pay the 399-token schema on every request',
  )
})

test('boost 工具在拿不到会话键时仍然显示（诊断装配不能失去控制面）', async () => {
  const host = fakeHost()
  plugin.apply(host as unknown as PluginContext, {})
  assert.equal(await host.visible('boost', {}), true)
})

/** Warm the visibility judgement the way a real assembly does. */
async function warm(host: ReturnType<typeof fakeHost>, agent: unknown): Promise<void> {
  const section = host.section()
  const assembly = {
    sections:
      section === undefined
        ? []
        : [
            {
              name: section.name,
              text: typeof section.text === 'function' ? section.text({ scope: agent }) : section.text,
            },
          ],
    contexts: [],
    variables: {},
  }
  await host.callHook('system-prompt/assemble', [assembly, { agent, scope: agent }], () => assembly)
}

test('0.3.0 宿主：可见性走 include(registry)，register 的第二参数不再被调用', async () => {
  const host = fakeHost({}, { toolsInclude: true })
  plugin.apply(host as unknown as PluginContext, {})

  // 0.3.0's `register(tool)` takes no options; the gate is the included
  // registry. A build that still relied on `{ when }` would register the tool
  // here and pay the schema on every request of every session.
  assert.equal(host.tools.definitions.length, 0, 'register must not be used when include exists')
  assert.equal(host.included.length, 1)
  const registry = host.included[0]
  const agent = { session: { header: { id: 's-out', cwd: '/not-in-scope' } } }

  // Cold cache: fail open, exactly like the 0.2.x predicate.
  assert.notEqual(registry.get('boost', agent), undefined)

  await warm(host, agent)
  assert.equal(registry.get('boost', agent), undefined, 'out of scope: hidden')
  assert.deepEqual(registry.getAll(agent), [])

  // Per-Agent sets, not a global switch: another session keeps its tool.
  const other = { session: { header: { id: 's-other', cwd: '/not-in-scope' } } }
  assert.notEqual(registry.get('boost', other), undefined)
  // Unscoped queries (catalog, restrictions) still see the tool.
  assert.notEqual(registry.get('boost'), undefined)
  // A different name is never answered.
  assert.equal(registry.get('other', agent), undefined)
})

test('0.3.0 宿主：判为可见的会话保持可见', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-boost-vis3-'))
  await mkdir(join(dir, 'boost'), { recursive: true })
  await writeFile(
    join(dir, 'boost', 'scope.json'),
    `${JSON.stringify({
      version: 2,
      revision: 1,
      mode: 'selected',
      workspaceIds: [WORKSPACE],
      shadow: true,
      projection: 'shadow',
    })}\n`,
  )
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir

  const cwd = join(dir, 'repo')
  const host = fakeHost(
    {
      get: (name: string) =>
        name === 'workspaceRegistry' ? { list: () => [{ id: WORKSPACE, path: cwd }] } : undefined,
    },
    { toolsInclude: true },
  )
  try {
    plugin.apply(host as unknown as PluginContext, {})
    const agent = { session: { header: { id: 's-in-scope', cwd } } }
    assert.notEqual(host.included[0].get('boost', agent), undefined)
    await warm(host, agent)
    assert.notEqual(host.included[0].get('boost', agent), undefined)
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})

test('0.3.0 宿主：卸载后重新 apply 会重新挂载（标记随 fiber 释放）', () => {
  // The marker lives on the host service, so it must be removed when the
  // plugin fiber unloads. Otherwise a reload would dispose the old mounts and
  // then skip the new apply as a duplicate, leaving the plugin inert.
  const warnings: string[] = []
  const host = fakeHost({
    logger: { info: () => {}, warn: (message: string) => warnings.push(message) },
  })
  plugin.apply(host as unknown as PluginContext, {})
  const hooksAfterFirst = host.hookCount('tools/post-execute')
  host.dispose()

  assert.equal(host.hookCount('tools/post-execute'), 0, 'disposing the fiber drops its listeners')
  plugin.apply(host as unknown as PluginContext, {})
  assert.equal(host.hookCount('tools/post-execute'), hooksAfterFirst)
  assert.equal(
    warnings.some(message => message.includes('ERR_BOOST_ALREADY_MOUNTED')),
    false,
    JSON.stringify(warnings),
  )
})

test('0.3.0 宿主：服务读返回新代理时，第二次 apply 仍然什么都不挂', () => {
  // Cordis wraps every service read in a fresh Proxy, so `ctx.systemPrompt`
  // is a different object each time. A marker keyed on that identity would
  // never hit; this test would pass with a WeakSet on the fake's stable
  // object, which is why it wraps a shared target instead.
  const target = { section: () => undefined }
  const warnings: string[] = []
  const host = fakeHost({
    logger: { info: () => {}, warn: (message: string) => warnings.push(message) },
  })
  Object.defineProperty(host, 'systemPrompt', {
    configurable: true,
    get: () => new Proxy(target, {}),
  })
  plugin.apply(host as unknown as PluginContext, {})
  const hooksAfterFirst = host.hookCount('tools/post-execute')
  plugin.apply(host as unknown as PluginContext, {})

  assert.equal(host.hookCount('tools/post-execute'), hooksAfterFirst)
  assert.equal(host.tools.definitions.length, 1)
  assert.ok(
    warnings.some(message => message.includes('ERR_BOOST_ALREADY_MOUNTED')),
    JSON.stringify(warnings),
  )
})

test('0.3.0 宿主：同名 section 不抛错时，第二次 apply 仍然什么都不挂', () => {
  // 0.3.0 accepts a duplicate section silently, so the host's error can no
  // longer be the mount marker. Without the registry marker the second apply
  // would mount every hook twice and register the tool twice.
  const warnings: string[] = []
  const host = fakeHost({
    systemPrompt: { section: () => undefined },
    logger: { info: () => {}, warn: (message: string) => warnings.push(message) },
  })
  plugin.apply(host as unknown as PluginContext, {})
  const hooksAfterFirst = host.hookCount('tools/post-execute')
  plugin.apply(host as unknown as PluginContext, {})

  assert.equal(host.hookCount('tools/post-execute'), hooksAfterFirst)
  assert.equal(host.tools.definitions.length, 1, 'the tool is registered once')
  assert.ok(
    warnings.some(message => message.includes('ERR_BOOST_ALREADY_MOUNTED')),
    JSON.stringify(warnings),
  )
})

test('boost 工具在「已选中且可解析」的工作区里保持可见', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-boost-vis-'))
  await mkdir(join(dir, 'boost'), { recursive: true })
  await writeFile(
    join(dir, 'boost', 'scope.json'),
    `${JSON.stringify({
      version: 2,
      revision: 1,
      mode: 'selected',
      workspaceIds: [WORKSPACE],
      shadow: true,
      projection: 'shadow',
    })}\n`,
  )
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir

  const cwd = join(dir, 'repo')
  const host = fakeHost({
    get: (name: string) =>
      name === 'workspaceRegistry' ? { list: () => [{ id: WORKSPACE, path: cwd }] } : undefined,
  })
  try {
    plugin.apply(host as unknown as PluginContext, {})
    const agent = { session: { header: { id: 's-in-scope', cwd } } }
    // Cold: fail open.
    assert.equal(await host.visible('boost', agent), true)
    // Warm: the judgement is `true`, and the tool must stay visible. Without
    // this case a predicate that hid every *judged* session would pass.
    await warm(host, agent)
    assert.equal(await host.visible('boost', agent), true)
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(dir, { recursive: true, force: true })
  }
})
