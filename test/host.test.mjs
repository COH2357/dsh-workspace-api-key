/**
 * dsh-workspace-api-key — host half 离线单元测试。
 *
 * 不启动 DSH：用假 ctx 模拟 credentials / agents / workspaceRegistry /
 * webServer / llm 服务，断言「按工作区切换 key」的核心语义。
 *
 * 运行：node test/host.test.mjs
 */

import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

// 必须在 import 插件之前设好：状态文件位置在模块加载后按 env 解析。
const TMP = mkdtempSync(join(tmpdir(), 'wsk-test-'))
process.env.DSH_HOME = TMP
process.env.WSK_DEBUG = '0'

const { apply } = await import('../lib/index.js')

let failures = 0
let checks = 0

function check(name, cond, extra) {
  checks += 1
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name}${extra === undefined ? '' : ` — ${extra}`}`)
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// ───────────────────────────── 假宿主 ─────────────────────────────

const WS_A = 'C:\\work\\alpha'
const WS_B = 'C:\\work\\beta'
const WS_C = 'C:\\work\\gamma' // 没有专属 key 的工作区
const WS_D = 'C:\\work\\delta' // 0.4.0 形状的工作区：实体只有 defaultEnvironmentId
const DIR_ONLY = 'C:\\work\\loose' // 不是注册工作区，只是目录
const DIR_BARE = 'C:\\work\\bare' // 从未配置过的目录

const creds = new Map([
  ['DEEPSEEK_API_KEY', 'sk-default'],
  ['DEEPSEEK_API_KEY_EXTRA', 'sk-extra'],
  ['DEEPSEEK_SEARCH_KEY', 'sk-search-default'],
])

const resolveCalls = []
const credentials = {
  async resolve(ref) {
    resolveCalls.push(ref)
    const value = creds.get(ref)
    return value === undefined ? undefined : { value, source: 'file' }
  },
  async describe(ref) {
    return { configured: creds.has(ref), source: creds.has(ref) ? 'file' : undefined, writable: true }
  },
  async set(ref, value) {
    creds.set(ref, value)
  },
  async unset(ref) {
    creds.delete(ref)
  },
}

let currentCwd
let currentSession
/** 模拟宿主 AgentRegistry 的 initiator ALS；翻译桥接会真实验证 withInitiator 路径。 */
const initiatorStore = new AsyncLocalStorage()
function fakeInitiator() {
  if (currentCwd === undefined) return undefined
  return { session: { id: currentSession, header: { cwd: currentCwd } } }
}
const agents = {
  currentInitiator() {
    return initiatorStore.getStore() ?? fakeInitiator()
  },
  get(sessionId) {
    const row = SESSION_ROWS.find((item) => item.sessionId === sessionId)
    if (row === undefined) return undefined
    return { session: { id: row.sessionId, header: { cwd: row.cwd } } }
  },
  withInitiator(agent, operation) {
    return initiatorStore.run(agent, operation)
  },
}

const SESSION_ROWS = [
  {
    sessionId: 'session-1',
    cwd: WS_A,
    updatedAt: 30,
    running: true,
    projections: {
      values: {
        title: 'alpha 的会话一',
        modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' }, next: null },
        tokenUsage: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0 },
      },
    },
  },
  {
    sessionId: 'session-2',
    cwd: WS_A,
    updatedAt: 20,
    projections: {
      values: {
        title: 'alpha 的会话二',
        modelSelection: { lastUsed: null, next: { provider: 'other-provider', model: 'some-model' } },
        tokenUsage: { uncachedInputTokens: 2000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 10 },
      },
    },
  },
  {
    sessionId: 'session-3',
    cwd: DIR_BARE,
    updatedAt: 10,
    projections: {
      values: {
        title: '未分组会话',
        tokenUsage: { uncachedInputTokens: 300, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 0 },
      },
    },
  },
  {
    sessionId: 'session-9',
    cwd: WS_B,
    updatedAt: 5,
    projections: {
      values: {
        title: 'beta 的会话',
        modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-chat' } },
        tokenUsage: { uncachedInputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
  },
]

const sessionController = {
  async list() {
    return SESSION_ROWS
  },
}
let sessionControllerRef = sessionController

// 宿主 live 会话服务（dsh-session 的 "sessions"）：只在 sessionController 给不出
// 会话时被插件当作兜底。形状照真实源码：get(id) → session，session.header.cwd，
// session.requestHeader().config = {provider, model}；list() 含子代理会话。
const liveSessions = [
  {
    id: 'live-1',
    header: { cwd: WS_A },
    requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-flash' } }),
  },
  { id: 'live-sub', header: { cwd: WS_A, origin: 'subagent' } },
  { id: 'live-child', header: { cwd: WS_A, parentSession: 'live-1' } },
]
let sessionsServiceRef = {
  list: () => liveSessions,
  get: (id) => liveSessions.find((session) => session.id === id),
}

const workspaceRegistry = {
  // DSH 0.4.0-rc.1 的 WorkspaceRegistry.environments：目录不在实体上，
  // 必须通过 defaultEnvironmentId → mainDirectory(id) 取。
  environments: {
    mainDirectory(id) {
      if (id === 'env-delta') return WS_D
      throw new Error(`unknown environment ${id}`)
    },
  },
  list() {
    return [
      { id: 'w-a', path: WS_A, title: 'alpha' },
      { id: 'w-b', path: WS_B, title: 'beta' },
      { id: 'w-c', path: WS_C, title: 'gamma' },
      { id: 'w-d', title: 'delta', defaultEnvironmentId: 'env-delta' },
    ]
  },
}

const routes = []
const webServer = {
  register(route) {
    routes.push(route)
    return () => {}
  },
}

// 假 web 服务：模拟官方「新版 Web 搜索 API」的 provider —— 它在发请求前会按
// settings 里的 apiKeyEnv 去 credentials 取 key。因此只有真的经过
// credentials.resolve 的调用，才会被插件的「搜索作用域」认出来。
const webSettings = {
  searchProvider: 'deepseek-official',
  fetchProvider: 'http',
  apiKeyEnv: 'DEEPSEEK_SEARCH_KEY',
  baseURL: 'https://api.deepseek.com/v1/tools',
  count: 10,
  // 新版宿主（>=0.2.2-rc.2）才有的字段：有值 = 计费模型，插件不再接管 apiKeyEnv。
  searchBilling: undefined,
  fetchBilling: undefined,
  searchApiKeyEnv: undefined,
  fetchApiKeyEnv: undefined,
}
const webCalls = []
/** 记录插件对官方设置的改写，验证「同步到官方插件」确实发生。 */
const settingsUpdates = []
let settingsRevision = 0
/** 0.4.0 辅助模型设置：共享默认 automatic + 每项任务偏好。测试里可直接改写。 */
let auxSettings = {
  shared: {
    model: 'automatic',
    candidates: [
      { provider: 'deepseek-account', model: 'deepseek-flash' },
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    ],
  },
  tasks: { 'session-title': {}, translation: {}, 'timeline-report': {}, 'auto-review': {} },
}
const web = {
  async search(request) {
    // 新版官方 provider 解析的是 searchApiKeyEnv（计费模型下的自有 ref）；
    // 旧版才直接解析 apiKeyEnv。
    const used = await credentials.resolve(webSettings.searchApiKeyEnv || webSettings.apiKeyEnv)
    webCalls.push({ kind: 'search', query: request?.query, key: used?.value })
    return { results: [] }
  },
  async fetch(request) {
    const used = await credentials.resolve(webSettings.fetchApiKeyEnv || webSettings.apiKeyEnv)
    webCalls.push({ kind: 'fetch', url: request?.url, key: used?.value })
    return { content: '' }
  },
}

const errorListeners = []
const streamListeners = []
const llm = {
  adapters: new Map([
    [
      'deepseek-official',
      {
        adapter: {
          dependencies: {
            // 真实形状：baseURL 是**未加 /v1 的根**（DeepSeekAdapter 构造器才补 /v1），
            // models 是模型名数组（discoverModels 用它建目录）。
            options: () => ({
              apiKeyEnv: 'DEEPSEEK_API_KEY',
              baseURL: 'https://api.deepseek.com/anthropic',
              models: ['deepseek-flash', 'deepseek-chat'],
            }),
          },
        },
      },
    ],
    ['extra-route', { adapter: { dependencies: { options: () => ({ apiKeyEnv: 'DEEPSEEK_API_KEY_EXTRA' }) } } }],
  ]),
}

// 真实 settings 服务只有 describe()（按 profile 条目 id 键控、每行带 ns 与活值），没有 get(ns)。
// 这里就按真实形状造，插件若还按 get 读就会整个功能失效——这正是要守住的回归点。
const settings = {
  describe() {
    return [
      // 故意给一个**错的** baseURL：适配器 options() 才是权威来源，测试要证明它优先。
      { ns: 'llm-deepseek', value: { baseURL: 'https://api.deepseek.com' } },
      { ns: 'agent-default-model', value: { model: 'deepseek-flash' } },
      // 官方「网页搜索」设置：开关体现为 provider 选择，key 引用在各自命名空间。
      { ns: 'web', value: { searchProvider: webSettings.searchProvider, fetchProvider: webSettings.fetchProvider } },
      { ns: 'web-deepseek-api', value: {
        apiKeyEnv: webSettings.apiKeyEnv,
        baseURL: webSettings.baseURL,
        count: webSettings.count,
        searchBilling: webSettings.searchBilling,
        fetchBilling: webSettings.fetchBilling,
        searchApiKeyEnv: webSettings.searchApiKeyEnv,
        fetchApiKeyEnv: webSettings.fetchApiKeyEnv,
      }, revision: settingsRevision },
      { ns: 'web-search-deepseek', value: { apiKeyEnv: webSettings.apiKeyEnv }, revision: settingsRevision },
      { ns: 'auxiliary-model', value: auxSettings.shared, revision: settingsRevision },
      ...Object.entries(auxSettings.tasks).map(([id, value]) => ({
        ns: `auxiliary-model-${id}`,
        value,
        revision: settingsRevision,
      })),
    ]
  },
  /** 插件保存搜索默认 key 时会把官方两套搜索插件的 apiKeyEnv 指过来（volatile 字段）。 */
  async update(ns, patch, expectedRevision) {
    if (expectedRevision !== undefined && expectedRevision !== settingsRevision) throw new Error('settings revision conflict')
    let changed = false
    for (const field of ['apiKeyEnv', 'baseURL', 'count', 'searchBilling', 'fetchBilling', 'searchApiKeyEnv', 'fetchApiKeyEnv']) {
      if (patch?.[field] !== undefined) {
        webSettings[field] = patch[field]
        changed = true
      }
    }
    if (changed) {
      settingsRevision += 1
      settingsUpdates.push({ ns, patch })
    }
  },
  get(section) {
    if (section === 'llm-deepseek') return { baseURL: 'https://api.deepseek.com' }
    if (section === 'agent-default-model') return { model: 'deepseek-flash' }
    return undefined
  },
}

/** 模拟 translator 服务：LLM options 没有 sessionId，取 key 发生在 await 之后。 */
const translator = {
  async translate(spec) {
    await Promise.resolve()
    const hit = await credentials.resolve('DEEPSEEK_API_KEY')
    return { text: hit?.value, sessionId: spec?.sessionId, provider: spec?.provider }
  },
}

/** 模拟冷会话查询：翻译的会话可能不在 live sessions 中，只能按 id 读持久化 header。 */
const sessionQuery = {
  async listSessions(signal, ids) {
    const known = new Map([['session-cold-beta', { header: { id: 'session-cold-beta', cwd: WS_B } }]])
    if (Array.isArray(ids)) return ids.map((id) => known.get(id)).filter((item) => item !== undefined)
    return [...known.values()]
  },
}

const effects = []
const ctx = {
  get(name) {
    switch (name) {
      case 'credentials': return credentials
      case 'agents': return agents
      case 'workspaceRegistry': return workspaceRegistry
      case 'webServer': return webServer
      case 'web': return web
      case 'llm': return llm
      case 'settings': return settings
      case 'sessionController': return sessionControllerRef
      case 'sessions': return sessionsServiceRef
      case 'translator': return translator
      case 'sessionQuery': return sessionQuery
      default: return undefined
    }
  },
  effect(fn, label) {
    const dispose = fn()
    effects.push({ dispose, label })
    return dispose
  },
  inject(names, callback) {
    const available = Array.isArray(names) && names.every((name) => ctx.get(name) !== undefined)
    if (available) callback(ctx)
    return () => {}
  },
  on(event, handler, options) {
    if (event === 'agent/request-error') errorListeners.push(handler)
    if (event === 'llm/stream') streamListeners.push({ handler, options })
    return () => {}
  },
}

// ───────────────────────────── 记录原始 resolve ─────────────────────────────

const pristineResolve = credentials.resolve

// ───────────────────────────── 执行 ─────────────────────────────

console.log('apply(ctx)')
apply(ctx)

console.log('\n[1] 未安装 wrapper 前（基线：原始 resolve 行为）')
eq('原始 resolve 拿默认 key', (await pristineResolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')

console.log('\n[2] wrapper 安装形态')
check('credentials.resolve 已被替换', credentials.resolve !== pristineResolve)
check('webServer 收到一条 prefix 路由', routes.length === 1 && routes[0].path === '/wsk-api',
  JSON.stringify(routes.map((r) => r.path)))
check('监听了一个 agent/request-error', errorListeners.length === 1)

console.log('\n[3] 没有活动 agent（后台请求）→ 直通')
currentCwd = undefined
resolveCalls.length = 0
eq('无 agent 时仍拿默认 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')

console.log('\n[4] 未配置 override 的 ref → 直通（不做任何映射）')
currentCwd = WS_B
resolveCalls.length = 0
eq('未覆盖的 ref 直通', (await credentials.resolve('DEEPSEEK_API_KEY_EXTRA'))?.value, 'sk-extra')
eq('未知 ref 仍是 undefined', (await credentials.resolve('SOME_OTHER_KEY')), undefined)
eq('resolve 调用参数原样透传', resolveCalls[0], 'DEEPSEEK_API_KEY_EXTRA')

console.log('\n[5] 未配置专属 key 的工作区 → 用系统默认')
currentCwd = WS_A
eq('alpha 未配置时用默认', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')
currentCwd = WS_C
eq('gamma 未配置时用默认', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')

console.log('\n[6] 写入 alpha 的专属 key（走 REST /set）')
const route = routes[0]
async function callRoute(apiPath, method, body) {
  const chunks = method === 'POST' ? [Buffer.from(JSON.stringify(body ?? {}))] : []
  const req = {
    url: `/wsk-api${apiPath}`,
    method,
    headers: { host: '127.0.0.1:43120' },
    socket: { remoteAddress: '127.0.0.1' },
    on(event, fn) {
      if (event === 'data') for (const c of chunks) fn(c)
      if (event === 'end') fn()
      return req
    },
    destroy() {},
  }
  let status = 0
  let payload = ''
  const res = {
    writeHead(code) { status = code; return res },
    end(text) { payload += text ?? ''; return res },
  }
  await route.handler(req, res)
  let parsed
  try { parsed = JSON.parse(payload) } catch { parsed = payload }
  return { status, body: parsed }
}

const setRes = await callRoute('/set', 'POST', { path: WS_A, title: 'alpha', key: 'sk-alpha-secret' })
eq('/set 返回 200', setRes.status, 200)
const alphaEntry = (setRes.body.workspaces ?? []).find((ws) => ws.path === WS_A)
check('/set 后 alpha 标记为已配置', alphaEntry?.configured === true, JSON.stringify(alphaEntry))
check('/set 后 alpha 有脱敏值', typeof alphaEntry?.keyMasked === 'string' && alphaEntry.keyMasked.includes('…'),
  String(alphaEntry?.keyMasked))
check('/set 返回里没有明文 key', JSON.stringify(setRes.body).includes('sk-alpha-secret') === false)
const alphaRef = alphaEntry?.ref
check('alpha 的 ref 形如 DEEPSEEK_API_KEY_WS_*', /^DEEPSEEK_API_KEY_WS_[0-9A-F]{16}$/.test(alphaRef ?? ''), String(alphaRef))

console.log('\n[7] 核心语义：alpha 解析到专属 key，其它工作区不受影响')
currentCwd = WS_A
const a = await credentials.resolve('DEEPSEEK_API_KEY')
eq('alpha → 专属 key', a?.value, 'sk-alpha-secret')
currentCwd = WS_B
const b = await credentials.resolve('DEEPSEEK_API_KEY')
eq('beta（未配置）→ 默认 key', b?.value, 'sk-default')
currentCwd = WS_C
eq('gamma（未配置）→ 默认 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')

console.log('\n[8] 每个 provider 路由的 apiKeyEnv 都被拦')
currentCwd = WS_A
eq('DEEPSEEK_API_KEY_EXTRA 也被重定向到 alpha 的 key',
  (await credentials.resolve('DEEPSEEK_API_KEY_EXTRA'))?.value, 'sk-alpha-secret')

console.log('\n[9] 大小写/分隔符不敏感')
currentCwd = 'c:/WORK/Alpha/'
eq('c:/WORK/Alpha/ 视作同一工作区', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-alpha-secret')

console.log('\n[10] 非工作区目录也可单独配置（未分组会话）')
const looseSet = await callRoute('/set', 'POST', { path: DIR_ONLY, title: 'loose', key: 'sk-loose' })
eq('/set 未注册目录返回 200', looseSet.status, 200)
const looseEntry = (looseSet.body.workspaces ?? []).find((ws) => ws.path === DIR_ONLY)
eq('未注册目录被标成 orphan', looseEntry?.kind, 'orphan')
currentCwd = DIR_ONLY
eq('loose → 自己的 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-loose')
currentCwd = WS_A
eq('alpha 仍然是自己的 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-alpha-secret')

console.log('\n[11] 清空 = 回到系统默认')
const clearRes = await callRoute('/set', 'POST', { path: WS_A, useDefault: true })
eq('清除返回 200', clearRes.status, 200)
const alphaAfter = (clearRes.body.workspaces ?? []).find((ws) => ws.path === WS_A)
eq('alpha 恢复为未配置', alphaAfter?.configured, false)
currentCwd = WS_A
eq('alpha 回到默认 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')
eq('专属 ref 已从凭据库删除', creds.has(alphaRef), false)

console.log('\n[12] 失效检测：agent/request-error → 标记 + 状态接口可见')
await callRoute('/set', 'POST', { path: WS_B, title: 'beta', key: 'sk-beta-secret' })
currentCwd = WS_B
await errorListeners[0](
  { agent: { session: { header: { cwd: WS_B } } }, failure: { status: 401, message: 'Authentication Fails, invalid api key' } },
  async () => ({ kind: 'continue' }),
)
const stateRes = await callRoute('/state', 'GET')
const betaEntry = (stateRes.body.workspaces ?? []).find((ws) => ws.path === WS_B)
eq('beta 被标记 invalid', betaEntry?.invalid?.status, 'invalid')
check('失效原因可见', typeof betaEntry?.invalid?.message === 'string' && betaEntry.invalid.message.includes('Authentication'))

console.log('\n[13] 429 / 配额 / 其它错误不误判')
currentCwd = WS_B
await errorListeners[0](
  { agent: { session: { header: { cwd: WS_B } } }, failure: { status: 429, message: 'rate limit' } },
  async () => ({}),
)
const stateRes2 = await callRoute('/clear-flag', 'POST', { path: WS_B })
const betaAfter = (stateRes2.body.workspaces ?? []).find((ws) => ws.path === WS_B)
eq('clear-flag 后标记消失', betaAfter?.invalid, null)
currentCwd = WS_C
await errorListeners[0](
  { agent: { session: { header: { cwd: WS_C } } }, failure: { status: 500, message: 'boom' } },
  async () => ({}),
)
const stateRes3 = await callRoute('/state', 'GET')
const gammaEntry = (stateRes3.body.workspaces ?? []).find((ws) => ws.path === WS_C)
eq('500 不被当作失效', gammaEntry?.invalid, null)

console.log('\n[14] 非 loopback 请求被拒')
const evil = await (async () => {
  const req = {
    url: '/wsk-api/state', method: 'GET',
    headers: { host: '127.0.0.1:43120' },
    socket: { remoteAddress: '10.0.0.5' },
    on() { return req }, destroy() {},
  }
  let status = 0
  const res = { writeHead(c) { status = c; return res }, end() { return res } }
  await routes[0].handler(req, res)
  return status
})()
eq('外网地址 403', evil, 403)

console.log('\n[15] rx: 跨源请求被拒（origin host 不匹配）')
const crossOrigin = await (async () => {
  const req = {
    url: '/wsk-api/state', method: 'GET',
    headers: { host: '127.0.0.1:43120', origin: 'http://evil.example' },
    socket: { remoteAddress: '127.0.0.1' },
    on() { return req }, destroy() {},
  }
  let status = 0
  const res = { writeHead(c) { status = c; return res }, end() { return res } }
  await routes[0].handler(req, res)
  return status
})()
eq('跨源 403', crossOrigin, 403)

console.log('\n[16] 状态文件已落盘')
const statePath = stateRes.body.statePath
check('statePath 指向 DSH_HOME/storages', statePath === join(TMP, 'storages', 'dsh-workspace-api-key.json'), statePath)
check('状态文件存在', existsSync(statePath))

console.log('\n[17] 幂等：再次 apply 不会套娃')
const before = credentials.resolve
apply(ctx)
eq('resolve 未被再次包装', credentials.resolve, before)

console.log('\n[18] 诊断接口 /resolve')
currentCwd = WS_B
const diag = await callRoute('/resolve', 'GET')
eq('诊断回报 activeCwd', diag.body.activeCwd, WS_B)
eq('诊断回报命中工作区', diag.body.workspace?.title, 'beta')
eq('诊断回报 override 生效', diag.body.overrideActive, true)

console.log('\n[19] 测试连接：端点形状与各状态码')

// 给 alpha 配一把专属 key（前面的用例可能已把它清掉）；记下 provider 供不匹配判定用
await callRoute('/set', 'POST', { path: WS_A, key: 'sk-alpha-1234567890', provider: 'deepseek-official' })

const realFetch = globalThis.fetch
const fetchCalls = []
function stubFetch(handler) {
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init })
    return handler(String(url), init)
  }
}
function fakeRes(status, body) {
  return { ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => body ?? '' }
}
const lastCall = () => fetchCalls[fetchCalls.length - 1]

stubFetch(() => fakeRes(200, '{"ok":true}'))
const okTest = await callRoute('/test', 'POST', { path: WS_A })
eq('探针命中真实端点（补了 /v1）', lastCall().url, 'https://api.deepseek.com/anthropic/v1/messages')
eq('探针带 x-api-key', lastCall().init.headers['x-api-key'], 'sk-alpha-1234567890')
eq('探针请求体带模型名', JSON.parse(lastCall().init.body).model, 'deepseek-flash')
eq('200 → ok', okTest.body.test?.verdict, 'ok')
check('测试响应不含明文 key', !JSON.stringify(okTest.body).includes('sk-alpha-1234567890'))

stubFetch(() => fakeRes(401, '{"error":{"message":"Authentication Fails, invalid api key"}}'))
const badTest = await callRoute('/test', 'POST', { path: WS_A })
eq('401 → invalid', badTest.body.test?.verdict, 'invalid')
check('失效记到该工作区的 ref', /^DEEPSEEK_API_KEY_WS_[0-9A-F]{16}$/.test(String(badTest.body.test?.marked)), badTest.body.test?.marked)

stubFetch(() => fakeRes(429, '{"error":{"message":"rate limited"}}'))
eq('429 → rate-limit', (await callRoute('/test', 'POST', { path: WS_A })).body.test?.verdict, 'rate-limit')

stubFetch(() => fakeRes(402, '{"error":{"message":"insufficient balance"}}'))
eq('402 → quota', (await callRoute('/test', 'POST', { path: WS_A })).body.test?.verdict, 'quota')

stubFetch(() => fakeRes(404, ''))
const notFound = (await callRoute('/test', 'POST', { path: WS_A })).body.test
eq('404 → error（不再伪装成连不上）', notFound?.verdict, 'error')
check('404 提示里带端点', String(notFound?.detail).includes('404') && String(notFound?.detail).includes('/messages'), notFound?.detail)

stubFetch(() => {
  throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { name: 'TypeError' })
})
const dead = (await callRoute('/test', 'POST', { path: WS_A })).body.test
eq('网络失败 → unreachable', dead?.verdict, 'unreachable')
eq('网络失败 status 0', dead?.status, 0)

stubFetch(() => fakeRes(200, '{}'))
currentCwd = undefined
const defaultTest = await callRoute('/test', 'POST', {})
eq('默认卡片测的是默认 ref', defaultTest.body.keyTail, 'ault')
eq('默认卡片也是真实端点', lastCall().url, 'https://api.deepseek.com/anthropic/v1/messages')
globalThis.fetch = realFetch

console.log('\n[20] 会话级覆盖：级联 session → workspace → default')
// alpha 的工作区级 key 由 [19] 写成 sk-alpha-1234567890；再给 beta 配一把工作区级。
await callRoute('/set', 'POST', { path: WS_B, key: 'sk-beta-workspace-1', provider: 'deepseek-official' })
const setSession = await callRoute('/set', 'POST', {
  scope: 'session',
  sessionId: 'session-1',
  path: WS_A,
  title: 'alpha 的会话一',
  key: 'sk-session-one-1',
  provider: 'deepseek-official',
})
eq('/set 会话级返回 200', setSession.status, 200)
const sref = setSession.body.sessionOverrides?.find((x) => x.sessionId === 'session-1')?.ref
check('会话 ref 形如 DEEPSEEK_API_KEY_SS_<16位>', /^DEEPSEEK_API_KEY_SS_[0-9A-F]{16}$/.test(String(sref)), sref)
check('会话级响应不含明文 key', !JSON.stringify(setSession.body).includes('sk-session-one-1'))

currentCwd = WS_A
currentSession = 'session-1'
eq('会话有覆盖 → 用会话 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-session-one-1')
eq('无关 ref 也被重定向到会话 key', (await credentials.resolve('DEEPSEEK_API_KEY_EXTRA'))?.value, 'sk-session-one-1')
currentSession = 'session-2'
eq('同工作区另一个会话 → 落到工作区 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-alpha-1234567890')
currentCwd = WS_B
currentSession = 'session-9'
eq('只有工作区覆盖 → 用工作区 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-beta-workspace-1')
currentCwd = DIR_BARE
currentSession = 'session-3'
eq('未配置的目录 → 系统默认', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-default')
currentCwd = undefined
currentSession = undefined

console.log('\n[21] /state 列出会话行、生效层级与不匹配标记')
const snapshotBody = (await callRoute('/state', 'GET')).body
eq('状态版本升到 4', snapshotBody.storeVersion, 4)
check('返回插件版本（界面据此判断宿主是否已重启）', typeof snapshotBody.pluginVersion === 'string' && snapshotBody.pluginVersion.length > 0, String(snapshotBody.pluginVersion))
eq('会话探针报告行数', snapshotBody.sessionProbe?.count, SESSION_ROWS.length)
eq('会话探针报告可用', snapshotBody.sessionProbe?.available, true)
check('会话探针给出 cwd 样本', Array.isArray(snapshotBody.sessionProbe?.samples) && snapshotBody.sessionProbe.samples.includes(WS_A), JSON.stringify(snapshotBody.sessionProbe?.samples))
eq('会话探针报告没有 cwd 的行数', snapshotBody.sessionProbe?.withoutCwd, 0)
check('返回工作区路径样本', Array.isArray(snapshotBody.workspacePathSample) && snapshotBody.workspacePathSample.includes(WS_A), JSON.stringify(snapshotBody.workspacePathSample))
check('返回 provider 路由列表', snapshotBody.providers?.includes('deepseek-official') && snapshotBody.providers?.includes('extra-route'), JSON.stringify(snapshotBody.providers))
const alphaRow = snapshotBody.workspaces.find((ws) => ws.title === 'alpha')
check('alpha 下列出会话', (alphaRow?.sessions?.length ?? 0) >= 2, JSON.stringify(alphaRow?.sessions?.map((s) => s.sessionId)))
const s1row = alphaRow.sessions.find((s) => s.sessionId === 'session-1')
eq('会话行标出会话级生效', s1row?.level, 'session')
eq('会话行带 key 掩码', s1row?.keyMasked, 'sk-ses…ne-1')
eq('会话行带会话当前模型', `${s1row?.provider}/${s1row?.model}`, 'deepseek-official/deepseek-flash')
eq('会话行标题来自投影', s1row?.title, 'alpha 的会话一')
const s2row = alphaRow.sessions.find((s) => s.sessionId === 'session-2')
eq('没配会话的落到工作区级', s2row?.level, 'workspace')
eq('provider 不匹配被标出', s2row?.mismatch?.sessionProvider, 'other-provider')
eq('不匹配时记录 key 面向的 provider', s2row?.mismatch?.keyProvider, 'deepseek-official')
const looseRow = snapshotBody.ungrouped.find((ws) => ws.path === DIR_BARE)
check('未注册目录里的会话也单独成组', looseRow !== undefined, JSON.stringify(snapshotBody.ungrouped?.map((w) => w.path)))
eq('未分组会话没有工作区覆盖 → default', looseRow?.sessions?.[0]?.level, 'default')
check('会话级覆盖有总览', (snapshotBody.sessionOverrides?.length ?? 0) === 1)

console.log('\n[21b] 只有空会话的目录：宿主照发（带 blank 标记），由浏览器端按侧栏语义决定列不列')
const DIR_BLANK_ONLY = 'C:\\work\\blank-only'
// 侧栏对「刚建好、一句话都没发过」的空会话只显示当前打开的那一个；一个只含空会话的目录
// 因此可能根本不出现在侧栏里。宿主判不了「哪个是当前会话」（那是浏览器端 store 的事），
// 所以它必须把目录原样发出去 + 标明这是「只有空会话」的目录，由 lib/client.js 过滤。
SESSION_ROWS.push({ sessionId: 'session-blank', cwd: DIR_BLANK_ONLY, updatedAt: 30, blank: true, projections: { values: { title: '' } } })
const blankOnly = (await callRoute('/state', 'GET')).body
const blankRow = blankOnly.ungrouped.find((ws) => ws.path === DIR_BLANK_ONLY)
check('只有空会话的目录仍然发给界面（界面才知道哪个是当前会话）', blankRow !== undefined,
  JSON.stringify(blankOnly.ungrouped.map((w) => w.path)))
eq('会话行带 blank 标记（界面据此过滤）', blankRow?.sessions?.[0]?.blank, true)
check('诊断字段列出这个目录', Array.isArray(blankOnly.hiddenBlankDirs) && blankOnly.hiddenBlankDirs.includes(DIR_BLANK_ONLY),
  JSON.stringify(blankOnly.hiddenBlankDirs))
check('有真实会话的未分组目录不算「只有空会话」',
  !blankOnly.hiddenBlankDirs.includes(DIR_BARE), JSON.stringify(blankOnly.hiddenBlankDirs))
// 发了第一条消息（blank 变 false）后侧栏一定会显示它，诊断字段也要跟着消失。
SESSION_ROWS[SESSION_ROWS.length - 1] = { sessionId: 'session-blank', cwd: DIR_BLANK_ONLY, updatedAt: 30, blank: false, projections: { values: { title: '刚聊过的会话' } } }
const afterFirstMessage = (await callRoute('/state', 'GET')).body
check('发过消息后该目录不再算「只有空会话」',
  !afterFirstMessage.hiddenBlankDirs.includes(DIR_BLANK_ONLY), JSON.stringify(afterFirstMessage.hiddenBlankDirs))
eq('发过消息后 blank 变成 false', afterFirstMessage.ungrouped.find((ws) => ws.path === DIR_BLANK_ONLY)?.sessions?.[0]?.blank, false)
SESSION_ROWS.pop()

console.log('\n[22] /check：进入会话前的判定（只报告，不改 key）')
const okCheck = (await callRoute('/check?sessionId=session-1', 'GET')).body
eq('check 认出会话', okCheck.sessionId, 'session-1')
eq('check 报出生效层级', okCheck.level, 'session')
eq('check 报出 key 掩码', okCheck.keyMasked, 'sk-ses…ne-1')
eq('一切正常 → 不提醒', okCheck.needsAttention, false)
eq('check 报出工作区级也配了', okCheck.workspaceScope?.configured, true)
const mismatchCheck = (await callRoute('/check?sessionId=session-2', 'GET')).body
eq('不匹配 → 需要提醒', mismatchCheck.needsAttention, true)
eq('不匹配时仍说明会用哪把 key（不自动替换）', mismatchCheck.level, 'workspace')
eq('不匹配保留用户选择权：不返回替换动作', mismatchCheck.mismatch?.sessionProvider, 'other-provider')

console.log('\n[23] 401 请求错误 → 标到会话级覆盖上')
for (const listener of errorListeners) {
  await listener(
    {
      failure: { status: 401, message: 'Authentication Fails, invalid api key' },
      agent: { session: { id: 'session-1', header: { cwd: WS_A } } },
    },
    () => 'next',
  )
}
const flagged = (await callRoute('/state', 'GET')).body
const flaggedRow = flagged.workspaces.find((ws) => ws.title === 'alpha').sessions.find((s) => s.sessionId === 'session-1')
eq('失效标记落在会话级', flaggedRow?.invalid?.level, 'session')
eq('失效会话仍按自己的会话级 key', flaggedRow?.level, 'session')
const flaggedCheck = (await callRoute('/check?sessionId=session-1', 'GET')).body
eq('失效 → 需要提醒', flaggedCheck.needsAttention, true)
eq('失效时仍能报出 key 已配置', flaggedCheck.keyConfigured, true)

console.log('\n[24] 会话级「测试连接」与自动摘掉失效标记')
stubFetch(() => fakeRes(200, '{}'))
const sessionTest = await callRoute('/test', 'POST', { scope: 'session', sessionId: 'session-1' })
eq('测试会话级 key → ok', sessionTest.body.test?.verdict, 'ok')
eq('测的是会话级那把 key', lastCall().init.headers['x-api-key'], 'sk-session-one-1')
check('成功测试顺手摘掉失效标记', sessionTest.body.test?.unmarked !== undefined, JSON.stringify(sessionTest.body.test))
const cleared = (await callRoute('/state', 'GET')).body
const clearedRow = cleared.workspaces.find((ws) => ws.title === 'alpha').sessions.find((s) => s.sessionId === 'session-1')
eq('失效标记已消失', clearedRow?.invalid, null)
globalThis.fetch = realFetch

console.log('\n[25] 会话级回退到工作区/系统（useDefault）')
const backToWorkspace = await callRoute('/set', 'POST', { scope: 'session', sessionId: 'session-1', useDefault: true })
eq('清掉会话级后回落到工作区级', backToWorkspace.body.sessionOverrides?.length, 0)
currentCwd = WS_A
currentSession = 'session-1'
eq('resolver 立刻回落到工作区 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-alpha-1234567890')
currentCwd = undefined
currentSession = undefined

console.log('\n[26] 会话探针诊断（界面靠它解释「为什么看不到会话」）')
SESSION_ROWS.push({ sessionId: 'session-no-cwd', updatedAt: 1, projections: { values: { title: '没有 cwd 的会话' } } })
const withNoCwd = (await callRoute('/state', 'GET')).body
eq('没有 cwd 的行被单独计数', withNoCwd.sessionProbe?.withoutCwd, 1)
eq('行数把没有 cwd 的也算进去', withNoCwd.sessionProbe?.count, SESSION_ROWS.length)
SESSION_ROWS.pop()

sessionControllerRef = { async list() { throw new Error('session store is not ready') } }
const listFailing = (await callRoute('/state', 'GET')).body
eq('list() 抛错时报可用（live 兜底顶上）', listFailing.sessionProbe?.available, true)
eq('list() 抛错时改用 live 会话服务', listFailing.sessionProbe?.source, 'sessions')
check('list() 抛错时带出错误文案', String(listFailing.sessionProbe?.error).includes('session store is not ready'), String(listFailing.sessionProbe?.error))
check('list() 抛错时仍然列出兜底会话', (listFailing.workspaces.find((ws) => ws.title === 'alpha')?.sessions ?? []).some((s) => s.sessionId === 'live-1'),
  JSON.stringify(listFailing.sessionProbe))

sessionControllerRef = { list: 'not-a-function' }
const noList = (await callRoute('/state', 'GET')).body
eq('list 不是函数时控制器标记为不可用', noList.sessionControllerAvailable, false)
eq('list 不是函数时仍靠兜底列会话', noList.sessionProbe?.source, 'sessions')
eq('list 不是函数时界面仍可配会话级', noList.sessionListAvailable, true)
check('list 不是函数时带出提示', String(noList.sessionProbe?.error).includes('not a function'), String(noList.sessionProbe?.error))

sessionControllerRef = undefined
const noService = (await callRoute('/state', 'GET')).body
eq('没有会话服务时也走兜底', noService.sessionProbe?.source, 'sessions')
eq('没有会话服务时兜底行数为 1', noService.sessionProbe?.count, 1)
eq('没有会话服务时控制器标记为不可用', noService.sessionControllerAvailable, false)
check('没有会话服务时 /state 仍然正常返回工作区', (noService.workspaces?.filter((ws) => ws.kind === 'workspace')?.length ?? 0) === 4, String(noService.workspaces?.length))
sessionControllerRef = sessionController

console.log('\n[27] sessionController 给不出会话 → 用宿主 live 会话服务兜底')
sessionsServiceRef = {
  list: () => liveSessions,
  get: (id) => liveSessions.find((session) => session.id === id),
}
sessionControllerRef = { async list() { return { items: [] } } }
const fallback = (await callRoute('/state', 'GET')).body
eq('空信封 → 来源标成 sessions', fallback.sessionProbe?.source, 'sessions')
eq('兜底行数（子代理会话被跳过）', fallback.sessionProbe?.count, 1)
check('兜底会话进了对应工作区', (fallback.workspaces.find((ws) => ws.title === 'alpha')?.sessions ?? []).some((s) => s.sessionId === 'live-1'),
  JSON.stringify(fallback.workspaces.find((ws) => ws.title === 'alpha')?.sessions?.map((s) => s.sessionId)))
const liveRow = fallback.workspaces.find((ws) => ws.title === 'alpha')?.sessions?.find((s) => s.sessionId === 'live-1')
eq('兜底行带出 live 会话的模型选择', `${liveRow?.provider}/${liveRow?.model}`, 'deepseek-official/deepseek-flash')

const liveCheck = (await callRoute('/check?sessionId=live-1', 'GET')).body
eq('check 从 live 会话补 cwd', liveCheck.cwd, WS_A)
eq('check 从 live 会话补 provider', liveCheck.provider, 'deepseek-official')

sessionControllerRef = undefined
const onlyLive = (await callRoute('/check?sessionId=live-1', 'GET')).body
eq('会话服务缺失时 /check 仍能识别会话路径', onlyLive.cwd, WS_A)
const unknownWithPath = (await callRoute(`/check?sessionId=unknown-session&path=${encodeURIComponent(WS_B)}`, 'GET')).body
eq('列表里没有的会话也能靠界面传来的 path 定位', unknownWithPath.cwd, WS_B)
eq('列表里没有的会话 → 回落到工作区级', unknownWithPath.level, 'workspace')

sessionsServiceRef = undefined
const noFallback = (await callRoute('/state', 'GET')).body
eq('连 live 服务都没有时 rows 为 0', noFallback.sessionProbe?.count, 0)
eq('连 live 服务都没有时不可用', noFallback.sessionProbe?.available, false)
sessionControllerRef = sessionController
sessionsServiceRef = {
  list: () => liveSessions,
  get: (id) => liveSessions.find((session) => session.id === id),
}

console.log('\n[28] 子代理会话不进面板（一个工作区里 13 个会话、12 个是子代理）')
const subagentRows = [
  ...SESSION_ROWS,
  { sessionId: 'sub-1', cwd: WS_A, origin: 'subagent', parentSessionId: 'session-1', updatedAt: 30, projections: { values: { title: '子代理：fact-checking' } } },
  { sessionId: 'sub-2', cwd: WS_A, parentSessionId: 'session-1', updatedAt: 29, projections: { values: { title: '子代理：no origin 字段' } } },
]
sessionControllerRef = { async list() { return subagentRows } }
const filtered = (await callRoute('/state', 'GET')).body
eq('子代理会话被单独计数', filtered.sessionProbe?.subagents, 2)
eq('计数不含子代理会话', filtered.sessionProbe?.count, SESSION_ROWS.length)
const alphaAfterFilter = filtered.workspaces.find((ws) => ws.title === 'alpha')?.sessions ?? []
check('alpha 里没有子代理会话',
  !alphaAfterFilter.some((s) => String(s.sessionId).startsWith('sub-')),
  JSON.stringify(alphaAfterFilter.map((s) => s.sessionId)))
check('父会话还在', alphaAfterFilter.some((s) => s.sessionId === 'session-1'), JSON.stringify(alphaAfterFilter.map((s) => s.sessionId)))
check('过滤后的会话标题里没有子代理字样',
  !JSON.stringify(filtered.workspaces).includes('子代理'), JSON.stringify(filtered.workspaces).slice(0, 300))
sessionControllerRef = sessionController

console.log('\n[29] 新版 Web 搜索 API：同步开关、会话优先、以及「配了却没用上」的提醒')
webCalls.length = 0
currentCwd = WS_A
currentSession = 'session-2'

// 基线：旧 Messages 通道 —— 搜索与聊天一样按层级取 key
await web.search({ query: 'legacy-baseline' })
eq('旧通道：搜索沿用聊天层级的 key', webCalls[0]?.key, 'sk-alpha-1234567890')

// 打开新版 Search/Fetch API（官方开关 = 改 provider 选择）
webSettings.searchProvider = 'deepseek-search-api'
webSettings.fetchProvider = 'deepseek-fetch-api'
// 真实的配置改动会触发 settings/document-updated；测试里直接改对象，就用一次 /state 刷新缓存。
await callRoute('/state', 'GET')
webCalls.length = 0
await web.search({ query: 'api-unsynced' })
eq('新版通道 + 没勾同步 → 用搜索插件自己的 key', webCalls[0]?.key, 'sk-search-default')

const notSyncedYet = (await callRoute('/state', 'GET')).body
eq('state 报出搜索走新版 API', notSyncedYet.search?.apiChannel, true)
eq('state 报出搜索 key 引用', notSyncedYet.search?.keyRef, 'DEEPSEEK_SEARCH_KEY')
eq('没勾同步时已同步数为 0', notSyncedYet.search?.syncCount, 0)

// 勾上「同步搜索 API」：该目录下的搜索改用聊天用的那把 key
const syncOn = await callRoute('/search-sync', 'POST', { path: WS_A, enabled: true })
eq('同步开关写入成功', syncOn.body.ok, true)
webCalls.length = 0
await web.search({ query: 'api-synced' })
eq('勾了同步 → 搜索改用工作区 key', webCalls[0]?.key, 'sk-alpha-1234567890')
eq('同步不改聊天通道的解析', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-alpha-1234567890')

const syncedSnap = (await callRoute('/state', 'GET')).body
eq('已同步数量为 1', syncedSnap.search?.syncCount, 1)
const syncedAlpha = syncedSnap.workspaces.find((ws) => ws.title === 'alpha')
eq('工作区行带同步标记', syncedAlpha?.searchSync, true)
const syncedBeta = syncedSnap.workspaces.find((ws) => ws.title === 'beta')
eq('没勾的工作区不带同步标记', syncedBeta?.searchSync, false)

// 会话单独设置的 key 永远优先 —— 即使在官方搜索插件里配了别的 key
await callRoute('/set', 'POST', { scope: 'session', sessionId: 'session-2', key: 'sk-session-search' })
webCalls.length = 0
await web.search({ query: 'session-first' })
eq('会话单独设置的 key 优先于搜索插件的 key', webCalls[0]?.key, 'sk-session-search')

const sessionCheck = (await callRoute('/check?sessionId=session-2', 'GET')).body
eq('check 报出搜索走新版 API', sessionCheck.search?.apiChannel, true)
eq('check 报出该会话用的是自己的 key', sessionCheck.search?.sessionOwnKey, true)
check('check 报出搜索生效引用（会话级 ref）',
  /^DEEPSEEK_API_KEY_SS_[0-9A-F]{16}$/.test(String(sessionCheck.search?.ref)),
  String(sessionCheck.search?.ref))

// 「配了搜索 key 却没打开新版开关」→ 必须提醒（否则用户以为它在生效）
creds.set('DEEPSEEK_SEARCH_KEY', 'sk-search-default')
webSettings.searchProvider = 'deepseek-official'
webSettings.fetchProvider = 'http'
const idleSnap = (await callRoute('/state', 'GET')).body
check('配了搜索 key 但没开新版 → 提醒',
  (idleSnap.search?.warnings ?? []).some((w) => w.code === 'search-key-idle'),
  JSON.stringify(idleSnap.search?.warnings))
check('提醒里说明那把 key 不会被使用',
  String((idleSnap.search?.warnings ?? []).find((w) => w.code === 'search-key-idle')?.detail).includes('不会被使用'),
  JSON.stringify(idleSnap.search?.warnings))

// 「开了新版但还没配搜索默认 key，聊天 key 还在」→ 提醒计费没分开（搜索仍可用）
creds.delete('DEEPSEEK_SEARCH_KEY')
webSettings.searchProvider = 'deepseek-search-api'
webSettings.fetchProvider = 'deepseek-fetch-api'
await callRoute('/search-sync', 'POST', { path: WS_A, enabled: false })
const missingSnap = (await callRoute('/state', 'GET')).body
check('开了新版但没配搜索默认 key → 提醒',
  (missingSnap.search?.warnings ?? []).some((w) => w.code === 'search-default-missing'),
  JSON.stringify(missingSnap.search?.warnings))
check('提醒里说明搜索暂时沿用聊天那把 key',
  String((missingSnap.search?.warnings ?? []).find((w) => w.code === 'search-default-missing')?.detail).includes('和聊天共用一把'),
  JSON.stringify(missingSnap.search?.warnings))
eq('取消同步后已同步数为 0', missingSnap.search?.syncCount, 0)

// 聊天 key 也没了 → 升级成「搜索会直接失败」的严重提醒
const chatKeyBackup = creds.get('DEEPSEEK_API_KEY')
creds.delete('DEEPSEEK_API_KEY')
const noKeySnap = (await callRoute('/state', 'GET')).body
check('开了新版且一把 key 都没有 → 严重提醒',
  (noKeySnap.search?.warnings ?? []).some((w) => w.code === 'search-key-missing'),
  JSON.stringify(noKeySnap.search?.warnings))
creds.set('DEEPSEEK_API_KEY', chatKeyBackup)

// 搜索连接测试打的是搜索端点，不是 Messages 端点
stubFetch(() => fakeRes(200, JSON.stringify({ results: [] })))
const searchTest = await callRoute('/test', 'POST', { scope: 'session', sessionId: 'session-2', channel: 'search' })
eq('搜索测试 → ok', searchTest.body.test?.verdict, 'ok')
check('搜索测试打的是 /search 端点', String(lastCall()?.url).endsWith('/search'), String(lastCall()?.url))
globalThis.fetch = realFetch

// 面板自己持有的「搜索默认 key」：优先级在会话 key 之下、官方搜索页那把之上
webSettings.searchProvider = 'deepseek-search-api'
webSettings.fetchProvider = 'deepseek-fetch-api'
currentCwd = WS_B
currentSession = undefined
const saveSearchDefault = await callRoute('/set', 'POST', { scope: 'search-default', key: 'sk-search-own' })
eq('搜索默认 key 写入成功', saveSearchDefault.body.ok, true)
eq('state 报出搜索默认 key 已配置', saveSearchDefault.body.search?.defaultConfigured, true)
check('搜索默认 key 有掩码', typeof saveSearchDefault.body.search?.defaultKeyMasked === 'string',
  String(saveSearchDefault.body.search?.defaultKeyMasked))

webCalls.length = 0
await web.search({ query: 'own-default' })
eq('没同步时搜索优先用面板里的搜索默认 key', webCalls[0]?.key, 'sk-search-own')
eq('搜索默认 key 不影响聊天通道（仍是工作区 key）', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-beta-workspace-1')

// 「同步到官方插件」：官方页还指向聊天那把时，保存会把官方 apiKeyEnv 改到插件自有 ref，
// 于是官方「网页搜索」页那个 API Key 输入框与面板改的是同一把 key。
const chatKeyBeforeBind = (await credentials.resolve('DEEPSEEK_API_KEY'))?.value
webSettings.apiKeyEnv = 'DEEPSEEK_API_KEY'
creds.set('DEEPSEEK_API_KEY_SEARCH', 'sk-search-bound')
webCalls.length = 0
const beforeBindState = await callRoute('/state', 'GET')
check(
  '官方还指着聊天那把时提醒「同步到官方设置」',
  (beforeBindState.body.search?.warnings ?? []).some((item) => item.code === 'search-official-shared'),
  JSON.stringify((beforeBindState.body.search?.warnings ?? []).map((item) => item.code)),
)
const boundSave = await callRoute('/set', 'POST', { scope: 'search-default', key: 'sk-search-bound' })
check('保存时改写了官方设置', settingsUpdates.length > 0, String(settingsUpdates.length))
eq('官方 apiKeyEnv 指向插件自有 ref', webSettings.apiKeyEnv, 'DEEPSEEK_API_KEY_SEARCH')
eq('面板报出官方 ref 已对齐', boundSave.body.search?.officialRef, 'DEEPSEEK_API_KEY_SEARCH')
eq('面板不再认为官方与聊天共用', boundSave.body.search?.officialShared, false)
check(
  '接管之后不再误报「官方页还指着聊天那把」',
  !(boundSave.body.search?.warnings ?? []).some((item) => item.code === 'search-official-shared'),
  JSON.stringify((boundSave.body.search?.warnings ?? []).map((item) => item.code)),
)
await web.search({ query: 'bound-search' })
eq('绑定后搜索用搜索默认 key', webCalls[0]?.key, 'sk-search-bound')
eq('绑定没有动聊天 key', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, chatKeyBeforeBind)

// 只对齐、不改 key：key 已在自有 ref 里，但官方页又被改回聊天那把。
webSettings.apiKeyEnv = 'DEEPSEEK_API_KEY'
const adopted = await callRoute('/set', 'POST', { scope: 'search-default', adopt: true })
eq('adopt 把官方 ref 改回插件自有 ref', adopted.body.search?.officialRef, 'DEEPSEEK_API_KEY_SEARCH')
eq('adopt 保留已保存的 key', adopted.body.search?.defaultConfigured, true)

// 还原官方 ref，后续用例继续按「官方指向别的 ref」走
webSettings.apiKeyEnv = 'DEEPSEEK_SEARCH_KEY'
creds.set('DEEPSEEK_SEARCH_KEY', 'sk-search-default')

// 工作区勾同步时，层级 key 压过搜索默认 key
await callRoute('/search-sync', 'POST', { path: WS_B, enabled: true })
webCalls.length = 0
await web.search({ query: 'synced-over-own' })
eq('勾了同步 → 搜索默认 key 让位给工作区层级', webCalls[0]?.key, (await credentials.resolve('DEEPSEEK_API_KEY'))?.value)
await callRoute('/search-sync', 'POST', { path: WS_B, enabled: false })

// 清掉搜索默认 key → 回落到官方搜索页配的那把
await callRoute('/set', 'POST', { scope: 'search-default', useDefault: true })
creds.set('DEEPSEEK_SEARCH_KEY', 'sk-search-default')
webCalls.length = 0
await web.search({ query: 'own-cleared' })
eq('清掉搜索默认 key → 回落官方搜索页的 key', webCalls[0]?.key, 'sk-search-default')

// 配了搜索默认 key 却把新版开关关了 → 提醒它不会生效
await callRoute('/set', 'POST', { scope: 'search-default', key: 'sk-search-own' })
webSettings.searchProvider = 'deepseek-official'
webSettings.fetchProvider = 'http'
const ownIdle = (await callRoute('/state', 'GET')).body
check('搜索默认 key 配了但新版没开 → 提醒',
  (ownIdle.search?.warnings ?? []).some((w) => w.code === 'search-default-idle'),
  JSON.stringify(ownIdle.search?.warnings))
await callRoute('/set', 'POST', { scope: 'search-default', useDefault: true })
webSettings.searchProvider = 'deepseek-official'
webSettings.fetchProvider = 'http'
currentCwd = undefined

// 复位，避免影响后续用例
creds.set('DEEPSEEK_SEARCH_KEY', 'sk-search-default')
webSettings.searchProvider = 'deepseek-official'
webSettings.fetchProvider = 'http'
await callRoute('/set', 'POST', { scope: 'session', sessionId: 'session-2', useDefault: true })
currentCwd = undefined
currentSession = undefined

// ───────────────────────────── 新版计费模型 ─────────────────────────────

console.log('\n[40] 新版计费模型：特性检测 + 不再接管旧搜索字段')
webSettings.searchBilling = 'auto'
webSettings.fetchBilling = 'auto'
webSettings.searchProvider = 'deepseek-search-api'
webSettings.fetchProvider = 'deepseek-fetch-api'
webSettings.apiKeyEnv = 'DEEPSEEK_API_KEY'
const updatesBeforeState = settingsUpdates.length
const billingSnap = (await callRoute('/state', 'GET')).body
eq('snapshot 报 billing 模式', billingSnap.search?.mode, 'billing')
eq('计费方式透出 search', billingSnap.search?.billing?.search, 'auto')
eq('计费方式透出 fetch', billingSnap.search?.billing?.fetch, 'auto')
check('计费模式下不再产生旧版搜索警告',
  !(billingSnap.search?.warnings ?? []).some((w) => ['search-key-idle', 'search-default-missing', 'search-default-idle', 'search-official-shared'].includes(w.code)),
  JSON.stringify(billingSnap.search?.warnings))
eq('计费模式下 /state 没有改写官方设置', settingsUpdates.length, updatesBeforeState)

currentCwd = WS_B
currentSession = undefined
webCalls.length = 0
await web.search({ query: 'billing-api-key' })
eq('api-key 计费下搜索跟随工作区聊天 key', webCalls[0]?.key, 'sk-beta-workspace-1')

// account 计费：插件无法覆盖账号令牌，只给提示
webSettings.searchBilling = 'account'
const accountSnap = (await callRoute('/state', 'GET')).body
check('account 计费提示无法覆盖',
  (accountSnap.search?.warnings ?? []).some((w) => w.code === 'search-billing-account'),
  JSON.stringify(accountSnap.search?.warnings))

// 旧模型（没有 billing 字段）调用统一搜索接口 → 400
webSettings.searchBilling = undefined
webSettings.fetchBilling = undefined
await callRoute('/state', 'GET')
const unifiedOld = await callRoute('/search-unified', 'POST', { enabled: true, key: 'sk-unified' })
eq('旧模型下统一搜索接口返回 400', unifiedOld.status, 400)
eq('旧模型下没有写入 searchApiKeyEnv', webSettings.searchApiKeyEnv, undefined)

// 新模型下开启统一搜索 key
webSettings.searchBilling = 'api-key'
webSettings.fetchBilling = 'api-key'
await callRoute('/state', 'GET')
const enableUnified = await callRoute('/search-unified', 'POST', { enabled: true, key: 'sk-unified-key' })
eq('开启统一搜索 key', enableUnified.body.ok, true)
eq('官方 searchApiKeyEnv 指向插件自有 ref', webSettings.searchApiKeyEnv, 'DEEPSEEK_API_KEY_SEARCH')
eq('官方 fetchApiKeyEnv 指向插件自有 ref', webSettings.fetchApiKeyEnv, 'DEEPSEEK_API_KEY_SEARCH')
eq('snapshot 报 unified', enableUnified.body.search?.unified, true)
webCalls.length = 0
await web.search({ query: 'unified-search' })
eq('统一 key 压过工作区聊天 key', webCalls[0]?.key, 'sk-unified-key')
webCalls.length = 0
await web.fetch({ url: 'https://example.com' })
eq('统一 key 也用于 fetch', webCalls[0]?.key, 'sk-unified-key')
eq('统一搜索不影响聊天通道', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-beta-workspace-1')

const disableUnified = await callRoute('/search-unified', 'POST', { enabled: false })
eq('关闭统一搜索 key', disableUnified.body.ok, true)
eq('关闭后清空官方 searchApiKeyEnv', webSettings.searchApiKeyEnv, '')
eq('关闭后 snapshot unified=false', disableUnified.body.search?.unified, false)

// 复位
webSettings.searchBilling = undefined
webSettings.fetchBilling = undefined
webSettings.searchApiKeyEnv = undefined
webSettings.fetchApiKeyEnv = undefined
webSettings.searchProvider = 'deepseek-official'
webSettings.fetchProvider = 'http'
webSettings.apiKeyEnv = 'DEEPSEEK_API_KEY'
currentCwd = undefined

console.log('\n[41] 0.4.0 会话上下文桥接：llm/stream 的真实异步消费')
// 会话级 key 重新配一把，用于验证「没有 Agent ALS 时，仅凭 options.sessionId 也能取对 key」。
await callRoute('/set', 'POST', {
  scope: 'session', sessionId: 'session-1', path: WS_A,
  key: 'sk-bridge-session', provider: 'deepseek-official',
})
currentCwd = undefined
currentSession = undefined
const bridgeListener = streamListeners[streamListeners.length - 1]
check('注册了 llm/stream 会话桥接监听', bridgeListener !== undefined && typeof bridgeListener.handler === 'function')
eq('llm/stream 监听是全局的', bridgeListener?.options?.global, true)
eq('llm/stream 监听排在最前', bridgeListener?.options?.prepend, true)

function keyStream() {
  return (async function* () {
    // 真正取 key 发生在第一次 next() 之后，而且中间有 await：只包 next() 的返回值不够。
    await Promise.resolve()
    const hit = await credentials.resolve('DEEPSEEK_API_KEY')
    yield hit?.value
  })()
}
const bridgedOne = bridgeListener.handler({ sessionId: 'session-1' }, keyStream)
const bridgedOneValues = []
for await (const value of bridgedOne) bridgedOneValues.push(value)
eq('流里异步取到会话级 key', bridgedOneValues[0], 'sk-bridge-session')
const bridgedTwo = bridgeListener.handler({ sessionId: 'session-2', model: 'deepseek-flash' }, keyStream)
const bridgedTwoValues = []
for await (const value of bridgedTwo) bridgedTwoValues.push(value)
eq('另一个会话不串 key（落到 alpha 工作区 key）', bridgedTwoValues[0], 'sk-alpha-1234567890')

// 并发交错消费：两个会话的流同时 next()，ALS 不能互相覆盖。
const concurrentOne = bridgeListener.handler({ sessionId: 'session-1' }, keyStream)
const concurrentTwo = bridgeListener.handler({ sessionId: 'session-2' }, keyStream)
const [firstChunk, secondChunk] = await Promise.all([concurrentOne.next(), concurrentTwo.next()])
eq('并发流 A 取到会话级 key', firstChunk.value, 'sk-bridge-session')
eq('并发流 B 取到工作区 key', secondChunk.value, 'sk-alpha-1234567890')
await Promise.all([concurrentOne.return?.(), concurrentTwo.return?.()])

// 无会话 id 的流不注入上下文，保持旧行为。
const noSession = bridgeListener.handler({}, keyStream)
const noSessionValues = []
for await (const value of noSession) noSessionValues.push(value)
eq('没有 sessionId 时沿用 Agent/默认行为', noSessionValues[0], 'sk-default')

console.log('\n[42] 0.4.0 翻译桥接：withInitiator + 冷会话 ALS 兜底')
await callRoute('/set', 'POST', {
  scope: 'session', sessionId: 'session-1', path: WS_A,
  key: 'sk-bridge-session', provider: 'deepseek-official',
})
const translatedHot = await translator.translate({ sessionId: 'session-1', provider: 'llm' })
eq('翻译（live Agent）取到会话级 key', translatedHot.text, 'sk-bridge-session')
await callRoute('/set', 'POST', {
  scope: 'session', sessionId: 'session-ghost', path: WS_A,
  key: 'sk-ghost-session', provider: 'deepseek-official',
})
const translatedCold = await translator.translate({ sessionId: 'session-ghost', provider: 'llm' })
eq('翻译（没有 live Agent 的会话）也能取到会话级 key', translatedCold.text, 'sk-ghost-session')
const translatedColdWorkspace = await translator.translate({ sessionId: 'session-cold-beta', provider: 'llm' })
eq('冷会话按持久化 header 找到工作区，取到工作区 key', translatedColdWorkspace.text, 'sk-beta-workspace-1')
await callRoute('/set', 'POST', { scope: 'session', sessionId: 'session-ghost', useDefault: true })
eq('翻译桥接保留了 this/返回值', translatedHot.sessionId, 'session-1')
eq('翻译桥接保留了 provider 参数', translatedHot.provider, 'llm')

console.log('\n[43] 0.4.0 辅助模型路由提示')
let auxSnapshot = (await callRoute('/state', 'GET')).body.auxiliary
check('状态里带 auxiliary 摘要', auxSnapshot !== undefined && auxSnapshot.available === true)
check('自动候选首选账号令牌时给出提示',
  (auxSnapshot?.warnings ?? []).some((warning) => warning.code === 'auxiliary-account-token'),
  JSON.stringify(auxSnapshot?.warnings))
const auxTitle = auxSnapshot.tasks.find((task) => task.id === 'session-title')
eq('会话标题首选自动候选人', auxTitle?.source, 'automatic')
eq('会话标题首选账号路由', auxTitle?.provider, 'deepseek-account')
eq('会话标题提示使用账号令牌', auxTitle?.usesAccountToken, true)
eq('账号路由不受本插件管理', auxTitle?.managedByPlugin, false)
const auxReview = auxSnapshot.tasks.find((task) => task.id === 'auto-review')
eq('自动审查默认跟随主模型', auxReview?.kind, 'primary')
check('状态里不包含任何明文 key', JSON.stringify(auxSnapshot).includes('sk-bridge-session') === false)

// 把共用辅助模型固定到 DeepSeek API、翻译跟随主模型 → 不再提示账号令牌。
auxSettings = {
  shared: { model: { provider: 'deepseek-official', model: 'deepseek-flash' }, candidates: [] },
  tasks: {
    'session-title': {},
    translation: { model: 'primary' },
    'timeline-report': {},
    'auto-review': {},
  },
}
auxSnapshot = (await callRoute('/state', 'GET')).body.auxiliary
eq('固定 DeepSeek API 后不再提示账号令牌', auxSnapshot.warnings.length, 0)
const fixedAux = auxSnapshot.tasks.find((task) => task.id === 'session-title')
eq('固定路由来源标记为 fixed', fixedAux?.source, 'fixed')
eq('固定路由是 DeepSeek API', fixedAux?.provider, 'deepseek-official')
eq('DeepSeek API 路由由插件管理', fixedAux?.managedByPlugin, true)
eq('翻译任务可单独跟随主模型', auxSnapshot.tasks.find((task) => task.id === 'translation')?.kind, 'primary')

// 单个任务显式固定到账号：这是明确选择，提示升级为 warn。
auxSettings.tasks['timeline-report'] = { model: { provider: 'deepseek-account', model: 'deepseek-flash' } }
auxSnapshot = (await callRoute('/state', 'GET')).body.auxiliary
const explicitWarning = auxSnapshot.warnings.find((warning) => warning.code === 'auxiliary-account-token')
check('单个任务显式固定账号也会提示', explicitWarning !== undefined)
eq('显式固定账号的提示级别为 warn', explicitWarning?.level, 'warn')
eq('显式固定账号标记 fixed', explicitWarning?.fixed, true)
eq('只有时间线报告受此提示影响', JSON.stringify(explicitWarning?.taskIds), JSON.stringify(['timeline-report']))

// 空候选数组是显式配置：宿主会自动回退主模型，不能误报成默认的账号候选。
auxSettings = {
  shared: { model: 'automatic', candidates: [] },
  tasks: { 'session-title': {}, translation: {}, 'timeline-report': {}, 'auto-review': {} },
}
auxSnapshot = (await callRoute('/state', 'GET')).body.auxiliary
eq('空候选数组不再给出账号提示', auxSnapshot.warnings.length, 0)
eq('空候选数组按回退主模型显示', auxSnapshot.tasks.find((task) => task.id === 'session-title')?.source, 'primary-fallback')
auxSettings = {
  shared: {
    model: 'automatic',
    candidates: [
      { provider: 'deepseek-account', model: 'deepseek-flash' },
      { provider: 'deepseek-official', model: 'deepseek-flash' },
    ],
  },
  tasks: { 'session-title': {}, translation: {}, 'timeline-report': {}, 'auto-review': {} },
}

console.log('\n[44] 0.4.0 用量与计费统计：token 聚合、分组、定价与校验')
const statsBefore = await callRoute('/stats', 'GET')
eq('/stats 返回 200', statsBefore.status, 200)
eq('未定价时费用为 null（不伪造 0）', statsBefore.body.totals?.cost, null)
eq('未定价时统计为未定价会话数', statsBefore.body.totals?.unpricedSessions, 4)
eq('统计到 4 个有 token 用量的会话', statsBefore.body.totals?.sessionCount, 4)
eq('统计到 3 个目录组', statsBefore.body.totals?.groupCount, 3)
eq('未缓存输入汇总', statsBefore.body.totals?.usage?.uncachedInputTokens, 3800)
eq('输出 token 汇总', statsBefore.body.totals?.usage?.outputTokens, 380)
eq('缓存读 token 汇总', statsBefore.body.totals?.usage?.cacheReadTokens, 70)
eq('缓存写 token 汇总', statsBefore.body.totals?.usage?.cacheWriteTokens, 10)
eq('token 总量不重复计缓存', statsBefore.body.totals?.totalTokens, 4260)
const statsAlpha = statsBefore.body.groups?.find((group) => group.title === 'alpha')
eq('alpha 组有 2 个会话', statsAlpha?.sessionCount, 2)
check('alpha 组带当前生效 key 掩码', typeof statsAlpha?.keyMasked === 'string' && statsAlpha.keyMasked.includes('…'), statsAlpha?.keyMasked)
const statsS1 = statsAlpha?.sessions?.find((session) => session.sessionId === 'session-1')
eq('会话级覆盖在统计里标为 session', statsS1?.level, 'session')
eq('统计里的会话 key 掩码不泄漏明文', statsS1?.keyMasked, 'sk-bri…sion')
const statsS2 = statsAlpha?.sessions?.find((session) => session.sessionId === 'session-2')
eq('同组会话没有覆盖时落到工作区', statsS2?.level, 'workspace')
check('/stats 不含明文 key', !JSON.stringify(statsBefore.body).includes('sk-bridge-session')
  && !JSON.stringify(statsBefore.body).includes('sk-alpha-1234567890'))
check('统计模型列表包含出现过的模型',
  (statsBefore.body.models ?? []).some((model) => model.key === 'deepseek-official/deepseek-flash'))

const partialPricing = await callRoute('/pricing', 'POST', {
  currency: '¥',
  default: { input: '2' },
  models: {},
})
eq('只填一项单价 → 400', partialPricing.status, 400)
check('400 提示要求填全四项', String(partialPricing.body.error).includes('四项'), partialPricing.body.error)
const negativePricing = await callRoute('/pricing', 'POST', {
  currency: '¥',
  default: { input: '-1', cacheRead: '0', cacheWrite: '0', output: '0' },
  models: {},
})
eq('负单价 → 400', negativePricing.status, 400)

const savedPricing = await callRoute('/pricing', 'POST', {
  currency: '¥',
  default: { input: '2', cacheRead: '0.5', cacheWrite: '3', output: '8' },
  models: {},
})
eq('保存默认单价成功', savedPricing.body.ok, true)
eq('currency 回显', savedPricing.body.currency, '¥')
eq('单价按数字保存', savedPricing.body.pricing?.default?.input, 2)
const approx = (actual, expected, eps = 1e-9) => typeof actual === 'number' && Math.abs(actual - expected) <= eps
check('默认单价下总费用≈0.010705', approx(savedPricing.body.totals?.cost, 0.010705, 1e-9),
  String(savedPricing.body.totals?.cost))
check('默认单价下 alpha 组费用≈0.008455', approx(statsAlpha && savedPricing.body.groups.find((g) => g.title === 'alpha')?.cost, 0.008455, 1e-9),
  String(savedPricing.body.groups.find((g) => g.title === 'alpha')?.cost))
eq('所有会话都能被定价', savedPricing.body.totals?.unpricedSessions, 0)
check('费用估算标记为 default 单价',
  savedPricing.body.groups.flatMap((group) => group.sessions).every((session) => session.priceSource === 'default'))

const modelPricing = await callRoute('/pricing', 'POST', {
  models: { 'deepseek-official/deepseek-flash': { input: '1', cacheRead: '0', cacheWrite: '0', output: '1' } },
})
eq('保存模型专属单价成功', modelPricing.body.ok, true)
const modelS1 = modelPricing.body.groups.find((group) => group.title === 'alpha')
  ?.sessions.find((session) => session.sessionId === 'session-1')
check('会话 1 使用模型专属单价（0.0011）', approx(modelS1?.cost, 0.0011, 1e-12), String(modelS1?.cost))
eq('会话 1 标记使用 model 单价', modelS1?.priceSource, 'model')
eq('模型专属单价键', modelS1?.priceKey, 'deepseek-official/deepseek-flash')
check('模型专属单价覆盖后总费用≈0.00898', approx(modelPricing.body.totals?.cost, 0.00898, 1e-9),
  String(modelPricing.body.totals?.cost))
const defaultStill = modelPricing.body.groups.find((group) => group.title === 'beta')?.sessions?.[0]
eq('没有专属单价的模型继续用默认单价', defaultStill?.priceSource, 'default')
check('模型专属单价只影响匹配的模型', modelPricing.body.models.find((m) => m.key === 'deepseek-official/deepseek-flash')?.pricedSessions === 1)

// 没有 tokenUsage 投影的会话：不参与费用汇总，但覆盖率里如实报告。
SESSION_ROWS.push({ sessionId: 'session-no-usage', cwd: WS_A, updatedAt: 1, projections: { values: { title: '没有用量投影' } } })
const coverageStats = await callRoute('/stats', 'GET')
eq('没有用量投影的会话不进入统计', coverageStats.body.totals?.sessionCount, 4)
eq('覆盖率报告缺少用量投影的行数', coverageStats.body.coverage?.withoutUsage, 1)
SESSION_ROWS.pop()

// 子代理会话的用量归到父会话，同时不增加可见会话数。
SESSION_ROWS.push({
  sessionId: 'session-sub-1',
  parentSessionId: 'session-1',
  origin: 'subagent',
  cwd: WS_A,
  updatedAt: 2,
  projections: {
    values: {
      title: '子代理',
      tokenUsage: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  },
})
const subStats = await callRoute('/stats', 'GET')
eq('子代理用量不新增会话行', subStats.body.totals?.sessionCount, 4)
const subS1 = subStats.body.groups.find((group) => group.title === 'alpha')
  ?.sessions.find((session) => session.sessionId === 'session-1')
eq('子代理用量并入父会话的未缓存输入', subS1?.usage?.uncachedInputTokens, 1100)
eq('子代理用量并入父会话的输出', subS1?.usage?.outputTokens, 110)
eq('子代理行数在覆盖率中可见', subStats.body.coverage?.subagents, 1)
SESSION_ROWS.pop()

// 状态文件里能读到定价；再次 GET /state 不应把定价塞进失败路径。
const persisted = JSON.parse((await import('node:fs')).readFileSync(statePath, 'utf8'))
eq('定价已落盘到 state', persisted.pricing?.currency, '¥')
eq('落盘状态版本为 4', persisted.version, 4)

console.log('\n[45] 0.4.0 工作区实体适配：defaultEnvironmentId → 环境主目录')
const wsShapeSnap = (await callRoute('/state', 'GET')).body
const delta = (wsShapeSnap.workspaces ?? []).find((ws) => ws.path === WS_D)
eq('0.4 形状的工作区被识别为 workspace', delta?.kind, 'workspace')
eq('0.4 工作区保留宿主标题', delta?.title, 'delta')
check('0.4 工作区不再落进未分组目录', !(wsShapeSnap.ungrouped ?? []).some((ws) => ws.path === WS_D),
  JSON.stringify((wsShapeSnap.ungrouped ?? []).map((ws) => ws.path)))
eq('工作区索引数量包含 0.4 形状实体', wsShapeSnap.workspaceCount, 4)
currentCwd = WS_D
currentSession = undefined
const deltaResolve = await callRoute('/resolve', 'GET')
eq('/resolve 把 0.4 工作区认成已注册工作区', deltaResolve.body.workspace?.title, 'delta')
const deltaSet = await callRoute('/set', 'POST', { path: WS_D, title: 'delta', key: 'sk-delta-key' })
eq('0.4 工作区可以保存专属 key', deltaSet.body.workspaces?.find((ws) => ws.path === WS_D)?.configured, true)
eq('0.4 工作区专属 key 能解析', (await credentials.resolve('DEEPSEEK_API_KEY'))?.value, 'sk-delta-key')
check('0.4 工作区覆盖不再被当作失效配置',
  !(deltaSet.body.workspaces ?? []).some((ws) => ws.kind === 'orphan' && ws.path === WS_D))
currentCwd = undefined

// ───────────────────────────── 收尾 ─────────────────────────────

rmSync(TMP, { recursive: true, force: true })

console.log(`\n${checks - failures}/${checks} 通过`)
if (failures > 0) {
  console.log(`${failures} 个断言失败`)
  process.exit(1)
}
console.log('全部通过')
