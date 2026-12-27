/**
 * dsh-workspace-api-key 浏览器半边离线测试。
 *
 * 不启动浏览器：给 lib/client.js 造一个最小的 React 运行时（函数组件 +
 * useState/useEffect/useCallback/useRef/useMemo），真的把面板渲染出来，再用
 * window.fetch 打桩模拟宿主 /wsk-api，断言：
 *   - 侧栏行注册（order 1 = 插件下方）与主区页面注册（key 必须等于行 id）
 *   - 面板能渲染出工作区列表、默认项、失效提示
 *   - 点「配置 → 保存」会发出正确的 /set 请求并刷新界面
 *   - 点「测试连接」会发出 /test 并显示结果
 *   - 「返回」调用 layout.selectPanel(null)
 *
 * 运行：node test/client.test.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')

let checks = 0
let failures = 0
const DEBUG = process.env.DEBUG === '1'
globalThis.__WSK_TRACE__ = DEBUG

function check(name, cond, extra) {
  checks += 1
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.log(`  FAIL ${name}${extra === undefined ? '' : ` — ${extra}`}`)
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// ─────────────────────── 最小 React 运行时 ───────────────────────

const h = (type, props, ...children) => {
  const flat = []
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === true) continue
    flat.push(child)
  }
  const value = flat.length === 0 ? undefined : flat.length === 1 ? flat[0] : flat
  return { type, props: { ...(props ?? {}), children: value } }
}

// 每个「组件类型」一套持久 hook 状态（真实 React 是每个实例一套；
// 组件都是单实例，所以按类型键控足够）。
const hookStates = new Map()
const pendingCleanups = []
let cursor = 0
let forceRender = null
let rendering = false

const React = {
  __current: [],
  createElement: h,
  useState(initial) {
    const array = React.__current
    const index = cursor++
    // 与 React 一致：函数初值视为惰性初始化（只算一次）。
    if (array.length <= index) array.push(typeof initial === 'function' ? initial() : initial)
    return [array[index], (value) => setAt(array, index, value)]
  },
  useRef(initial) {
    return useHook(() => ({ current: initial }))
  },
  /** 走与真实 React 相同的「按依赖数组记忆」语义：deps 变化才换新函数。 */
  useCallback(fn, deps) {
    const array = React.__current
    const index = cursor++
    if (array.length <= index) array.push({ fn, deps })
    const slot = array[index]
    if (!sameDeps(slot.deps, deps)) {
      slot.fn = fn
      slot.deps = deps
    }
    return slot.fn
  },
  useEffect(fn, deps) {
    const array = React.__current
    const index = cursor++
    const previous = array[index]
    if (previous === undefined || !sameDeps(previous.deps, deps)) {
      array[index] = { deps }
      const cleanup = fn()
      if (typeof cleanup === 'function') pendingCleanups.push(cleanup)
    }
    return undefined
  },
  useMemo(fn, deps) {
    const array = React.__current
    const index = cursor++
    if (array.length <= index) array.push({ value: fn(), deps })
    const slot = array[index]
    if (!sameDeps(slot.deps, deps)) {
      slot.value = fn()
      slot.deps = deps
    }
    return slot.value
  },
}

function useHook(init) {
  const array = React.__current
  const index = cursor++
  if (array.length <= index) array.push(init())
  return array[index]
}

function setAt(array, index, value) {
  array[index] = typeof value === 'function' ? value(array[index]) : value
  if (!rendering && typeof forceRender === 'function') forceRender()
}

function sameDeps(a, b) {
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
  return true
}

/** 卸载当前挂载的所有组件：先跑它们登记的清理函数（bridge.refresh 会在这里被注销）。 */
function resetHooks() {
  for (const cleanup of pendingCleanups.splice(0)) {
    try { cleanup() } catch { /* 清理失败不影响测试 */ }
  }
  hookStates.clear()
}

// ─────────────────────────── 渲染器 ───────────────────────────

function render(node) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) return node.map((child) => render(child)).filter(Boolean)
  if (typeof node.type === 'function') {
    const isComponent = /^[A-Z]/.test(node.type.name ?? '')
    if (isComponent) {
      let array = hookStates.get(node.type)
      if (array === undefined) {
        array = []
        hookStates.set(node.type, array)
      }
      const previous = React.__current
      React.__current = array
      cursor = 0
      rendering = true
      const child = node.type(node.props)
      rendering = false
      React.__current = previous
      return render(child)
    }
    return render(node.type(node.props))
  }
  return {
    type: node.type,
    props: node.props,
    children: render(node.props?.children),
  }
}

function flatten(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  flatten(node.children, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (Array.isArray(node)) return node.map((child) => textOf(child)).join(' ')
  if (typeof node !== 'object') return String(node)
  const own = []
  const children = node.props?.children
  const hasChildren = children !== undefined && children !== null
  if (!hasChildren) {
    // 叶子 host 元素或纯文本 props
    return typeof node.props?.children === 'string' ? node.props.children : ''
  }
  own.push(textOf(children))
  return own.filter((s) => s !== '').join(' ')
}

/**
 * 读取「渲染后」的文本。
 *
 * textOf 走的是原始 props.children：对普通宿主元素够用，但嵌套函数组件
 * （例如 0.4.0 的辅助模型卡片、设置二级菜单里的统计页）渲染前的节点在 props
 * 里看不到子内容。这里走 render() 产出的 children，测试断言才和用户看到的一致。
 */
function renderedText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(renderedText).join(' ')
  if (typeof node !== 'object') return String(node)
  return renderedText(node.children ?? node.props?.children)
}

function byClass(node, className) {
  return flatten(node).filter((n) => typeof n.props?.className === 'string'
    && n.props.className.split(/\s+/).includes(className))
}

function byTag(node, type) {
  return flatten(node).filter((n) => n.type === type)
}

/**
 * 文本输入框 = 所有 input 里排除复选框。
 * 工作区行上的「同步搜索 API」是 <input type="checkbox">，不能和 key 输入框混在一起数。
 */
function textInputs(node) {
  return flatten(node).filter((n) => n.type === 'input' && n.props?.type !== 'checkbox')
}

function buttons(node) {
  return flatten(node).filter((n) => n.type === 'button')
}

function findButton(node, label) {
  return buttons(node).find((b) => textOf(b).includes(label))
}

function click(node, arg) {
  if (node === undefined) throw new Error('click: 目标节点不存在')
  const handler = node.props.onClick
  if (typeof handler !== 'function') throw new Error(`click: ${node.type} 上不是函数（${typeof handler}）`)
  handler(arg ?? { target: { value: '' }, currentTarget: null, key: '' })
}

// ─────────────────────── 加载客户端模块 ───────────────────────

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded = spec
    },
  },
}

const requireShim = (name) => {
  if (name === 'react') return React
  throw new Error(`未打桩的 require(${name})`)
}

// client.js 是宿主侧加载的浏览器 bundle 源码（CJS 风格），这里直接 eval。
// eslint-disable-next-line no-new-func
new Function('window', 'require', SOURCE)(globalThis.window, requireShim)

check('文件是 window.__ModuleLoader__.load 包装', loaded !== null && typeof loaded.factory === 'function')
eq('模块 id 正确', loaded?.id, 'dsh-workspace-api-key')

const client = loaded.factory(requireShim)
check('导出 inject', Array.isArray(client.inject) && client.inject.includes('slots'), JSON.stringify(client.inject))
check('导出 apply(ctx)', typeof client.apply === 'function')
check('没有导出 name（宿主侧插件行由 cordis 认领）', client.name === undefined)
// 回归保护：apply 阶段若 layout 还没就绪，旧实现会把 undefined 永久缓存下来，
// 「返回」就变成静默空操作。所以必须声明 layout（宿主会等它就绪）＋点击时惰性取。
check('inject 声明了 layout（否则返回键会静默失效）', client.inject.includes('layout'), JSON.stringify(client.inject))

// ─────────────────────── 假 ctx + 插槽注册 ───────────────────────

const registrations = []
const registeredCtx = { injected: [], lastPanel: 'unset' }
const layout = { selectPanel: (id) => { registeredCtx.lastPanel = id } }

// 会话列表服务（客户端的 ctx.sessions）：byId[*].retainedBy.mainView 指向主视图里显示的会话。
// clientSessions=false 模拟「浏览器端也拿不到会话列表」；clientExtraSessions 注入
// 子代理会话 / displayTitle 等边界条目。
let clientSessions = true
let clientExtraSessions = []
/** 只暴露这些 id（模拟「浏览器端只认识一部分会话」）。 */
let clientOnlyIds = null
/** false = 客户端 sessions 服务尚未提供（apply 之后才由别的插件给出）。 */
let sessionsServiceReady = true
/** true = 宿主行里混进子代理会话（模拟还没过滤的旧宿主半边）。 */
let hostSubagentRows = false
/** true = 宿主行里混进「空会话」（建了但一句话都没发过的会话）。 */
let hostBlankRows = false
/** true = 宿主行里混进「只有空会话的未分组目录」（新宿主已经不发这种组）。 */
let hostBlankUngroupedRows = false
const sessionStore = {
  current: 'session-1',
  listeners: new Set(),
  snapshotCount: 0,
  getSnapshot() {
    this.snapshotCount += 1
    const main = (id) => (this.current === id ? 1 : 0)
    const byId = clientSessions
      ? {
          'session-1': { id: 'session-1', title: '会话一', cwd: WS_A, updatedAt: 9, retainedBy: { mainView: main('session-1') } },
          'session-2': { id: 'session-2', title: '会话二', cwd: WS_A, updatedAt: 8, retainedBy: { mainView: main('session-2') } },
          'session-3': { id: 'session-3', title: '会话三', cwd: DIR_U, updatedAt: 3, retainedBy: { mainView: main('session-3') } },
        }
      : {}
    for (const item of clientExtraSessions) byId[item.id] = item
    if (clientOnlyIds !== null) {
      for (const id of Object.keys(byId)) {
        if (!clientOnlyIds.includes(id)) delete byId[id]
      }
    }
    return { phase: 'ready', ids: Object.keys(byId), byId }
  },
  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  },
  emit() { for (const listener of [...this.listeners]) listener() },
}

let layoutAvailable = true

const ctx = {
  get(name) {
    if (name === 'slots') {
      return {
        inject(key, callback) {
          registeredCtx.injected.push(key)
          callback()
          return () => {}
        },
        register(options, component) {
          registrations.push({ options, component })
          return () => {}
        },
      }
    }
    if (name === 'layout') return layoutAvailable ? layout : undefined
    if (name === 'sessions') return sessionsServiceReady ? { list: sessionStore } : undefined
    return undefined
  },
  effect(fn) {
    fn()
    return () => {}
  },
}

client.apply(ctx)

console.log('\n[1] 插槽注册')
eq('注入了四个插槽', registeredCtx.injected.length, 4)
check('注入 sidebar.panellist / main / shell.overlay / settings.section',
  registeredCtx.injected.includes('sidebar.panellist') && registeredCtx.injected.includes('main')
    && registeredCtx.injected.includes('shell.overlay') && registeredCtx.injected.includes('settings.section'),
  JSON.stringify(registeredCtx.injected))
const row = registrations.find((r) => r.options.name === 'sidebar.panellist')
const page = registrations.find((r) => r.options.name === 'main')
const overlay = registrations.find((r) => r.options.name === 'shell.overlay')
eq('侧栏行 id', row?.options.id, 'workspace-api-key')
eq('侧栏行 order（1 = 紧跟宿主「插件」行 order 0）', row?.options.order, 1)
eq('侧栏行 label', typeof row?.options.label === 'function' ? row.options.label() : row?.options.label, 'API Key 分配')
eq('主区页面 key 必须等于侧栏行 id', page?.options.key, row?.options.id)
check('侧栏行有图标组件', typeof row.component === 'function')
check('主区页面有组件', typeof page.component === 'function')
check('覆盖层注册带 id（list 槽要求）', typeof overlay?.options.id === 'string' && overlay.options.id !== '', JSON.stringify(overlay?.options))
check('覆盖层有组件', typeof overlay?.component === 'function')

// ─────────────────────── 宿主接口打桩 ───────────────────────

const WS_A = 'C:\\work\\alpha'
const WS_B = 'C:\\work\\beta'
const DIR_U = 'C:\\work\\loose'
/** 只有一个空会话的目录（侧栏不会显示它，见 [29]）。 */
const DIR_BLANK = 'C:\\work\\blank-only'
const REF_A = 'DEEPSEEK_API_KEY_WS_ABCDEF0123456789'
const REF_B = 'DEEPSEEK_API_KEY_WS_0000000000000000'
const REF_U = 'DEEPSEEK_API_KEY_WS_9999999999999999'
const REF_S1 = 'DEEPSEEK_API_KEY_SS_1111111111111111'

const MASK_WS_A = 'sk-alp…cret'
const MASK_S1 = 'sk-ses…ne-1'
const MASK_DEFAULT = 'sk-def…ault'

let overrides = {
  [REF_A]: { ref: REF_A, scope: 'workspace', path: WS_A, title: 'alpha', provider: 'deepseek-official', at: '2026-01-01T00:00:00.000Z' },
  [REF_S1]: { ref: REF_S1, scope: 'session', sessionId: 'session-1', path: WS_A, title: '会话一', provider: 'deepseek-official', at: '2026-01-03T00:00:00.000Z' },
}
let invalid = {
  [REF_A]: { at: '2026-01-02T00:00:00.000Z', status: 'invalid', level: 'workspace', message: 'Authentication Fails, invalid api key' },
}
const defaultConfigured = true
let sessionListAvailable = true
// 诊断相关开关：模拟「宿主半边是旧版本」、/state 的 sessionProbe 变体、
// 以及「拿到了会话但一个都对不上工作区」。
let staleHost = false
let probeOverride = null
let mapSessions = true

/** 会话行形状对齐 lib/index.js 的 sessionRow（字段名与层级语义一致）。 */
function mkSession(sessionId, title, provider, model, opts) {
  const ref = sessionId === 'session-1' ? REF_S1 : `DEEPSEEK_API_KEY_SS_${sessionId.toUpperCase()}`
  const hasOwn = overrides[ref] !== undefined
  const wsConfigured = opts.wsConfigured === true
  const level = hasOwn ? 'session' : wsConfigured ? 'workspace' : 'default'
  const effectiveRef = hasOwn ? ref : opts.wsRef
  const keyProvider = hasOwn ? overrides[ref].provider : opts.wsProvider
  return {
    sessionId,
    title,
    updatedAt: opts.updatedAt ?? 1,
    running: false,
    blank: false,
    parentSessionId: undefined,
    cwd: opts.cwd,
    provider,
    model,
    ref,
    configured: hasOwn,
    keyMasked: hasOwn ? 'sk-ses…ne-1' : undefined,
    overrideProvider: hasOwn ? overrides[ref].provider : undefined,
    overrideModel: undefined,
    level,
    effectiveRef,
    effectiveKeyMasked: hasOwn ? 'sk-ses…ne-1' : opts.wsKeyMasked,
    effectiveProvider: keyProvider,
    effectiveModel: undefined,
    effectiveTitle: hasOwn ? overrides[ref].title : undefined,
    invalid: invalid[effectiveRef] ?? null,
    mismatch: keyProvider !== undefined && provider !== keyProvider
      ? { keyProvider, sessionProvider: provider, keyModel: undefined, sessionModel: model }
      : null,
  }
}

function snapshot() {
  const aConfigured = overrides[REF_A] !== undefined
  const bConfigured = overrides[REF_B] !== undefined
  const workspace = (id, path, title, ref, configured, keyMasked, provider) => ({
    id, path, title, kind: 'workspace', ref, configured,
    keyMasked: configured ? keyMasked : undefined,
    source: configured ? 'file' : undefined,
    writable: true,
    invalid: invalid[ref] ?? null,
    exists: true,
    overrideProvider: configured ? provider : undefined,
    sessions: [],
  })
  const alpha = workspace('w-a', WS_A, 'alpha', REF_A, aConfigured, MASK_WS_A, 'deepseek-official')
  // 宿主拿不到会话服务时会话数组就是空的（界面据此降级）。
  alpha.sessions = sessionListAvailable && mapSessions ? [
    mkSession('session-1', '会话一', 'deepseek-official', 'deepseek-flash',
      { cwd: WS_A, updatedAt: 9, wsConfigured: aConfigured, wsRef: REF_A, wsProvider: 'deepseek-official', wsKeyMasked: MASK_WS_A }),
    mkSession('session-2', '会话二', 'other-provider', 'gpt-x',
      { cwd: WS_A, updatedAt: 8, wsConfigured: aConfigured, wsRef: REF_A, wsProvider: 'deepseek-official', wsKeyMasked: MASK_WS_A }),
    // 子代理会话：真实宿主列表里本来就有，旧版本插件没过滤时会在一个工作区里堆出几十个。
    ...(hostSubagentRows
      ? [{
          ...mkSession('sub-1', '子代理：fact-checking', 'deepseek-official', 'deepseek-flash',
            { cwd: WS_A, updatedAt: 30, wsConfigured: aConfigured, wsRef: REF_A, wsProvider: 'deepseek-official', wsKeyMasked: MASK_WS_A }),
          origin: 'subagent',
          parentSessionId: 'session-1',
        }]
      : []),
    // 空会话：侧栏只会显示当前选中的那一个，其余都不显示。
    ...(hostBlankRows
      ? [{
          ...mkSession('blank-1', '新会话', 'deepseek-official', 'deepseek-flash',
            { cwd: WS_A, updatedAt: 40, wsConfigured: aConfigured, wsRef: REF_A, wsProvider: 'deepseek-official', wsKeyMasked: MASK_WS_A }),
          blank: true,
        }]
      : []),
  ] : []
  const out = {
    ok: true,
    pluginVersion: '0.2.1',
    storeVersion: 2,
    sessionProbe: sessionListAvailable
      ? { available: true, count: hostSubagentRows ? 5 : 4, withoutCwd: 1, subagents: hostSubagentRows ? 1 : 0, samples: [WS_A, DIR_U] }
      : { available: false, count: 0, withoutCwd: 0, subagents: 0, samples: [] },
    workspacePathSample: [WS_A, WS_B],
    defaultRef: { ref: 'DEEPSEEK_API_KEY', configured: defaultConfigured, source: 'file', writable: true, keyMasked: MASK_DEFAULT },
    providers: ['deepseek-official', 'other-provider'],
    sessionListAvailable,
    workspaces: [
      alpha,
      workspace('w-b', WS_B, 'beta', REF_B, bConfigured, 'sk-bet…cret', 'deepseek-official'),
    ],
    ungrouped: [
      { ...workspace(undefined, DIR_U, 'loose', REF_U, false, undefined, undefined), kind: 'directory',
        sessions: [
          ...(sessionListAvailable && mapSessions ? [ mkSession('session-3', '会话三', 'deepseek-official', 'deepseek-flash',
            { cwd: DIR_U, updatedAt: 3, wsConfigured: false, wsRef: REF_U }) ] : []),
          // 旧宿主还会把「只有空会话」的目录也列进来（新宿主已经不发这种组）。
          ...(hostBlankUngroupedRows && sessionListAvailable && mapSessions
            ? [{ ...mkSession('blank-2', undefined, 'deepseek-official', 'deepseek-flash',
              { cwd: DIR_U, updatedAt: 2, wsConfigured: false, wsRef: REF_U }), blank: true }]
            : []),
        ] },
    ],
    sessionOverrides: overrides[REF_S1] !== undefined
      ? [{ ref: REF_S1, sessionId: 'session-1', title: '会话一', keyMasked: MASK_S1,
           provider: 'deepseek-official', visible: true, invalid: invalid[REF_S1] ?? null }]
      : [],
    statePath: 'C:\\Users\\x\\.dsh\\storages\\dsh-workspace-api-key.json',
  }
  // 搜索通道总览 + 每个目录的同步标记（宿主 /state 的真实字段）。
  out.search = searchState
  if (auxState !== null) out.auxiliary = auxState
  for (const ws of [...(out.workspaces ?? []), ...(out.ungrouped ?? [])]) {
    ws.searchSync = searchSyncPaths.includes(ws.path)
  }
  if (staleHost) {
    // 0.1.0 的宿主只回这些字段：没有 storeVersion / pluginVersion / sessionProbe /
    // ungrouped，工作区行也没有 sessions。
    for (const key of ['storeVersion', 'pluginVersion', 'sessionProbe', 'sessionListAvailable', 'ungrouped', 'workspacePathSample', 'search']) {
      delete out[key]
    }
    for (const ws of out.workspaces) delete ws.sessions
  }
  if (probeOverride !== null) out.sessionProbe = probeOverride
  if (extraOrphans.length > 0) out.workspaces = [...(out.workspaces ?? []), ...extraOrphans]
  return out
}

/** /check 的响应形状对齐 lib/index.js 的 checkSession。 */
function checkPayload(sessionId) {
  if (sessionId === 'session-2') {
    return {
      ok: true, sessionId, title: '会话二', cwd: WS_A,
      provider: 'other-provider', model: 'gpt-x', level: 'workspace', ref: REF_A,
      overrideTitle: 'alpha', keyMasked: MASK_WS_A, keyConfigured: true,
      overrideProvider: 'deepseek-official', overrideModel: null, invalid: null,
      mismatch: { keyProvider: 'deepseek-official', sessionProvider: 'other-provider', keyModel: null, sessionModel: 'gpt-x' },
      needsAttention: true,
      sessionScope: { configured: false, ref: 'DEEPSEEK_API_KEY_SS_SESSION-2' },
      workspaceScope: { configured: true, ref: REF_A, path: WS_A, title: 'alpha' },
      defaultRef: { ref: 'DEEPSEEK_API_KEY', configured: true },
    }
  }
  if (sessionId === 'session-3') {
    return {
      ok: true, sessionId, title: '会话三', cwd: DIR_U,
      provider: 'deepseek-official', model: 'deepseek-flash', level: 'default', ref: 'DEEPSEEK_API_KEY',
      overrideTitle: null, keyMasked: MASK_DEFAULT, keyConfigured: true,
      overrideProvider: null, overrideModel: null,
      invalid: { at: '2026-04-01T00:00:00.000Z', status: 'invalid', message: 'Authentication Fails, invalid api key' },
      mismatch: null, needsAttention: true,
      sessionScope: { configured: false, ref: null },
      workspaceScope: { configured: false, ref: null, path: DIR_U, title: null },
      defaultRef: { ref: 'DEEPSEEK_API_KEY', configured: true },
    }
  }
  return {
    ok: true, sessionId, title: '会话一', cwd: WS_A,
    provider: 'deepseek-official', model: 'deepseek-flash', level: 'session', ref: REF_S1,
    overrideTitle: '会话一', keyMasked: MASK_S1, keyConfigured: true,
    overrideProvider: 'deepseek-official', overrideModel: null, invalid: null,
    mismatch: null, needsAttention: false,
    sessionScope: { configured: true, ref: REF_S1 },
    workspaceScope: { configured: true, ref: REF_A, path: WS_A, title: 'alpha' },
    defaultRef: { ref: 'DEEPSEEK_API_KEY', configured: true },
  }
}

const calls = []

/**
 * 宿主 /state 里的 search 段：面板用它画「搜索通道」诊断、同步复选框和提醒条。
 * 默认是旧的 Messages 通道（官方「启用新版 Web 搜索 API」没打开）。
 */
let searchState = {
  channel: 'messages',
  apiChannel: false,
  searchProvider: 'deepseek-official',
  fetchProvider: 'http',
  baseURL: 'https://api.deepseek.com/v1/tools',
  count: 10,
  keyRef: 'DEEPSEEK_API_KEY',
  keyRefConfigured: true,
  keyMasked: MASK_DEFAULT,
  keySource: 'file',
  keyWritable: true,
  literalKey: false,
  syncCount: 0,
  syncPaths: [],
  warnings: [],
}
/** 勾了「同步搜索 API」的目录（宿主按规范化路径存）。 */
let searchSyncPaths = []
/** 0.4.0 主面板读取的辅助模型摘要；默认不出现，便于旧宿主/旧测试保持原样。 */
let auxState = null
/** 额外注入的失效覆盖项，用来验证「未注册工作区」与「目录已不存在」标签。 */
let extraOrphans = []
/** 0.4.0 设置二级菜单里的统计响应。 */
let statsState = {
  ok: true,
  generatedAt: '2026-12-27T00:00:00.000Z',
  currency: '¥',
  pricing: {
    currency: '¥',
    default: { input: 2, cacheRead: 0.5, cacheWrite: 3, output: 8 },
    models: { 'deepseek-official/deepseek-flash': { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } },
  },
  models: [
    {
      key: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', model: 'deepseek-flash',
      sessions: 1, usage: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0 },
      totalTokens: 1150, pricedSessions: 1,
    },
    {
      key: 'other-provider/some-model', provider: 'other-provider', model: 'some-model',
      sessions: 1, usage: { uncachedInputTokens: 2000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 10 },
      totalTokens: 2210, pricedSessions: 1,
    },
  ],
  groups: [
    {
      path: WS_A, title: 'alpha', kind: 'workspace', level: 'workspace', effectiveRef: REF_A,
      keyMasked: MASK_WS_A, usage: { uncachedInputTokens: 3000, outputTokens: 300, cacheReadTokens: 50, cacheWriteTokens: 10 },
      totalTokens: 3360, cost: 0.00673, pricedSessions: 2, unpricedSessions: 0, sessionCount: 2,
      sessions: [
        {
          sessionId: 'session-1', title: '会话一', cwd: WS_A, updatedAt: 9,
          provider: 'deepseek-official', model: 'deepseek-flash',
          usage: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0 },
          totalTokens: 1150, level: 'session', effectiveRef: REF_S1, keyMasked: MASK_S1,
          cost: 0.0011, priceSource: 'model', priceKey: 'deepseek-official/deepseek-flash',
        },
        {
          sessionId: 'session-2', title: '会话二', cwd: WS_A, updatedAt: 8,
          provider: 'other-provider', model: 'some-model',
          usage: { uncachedInputTokens: 2000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 10 },
          totalTokens: 2210, level: 'workspace', effectiveRef: REF_A, keyMasked: MASK_WS_A,
          cost: 0.00563, priceSource: 'default',
        },
      ],
    },
    {
      path: DIR_U, title: 'loose', kind: 'directory', level: 'default', effectiveRef: 'DEEPSEEK_API_KEY',
      keyMasked: MASK_DEFAULT, usage: { uncachedInputTokens: 300, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0 },
      totalTokens: 350, cost: 0.00085, pricedSessions: 1, unpricedSessions: 0, sessionCount: 1,
      sessions: [
        {
          sessionId: 'session-3', title: '会话三', cwd: DIR_U, updatedAt: 3,
          provider: 'deepseek-official', model: 'deepseek-flash',
          usage: { uncachedInputTokens: 300, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0 },
          totalTokens: 350, level: 'default', effectiveRef: 'DEEPSEEK_API_KEY', keyMasked: MASK_DEFAULT,
          cost: 0.00085, priceSource: 'default',
        },
      ],
    },
  ],
  totals: {
    usage: { uncachedInputTokens: 3300, outputTokens: 330, cacheReadTokens: 70, cacheWriteTokens: 10 },
    totalTokens: 3710, sessionCount: 3, groupCount: 2, cost: 0.00758,
    pricedSessions: 3, unpricedSessions: 0, partialCost: false,
  },
  coverage: { rows: 4, withoutUsage: 1, zeroUsage: 0, subagents: 0, source: 'sessionController' },
}

globalThis.window.fetch = async (url, init) => {
  const path = String(url).replace('/wsk-api', '')
  const body = init?.body ? JSON.parse(init.body) : undefined
  calls.push({ path, method: init?.method ?? 'GET', body })

  let payload
  if (path === '/state') payload = snapshot()
  else if (path.startsWith('/check')) {
    const query = String(path).slice(String(path).indexOf('?') + 1)
    payload = checkPayload(new URLSearchParams(query).get('sessionId'))
  } else if (path === '/set' && body?.scope === 'search-default') {
    // 面板自己持有的搜索默认 key（不写 overrides，只改 searchState）。
    // adopt = 只把官方页的 ref 指到插件自有 ref；宿主成功后会回报 bound: { ok: true }。
    if (body.adopt === true) {
      searchState = {
        ...searchState,
        officialRef: 'DEEPSEEK_API_KEY_SEARCH',
        officialShared: false,
        ownedConfigured: true,
        defaultRef: 'DEEPSEEK_API_KEY_SEARCH',
      }
    } else if (body.useDefault === true || body.key === undefined || body.key === '') {
      searchState = { ...searchState, defaultConfigured: false, defaultKeyMasked: undefined }
    } else {
      searchState = { ...searchState, defaultConfigured: true, defaultKeyMasked: 'sk-sea…arch' }
    }
    payload = snapshot()
  } else if (path === '/set') {
    const ref = body.scope === 'session'
      ? (body.sessionId === 'session-1' ? REF_S1 : `DEEPSEEK_API_KEY_SS_${String(body.sessionId).toUpperCase()}`)
      : body.path === WS_A ? REF_A : body.path === WS_B ? REF_B : REF_U
    if (body.useDefault === true || body.key === undefined || body.key === '') {
      delete overrides[ref]
      delete invalid[ref]
    } else {
      overrides[ref] = {
        ref, scope: body.scope ?? 'workspace', sessionId: body.sessionId, path: body.path,
        title: body.title, provider: body.provider, at: '2026-02-01T00:00:00.000Z',
      }
      delete invalid[ref]
    }
    payload = snapshot()
  } else if (path === '/test') {
    // 宿主 /test 只返回测试结果（lib/index.js:803），界面靠随后再拉一次 /state 刷新。
    payload = { ok: true, test: { ok: true, verdict: 'ok', status: 200, latencyMs: 123, detail: '连接正常，key 可用' }, keyMasked: 'sk-new…alue' }
  } else if (path === '/search-sync') {
    // 宿主写 state.searchSync（规范化路径），随后整份 snapshot 回给界面。
    const dir = body.path
    if (body.enabled === false) {
      searchSyncPaths = searchSyncPaths.filter((p) => p !== dir)
    } else if (!searchSyncPaths.includes(dir)) {
      searchSyncPaths = [...searchSyncPaths, dir]
    }
    searchState = { ...searchState, syncCount: searchSyncPaths.length, syncPaths: [...searchSyncPaths] }
    payload = snapshot()
  } else if (path === '/clear-flag') {
    const ref = body.ref ?? (body.scope === 'session'
      ? REF_S1
      : body.path === WS_A ? REF_A : body.path === WS_B ? REF_B : REF_U)
    delete invalid[ref]
    payload = snapshot()
  } else if (path === '/stats') {
    payload = statsState
  } else if (path === '/pricing') {
    // 测试只验证请求体和保存后的重渲染；单价回写由宿主套件覆盖。
    payload = statsState
  } else payload = { ok: false, error: `unknown ${path}` }

  return { ok: true, status: 200, async json() { return payload } }
}

// ─────────────────────────── 渲染面板 ───────────────────────────

/** 挂载（或重新挂载）组件，并等宿主 /state 的 promise 落地后自动重渲染。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

let tree = null
let overlayTree = null
let activePage = page
let activeOverlay = null
let pageProps = {}
let overlayProps = {}

function rerenderAll() {
  try {
    if (activePage !== null) tree = render(h(activePage.component, pageProps))
    if (activeOverlay !== null) overlayTree = render(h(activeOverlay.component, overlayProps))
  } catch (err) {
    if (DEBUG) console.log('RENDER ERROR', err)
    throw err
  }
}

/** 挂载主区面板（faithful 地走注册时的 inject()，返回什么就传什么）。 */
async function mount(target = page) {
  resetHooks()
  activeOverlay = null
  overlayTree = null
  activePage = target
  pageProps = typeof target.options.inject === 'function' ? target.options.inject() : {}
  forceRender = rerenderAll
  rerenderAll()
  await settle()
}

/** 卸载面板（跑清理 → 注销 bridge.refresh），模拟「离开面板」。 */
function unmount() {
  resetHooks()
  activePage = null
  tree = null
}

/** 挂载「进入会话时提醒」的覆盖层组件。 */
async function mountOverlay(target = overlay) {
  resetHooks()
  activePage = null
  tree = null
  activeOverlay = target
  overlayProps = typeof target.options.inject === 'function' ? target.options.inject() : {}
  forceRender = rerenderAll
  rerenderAll()
  await settle()
}

console.log('\n[2] 首次渲染')
await mount()
check('渲染出了面板根节点', tree !== null && tree.props?.className?.includes('wsk'), tree?.props?.className)
eq('/state 被调用一次', calls.filter((c) => c.path === '/state').length, 1)
check('列出工作区 alpha', textOf(tree).includes('alpha'), textOf(tree).slice(0, 300))
check('列出工作区 beta', textOf(tree).includes('beta'), textOf(tree).slice(0, 300))
check('显示默认 ref 名', textOf(tree).includes('DEEPSEEK_API_KEY'))
// alpha 同时「已配置 + 已失效」：失效优先，这是刻意的（先提醒换 key），
// 「专属 key」徽标本身在第 5 步保存后验证。
check('beta 显示「系统默认」', textOf(tree).includes('系统默认'))
check('alpha 显示失效徽标', textOf(tree).includes('key 已失效'))
check('标题正确', textOf(tree).includes('API Key 分配'))
check('清除了失效标记按钮存在', findButton(tree, '清除标记') !== undefined)

console.log('\n[3] 失效提醒弹窗（进面板时自动弹出，且只弹一次）')
const dialogs = byClass(tree, 'wsk-overlay')
eq('渲染出一个弹窗', dialogs.length, 1)
check('弹窗标题带工作区名', textOf(dialogs[0]).includes('alpha') && textOf(dialogs[0]).includes('已失效'))
check('弹窗给出三个选项',
  textOf(dialogs[0]).includes('重新配置') && textOf(dialogs[0]).includes('改用系统设置') && textOf(dialogs[0]).includes('稍后'))

console.log('\n[4] 「稍后」关闭弹窗')
click(findButton(dialogs[0], '稍后'))
eq('弹窗已关闭', byClass(tree, 'wsk-overlay').length, 0)

console.log('\n[5] 「配置」展开编辑器并保存专属 key')
click(findButton(tree, '配置'))
const inputs = textInputs(tree)
eq('出现一个 key 输入框', inputs.length, 1)
eq('输入框类型', inputs[0].props.type, 'text')
inputs[0].props.onChange({ target: { value: 'sk-new-secret-value' } })
const saveBtn = findButton(tree, '保存')
check('保存按钮存在', saveBtn !== undefined)
calls.length = 0
click(saveBtn)
await settle()
const setCall = calls.find((c) => c.path === '/set')
check('发出了 /set', setCall !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('/set 带上了工作区路径', setCall?.body?.path, WS_A)
eq('/set 带上了新 key', setCall?.body?.key, 'sk-new-secret-value')
check('保存后提示成功', textOf(tree).includes('已保存专属 key'), textOf(tree).slice(0, 200))
eq('编辑器已收起', textInputs(tree).length, 0)
check('保存后失效标记被清除', !textOf(tree).includes('key 已失效'))
check('保存后 alpha 显示「专属 key」徽标', textOf(tree).includes('专属 key'), textOf(tree).slice(0, 200))

console.log('\n[6] 「测试连接」发出 /test 并显示结果')
calls.length = 0
const alphaRow = flatten(tree).find((n) => n.props?.className === 'wsk-row' && textOf(n).includes('alpha'))
const testBtn = buttons(alphaRow).find((b) => textOf(b).includes('测试连接'))
check('alpha 行有测试连接按钮', testBtn !== undefined)
click(testBtn)
await settle()
const testCall = calls.find((c) => c.path === '/test')
check('发出了 /test', testCall !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('/test 带上了工作区路径', testCall?.body?.path, WS_A)
check('界面显示测试结果', textOf(tree).includes('连接正常'), textOf(tree).slice(0, 200))

console.log('\n[7] 「清除标记」清掉失效提示')
// 上面的保存已经把标记清掉了，这里重新注入一个失效标记再挂载，
// 专门验证「清除标记」这条独立路径。
invalid = { [REF_A]: { at: '2026-03-01T00:00:00.000Z', status: 'invalid', message: 'Authentication Fails, invalid api key' } }
await mount()
check('重新注入后 alpha 又显示失效徽标', textOf(tree).includes('key 已失效'))
calls.length = 0
const clearBtn = findButton(tree, '清除标记')
check('清除标记按钮存在', clearBtn !== undefined)
click(clearBtn)
await settle()
check('发出了 /clear-flag', calls.some((c) => c.path === '/clear-flag'), JSON.stringify(calls.map((c) => c.path)))
check('失效徽标消失', !textOf(tree).includes('key 已失效'))

console.log('\n[8] 「返回」把主区还给会话面板')
click(findButton(tree, '返回'))
eq('调用了 layout.selectPanel(null)', registeredCtx.lastPanel, null)

console.log('\n[9] 系统默认设置卡片')
check('显示「已配置 · file」徽标', textOf(tree).includes('已配置 · file'), textOf(tree).slice(-260))
check('显示当前 key 掩码', textOf(tree).includes('sk-def…ault'))
check('默认项有测试连接按钮', findButton(tree, '测试连接') !== undefined)

console.log('\n[10] 返回键惰性回归（apply 时 layout 尚未就绪）')
// 旧实现在 apply 阶段就把 ctx.get('layout') 的结果缓存进闭包，那时若服务还没就绪，
// 「返回」就成了静默空操作。这里刻意让 layout 晚到，验证点击时惰性取。
layoutAvailable = false
const beforeApply = registrations.length
client.apply(ctx)
const latePage = registrations.slice(beforeApply).find((r) => r.options.name === 'main')
check('第二次 apply 注册了主区页面', latePage !== undefined)
layoutAvailable = true
registeredCtx.lastPanel = 'unset'
await mount(latePage)
click(findButton(tree, '返回'))
eq('layout 晚到也能返回会话', registeredCtx.lastPanel, null)

console.log('\n[11] 工作区下的会话列表：默认折叠 / 展开 / 徽标')
await mount(page)
check('默认折叠：看不到会话标题', !textOf(tree).includes('会话一'), textOf(tree).slice(0, 260))
const toggle = findButton(tree, '会话 2')
check('alpha 行有「会话 2」展开开关', toggle !== undefined)
click(toggle)
check('展开后显示会话标题', textOf(tree).includes('会话一') && textOf(tree).includes('会话二'), textOf(tree).slice(0, 400))
check('会话层级徽标：本会话专属', textOf(tree).includes('本会话专属'))
check('会话层级徽标：工作区专属', textOf(tree).includes('工作区专属'))
check('服务商不匹配的会话有提醒徽标', textOf(tree).includes('服务商不匹配'))
check('会话行显示生效 key 掩码', textOf(tree).includes('生效 key'))

console.log('\n[12] 会话级：配置并保存专属 key')
const s1Row = () => flatten(tree).find((n) => n.props?.className === 'wsk-sess' && textOf(n).includes('会话一'))
click(findButton(s1Row(), '配置'))
const s1Inputs = textInputs(tree)
eq('会话编辑器只出现一个输入框', s1Inputs.length, 1)
check('编辑器说明当前生效层级', textOf(tree).includes('当前生效：'), textOf(tree).slice(-260))
s1Inputs[0].props.onChange({ target: { value: 'sk-session-secret' } })
calls.length = 0
click(findButton(tree, '保存'))
await settle()
const sessionSet = calls.find((c) => c.path === '/set')
check('会话保存发出了 /set', sessionSet !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('会话 /set 带 scope=session', sessionSet?.body?.scope, 'session')
eq('会话 /set 带 sessionId', sessionSet?.body?.sessionId, 'session-1')
eq('会话 /set 带新 key', sessionSet?.body?.key, 'sk-session-secret')
check('提示写明是本会话专属 key', textOf(tree).includes('已保存本会话专属 key'), textOf(tree).slice(0, 200))

console.log('\n[13] 会话级「测试连接」')
calls.length = 0
click(findButton(s1Row(), '测试连接'))
await settle()
const sessionTest = calls.find((c) => c.path === '/test')
check('会话测试发出了 /test', sessionTest !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('/test 带 scope=session', sessionTest?.body?.scope, 'session')
eq('/test 带 sessionId', sessionTest?.body?.sessionId, 'session-1')
check('测试结果显示在界面上', textOf(tree).includes('连接正常'), textOf(tree).slice(-300))

console.log('\n[14] 未分组目录')
check('显示未分组目录卡片', textOf(tree).includes('未分组目录（1）'), textOf(tree).slice(-400))
check('未分组目录里的会话也在列表里', textOf(tree).includes('loose'))

console.log('\n[15] 进入会话时的提醒：服务商不匹配')
sessionStore.current = 'session-2'
calls.length = 0
await mountOverlay()
const mismatchDialog = byClass(overlayTree, 'wsk-overlay')[0]
check('覆盖层弹出了提醒', mismatchDialog !== undefined)
check('标题是「可能不匹配」', mismatchDialog !== undefined && textOf(mismatchDialog).includes('可能不匹配'),
  mismatchDialog === undefined ? '' : textOf(mismatchDialog).slice(0, 200))
check('正文写明不会自动换 key', textOf(mismatchDialog ?? {}).includes('不会自动更换 key'))
check('给出「去配置」', findButton(mismatchDialog, '去配置') !== undefined)
check('不匹配时给「继续用当前 key」而不是稍后', findButton(mismatchDialog, '继续用当前 key') !== undefined)
eq('只为当前会话请求一次 /check', calls.filter((c) => c.path.startsWith('/check')).length, 1)
check('/check 带上了 sessionId', calls.find((c) => c.path.startsWith('/check'))?.path.includes('session-2'))
check('/check 也带上 cwd（宿主据此定位工作区）', calls.find((c) => c.path.startsWith('/check'))?.path.includes('path='),
  calls.find((c) => c.path.startsWith('/check'))?.path)
calls.length = 0
sessionStore.emit()
await settle()
eq('同一个会话不重复打扰', calls.filter((c) => c.path.startsWith('/check')).length, 0)

console.log('\n[16] 「去配置」把焦点交给面板（不自动改 key）')
registeredCtx.lastPanel = 'unset'
click(findButton(mismatchDialog, '去配置'))
eq('主区切到本插件面板', registeredCtx.lastPanel, 'workspace-api-key')
await mount(page)
check('面板直接打开了该会话的编辑器', textInputs(tree).length === 1, String(textInputs(tree).length))
check('编辑器里是该会话的凭据引用', textOf(tree).includes('DEEPSEEK_API_KEY_SS_SESSION-2'), textOf(tree).slice(-320))

console.log('\n[17] 进入会话时的提醒：key 已失效')
sessionStore.current = 'session-3'
calls.length = 0
await mountOverlay()
const invalidDialog = byClass(overlayTree, 'wsk-overlay')[0]
check('覆盖层弹出了失效提醒', invalidDialog !== undefined)
check('标题是「已失效」', invalidDialog !== undefined && textOf(invalidDialog).includes('已失效'),
  invalidDialog === undefined ? '' : textOf(invalidDialog).slice(0, 200))
check('正文带上失效原因', textOf(invalidDialog ?? {}).includes('Authentication Fails'), textOf(invalidDialog ?? {}).slice(0, 300))
check('失效时给「改用系统默认」', findButton(invalidDialog, '改用系统默认') !== undefined)
calls.length = 0
click(findButton(invalidDialog, '改用系统默认'))
await settle()
const upper = calls.find((c) => c.path === '/set')
check('改用上层设置发出了 /set', upper !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('默认层级按工作区口径回退', upper?.body?.scope, 'workspace')
eq('回退到该会话所在目录', upper?.body?.path, DIR_U)
eq('回退请求带 useDefault', upper?.body?.useDefault, true)

console.log('\n[18] 宿主没有会话列表服务时优雅降级')
sessionListAvailable = false
clientSessions = false
await mount(page)
check('提示只能按工作区配置', textOf(tree).includes('只能按工作区配置 key'), textOf(tree).slice(0, 400))
check('没有会话开关按钮', findButton(tree, '会话 2') === undefined)
sessionListAvailable = true
clientSessions = true

console.log('\n[19] 宿主半边是旧版本时给出明确提示')
staleHost = true
await mount(page)
check('提示宿主插件是旧版本', textOf(tree).includes('宿主端插件还是旧版本'), textOf(tree).slice(0, 400))
check('提示要完全退出应用（不是刷新页面）', textOf(tree).includes('完全退出'), textOf(tree).slice(0, 400))
check('诊断行写明宿主是旧版', textOf(tree).includes('旧版（未重启应用）'), textOf(tree).slice(-400))
check('旧版宿主下仍然列出工作区', textOf(tree).includes('alpha'))
staleHost = false

console.log('\n[20] 宿主报告 0 个会话 / list() 报错时的诊断')
probeOverride = { available: true, count: 0, withoutCwd: 0, samples: [] }
mapSessions = false
clientSessions = false
await mount(page)
check('提示 0 个会话', textOf(tree).includes('宿主报告 0 个会话'), textOf(tree).slice(0, 400))
check('诊断行显示宿主会话列表 0 个', textOf(tree).includes('宿主会话列表：0 个'), textOf(tree).slice(-400))
probeOverride = { available: true, count: 0, withoutCwd: 0, samples: [], error: 'sessionController.list is not a function' }
await mount(page)
check('list() 报错显示在诊断行', textOf(tree).includes('sessionController.list is not a function'), textOf(tree).slice(-400))

console.log('\n[21] 拿到了会话但一个都对不上工作区')
probeOverride = null
mapSessions = false
clientSessions = false
await mount(page)
check('提示路径对不上', textOf(tree).includes('没有一个能对上工作区'), textOf(tree).slice(0, 400))
check('给出会话 cwd 样本', textOf(tree).includes('会话 cwd 样本'), textOf(tree).slice(0, 600))
check('给出工作区路径样本', textOf(tree).includes('工作区路径样本'), textOf(tree).slice(0, 600))
mapSessions = true
clientSessions = true
await mount(page)
check('恢复后不再显示诊断横幅', !textOf(tree).includes('没有一个能对上工作区'), textOf(tree).slice(0, 400))
check('底部诊断行始终显示版本', textOf(tree).includes('插件 v0.2.1'), textOf(tree).slice(-400))

console.log('\n[22] 浏览器端会话列表兜底：宿主给不出会话行也能列出会话（0.2.2 真机 bug）')
clientExtraSessions = []
sessionListAvailable = false
mapSessions = false
clientSessions = true
await mount(page)
check('不显示「只能按工作区配置」降级提示', !textOf(tree).includes('只能按工作区配置 key'), textOf(tree).slice(0, 400))
check('不显示「宿主报告 0 个会话」诊断', !textOf(tree).includes('宿主报告 0 个会话'), textOf(tree).slice(0, 400))
check('alpha 仍然有「会话 2」展开开关', findButton(tree, '会话 2') !== undefined, textOf(tree).slice(0, 600))
check('未分组目录仍然有「会话 1」展开开关', findButton(tree, '会话 1') !== undefined, textOf(tree).slice(0, 600))
const hostEmptyToggle = findButton(tree, '会话 2')
click(hostEmptyToggle)
check('展开后列出浏览器端的会话标题', textOf(tree).includes('会话一') && textOf(tree).includes('会话二'), textOf(tree).slice(0, 600))
check('补出的会话行带层级徽标（本会话专属）', textOf(tree).includes('本会话专属'), textOf(tree).slice(0, 900))
check('补出的会话行带层级徽标（工作区专属）', textOf(tree).includes('工作区专属'), textOf(tree).slice(0, 900))
check('诊断行分别报告宿主/浏览器会话数',
  textOf(tree).includes('宿主会话列表：不可用') && textOf(tree).includes('浏览器会话列表：3 个'),
  textOf(tree).slice(-400))

console.log('\n[23] 浏览器端兜底：displayTitle 优先 / 子代理会话不列出 / 未知 cwd 进未分组')
clientExtraSessions = [
  { id: 'sub-1', title: '子代理会话', cwd: WS_A, origin: 'subagent', parentId: 'session-1' },
  { id: 'session-4', title: '原标题', displayTitle: '显示标题优先', cwd: WS_B, updatedAt: 5 },
  { id: 'session-5', title: '别的目录会话', cwd: 'C:\\work\\other', updatedAt: 4 },
]
await mount(page)
check('子代理会话不列出', !textOf(tree).includes('子代理会话'), textOf(tree).slice(0, 700))
check('alpha 的会话数没被子代理会话撑大', findButton(tree, '会话 2') !== undefined, textOf(tree).slice(0, 700))
check('未知 cwd 进未分组目录（2 个）', textOf(tree).includes('未分组目录（2）'), textOf(tree).slice(-600))
const betaRow = flatten(tree).find((n) => n.props?.className === 'wsk-row' && textOf(n).includes('C:\\work\\beta'))
check('找到 beta 卡片', betaRow !== undefined)
const betaToggle = buttons(betaRow).find((b) => textOf(b).includes('会话 1'))
check('beta 出现「会话 1」开关', betaToggle !== undefined, textOf(betaRow ?? {}).slice(0, 300))
click(betaToggle)
check('displayTitle 优先于 title', textOf(tree).includes('显示标题优先') && !textOf(tree).includes('原标题'), textOf(tree).slice(0, 900))
clientExtraSessions = []
sessionListAvailable = true
clientSessions = true
clientOnlyIds = null
await mount(page)

console.log('\n[24] 浏览器端只认识一部分会话 → 宿主行不会被挤掉')
sessionListAvailable = true
mapSessions = true
clientSessions = true
clientOnlyIds = ['session-2']
await mount(page)
check('宿主列出的 session-1 仍在（浏览器端不认识它）', textOf(tree).includes('会话 2'), textOf(tree).slice(0, 700))
const alphaRowRetained = flatten(tree).find((n) => n.props?.className === 'wsk-row' && textOf(n).includes('C:\\work\\alpha'))
check('alpha 会话数仍是宿主给出的 2 个', findButton(alphaRowRetained ?? {}, '会话 2') !== undefined, textOf(alphaRowRetained ?? {}).slice(0, 300))
click(findButton(alphaRowRetained ?? {}, '会话 2'))
check('展开后既有宿主的「会话一」也有浏览器端的「会话二」',
  textOf(tree).includes('会话一') && textOf(tree).includes('会话二'), textOf(tree).slice(0, 900))
clientOnlyIds = null
await mount(page)

console.log('\n[25] 会话列表服务晚于插件提供 → 面板重试直到拿到')
sessionsServiceReady = false
clientOnlyIds = null
sessionListAvailable = true
await mount(page)
check('服务缺失时诊断行报告浏览器端 0 个会话', textOf(tree).includes('浏览器会话列表：0 个'), textOf(tree).slice(-300))
sessionsServiceReady = true
await new Promise((resolve) => setTimeout(resolve, 700))
check('重试后浏览器端会话进入诊断行', textOf(tree).includes('浏览器会话列表：3 个'), textOf(tree).slice(-300))
click(findButton(tree, '会话 2'))
check('重试后展开能看到浏览器端标题（会话一）', textOf(tree).includes('会话一'), textOf(tree).slice(0, 900))

console.log('\n[26] 覆盖层晚于插件提供：重试后仍会提醒')
sessionsServiceReady = false
sessionStore.current = 'session-2'
await mountOverlay(overlay)
check('服务缺失时不弹提醒（也不报错）', textOf(overlayTree) === '', textOf(overlayTree))
const checksBeforeRetry = calls.filter((c) => c.path.startsWith('/check')).length
sessionsServiceReady = true
await new Promise((resolve) => setTimeout(resolve, 700))
check('重试后弹出「进入会话」提醒', textOf(overlayTree).includes('可能不匹配'), textOf(overlayTree).slice(0, 400))
check('重试后确实发出了新的 /check',
  calls.filter((c) => c.path.startsWith('/check')).length > checksBeforeRetry, String(checksBeforeRetry))

console.log('\n[27] 子代理会话不列出（宿主行里混进来时也要挡住）')
hostSubagentRows = true
clientSessions = false
sessionsServiceReady = true
sessionStore.current = 'session-1'
await mount(page)
check('诊断行报告已跳过子代理会话', textOf(tree).includes('已跳过 1 个子代理会话'), textOf(tree).slice(-300))
check('alpha 的会话数按父会话算（2 个）', findButton(tree, '会话 2') !== undefined, textOf(tree).slice(0, 700))
click(findButton(tree, '会话 2'))
check('展开后没有子代理会话', !textOf(tree).includes('fact-checking'), textOf(tree).slice(0, 900))
check('展开后父会话仍在', textOf(tree).includes('会话一') && textOf(tree).includes('会话二'), textOf(tree).slice(0, 900))
hostSubagentRows = false
clientSessions = true
await mount(page)

console.log('\n[28] 空会话只保留当前选中的那个（侧栏语义）')
hostBlankRows = true
clientExtraSessions = [
  { id: 'blank-1', title: '新会话', cwd: WS_A, updatedAt: 40, blank: true, retainedBy: { mainView: 0 } },
]
sessionStore.current = 'session-1'
await mount(page)
check('诊断行报告已跳过空会话', textOf(tree).includes('已跳过 1 个空会话'), textOf(tree).slice(-300))
check('alpha 的会话数不算空会话（2 个）', findButton(tree, '会话 2') !== undefined, textOf(tree).slice(0, 700))
click(findButton(tree, '会话 2'))
check('展开后没有空会话', !textOf(tree).includes('新会话'), textOf(tree).slice(0, 900))
// 用户新建会话（空会话成为当前会话）时，它应该出现在面板里，方便先给它绑 key。
sessionStore.current = 'blank-1'
clientExtraSessions = [
  { id: 'blank-1', title: '新会话', cwd: WS_A, updatedAt: 40, blank: true, retainedBy: { mainView: 1 } },
]
await mount(page)
check('当前空会话会列出来（会话 3）', findButton(tree, '会话 3') !== undefined, textOf(tree).slice(0, 700))
click(findButton(tree, '会话 3'))
check('展开后能看到当前空会话', textOf(tree).includes('新会话'), textOf(tree).slice(0, 900))
hostBlankRows = false
clientExtraSessions = []
sessionStore.current = 'session-1'
await mount(page)

console.log('\n[29] 只有空会话的目录不列（侧栏上没有的目录，面板也不该有）')
// 旧宿主可能把「只有空会话」的目录也发过来；侧栏对空会话只显示当前打开的那一个，
// 所以这种目录在侧栏里根本不存在，面板必须跟着藏起来。
hostBlankUngroupedRows = true
clientExtraSessions = [
  { id: 'blank-loose', cwd: DIR_BLANK, updatedAt: 2, blank: true, retainedBy: { mainView: 0 } },
]
clientSessions = false
await mount(page)
check('只有空会话的目录不列出来', !textOf(tree).includes('blank-only'), textOf(tree).slice(-400))
eq('未分组目录只剩有会话的那个', (textOf(tree).match(/未分组目录（/g) ?? []).length, 1)
clientSessions = true
await mount(page)
check('浏览器端能看到该空会话时也不列', !textOf(tree).includes('blank-only'), textOf(tree).slice(-500))
check('未分组目录仍然是 1 个', textOf(tree).includes('未分组目录（1）'), textOf(tree).slice(-500))
// 反例：那个空会话变成「当前打开」时，侧栏会显示它，面板也要能给它单独配 key。
clientExtraSessions = [
  { id: 'blank-loose', cwd: DIR_BLANK, updatedAt: 2, blank: true, retainedBy: { mainView: 1 } },
]
await mount(page)
check('当前空会话的目录会列出来', textOf(tree).includes('未分组目录（2）'), textOf(tree).slice(-500))
check('并带上目录名', textOf(tree).includes('blank-only'), textOf(tree).slice(-500))
hostBlankUngroupedRows = false
clientExtraSessions = []
await mount(page)

console.log('\n[30] 搜索 API：同步复选框、使用说明、以及「配了却没用上」的提醒')
searchState = {
  ...searchState,
  channel: 'api',
  apiChannel: true,
  searchProvider: 'deepseek-search-api',
  fetchProvider: 'deepseek-fetch-api',
  keyRef: 'DEEPSEEK_SEARCH_KEY',
  keyMasked: 'sk-sea…ault',
  officialRef: 'DEEPSEEK_API_KEY',
  officialShared: true,
  ownedConfigured: false,
  syncCount: 0,
  syncPaths: [],
  warnings: [],
}
searchSyncPaths = []
await mount(page)

console.log('\n[31] 设置页里的「API Key 分配」一栏（侧栏图标被取消固定后的兜底入口）')
const settingsEntry = registrations.find((r) => r.options.name === 'settings.section')
check('注册了 settings.section', settingsEntry !== undefined)
eq('设置栏 id 与面板一致', settingsEntry?.options.id, 'workspace-api-key')
eq('设置栏标签', settingsEntry?.options.label?.(), 'API Key 分配')
resetHooks()
activeOverlay = null
tree = null
activePage = settingsEntry
pageProps = {}
try { rerenderAll() } catch (err) { check('设置栏渲染不报错', false, String(err?.message ?? err)) }
const settingsText = textOf(tree)
check('设置栏说明「更多」菜单里还能找到面板', settingsText.includes('更多'), settingsText.slice(0, 200))
check('设置栏说明刷新会恢复固定', settingsText.includes('Ctrl+R'), settingsText.slice(0, 200))
const openButton = flatten(tree).find((n) => n.type === 'button' && textOf(n).includes('打开 API Key 分配面板'))
check('设置栏有「打开面板」按钮', openButton !== undefined)
registeredCtx.lastPanel = 'sentinel'
if (openButton !== undefined) openButton.props.onClick()
eq('按钮切到了本插件的面板', registeredCtx.lastPanel, 'workspace-api-key')
await mount(page)
check('每个目录都渲染「同步搜索 API」复选框', textOf(tree).includes('同步搜索 API'), textOf(tree).slice(0, 400))
eq('复选框数量 = 工作区 + 未分组目录', flatten(tree).filter((n) => n.type === 'input' && n.props?.type === 'checkbox').length, 3)
check('未勾选时说明「搜索用搜索插件里的 key」', textOf(tree).includes('搜索用搜索插件里的 key'), textOf(tree).slice(0, 600))
check('诊断行报出搜索通道', textOf(tree).includes('搜索通道：新版 API'), textOf(tree).slice(-700))

// 勾选 alpha 的同步：发 /search-sync，并把返回的 snapshot 应用回来
calls.length = 0
const checkboxes = flatten(tree).filter((n) => n.type === 'input' && n.props?.type === 'checkbox')
const alphaBox = checkboxes[0]
check('第一个复选框属于 alpha 行', alphaBox !== undefined)
alphaBox.props.onChange({ target: { checked: true } })
await settle()
const syncCall = calls.find((c) => c.path === '/search-sync')
check('发出了 /search-sync', syncCall !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('/search-sync 带上目录路径', syncCall?.body?.path, WS_A)
eq('/search-sync 带上 enabled', syncCall?.body?.enabled, true)
check('勾选后提示改成了「搜索用这里的 key」', textOf(tree).includes('搜索用这里的 key'), textOf(tree).slice(0, 700))
check('已经报了同步数量', textOf(tree).includes('已同步 1 个目录'), textOf(tree).slice(-700))

// 提醒条：宿主管 warnings，界面只负责显示
searchState = {
  ...searchState,
  warnings: [{
    code: 'search-key-idle',
    level: 'warn',
    title: '搜索 key 已配置，但「启用新版 Web 搜索 API」没打开',
    detail: '当前搜索走的是 DeepSeek Messages 通道，所以 DEEPSEEK_SEARCH_KEY 这把 key 不会被使用。',
  }],
}
await mount(page)
const warnBars = byClass(tree, 'wsk-msg').filter((n) => textOf(n).includes('搜索 key 已配置'))
check('提醒条出现在面板顶部', warnBars.length >= 1, textOf(tree).slice(0, 400))
check('提醒条带处理说明', textOf(tree).includes('不会被使用'), textOf(tree).slice(0, 500))
searchState = { ...searchState, warnings: [] }

// 「使用说明」弹窗：推荐的 default + search-default 用法
await mount(page)
const helpBtn = findButton(tree, '使用说明')
check('顶部有「使用说明」按钮', helpBtn !== undefined, textOf(tree).slice(0, 200))
click(helpBtn)
await settle()
const helpDialogs = byClass(tree, 'wsk-overlay')
eq('打开了一个弹窗', helpDialogs.length, 1)
const helpText = textOf(helpDialogs[0])
check('说明里推荐两把 key 的分工', helpText.includes('search-default') && helpText.includes('default'), helpText.slice(0, 400))
check('说明里写了层级（会话优先）', helpText.includes('会话') && helpText.includes('工作区'), helpText.slice(0, 400))
click(findButton(helpDialogs[0], '知道了'))
await settle()
eq('说明弹窗可关闭', byClass(tree, 'wsk-overlay').length, 0)

// 搜索默认 key：「配置 → 保存」走 /set 的 search-default 作用域
await mount(page)
const searchCard = byClass(tree, 'wsk-card').find((n) => textOf(n).includes('搜索默认 key'))
check('有「搜索默认 key」卡片', searchCard !== undefined, textOf(tree).slice(0, 500))
check('卡片显示搜索默认 key 的 ref', textOf(searchCard ?? tree).includes('DEEPSEEK_API_KEY_SEARCH'),
  textOf(searchCard ?? tree).slice(0, 300))
const openSearchBtn = findButton(searchCard ?? tree, '配置')
check('卡片上有「配置」按钮', openSearchBtn !== undefined)
click(openSearchBtn)
await settle()
const searchInput = flatten(tree).find((n) => n.type === 'input' && n.props?.type === 'text' && String(n.props?.placeholder).includes('官方搜索页'))
check('展开后有 key 输入框', searchInput !== undefined)
searchInput.props.onChange({ target: { value: 'sk-search-own' } })
await settle()
const saveSearchBtn = findButton(byClass(tree, 'wsk-card').find((n) => textOf(n).includes('搜索默认 key')) ?? tree, '保存')
check('卡片上有「保存」按钮', saveSearchBtn !== undefined)
calls.length = 0
click(saveSearchBtn)
await settle()
const defaultSet = calls.find((c) => c.path === '/set' && c.body?.scope === 'search-default')
check('保存发出 /set（search-default）', defaultSet !== undefined, JSON.stringify(calls.map((c) => c.path)))
eq('保存带上了 key', defaultSet?.body?.key, 'sk-search-own')
check('保存后显示已配置', textOf(tree).includes('已配置'), textOf(tree).slice(0, 600))

// 官方页还指向聊天那把、而插件里已经有搜索默认 key → 给出一键「同步到官方设置」
searchState = {
  ...searchState,
  officialRef: 'DEEPSEEK_API_KEY',
  officialShared: true,
  ownedConfigured: true,
  defaultConfigured: true,
  defaultKeyMasked: 'sk-sea…arch',
}
await mount(page)
const syncCard = byClass(tree, 'wsk-card').find((n) => textOf(n).includes('搜索默认 key'))
check('官方仍共用聊天 key 时给出「同步到官方设置」', findButton(syncCard ?? tree, '同步到官方设置') !== undefined,
  textOf(syncCard ?? tree).slice(0, 600))
calls.length = 0
click(findButton(syncCard ?? tree, '同步到官方设置'))
await settle()
const adoptCall = calls.find((c) => c.path === '/set' && c.body?.adopt === true)
check('同步发出 /set（adopt）', adoptCall !== undefined, JSON.stringify(calls.map((c) => c.path)))
check('同步后说明两处同源', textOf(tree).includes('已由本插件接管'), textOf(tree).slice(0, 800))

// 复位，避免影响后续用例
searchState = {
  ...searchState,
  channel: 'messages',
  apiChannel: false,
  searchProvider: 'deepseek-official',
  fetchProvider: 'http',
  keyRef: 'DEEPSEEK_API_KEY',
  keyMasked: MASK_DEFAULT,
  syncCount: 0,
  syncPaths: [],
  warnings: [],
}
searchSyncPaths = []
await mount(page)

console.log('\n[32] 0.4.0 主面板：辅助模型路由与账号令牌提示')
auxState = {
  available: true,
  shared: { automatic: true, provider: null, model: null, candidates: [
    { provider: 'deepseek-account', model: 'deepseek-flash' },
    { provider: 'deepseek-official', model: 'deepseek-flash' },
  ] },
  tasks: [
    { id: 'session-title', source: 'automatic', kind: 'account', provider: 'deepseek-account', model: 'deepseek-flash', usesAccountToken: true, managedByPlugin: false },
    { id: 'translation', source: 'automatic', kind: 'account', provider: 'deepseek-account', model: 'deepseek-flash', usesAccountToken: true, managedByPlugin: false },
    { id: 'timeline-report', source: 'automatic', kind: 'account', provider: 'deepseek-account', model: 'deepseek-flash', usesAccountToken: true, managedByPlugin: false },
    { id: 'auto-review', source: 'primary', kind: 'primary', provider: null, model: null, usesAccountToken: false, managedByPlugin: null },
  ],
  warnings: [{
    code: 'auxiliary-account-token', level: 'info',
    taskIds: ['session-title', 'translation', 'timeline-report'], automatic: true, fixed: false,
  }],
}
await mount(page)
const auxText = renderedText(tree)
check('主面板出现辅助模型与计费卡片', auxText.includes('辅助模型与计费'), auxText.slice(0, 500))
check('列出会话标题/翻译/时间线报告/自动审查', ['会话标题', '翻译', '时间线报告', '自动审查'].every((label) => auxText.includes(label)), auxText.slice(0, 1000))
check('自动候选账号路由显示为会先尝试账号令牌', auxText.includes('会先尝试 DeepSeek 账号令牌'), auxText.slice(0, 1200))
check('自动审查显示跟随主模型', auxText.includes('跟随主模型'), auxText.slice(0, 1200))
check('账号令牌提示说明不经过插件', auxText.includes('不经过本插件') && auxText.includes('无法按工作区'), auxText.slice(0, 1800))
check('提示给出改为 DeepSeek API 的操作指引', auxText.includes('设置 → 模型') && auxText.includes('deepseek-official'), auxText.slice(0, 1800))
check('主面板不暴露明文 key', !auxText.includes('sk-alpha-secret'))
auxState = null
await mount(page)

console.log('\n[33] 0.4.0 设置二级菜单：用量与计费统计页')
calls.length = 0
await mount(settingsEntry)
check('设置页有两个二级菜单按钮',
  findButton(tree, '常规与入口') !== undefined && findButton(tree, '用量与计费统计') !== undefined)
eq('设置页套用与主面板一致的样式根节点', tree?.props?.className, 'wsk')
check('默认停在常规页，不请求 /stats', !calls.some((call) => call.path === '/stats'), JSON.stringify(calls.map((call) => call.path)))
const usageTab = findButton(tree, '用量与计费统计')
click(usageTab)
await settle()
await settle()
await settle()
check('点二级菜单后请求 /stats', calls.some((call) => call.path === '/stats'), JSON.stringify(calls.map((call) => call.path)))
const statsText = renderedText(tree)
check('统计页显示全部时间累计标题', statsText.includes('用量与计费统计（全部时间累计）'), statsText.slice(0, 500))
check('统计页明确不是供应商账单', statsText.includes('不是供应商账单') && statsText.includes('不内置价格'), statsText.slice(0, 900))
check('统计表表头完整', ['工作区 / 会话', '当前生效 key', '未缓存输入', '缓存读', '缓存写', '输出', '合计 tokens', '估算费用'].every((label) => statsText.includes(label)), statsText.slice(0, 1500))
check('统计表改为分组卡片式列（名称 + Token 明细 + 合计 + 费用）',
  statsText.includes('Token 用量（全部时间）') && byClass(tree, 'wsk-metrics').length === 5,
  statsText.slice(0, 1200))
check('统计表按工作区分组并列出会话', ['alpha（工作区）', '会话一', '会话二', 'loose（未分组目录）', '会话三'].every((label) => statsText.includes(label)), statsText.slice(0, 1800))
check('统计表显示 token 数值与分组总计', ['1,000', '2,000', '3,360', '3,710'].every((value) => statsText.includes(value)), statsText.slice(0, 2200))
check('统计表显示估算费用', ['¥0.0011', '¥0.00673', '¥0.00758'].every((value) => statsText.includes(value)), statsText.slice(0, 2800))
check('总计明确会话数和目录数', statsText.includes('共 3 个会话，2 个目录组'), statsText.slice(0, 1600))
check('表格显示当前生效 key 掩码但不含明文', statsText.includes(MASK_S1) && !statsText.includes('sk-ses…ne-1-sk'), statsText.slice(0, 1500))
check('有默认单价与模型专属单价输入', statsText.includes('默认单价') && statsText.includes('deepseek-official / deepseek-flash'), statsText.slice(0, 2200))
const rateInputs = flatten(tree).filter((node) => node.type === 'input' && node.props?.['data-rate-scope'] !== undefined)
check('模型单价可编辑（默认四项 + 两个模型各四项）', rateInputs.length === 12, String(rateInputs.length))
const defaultRateInput = flatten(tree).find((node) => node.type === 'input'
  && node.props?.['data-rate-scope'] === 'default' && node.props?.['data-rate-field'] === 'input')
check('默认单价回填为 2', defaultRateInput?.props?.value === '2', String(defaultRateInput?.props?.value))
const modelRateInput = flatten(tree).find((node) => node.type === 'input'
  && node.props?.['data-rate-scope'] === 'deepseek-official/deepseek-flash' && node.props?.['data-rate-field'] === 'output')
check('模型专属单价回填为 1', modelRateInput?.props?.value === '1', String(modelRateInput?.props?.value))
const blankModelRateInput = flatten(tree).find((node) => node.type === 'input'
  && node.props?.['data-rate-scope'] === 'other-provider/some-model' && node.props?.['data-rate-field'] === 'input')
check('没有专属单价的模型留空（继承默认）', blankModelRateInput?.props?.value === '', String(blankModelRateInput?.props?.value))

// 修改默认单价与货币符号后保存：请求体必须是完整四项，空模型行不写入覆盖。
const currencyInput = flatten(tree).find((node) => node.type === 'input' && node.props?.['data-rate-currency'] === 'true')
currencyInput.props.onChange({ target: { value: '$' } })
defaultRateInput.props.onChange({ target: { value: '3' } })
await settle()
calls.length = 0
const saveRatesButton = findButton(tree, '保存单价并重新估算')
check('有保存单价按钮', saveRatesButton !== undefined)
click(saveRatesButton)
await settle()
await settle()
const pricingCall = calls.find((call) => call.path === '/pricing')
check('保存发出 /pricing', pricingCall !== undefined, JSON.stringify(calls.map((call) => call.path)))
eq('保存时带上新的货币符号', pricingCall?.body?.currency, '$')
eq('保存时带上完整默认单价', JSON.stringify(pricingCall?.body?.default), JSON.stringify({ input: 3, cacheRead: 0.5, cacheWrite: 3, output: 8 }))
eq('保存时带上模型专属单价', JSON.stringify(pricingCall?.body?.models), JSON.stringify({ 'deepseek-official/deepseek-flash': { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 } }))
await settle()
check('保存成功后给出提示', renderedText(tree).includes('单价已保存'), renderedText(tree).slice(-1200))

console.log('\n[34] 0.4.0 统计页：未定价时不伪造费用')
const pricedStats = statsState
statsState = {
  ...pricedStats,
  pricing: {
    currency: '¥',
    default: { input: null, cacheRead: null, cacheWrite: null, output: null },
    models: {},
  },
  groups: pricedStats.groups.map((group) => ({
    ...group,
    cost: null,
    pricedSessions: 0,
    unpricedSessions: group.sessionCount,
    sessions: group.sessions.map((session) => ({ ...session, cost: null, priceSource: null })),
  })),
  totals: { ...pricedStats.totals, cost: null, pricedSessions: 0, unpricedSessions: 3, partialCost: false },
}
await mount(settingsEntry)
click(findButton(tree, '用量与计费统计'))
await settle()
await settle()
await settle()
const unpricedText = renderedText(tree)
check('未定价时总计显示破折号而不是 ¥0', unpricedText.includes('费用：—（还没有完整单价）'), unpricedText.slice(0, 1800))
check('未定价时表格费用列显示破折号', byClass(tree, 'wsk-table').length === 1 && unpricedText.includes('—'), unpricedText.slice(0, 1200))
statsState = pricedStats

console.log('\n[35] 失效覆盖项标签：区分「未注册工作区」和「目录已不存在」')
extraOrphans = [
  {
    id: undefined, path: 'C:\\work\\still-here', title: 'still-here', kind: 'orphan',
    ref: 'DEEPSEEK_API_KEY_WS_1111111111111111', configured: true, exists: true,
    keyMasked: 'sk-old…here', source: 'file', writable: true, invalid: null,
    overrideProvider: 'deepseek-official', sessions: [],
  },
  {
    id: undefined, path: 'C:\\work\\gone', title: 'gone', kind: 'orphan',
    ref: 'DEEPSEEK_API_KEY_WS_2222222222222222', configured: true, exists: false,
    keyMasked: 'sk-old…gone', source: 'file', writable: true, invalid: null,
    overrideProvider: 'deepseek-official', sessions: [],
  },
]
await mount(page)
const orphanText = renderedText(tree)
check('仍存在但未注册的覆盖显示「未注册工作区」', orphanText.includes('未注册工作区'), orphanText.slice(-900))
check('真正不存在的目录才显示「目录已不存在」', orphanText.includes('目录已不存在'), orphanText.slice(-900))
extraOrphans = []
await mount(page)

console.log(`\n${checks - failures}/${checks} 通过`)
if (failures > 0) {
  process.exitCode = 1
  if (DEBUG) console.log('（DEBUG=1 有帮助时请附上上面的事件顺序）')
}
