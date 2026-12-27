/**
 * dsh-workspace-api-key — host half.
 *
 * 目标：让「某个工作区只用某一把 API key」成为可能，从而让计费可按工作区隔离。
 *
 * 机制（方案 1：包装 `credentials.resolve`）：
 *   1. 内置的 `@deepseek-ai/dsh-llm-deepseek-api-key` 每次请求都会拿 provider
 *      profile 里的 `apiKeyEnv`（默认 "DEEPSEEK_API_KEY"）去调
 *      `credentials.resolve(ref)` 取 key；`connection` 里没有任何 per-session
 *      维度（见 dsh-llm-deepseek/lib/index.js:2100-2106、dsh-llm/lib/typert.host.js:1861）。
 *   2. 所以在 `resolve()` 这一层做映射：取「当前正在跑的那个 agent」的
 *      `session.header.cwd`，反查工作区，若该工作区配了专属 key，就用专属 ref
 *      去解析；否则原样回退 → 「没特殊设置就用系统默认」。
 *   3. `currentInitiator()` 是官方自己的做法（先例：
 *      dsh-web-search-deepseek/lib/index.js:302-325 在请求期用
 *      `ctx.get("agents").currentInitiator().session.requestContext()`）。
 *
 * 为什么是 monkey-patch 而不是替换服务：cordis 不允许第二个插件 provide 同名
 * 服务（`service "credentials" has been registered at <...>`，
 * cordis/lib/index.js:813），也不允许跨 fiber `ctx.set`（:786）。而
 * `ctx.get()` 返回的是 traceable proxy，其 `set` trap 是
 * `Reflect.set(target, prop, value, shadow)`、`get` trap 先读 own property
 * （cordis/lib/index.js:123-158），所以在实例上重新赋值 `resolve` 是**所有调用方
 * 都能看到**的，且用 `ctx.effect` 可以干净还原。
 *
 * 安全/稳健性约束：
 *   - wrapper 永不抛异常：内部任何失败都回退到原始 resolve。
 *   - 只拦「provider 真的会去读的 ref」，其它 ref 直接放行。
 *   - 只在 ALS 作用域里有活动 agent 时才做映射；没有就放行（后台请求等）。
 *   - 幂等：重复 apply 不会套娃（用 globalThis 上的 Symbol 记录）。
 */

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir } from 'node:os'
import { join, dirname, basename, resolve as pathResolve } from 'node:path'

export const name = 'workspace-api-key'

// cordis 的 `inject` 只支持「字符串数组」或「服务名 → 拦截配置」的对象映射
// （cordis/lib/index.js:1491-1499 `Inject.resolve`）。写成 `{required, optional}`
// 会被当成两个名叫 required/optional 的服务，插件永远停在
// "pending (waiting for services: required, optional)"。
// 这里四个都必须就位才激活：credentials 决定包装能否装上（installResolver 里
// 拿不到就直接 return），webServer 决定配置界面能否注册路由，agents 决定能否
// 读当前会话的 cwd，workspaceRegistry 决定 cwd 能否反查到工作区。
export const inject = ['webServer', 'credentials', 'agents', 'workspaceRegistry']

const API_BASE = '/wsk-api'
const TIMEOUT_MS = 20000
const DEBUG = process.env.WSK_DEBUG === '1'

const DEFAULT_API_KEY_REF = 'DEEPSEEK_API_KEY'
/** 新版 Search / Fetch API（`deepseek-search-api` / `deepseek-fetch-api`）的配置命名空间。 */
const SEARCH_API_NS = 'web-deepseek-api'
/** 旧的「通过 Messages 搜索」provider 的配置命名空间。 */
const LEGACY_SEARCH_NS = 'web-search-deepseek'
/** 承载 `searchProvider` / `fetchProvider` 选择的命名空间。 */
const WEB_NS = 'web'
const FALLBACK_SEARCH_BASE_URL = 'https://api.deepseek.com/v1/tools'
const FALLBACK_SEARCH_PROVIDER = 'deepseek-official'
const FALLBACK_FETCH_PROVIDER = 'http'
const SEARCH_PROVIDER_ID = 'deepseek-search-api'
const SEARCH_FETCH_PROVIDER_ID = 'deepseek-fetch-api'
/**
 * 插件自己持有的「搜索默认 key」。官方搜索页的密钥框写的是它那套 API 的
 * `apiKeyEnv`（默认 `DEEPSEEK_API_KEY`，与聊天共用），所以想让搜索单独计费，
 * 就得另立一把 key。这把 key 由面板管理、存在这个 ref 下，搜索时优先于官方页
 * 配的那把——这样「聊天一把、搜索一把」不用去改官方配置。
 */
const SEARCH_DEFAULT_REF = 'DEEPSEEK_API_KEY_SEARCH'

/**
 * 官方「网页搜索」配置的缓存。
 *
 * 早期版本包过 `ctx.web.search` / `ctx.web.fetch`（AsyncLocalStorage）来分辨
 * 「这次取 key 的是搜索还是聊天」。那样做把插件挂进了 web 工具的调用链里：一旦
 * wrapper 出问题，`web_search` / `web_fetch` 会一直挂到工具的 30/60 秒超时
 * （连 `http://127.0.0.1:1/` 这种必然立刻失败的地址也一样）。0.2.15 起不再包
 * `ctx.web`，改成**按 ref 分辨**：搜索 provider 解析的是搜索自己的 ref
 * （官方页的 `apiKeyEnv`，被本插件接管后就是 `DEEPSEEK_API_KEY_SEARCH`），
 * 聊天通道永远不会解析这个 ref。
 *
 * 配置本身用缓存：`credentials.resolve` 是热路径，不能每次都去 `settings.describe()`。
 */
let webCache

/** 重新读一次官方「网页搜索」配置（只在请求/面板刷新这类「非热路径」里调用）。 */
function refreshWebCache(ctx) {
  try {
    webCache = readWebSettings(ctx)
  } catch {
    webCache = webCache ?? webDefaults()
  }
  return webCache
}

/**
 * 取官方「网页搜索」配置——**只读缓存，绝不在 resolve 热路径里重新解析**。
 *
 * `settings.describe()` 会 interpolate 各条目的配置，而配置里可能有 `credential-ref`，
 * 那等于从 credentials 服务内部再调回 credentials。0.2.15 就是在 resolve 里调 describe：
 * 搜索 → resolve(搜索 ref) → describe → describe 又去 resolve → 服务自己等自己，
 * promise 永远不 settle。表现就是 `web_search` 卡满 60 秒，面板接口也一起挂住。
 * 缓存由 apply()、每个 HTTP 请求入口、面板刷新时更新。
 */
function currentWeb(ctx) {
  return webCache ?? webDefaults()
}

/**
 * 这次 `credentials.resolve` 是不是搜索/抓取在要 key。
 * 只看 ref：搜索 ref 由官方页的 `apiKeyEnv` 决定，聊天通道不会用到它。
 */
function isSearchRefFor(ctx, ref) {
  if (typeof ref !== 'string' || ref === '') return false
  const web = currentWeb(ctx)
  if (web.apiChannel !== true) return false
  // 新版计费模型：搜索只认 `searchApiKeyEnv` 指向的自有 ref；聊天 ref（DEEPSEEK_API_KEY）
  // 绝不能被当成搜索处理，否则「统一搜索 key」会把聊天也一起换掉。
  if (web.mode === 'billing') {
    return ref === SEARCH_DEFAULT_REF || (web.ownSearchRef !== undefined && ref === web.ownSearchRef)
  }
  // 官方页还没被接管时，搜索用的是聊天那把 ref：这时分辨不了，按聊天处理（安全）。
  if (web.searchKeyEnv === DEFAULT_API_KEY_REF) return ref === SEARCH_DEFAULT_REF
  return ref === SEARCH_DEFAULT_REF || ref === web.searchKeyEnv || ref === web.legacyKeyEnv
}

// 幂等标记：同一进程里可能被 apply 多次（热重载），只装一层 wrapper。
const INSTALL_KEY = Symbol.for('dsh-workspace-api-key/installed')
/** 翻译服务上的 bridge 安装标记（只用于恢复旧方法，不是跨进程状态）。 */
const TRANSLATOR_INSTALL_KEY = Symbol.for('dsh-workspace-api-key/translator-bridge')
/**
 * 一次模型请求所属的会话。
 *
 * 不能只靠宿主 `agents.currentInitiator()`：翻译等辅助任务由 Host 服务直接发起，
 * 调用栈里没有 Agent；而适配器在真正发请求时才通过 `credentials.resolve` 取 key。
 * 这里把会话固定到 `AsyncLocalStorage` 里，并在返回的流迭代器每次 `next()` 时恢复
 * 上下文，于是“取 key”和“消费流”都落在同一次请求的会话上。
 */
const requestSessionContext = new AsyncLocalStorage()

function log(...args) {
  if (DEBUG) console.log('[workspace-api-key]', ...args)
}

/**
 * 运行中的宿主半边版本（读自己的 package.json）。
 * 界面把它显示出来是为了区分「宿主半边是旧版本（例如只刷新了页面而没重启应用）」
 * 和「宿主是新版本、只是拿不到会话列表」——这两种情况的修法完全不同。
 */
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg?.version === 'string' ? pkg.version : undefined
  } catch {
    return undefined
  }
})()

/**
 * 宿主运行时版本（尽力而为，只用于界面展示与日志）。
 *
 * 行为判断**不**依赖它：桌面端宿主代码打在 app.asar 里，`@deepseek-ai/dsh`
 * 不一定能从插件目录解析到；而新版搜索配置的 schema 特征（searchBilling /
 * fetchBilling）与行为一一对应，所以 gating 用特性检测，版本号只是辅助信息。
 */
const HOST_VERSION = (() => {
  try {
    const req = createRequire(import.meta.url)
    let main
    try {
      main = req.resolve('@deepseek-ai/dsh')
    } catch {
      main = undefined
    }
    if (main === undefined) return undefined
    // 从入口文件往上找最近的 package.json。
    let dir = dirname(main)
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = join(dir, 'package.json')
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8'))
        if (typeof pkg?.version === 'string') return pkg.version
      }
      dir = dirname(dir)
    }
  } catch {
    /* ignore */
  }
  return undefined
})()

// ─────────────────────────── 路径 / 工作区键 ───────────────────────────

/** 统一的路径比较用规范形：绝对化 + 分隔符统一 + Windows 折大小写。 */
function normPath(p) {
  if (typeof p !== 'string' || p === '') return undefined
  let s = p
  try {
    s = pathResolve(s)
  } catch {
    /* 非法路径：退回原字符串 */
  }
  s = s.replace(/[/\\]+$/, '')
  if (process.platform === 'win32') s = s.toLowerCase()
  return s
}

/**
 * 由「所属目录」派生稳定的凭据 ref。
 * 用「路径」而不是「工作区 id」来派生：未分组会话（没有工作区）也能自然拥有
 * 自己的覆盖项，且工作区被删除重建后仍然认得出同一把 key。
 */
function derivedRef(dir) {
  const norm = normPath(dir)
  if (norm === undefined) return undefined
  const digest = createHash('sha1').update(norm).digest('hex').slice(0, 16).toUpperCase()
  return `DEEPSEEK_API_KEY_WS_${digest}`
}

/**
 * 由「会话 id」派生稳定的凭据 ref（会话级覆盖用）。
 * 会话 id 里可能含 `-`（ref 名不允许），所以同样取摘要。
 */
function sessionRef(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const digest = createHash('sha1').update(sessionId).digest('hex').slice(0, 16).toUpperCase()
  return `DEEPSEEK_API_KEY_SS_${digest}`
}

/** 当前正在执行的那个 agent（ALS 作用域内可达）。 */
function activeAgent(ctx) {
  try {
    const agents = ctx.get('agents')
    if (agents === undefined || typeof agents.currentInitiator !== 'function') return undefined
    return agents.currentInitiator() ?? undefined
  } catch {
    return undefined
  }
}

/** 当前请求所属的目录（工作区路径）。 */
function activeCwd(ctx) {
  const agent = activeAgent(ctx)
  const session = agent?.session
  const cwd = session?.header?.cwd ?? session?.requestHeader?.()?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/** 当前请求所属的会话 id。 */
function activeSessionId(ctx) {
  const agent = activeAgent(ctx)
  const id = agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 按 sessionId 找会话目录。只读宿主已装载的 live 会话，不调用会话列表服务
 * （那个会扫描持久化记录，不能出现在取 key 的热路径上）。
 */
function sessionCwdOf(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const agents = ctx.get('agents')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    let cwd = agent?.session?.header?.cwd
    if (typeof cwd !== 'string' || cwd === '') {
      const sessions = ctx.get('sessions')
      const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
      cwd = session?.header?.cwd
    }
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  } catch {
    return undefined
  }
}

/**
 * 冷会话（不在 live sessions 里，例如翻译触发的历史会话）按 id 精确读一次 header。
 * 只在 `credentials.resolve` 发现桥接有 sessionId 但没有 cwd 时调用，不是常规热路径。
 */
async function coldSessionCwd(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const live = sessionCwdOf(ctx, sessionId)
  if (live !== undefined) return live
  try {
    const query = ctx.get('sessionQuery')
    if (typeof query?.listSessions !== 'function') return undefined
    const records = await query.listSessions(undefined, [sessionId])
    const record = Array.isArray(records) ? records.find((item) => item?.header?.id === sessionId) : undefined
    const cwd = record?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  } catch {
    return undefined
  }
}

/**
 * 本次 credentials.resolve 应该归到哪个会话。
 *
 * 插件的会话桥接优先于 Agent 的 ALS：`llm/stream` 的 options.sessionId 是这次
 * 模型请求明确声明的归属，而翻译服务会用 agents.withInitiator 同时建立 Agent 上下文。
 * 没有桥接时保持旧行为（只看当前 Agent）。
 */
function requestTarget(ctx) {
  const bridged = requestSessionContext.getStore()
  if (bridged !== null && typeof bridged === 'object'
    && typeof bridged.sessionId === 'string' && bridged.sessionId !== '') {
    return {
      sessionId: bridged.sessionId,
      cwd: typeof bridged.cwd === 'string' && bridged.cwd !== ''
        ? bridged.cwd
        : sessionCwdOf(ctx, bridged.sessionId),
    }
  }
  return { sessionId: activeSessionId(ctx), cwd: activeCwd(ctx) }
}

/** 让流迭代器真正执行（而不只是创建它）时仍带着会话上下文。 */
function bindStreamToSession(info, value) {
  if (value === null || value === undefined) return value
  try {
    if (typeof value[Symbol.asyncIterator] === 'function') {
      const iterator = value[Symbol.asyncIterator]()
      const wrapped = {
        [Symbol.asyncIterator]() { return wrapped },
        next(...args) { return requestSessionContext.run(info, () => iterator.next(...args)) },
      }
      if (typeof iterator.return === 'function') {
        wrapped.return = (...args) => requestSessionContext.run(info, () => iterator.return(...args))
      }
      if (typeof iterator.throw === 'function') {
        wrapped.throw = (...args) => requestSessionContext.run(info, () => iterator.throw(...args))
      }
      return wrapped
    }
    if (typeof value[Symbol.iterator] === 'function') {
      const iterator = value[Symbol.iterator]()
      const wrapped = {
        [Symbol.iterator]() { return wrapped },
        next(...args) { return requestSessionContext.run(info, () => iterator.next(...args)) },
      }
      if (typeof iterator.return === 'function') {
        wrapped.return = (...args) => requestSessionContext.run(info, () => iterator.return(...args))
      }
      if (typeof iterator.throw === 'function') {
        wrapped.throw = (...args) => requestSessionContext.run(info, () => iterator.throw(...args))
      }
      return wrapped
    }
  } catch {
    /* 不是可包装的流：原样返回，调用方仍会按原协议处理 */
  }
  return value
}

/**
 * 注册宿主 `llm/stream` 的会话桥接，并包住翻译服务。
 *
 * 事件监听沿用官方 `dsh-session-title` 的写法：全局、最前。回调必须返回 `next()`
 * 的结果；这里仅替换流的迭代器，不消费、不延迟、不吞异常。
 */
function installSessionBridge(ctx) {
  try {
    ctx.effect(() => ctx.on('llm/stream', (options, next) => {
      const sessionId = typeof options?.sessionId === 'string' && options.sessionId !== ''
        ? options.sessionId
        : undefined
      if (sessionId === undefined || typeof next !== 'function') return next()
      const info = { sessionId, cwd: sessionCwdOf(ctx, sessionId) }
      return requestSessionContext.run(info, () => bindStreamToSession(info, next()))
    }, { global: true, prepend: true }), 'workspace-api-key: llm/stream session bridge')
  } catch (err) {
    log('llm/stream bridge unavailable: %s', String(err?.message ?? err))
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['translator'], (child) => installTranslatorBridge(child))
      return
    } catch (err) {
      log('translator inject unavailable: %s', String(err?.message ?? err))
    }
  }
  installTranslatorBridge(ctx)
}

/**
 * 翻译的 LLM options 没有 sessionId（只有 translate(spec) 上有）。
 * 在真实 Agent 还在时用 agents.withInitiator 建立官方 Agent 上下文；冷会话则靠
 * 本插件的会话 ALS 兜底。两种情况都保留 translate 原来的 this 和返回值。
 */
function installTranslatorBridge(ctx) {
  let translator
  try {
    translator = ctx.get('translator')
  } catch {
    translator = undefined
  }
  if (translator === undefined || translator === null || typeof translator.translate !== 'function') return
  const previous = globalThis[TRANSLATOR_INSTALL_KEY]
  if (previous?.translator === translator && previous?.wrapped === translator.translate) return

  const original = translator.translate
  const wrapped = function translateWithWorkspaceKey(spec, signal) {
    const sessionId = typeof spec?.sessionId === 'string' && spec.sessionId !== '' ? spec.sessionId : undefined
    if (sessionId === undefined) return original.call(this, spec, signal)
    const self = this
    const info = { sessionId, cwd: sessionCwdOf(ctx, sessionId) }
    return requestSessionContext.run(info, () => {
      const invoke = () => original.call(self, spec, signal)
      let agents
      let agent
      try {
        agents = ctx.get('agents')
        agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
      } catch {
        agent = undefined
      }
      if (agent !== undefined && agent !== null && typeof agents?.withInitiator === 'function') {
        return agents.withInitiator(agent, invoke)
      }
      return invoke()
    })
  }

  try {
    translator.translate = wrapped
    globalThis[TRANSLATOR_INSTALL_KEY] = { translator, wrapped, original }
  } catch (err) {
    log('translator bridge install failed: %s', String(err?.message ?? err))
    return
  }
  try {
    ctx.effect(() => () => {
      try {
        if (translator.translate === wrapped) translator.translate = original
      } catch {
        /* 服务已卸载：无需恢复 */
      }
      if (globalThis[TRANSLATOR_INSTALL_KEY]?.wrapped === wrapped) delete globalThis[TRANSLATOR_INSTALL_KEY]
    }, 'workspace-api-key: restore translator.translate')
  } catch {
    /* 卸载清理失败不影响当前调用 */
  }
  log('translator.translate bridged')
}

/**
 * 工作区的主目录。
 *
 * 0.3.x 的 WorkspaceEntity 直接带 `path`；DSH 0.4.0-rc.1 起实体只保留
 * `defaultEnvironmentId`，目录在 `registry.environments` 的资源里
 * （`mainDirectory(id)`）。0.4.0 曾只读 `entity.path`，于是新版宿主上所有工作区
 * 都被过滤掉，面板显示「工作区 0」并把已有覆盖误判为失效配置。
 */
function workspacePathOf(registry, entity) {
  let path = entity?.path
  if (typeof path === 'string' && path !== '') return path
  // 旧版记录形状的兜底（0.4.0-rc.1 启动时已把 v2 记录改写成环境记录）。
  path = entity?.record?.path
  if (typeof path === 'string' && path !== '') return path
  try {
    const environmentId = entity?.defaultEnvironmentId
    if (typeof environmentId !== 'string' || environmentId === '') return undefined
    const environments = registry?.environments
    if (typeof environments?.mainDirectory === 'function') {
      const directory = environments.mainDirectory(environmentId)
      if (typeof directory === 'string' && directory !== '') return directory
    }
    if (typeof environments?.get === 'function') {
      const environment = environments.get(environmentId)
      const resource = Array.isArray(environment?.resources)
        ? environment.resources.find((item) => item?.kind === 'dir' && typeof item?.path === 'string' && item.path !== '')
        : undefined
      if (resource !== undefined) return resource.path
    }
  } catch {
    /* 环境记录缺失或宿主还在初始化：这一个工作区跳过，其它照常 */
  }
  return undefined
}

/** 所有已注册工作区：规范路径 → 展示信息。 */
function workspaceIndex(ctx) {
  const index = new Map()
  let registry
  try {
    registry = ctx.get('workspaceRegistry')
  } catch {
    registry = undefined
  }
  if (registry === undefined || typeof registry.list !== 'function') return index
  let list = []
  try {
    list = registry.list() ?? []
  } catch {
    return index
  }
  for (const entity of list) {
    let path, title, id
    try {
      path = workspacePathOf(registry, entity)
      title = entity?.title
      id = entity?.id
    } catch {
      continue
    }
    const norm = normPath(path)
    if (norm === undefined) continue
    index.set(norm, {
      id: typeof id === 'string' ? id : undefined,
      path,
      title: typeof title === 'string' && title !== '' ? title : basename(path) || path,
    })
  }
  return index
}

/** cwd → 工作区描述；没有匹配工作区时回退成「以该目录为单位」。 */
function locateWorkspace(ctx, cwd, index) {
  if (cwd === undefined) return undefined
  const norm = normPath(cwd)
  if (norm === undefined) return undefined
  const hit = (index ?? workspaceIndex(ctx)).get(norm)
  if (hit !== undefined) return { ...hit, kind: 'workspace' }
  return { id: undefined, path: cwd, title: basename(cwd) || cwd, kind: 'directory' }
}

/**
 * 给定会话/目录，算出当前生效的覆盖层级（纯函数，不读凭据）：
 * session → workspace → default。
 */
function effectiveOverride(ctx, state, { sessionId, cwd }, index) {
  if (sessionId !== undefined) {
    const sref = sessionRef(sessionId)
    if (sref !== undefined && state.overrides[sref] !== undefined) {
      return { level: 'session', ref: sref, entry: state.overrides[sref] }
    }
  }
  if (cwd !== undefined) {
    // index 是可选的「工作区索引」快照：面板一次要算几十个会话，每行都去
    // registry.list() 一遍会让整个事件循环卡住（0.2.16 实测 /state 要 50 秒）。
    const ws = locateWorkspace(ctx, cwd, index)
    const wref = ws !== undefined ? derivedRef(ws.path) : undefined
    if (wref !== undefined && state.overrides[wref] !== undefined) {
      return { level: 'workspace', ref: wref, entry: state.overrides[wref], workspace: ws }
    }
  }
  return { level: 'default', ref: undefined, entry: undefined }
}

/** 该会话是否有「单独设置」的 key（搜索通道里它永远优先）。 */
function sessionOverrideRef(state, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const ref = sessionRef(sessionId)
  if (ref === undefined) return undefined
  return state.overrides[ref] === undefined ? undefined : ref
}

/** 该目录是否勾了「同步搜索 API」。 */
function workspaceSynced(state, cwd) {
  const norm = normPath(cwd)
  if (norm === undefined) return false
  return state.searchSync?.[norm] === true
}

/**
 * 官方「设置 → 插件 → 网页搜索」页那个 API Key 输入框绑定到的 ref。
 *
 * 官方页写的就是 provider 配置里的 `apiKeyEnv`（没写时是 `DEEPSEEK_API_KEY`），
 * 所以想让「面板里的搜索默认 key」与「官方页里那把」是同一个值，就得让 `apiKeyEnv` 指过来。
 */
function officialSearchRef(web) {
  return web.apiChannel ? web.apiKeyEnv : web.legacyKeyEnv
}

/**
 * 面板「搜索默认 key」实际落在哪个 ref。
 *
 * 官方还指向聊天那把（`DEEPSEEK_API_KEY`）时，用插件自有的 `DEEPSEEK_API_KEY_SEARCH` 顶替——
 * 否则保存搜索 key 会把聊天 key 覆盖掉。官方指向别处（含已被本插件改过）时，就直接用官方那个 ref，
 * 于是官方页和面板改的是同一把 key。
 */
function searchDefaultRefOf(web) {
  const official = officialSearchRef(web)
  return official === DEFAULT_API_KEY_REF ? SEARCH_DEFAULT_REF : official
}

/**
 * 「搜索没有自己的 key 时退回哪一把」——官方搜索页当前指向的 ref。
 *
 * 例外：如果那个 ref 是插件自己改上去的 `DEEPSEEK_API_KEY_SEARCH`，而它还是空的
 * （用户还没配搜索默认 key），就退回聊天 ref——否则升级完、还没配搜索 key 时，
 * 所有 web_search 都会因为「ref 是空的」直接失败。
 */
function fallbackSearchRef(web) {
  return web.searchKeyEnv === SEARCH_DEFAULT_REF ? DEFAULT_API_KEY_REF : web.searchKeyEnv
}

/**
 * 把官方两套搜索插件的 `apiKeyEnv` 都指向同一个 ref。
 *
 * 这样「面板里保存的搜索默认 key」就是「官方网页搜索页里的那把 key」：官方页的输入框写同一个 ref，
 * 两边不再各存一份。settings.update 只改 volatile 字段，失败就原样返回，绝不影响 key 本身。
 */
async function bindOfficialSearchRef(ctx, ref) {
  let settings
  try {
    settings = ctx.get('settings')
  } catch {
    settings = undefined
  }
  if (typeof settings?.update !== 'function' || typeof settings?.describe !== 'function') {
    return { ok: false, reason: 'settings-unavailable', changed: [] }
  }
  const changed = []
  for (const ns of [SEARCH_API_NS, LEGACY_SEARCH_NS]) {
    try {
      const row = (settings.describe() ?? []).find((item) => item?.ns === ns)
      if (row === undefined) continue
      if (row.value?.apiKeyEnv === ref) continue
      await settings.update(ns, { apiKeyEnv: ref }, row.revision)
      changed.push(ns)
    } catch (error) {
      return { ok: false, reason: error?.message ?? String(error), changed }
    }
  }
  return { ok: true, changed }
}

/**
 * 写新版搜索 API 的 schema 字段（实验性「统一搜索 key」用）。
 *
 * 只改 `searchApiKeyEnv` / `fetchApiKeyEnv` 这类声明过的字段，不碰任何 key 值；
 * 空字符串表示「清掉自有 ref、回到官方计费方式」（官方 resolveTarget 用 nonEmpty 判断）。
 */
async function updateSearchApiSettings(ctx, patch) {
  let settings
  try {
    settings = ctx.get('settings')
  } catch {
    settings = undefined
  }
  if (typeof settings?.update !== 'function' || typeof settings?.describe !== 'function') {
    return { ok: false, reason: 'settings-unavailable' }
  }
  try {
    const row = (settings.describe() ?? []).find((item) => item?.ns === SEARCH_API_NS)
    if (row === undefined) return { ok: false, reason: 'search-settings-missing' }
    await settings.update(SEARCH_API_NS, patch, row.revision)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) }
  }
}

/**
 * 启动时把官方「网页搜索」页的 key 指向拉回一致。
 *
 * 官方页那个 Key 输入框写的永远是「当前 API 段的 apiKeyEnv 指向的 ref」。用户要求
 * 「直接禁用官方页面里的搜索 key 设置」——所以插件要把它指到自己的 `DEEPSEEK_API_KEY_SEARCH`：
 * 从那以后官方页填的就是插件这把搜索 key，既不会误改聊天 key，也不再存在第二把搜索 key。
 *
 * 但接管有个前提：搜索默认 key 已经存在。官方那条 ref 指向一把空 key 会让**所有搜索直接失败**，
 * 所以这里分两种情况：
 *   - 官方指着搜索 ref、但那把 key 还没有 → 退回聊天那把，搜索继续可用（等用户配了再接管）；
 *   - 官方指着聊天那把、而搜索 key 已经配好 → 接管过去。
 * 只改 apiKeyEnv 指向，不动任何 key 的值；settings 不可写就静默跳过。
 */
async function reconcileOfficialSearchRef(ctx) {
  const web = readWebSettings(ctx)
  if (web.apiChannel !== true) return
  const official = officialSearchRef(web)
  if (official !== SEARCH_DEFAULT_REF && official !== DEFAULT_API_KEY_REF) return
  const owned = (await describeKey(ctx, SEARCH_DEFAULT_REF)).configured === true
  if (official === SEARCH_DEFAULT_REF && !owned) {
    const bound = await bindOfficialSearchRef(ctx, DEFAULT_API_KEY_REF)
    if (bound.ok !== true) log('restore official search ref failed: %s', bound.reason)
    else if (bound.changed.length > 0) log('search default key is empty; official search key falls back to %s', DEFAULT_API_KEY_REF)
    return
  }
  if (official === DEFAULT_API_KEY_REF && owned) {
    const bound = await bindOfficialSearchRef(ctx, SEARCH_DEFAULT_REF)
    if (bound.ok !== true) log('adopt official search ref failed: %s', bound.reason)
    else if (bound.changed.length > 0) log('adopted official search key settings: %s', bound.changed.join(', '))
  }
}

/**
 * 「这个会话/目录的搜索请求会去读哪个 ref」——纯计算，不解析凭据。
 *   新版 API 通道：会话单独 key → 工作区勾了同步 ? （工作区 key / 系统默认）: 搜索插件自己的 ref
 *   旧 Messages 通道：搜索就在用聊天 key，固定返回搜索 ref。
 */
async function searchRefFor(ctx, state, { sessionId, cwd, web, searchDefault }) {
  const w = web ?? currentWeb(ctx)
  if (!w.apiChannel) return w.searchKeyEnv
  const own = sessionOverrideRef(state, sessionId)
  if (own !== undefined) return own
  if (workspaceSynced(state, cwd)) {
    const hit = effectiveOverride(ctx, state, { sessionId, cwd })
    return hit.ref ?? DEFAULT_API_KEY_REF
  }
  // 没同步：搜索默认 key（官方 ref 或插件自有的 ref）优先，其次才是官方搜索页配的那把。
  const ownRef = searchDefaultRefOf(w)
  const configured = searchDefault ?? (await describeKey(ctx, ownRef)).configured === true
  return configured === true ? ownRef : fallbackSearchRef(w)
}

// ───────────────── 会话列表（宿主 sessionController + live 兜底） ─────────────────

/** 宿主是否挂载了会话列表 API（仅诊断用；界面看 sessionProbe.available）。 */
function sessionListAvailable(ctx) {
  try {
    const controller = ctx.get('sessionController')
    return controller !== undefined && typeof controller.list === 'function'
  } catch {
    return false
  }
}

/**
 * 会话摘要 + 诊断信息。界面靠 available / count / error / 样本路径来解释
 * 「为什么面板里看不到会话」：服务没挂载、list() 抛错、行里没有 cwd，还是
 * 会话的 cwd 与工作区路径对不上。
 */
async function sessionProbe(ctx) {
  let controller
  let controllerError
  try {
    controller = ctx.get('sessionController')
  } catch (err) {
    controllerError = String(err?.message ?? err)
  }
  if (controller !== undefined && typeof controller.list !== 'function') {
    controllerError = 'sessionController.list is not a function'
  }
  let list = []
  let shape
  let probeError = controllerError
  if (controller !== undefined && typeof controller.list === 'function') {
    try {
      // 宿主 SessionController.list(request, signal) 返回的是 { items: [...] } 信封，
      // 不是数组（远端 remote.session.list 也是同一形状）。早期版本只认数组，
      // 于是「信封」被当成空列表 —— 界面因此看不到任何会话。
      // 这里同时容忍裸数组与小写 value.items（不同 DSH 版本的形状差异）。
      const raw = await controller.list()
      shape = Array.isArray(raw)
        ? 'array'
        : raw === null || raw === undefined
          ? String(raw)
          : typeof raw === 'object'
            ? 'object'
            : typeof raw
      list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.value?.items)
            ? raw.value.items
            : []
      if (list.length === 0 && shape === 'object') {
        probeError = `sessionController.list() 返回了 object（keys: ${Object.keys(raw).slice(0, 8).join(',') || '—'}），既不是数组也没有 items`
      }
    } catch (err) {
      log('sessionController.list failed:', String(err?.message ?? err))
      probeError = String(err?.message ?? err)
      shape = 'throw'
    }
  }
  // 子代理会话（origin: 'subagent' / 带 parentSession）也在这份列表里，
  // 但侧栏不把它们当独立会话显示（它们是某个会话派生出来的）。
  // 一并过滤，否则一个工作区会冒出几十个「会话」（用户实测过 13 个里 12 个是子代理）。
  const isSubagentRow = (row) => row?.parentSessionId !== undefined || row?.origin === 'subagent'
  let allRows = list
  const visibleRows = allRows.filter((row) => !isSubagentRow(row))
  const skippedSubagents = allRows.length - visibleRows.length
  // sessionController 给不出任何会话时（服务缺失、list 抛错、列表为空……），
  // 用宿主 live 会话服务兜底，让界面至少能列出「当前装载中的会话」。
  let rows = visibleRows
  let source = rows.length > 0 ? 'sessionController' : undefined
  if (rows.length === 0) {
    const live = liveSessionRows(ctx)
    if (live.length > 0) {
      rows = live
      allRows = live
      source = 'sessions'
      log('sessionController gave no rows, falling back to sessions service:', live.length, 'rows')
    }
  }
  const samples = []
  let withoutCwd = 0
  for (const row of rows) {
    const cwd = typeof row?.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined
    if (cwd === undefined) {
      withoutCwd += 1
      continue
    }
    if (samples.length < 5 && !samples.includes(cwd)) samples.push(cwd)
  }
  log('sessionProbe:', rows.length, 'rows from', source ?? 'none', ',', withoutCwd, 'without cwd, shape', shape,
    ',', skippedSubagents, 'subagent rows skipped')
  return {
    available: source !== undefined,
    rows,
    /** 计费统计用：包含被侧栏/面板隐藏的子代理行。 */
    allRows,
    count: rows.length,
    withoutCwd,
    subagents: skippedSubagents,
    samples,
    shape,
    source,
    error: probeError,
  }
}

/** 只要会话摘要（含冷会话）。服务缺失 / 出错时为空数组，界面退化成只列工作区。 */
async function sessionSummaries(ctx) {
  return (await sessionProbe(ctx)).rows
}

/** 从摘要里取「当前会话在用的模型选择」，形状 {provider, model}。 */
function modelSelectionOf(row) {
  const values = row?.projections?.values
  const selection = values?.modelSelection
  if (selection === undefined || selection === null) return undefined
  const pick = selection.next ?? selection.lastUsed ?? (selection.provider !== undefined ? selection : undefined)
  if (pick === undefined || pick === null) return undefined
  const provider = typeof pick.provider === 'string' && pick.provider !== '' ? pick.provider : undefined
  const model = typeof pick.model === 'string' && pick.model !== '' ? pick.model : undefined
  if (provider === undefined && model === undefined) return undefined
  return { provider, model }
}

/** 从摘要里取标题。 */
function titleOf(row) {
  const values = row?.projections?.values
  const raw = values?.title
  if (typeof raw === 'string' && raw !== '') return raw
  if (raw !== null && typeof raw === 'object') {
    if (typeof raw.title === 'string' && raw.title !== '') return raw.title
    if (typeof raw.value === 'string' && raw.value !== '') return raw.value
  }
  return undefined
}

// ───────────────── 兜底：宿主 live 会话服务（ctx.get('sessions')） ─────────────────
// sessionController.list() 依赖 sessionQuery / 持久化绑定，某些情况下会返回空列表；
// 而 dsh-session 的 sessions 服务始终有「当前装载中的会话」。用它兜底能让
// /check（进入会话时的提醒）与 /state 在那种情况下仍然工作。

/** 单个 live 会话的 cwd 与当前模型选择。 */
function liveSessionInfo(ctx, sessionId) {
  if (sessionId === undefined) return undefined
  try {
    const session = ctx.get('sessions')?.get?.(sessionId)
    if (session === undefined || session === null) return undefined
    const cwd = typeof session.header?.cwd === 'string' && session.header.cwd !== ''
      ? session.header.cwd
      : undefined
    let config
    try {
      config = session.requestHeader?.()?.config
    } catch {
      config = undefined
    }
    const provider = typeof config?.provider === 'string' && config.provider !== '' ? config.provider : undefined
    const model = typeof config?.model === 'string' && config.model !== '' ? config.model : undefined
    const selection = provider === undefined && model === undefined ? undefined : { provider, model }
    if (cwd === undefined && selection === undefined) return undefined
    return { cwd, selection }
  } catch {
    return undefined
  }
}

/** 用 live 会话服务凑出与 sessionController 行兼容的摘要（仅在没有其它来源时使用）。 */
function liveSessionRows(ctx) {
  let sessions = []
  try {
    const service = ctx.get('sessions')
    if (service === undefined || typeof service.list !== 'function') return []
    sessions = service.list() ?? []
  } catch {
    return []
  }
  const rows = []
  for (const session of sessions) {
    const sessionId = session?.id ?? session?.header?.id
    if (typeof sessionId !== 'string' || sessionId === '') continue
    // 子代理会话不作为可配置项列出（与 sessionController 的 remote 列表不同，
    // live 会话服务包含子代理会话）。
    const origin = session?.header?.origin
    if (origin === 'subagent' || session?.header?.parentSession !== undefined) continue
    const info = liveSessionInfo(ctx, sessionId)
    const values = {}
    if (info?.selection !== undefined) values.modelSelection = { ...info.selection }
    // 计费统计：live 兜底的行也要带上宿主 tokenUsage 投影（若宿主挂载了投影服务）。
    try {
      const projections = ctx.get('sessionProjections')
      const snapshot = typeof projections?.getProjections === 'function'
        ? projections.getProjections(session, ['tokenUsage', 'title', 'modelSelection'])
        : undefined
      for (const key of ['tokenUsage', 'title', 'modelSelection']) {
        if (snapshot?.values?.[key] !== undefined) values[key] = snapshot.values[key]
      }
    } catch {
      /* 投影服务不可用时保持原样 */
    }
    rows.push({
      sessionId,
      cwd: info?.cwd,
      updatedAt: 0,
      running: session?.getSnapshot?.()?.running === true,
      blank: false,
      projections: Object.keys(values).length === 0 ? undefined : { values },
    })
  }
  return rows
}

/** 所有 provider 路由名（用于「这把 key 是给哪个 provider 的」选择项）。 */
function providerList(ctx) {
  const names = new Set(['deepseek-official'])
  try {
    const llm = ctx.get('llm')
    const adapters = llm?.adapters
    if (adapters !== undefined && typeof adapters.keys === 'function') {
      for (const name of adapters.keys()) {
        if (typeof name === 'string' && name !== '') names.add(name)
      }
    }
  } catch {
    /* ignore */
  }
  return [...names]
}

/** 覆盖项记录的 provider 与「会话实际在用的 provider」不一致 → 不匹配。 */
function mismatchOf(entry, selection) {
  const keyProvider = typeof entry?.provider === 'string' && entry.provider !== '' ? entry.provider : undefined
  const sessionProvider = selection?.provider
  if (keyProvider === undefined || sessionProvider === undefined) return null
  if (keyProvider === sessionProvider) return null
  return { keyProvider, sessionProvider, keyModel: entry?.model, sessionModel: selection?.model }
}

// ─────────────────────────── 覆盖配置（落盘） ───────────────────────────

function stateFilePath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'storages', 'dsh-workspace-api-key.json')
}

const STATE_VERSION = 4

/** 计费估算的四个 token 类别；单价统一按每百万（1,000,000）tokens 填写。 */
const PRICING_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output']
const PRICING_DEFAULT_CURRENCY = '¥'

function emptyRate() {
  return { input: null, cacheRead: null, cacheWrite: null, output: null }
}

/** 读取落盘状态时宽松处理：只保留非负有限数字，其余当作未填。 */
function normalizeStoredRate(raw) {
  const rate = emptyRate()
  if (typeof raw !== 'object' || raw === null) return rate
  for (const field of PRICING_FIELDS) {
    const value = raw[field]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) rate[field] = value
  }
  return rate
}

function normalizePricing(raw) {
  const currency = typeof raw?.currency === 'string' && raw.currency.trim() !== ''
    ? raw.currency.trim().slice(0, 8)
    : PRICING_DEFAULT_CURRENCY
  const pricing = {
    currency,
    default: normalizeStoredRate(raw?.default),
    models: {},
  }
  if (typeof raw?.models === 'object' && raw.models !== null) {
    let count = 0
    for (const [key, value] of Object.entries(raw.models)) {
      if (count >= 200) break
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (key.length === 0 || key.length > 200) continue
      pricing.models[key] = normalizeStoredRate(value)
      count += 1
    }
  }
  return pricing
}

function pricingRateComplete(rate) {
  return rate !== null && rate !== undefined
    && PRICING_FIELDS.every((field) => typeof rate[field] === 'number' && Number.isFinite(rate[field]) && rate[field] >= 0)
}

/** HTTP /pricing 的输入校验：一组单价要么四项全空，要么四项都是非负数字。 */
function parseRateInput(raw) {
  if (raw === undefined || raw === null) return { rate: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: '单价必须是一个对象' }
  const values = PRICING_FIELDS.map((field) => {
    const value = raw[field]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string' && value.trim() === '') return undefined
    const number = typeof value === 'number' ? value : Number(String(value).trim())
    return Number.isFinite(number) && number >= 0 ? number : NaN
  })
  if (values.every((value) => value === undefined)) return { rate: null }
  if (values.some((value) => value === undefined || Number.isNaN(value))) {
    return { error: `单价需填全四项（每百万 tokens）：${PRICING_FIELDS.join(' / ')}，且必须是非负数字` }
  }
  const rate = {}
  PRICING_FIELDS.forEach((field, index) => { rate[field] = values[index] })
  return { rate }
}

function parsePricingPatch(body, base) {
  const next = normalizePricing(base)
  if (typeof body?.currency === 'string') {
    const currency = body.currency.trim()
    if (currency === '' || currency.length > 8) return { error: '货币符号不能为空，且不超过 8 个字符' }
    next.currency = currency
  } else if (body?.currency !== undefined && body.currency !== null) {
    return { error: '货币符号必须是字符串' }
  }
  if (body?.default !== undefined) {
    const parsed = parseRateInput(body.default)
    if (parsed.error !== undefined) return { error: `默认${parsed.error}` }
    next.default = parsed.rate ?? emptyRate()
  }
  if (body?.models !== undefined) {
    if (typeof body.models !== 'object' || body.models === null || Array.isArray(body.models)) {
      return { error: 'models 必须是以 provider/model 为键的对象' }
    }
    const models = {}
    const entries = Object.entries(body.models)
    if (entries.length > 200) return { error: '模型单价最多保存 200 条' }
    for (const [key, value] of entries) {
      if (typeof key !== 'string' || key === '' || key.length > 200
        || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return { error: '模型单价键无效' }
      }
      const parsed = parseRateInput(value)
      if (parsed.error !== undefined) return { error: `模型 ${key}：${parsed.error}` }
      if (parsed.rate !== null) models[key] = parsed.rate
    }
    next.models = models
  }
  return { pricing: next }
}

/**
 * v1 的覆盖项没有 scope/sessionId/provider 字段，读进来时补齐：
 * 有 sessionId 的算会话级，其余算工作区级。
 * v3 新增 `searchSync`（规范路径 → true）：该工作区的搜索/抓取请求改用本插件
 * 的层级 key（会话 → 工作区 → 系统默认），而不是官方搜索插件里配置的那把。
 */
function normalizeState(parsed) {
  const overrides = {}
  const rawOverrides = typeof parsed?.overrides === 'object' && parsed.overrides !== null ? parsed.overrides : {}
  for (const [ref, entry] of Object.entries(rawOverrides)) {
    if (typeof entry !== 'object' || entry === null) continue
    const sessionId = typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : undefined
    overrides[ref] = {
      ...entry,
      ref,
      scope: entry.scope === 'session' || sessionId !== undefined ? 'session' : 'workspace',
      ...(sessionId === undefined ? {} : { sessionId }),
    }
  }
  const invalid = typeof parsed?.invalid === 'object' && parsed.invalid !== null ? parsed.invalid : {}
  const searchSync = {}
  const rawSync = typeof parsed?.searchSync === 'object' && parsed.searchSync !== null ? parsed.searchSync : {}
  for (const [key, value] of Object.entries(rawSync)) {
    const norm = normPath(key)
    if (norm !== undefined && value === true) searchSync[norm] = true
  }
  return { version: STATE_VERSION, overrides, invalid, searchSync, pricing: normalizePricing(parsed?.pricing) }
}

function emptyState() {
  return { version: STATE_VERSION, overrides: {}, invalid: {}, searchSync: {}, pricing: normalizePricing(undefined) }
}

function loadState() {
  const path = stateFilePath()
  try {
    if (!existsSync(path)) return emptyState()
    return normalizeState(JSON.parse(readFileSync(path, 'utf8')))
  } catch (err) {
    console.warn('[workspace-api-key] load state failed:', String(err?.message ?? err))
    return emptyState()
  }
}

function saveState(state) {
  const path = stateFilePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(state, null, 2), 'utf8')
    return true
  } catch (err) {
    console.warn('[workspace-api-key] save state failed:', String(err?.message ?? err))
    return false
  }
}

// ─────────────────────────── 凭据读写 ───────────────────────────

async function resolveKey(ctx, ref) {
  if (typeof ref !== 'string' || ref === '') return { value: undefined }
  let credentials
  try {
    credentials = ctx.get('credentials')
  } catch {
    credentials = undefined
  }
  if (credentials === undefined || typeof credentials.resolve !== 'function') return { value: undefined }
  // 插件自己读 key 时必须绕过自己的 wrapper：否则「测试 alpha 的 key」会因为
  // 当前活动会话是 beta 而被重定向成 beta 的 key（本插件 54/55 那条断言抓到的真 bug）。
  const installed = globalThis[INSTALL_KEY]
  const resolve =
    installed !== undefined && installed.credentials === credentials && typeof installed.original === 'function'
      ? installed.original
      : credentials.resolve.bind(credentials)
  try {
    const hit = await resolve(ref)
    return { value: hit?.value, source: hit?.source }
  } catch (err) {
    return { value: undefined, error: String(err?.message ?? err) }
  }
}

async function describeKey(ctx, ref) {
  let credentials
  try {
    credentials = ctx.get('credentials')
  } catch {
    credentials = undefined
  }
  if (credentials === undefined || typeof credentials.describe !== 'function') {
    return { configured: false, error: 'credentials 服务不可用' }
  }
  try {
    const info = await credentials.describe(ref)
    return {
      configured: info?.configured === true,
      source: info?.source,
      writable: info?.writable !== false,
    }
  } catch (err) {
    return { configured: false, error: String(err?.message ?? err) }
  }
}

async function storeKey(ctx, ref, value) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined || typeof credentials.set !== 'function') {
    throw new Error('credentials 服务不可用，无法写入 API key')
  }
  await credentials.set(ref, value)
}

async function clearKey(ctx, ref) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined || typeof credentials.unset !== 'function') return
  try {
    await credentials.unset(ref)
  } catch (err) {
    // unset 对不存在的 ref 可能抛错，这里忽略。
    log('unset failed', ref, String(err?.message ?? err))
  }
}

/** key 的前后遮蔽显示形式。 */
function maskKey(value) {
  if (typeof value !== 'string' || value === '') return undefined
  if (value.length <= 10) return `${value.slice(0, 2)}…`
  return `${value.slice(0, 6)}…${value.slice(-4)}`
}

/**
 * provider 真正会去读的 ref 集合。
 *
 * 覆盖两层：(1) 全局默认 `DEEPSEEK_API_KEY`；(2) 所有已注册适配器的
 * `dependencies.options().apiKeyEnv`（原生 DeepSeek 适配器与 pi-ai 的每条
 * provider profile 都从这里取 key，见 dsh-llm-deepseek/lib/index.js:2100-2106、
 * dsh-llm-pi-ai/lib/index.js:2557-2563）。另外把所有覆盖 ref 本身也放进去，
 * 保证显式配置过的 ref 一定被拦。
 */
function interceptableRefs(ctx, state) {
  const refs = new Set(['DEEPSEEK_API_KEY', SEARCH_DEFAULT_REF])
  try {
    const llm = ctx.get('llm')
    const adapters = llm?.adapters
    if (adapters !== undefined && typeof adapters.values === 'function') {
      for (const registration of adapters.values()) {
        let options
        try {
          options = registration?.adapter?.dependencies?.options
          options = typeof options === 'function' ? options() : options
        } catch {
          continue
        }
        const ref = options?.apiKeyEnv
        if (typeof ref === 'string' && ref !== '') refs.add(ref)
      }
    }
  } catch {
    /* llm 不可用时只保留默认 ref */
  }
  for (const entry of Object.values(state.overrides)) {
    if (typeof entry?.ref === 'string' && entry.ref !== '') refs.add(entry.ref)
  }
  // 搜索/抓取通道的 ref 也要拦：用户可能把「新版 Web 搜索 API」的 key 指到
  // 独立 ref（例如 DEEPSEEK_SEARCH_API_KEY）。不拦的话，勾了「同步搜索 API」
  // 也会静默不生效——面板显示已同步、实际还在用系统默认 key。
  // 注意这里走 currentWeb（缓存）而不是 readWebSettings：本函数在 credentials.resolve
  // 的热路径上被调用，每次都 settings.describe() 会把聊天通道一并拖慢。
  try {
    const web = currentWeb(ctx)
    for (const ref of [web.apiKeyEnv, web.legacyKeyEnv]) {
      if (typeof ref === 'string' && ref !== '') refs.add(ref)
    }
  } catch {
    /* settings 不可用时只保留已知 ref */
  }
  return refs
}

// ───────────────────────── 搜索 / 抓取通道配置 ─────────────────────────

/**
 * 读官方「插件 → 网页搜索」页写的三处配置（全部走 `ctx.get('settings').get(ns)`，
 * 与 dsh-client-ui-settings-web-search 的 web-search-card-controller 同源）。
 *
 *   - `web.searchProvider` / `web.fetchProvider`：开关把它写成
 *     `deepseek-search-api` + `deepseek-fetch-api`（新版）或 `deepseek-official` + `http`（旧的 Messages 版）。
 *   - `web-deepseek-api.*`：新版 Search/Fetch API 的 key 引用、基础地址、每次结果数。
 *   - `web-search-deepseek.*`：旧版 Messages 搜索的 key 引用。
 *
 * 官方页的密钥输入框写的是「当前选中那套 API 的 apiKeyEnv 指向的凭据」，所以
 * 我们只要读 apiKeyEnv，就等于知道用户配的搜索 key 在哪个 ref 上。
 */
function readWebSettings(ctx) {
  let settings
  try {
    settings = ctx.get('settings')
  } catch {
    settings = undefined
  }
  // settings 服务的真实形状是 describe() 返回「按 profile 条目 id 键控」的行（每行带 ns 与活值），
  // 没有 get(ns)：早期版本曾按 get 读取，结果永远拿到 undefined，搜索面板会整个消失。
  let rows = []
  // 重入保护：describe() 会 interpolate 各条目的配置表达式，若某个表达式又要凭据，
  // 就会再次走到这里。读不成就算了，绝不能递归。
  if (readingWebSettings === true) return webDefaults()
  readingWebSettings = true
  try {
    if (typeof settings?.describe === 'function') {
      rows = settings.describe() ?? []
    } else if (typeof settings?.get === 'function') {
      rows = [SEARCH_API_NS, LEGACY_SEARCH_NS, WEB_NS]
        .map((ns) => ({ ns, value: settings.get(ns) }))
        .filter((row) => row.value !== undefined)
    }
  } catch {
    rows = []
  } finally {
    readingWebSettings = false
  }
  return webConfigOf(rows)
}

/** readWebSettings 期间的重入标记。 */
let readingWebSettings = false

/** 读不到官方设置时的默认形状：旧 Messages 通道、默认 ref。 */
function webDefaults() {
  return {
    apiKeyEnv: DEFAULT_API_KEY_REF,
    legacyKeyEnv: DEFAULT_API_KEY_REF,
    apiLiteralKey: undefined,
    legacyLiteralKey: undefined,
    baseURL: FALLBACK_SEARCH_BASE_URL,
    searchProvider: FALLBACK_SEARCH_PROVIDER,
    fetchProvider: FALLBACK_FETCH_PROVIDER,
    count: 10,
    apiChannel: false,
    searchKeyEnv: DEFAULT_API_KEY_REF,
    searchLiteralKey: undefined,
    // 搜索配置模型：'ref' = 旧版（apiKeyEnv 指针）；'billing' = 0.2.2-rc.2 起的计费方式模型。
    mode: 'ref',
    searchBilling: undefined,
    fetchBilling: undefined,
    ownSearchRef: undefined,
    ownFetchRef: undefined,
    searchBaseURL: undefined,
    fetchBaseURL: undefined,
  }
}

/** 把 describe() 的行投影成本插件关心的字段。 */
function webConfigOf(rows) {
  const read = (ns) => {
    const value = rows.find((row) => row?.ns === ns)?.value
    return typeof value === 'object' && value !== null ? value : {}
  }
  const api = read(SEARCH_API_NS)
  const legacy = read(LEGACY_SEARCH_NS)
  const web = read(WEB_NS)

  const apiKeyEnv = typeof api.apiKeyEnv === 'string' && api.apiKeyEnv !== '' ? api.apiKeyEnv : DEFAULT_API_KEY_REF
  const legacyKeyEnv = typeof legacy.apiKeyEnv === 'string' && legacy.apiKeyEnv !== '' ? legacy.apiKeyEnv : DEFAULT_API_KEY_REF
  const baseURL = typeof api.baseURL === 'string' && api.baseURL !== '' ? api.baseURL : FALLBACK_SEARCH_BASE_URL
  const searchProvider = typeof web.searchProvider === 'string' && web.searchProvider !== ''
    ? web.searchProvider
    : FALLBACK_SEARCH_PROVIDER
  const fetchProvider = typeof web.fetchProvider === 'string' && web.fetchProvider !== ''
    ? web.fetchProvider
    : FALLBACK_FETCH_PROVIDER
  const apiLiteralKey = typeof api.apiKey === 'string' && api.apiKey !== '' ? api.apiKey : undefined
  const legacyLiteralKey = typeof legacy.apiKey === 'string' && legacy.apiKey !== '' ? legacy.apiKey : undefined

  // 0.2.2-rc.2 起，搜索改由「计费方式」决定凭据：searchBilling / fetchBilling +
  // （可选的）自有端点/ref。旧字段 apiKeyEnv 还能加载，但已经不再生效。
  // 用「行里有没有 *_Billing」做特性检测，而不是解析宿主版本号：版本号在桌面端
  // 拿不到（宿主代码打在 asar 里），而这个 schema 特征与行为是一一对应的。
  const searchBilling = typeof api.searchBilling === 'string' && api.searchBilling !== '' ? api.searchBilling : undefined
  const fetchBilling = typeof api.fetchBilling === 'string' && api.fetchBilling !== '' ? api.fetchBilling : undefined
  const mode = searchBilling !== undefined || fetchBilling !== undefined ? 'billing' : 'ref'
  const ownSearchRef = typeof api.searchApiKeyEnv === 'string' && api.searchApiKeyEnv !== ''
    ? api.searchApiKeyEnv
    : undefined
  const ownFetchRef = typeof api.fetchApiKeyEnv === 'string' && api.fetchApiKeyEnv !== ''
    ? api.fetchApiKeyEnv
    : undefined
  const searchBaseURL = typeof api.searchBaseURL === 'string' && api.searchBaseURL !== ''
    ? api.searchBaseURL
    : FALLBACK_SEARCH_BASE_URL
  const fetchBaseURL = typeof api.fetchBaseURL === 'string' && api.fetchBaseURL !== ''
    ? api.fetchBaseURL
    : FALLBACK_SEARCH_BASE_URL

  return {
    apiKeyEnv,
    legacyKeyEnv,
    apiLiteralKey,
    legacyLiteralKey,
    baseURL,
    searchProvider,
    fetchProvider,
    count: typeof api.count === 'number' ? api.count : 10,
    /** 新版 Search/Fetch API 是否被选中（官方开关）= provider 选择被改成了 API 版。 */
    apiChannel: searchProvider === SEARCH_PROVIDER_ID || fetchProvider === SEARCH_FETCH_PROVIDER_ID,
    /** 搜索请求真正会用的那套配置的 key 引用。 */
    searchKeyEnv: searchProvider === SEARCH_PROVIDER_ID
      ? (mode === 'billing' ? ownSearchRef ?? DEFAULT_API_KEY_REF : apiKeyEnv)
      : legacyKeyEnv,
    searchLiteralKey: searchProvider === SEARCH_PROVIDER_ID ? apiLiteralKey : legacyLiteralKey,
    mode,
    searchBilling,
    fetchBilling,
    ownSearchRef,
    ownFetchRef,
    searchBaseURL,
    fetchBaseURL,
  }
}

/**
 * 面板顶部要展示的「该提醒但容易忽略」的搜索配置问题。
 *
 * 只报告，不改任何配置——每一条都能自己解释清楚「为什么」和「怎么修」。
 */
async function searchWarnings(ctx, state, web) {
  const out = []

  // 新版计费模型：搜索不再读 apiKeyEnv 指针，旧提醒（同步/搜索默认 key）全部失去意义。
  // 这里只保留两条与新版真正相关的提示，避免面板给出过时或错误的引导。
  if (web.mode === 'billing') {
    if (web.ownSearchRef === SEARCH_DEFAULT_REF) {
      out.push({
        code: 'search-unified',
        level: 'info',
        title: '实验性：所有会话的搜索共用同一把 key',
        detail: `搜索/获取被指向插件自有的 ${SEARCH_DEFAULT_REF}，官方「计费方式」暂时不生效。`
          + '要恢复按会话/工作区计费，到「设置 → API Key 分配」里关掉这项实验功能。',
      })
    } else if (web.searchBilling === 'account') {
      out.push({
        code: 'search-billing-account',
        level: 'warn',
        title: '搜索当前按「已登录的 DeepSeek 账号」计费',
        detail: '计费方式设为 account 时，搜索只使用账号令牌，本插件配置的 API key 不会参与搜索。'
          + '要让搜索跟随会话/工作区的 key，请到「设置 → 插件 → 网页搜索」把计费方式改成「DeepSeek API Key」。',
      })
    }
    return out
  }

  const apiKeyConfigured = web.apiKeyEnv === DEFAULT_API_KEY_REF
    ? (await describeKey(ctx, DEFAULT_API_KEY_REF)).configured === true
    : (await describeKey(ctx, web.apiKeyEnv)).configured === true
  const apiKeyPresent = web.apiLiteralKey !== undefined || (web.apiKeyEnv !== DEFAULT_API_KEY_REF && apiKeyConfigured)
  const searchDefaultRef = searchDefaultRefOf(web)
  const searchDefaultConfigured = (await describeKey(ctx, searchDefaultRef)).configured === true
  const officialRef = officialSearchRef(web)

  // 1) 配了新版搜索 API 的 key，但官方开关没开 → 那把 key 永远不会被读到。
  if (!web.apiChannel && apiKeyPresent) {
    out.push({
      code: 'search-key-idle',
      level: 'warn',
      title: '搜索 key 已配置，但「启用新版 Web 搜索 API」没打开',
      detail: `当前搜索走的是 DeepSeek Messages 通道（provider: ${web.searchProvider}），`
        + `所以 ${web.apiKeyEnv} 这把 key 不会被使用。要让它生效，请到「设置 → 插件 → 网页搜索」打开那个开关；`
        + '若暂时不想用新版 API，可以忽略本条。',
    })
  }

  // 2) 开了新版 API，却没有搜索默认 key：
  //    聊天 key 还在 → 搜索暂时沿用聊天那把（能跑，但计费混在一起，值得提醒）；
  //    聊天 key 也没了 → 搜索会直接报缺少凭据。
  if (web.apiChannel && web.apiLiteralKey === undefined && !searchDefaultConfigured) {
    const chatConfigured = (await describeKey(ctx, DEFAULT_API_KEY_REF)).configured === true
    if (chatConfigured) {
      out.push({
        code: 'search-default-missing',
        level: 'warn',
        title: '搜索默认 key 还没配置：搜索暂时沿用聊天那把 key',
        detail: `现在搜索读的是 ${DEFAULT_API_KEY_REF}（和聊天共用一把），所以搜索与聊天的花费算在一起。`
          + `在本面板的「搜索默认 key」里保存一把后，插件会自动把官方配置指过去，两边就分开了。`,
      })
    } else {
      out.push({
        code: 'search-key-missing',
        level: 'bad',
        title: '新版 Web 搜索 API 已启用，但搜索 key 没有配置',
        detail: `搜索会用 ${web.apiKeyEnv} 去取 key，而它当前是空的：任何 web_search 都会失败。`
          + '到「设置 → 插件 → 网页搜索」里填一把，或在本面板的「搜索默认 key」里保存一把。',
      })
    }
  }

  // 2b) 面板里配了「搜索默认 key」，但新版 API 没开 → 这把 key 也不会被读到。
  if (!web.apiChannel && searchDefaultConfigured) {
    out.push({
      code: 'search-default-idle',
      level: 'warn',
      title: '搜索默认 key 已配置，但「启用新版 Web 搜索 API」没打开',
      detail: '现在搜索走的是 DeepSeek Messages 通道，用的是聊天那把 key，'
        + `所以面板里的 ${searchDefaultRef} 不会被使用。`
        + '要让它生效，请到「设置 → 插件 → 网页搜索」打开那个开关；若暂时不想用新版 API，可以忽略本条。',
    })
  }

  // 2c) 搜索默认 key 已保存，但官方网页搜索页还指向聊天那把 → 官方页看不到它，
  //     一键同步就能让两处共用同一个 ref。
  //
  // officialRef 这一条不能省：官方配置一旦被指到 DEEPSEEK_API_KEY_SEARCH
  // （插件接管之后就是这样），searchDefaultRefOf() 同样返回它，
  // 只看前两个条件就会一直误报「官方页还指着聊天那把」。
  if (searchDefaultRef === SEARCH_DEFAULT_REF && searchDefaultConfigured && officialRef === DEFAULT_API_KEY_REF) {
    out.push({
      code: 'search-official-shared',
      level: 'warn',
      title: '搜索默认 key 已保存，但官方「网页搜索」页仍指向聊天那把',
      detail: `官方页现在绑的是 ${DEFAULT_API_KEY_REF}（与聊天共用），所以那里看不到 ${SEARCH_DEFAULT_REF} 这把。`
        + '点面板上的「同步到官方设置」，官方页的 API Key 输入框就会改到同一个 ref，两处以后改的是同一把 key。',
    })
  }

  // 3) 勾了「同步搜索 API」的工作区里，既没有工作区 key，也没有系统默认 key。
  const defaultConfigured = (await describeKey(ctx, DEFAULT_API_KEY_REF)).configured === true
  const syncPaths = Object.keys(state.searchSync ?? {}).filter((key) => state.searchSync[key] === true)
  const dryWorkspaces = []
  for (const norm of syncPaths) {
    const wsRef = derivedRef(norm)
    const hasWorkspaceKey = wsRef !== undefined && state.overrides[wsRef] !== undefined
    if (!hasWorkspaceKey && !defaultConfigured) dryWorkspaces.push(norm)
  }
  if (dryWorkspaces.length > 0) {
    out.push({
      code: 'search-sync-no-key',
      level: 'warn',
      title: `${dryWorkspaces.length} 个已同步的工作区没有可用的 key`,
      detail: '这些工作区勾了「同步搜索 API」，但既没有工作区专属 key，系统默认 key 也没配置：'
        + '搜索会用空 key 发出去。给这些工作区各配一把，或先配好系统默认 key。',
      paths: dryWorkspaces,
    })
  }

  // 4) 勾了同步，但当前还是旧的 Messages 通道 → 同步开关对搜索没有区别
  //    （旧通道本来就解析聊天用的 ref，层级 key 一直生效）。
  if (!web.apiChannel && syncPaths.length > 0) {
    out.push({
      code: 'search-sync-legacy',
      level: 'info',
      title: '「同步搜索 API」现在没有区别',
      detail: '当前搜索走旧的 Messages 通道，它本来就用聊天通道的 key（会话 → 工作区 → 系统默认），'
        + '所以这个开关只影响「启用新版 Web 搜索 API」之后的行为。',
    })
  }

  return out
}

// ─────────────────────────── 失效判定 ───────────────────────────

function classifyFailure(failure) {
  if (!failure || typeof failure !== 'object') return undefined
  const status = failure.status ?? failure.statusCode
  const code = typeof failure.code === 'string' ? failure.code : ''
  const text = [failure.message, failure.code, failure.requestId]
    .filter((s) => typeof s === 'string')
    .join(' ')
  const causeTexts = []
  let cause = failure.cause
  let guard = 0
  while (cause && guard++ < 6) {
    causeTexts.push(String(cause?.message ?? cause))
    cause = cause?.cause
  }
  const all = `${text} ${causeTexts.join(' ')}`

  if (status === 401 || status === 403) return 'invalid'
  if (/INVALID_CREDENTIAL|UNAUTHORIZED|AUTHENTICATION|MISSING_CREDENTIAL|PERMISSION_DENIED/i.test(`${code} ${all}`)) {
    return 'invalid'
  }
  if (/invalid[_ -]?api[_ -]?key|authentication fails|incorrect api key|api key is invalid|unauthorized/i.test(all)) {
    return 'invalid'
  }
  if (status === 402 || code === 'QUOTA' || /insufficient[_ -]?(balance|quota)|quota[_ -]?(exceeded|exhausted)|balance/i.test(all)) {
    return 'quota'
  }
  if (status === 429 || code === 'RATE_LIMIT' || /\b429\b|rate[\s_-]?limit/i.test(all)) return 'rate-limit'
  return undefined
}

function maskTail(value) {
  if (typeof value !== 'string' || value === '') return undefined
  return value.length <= 4 ? '****' : value.slice(-4)
}

// ─────────────────────────── 测试连接 ───────────────────────────

function sanitizeDetail(text) {
  if (typeof text !== 'string') return undefined
  let out = text
  try {
    const parsed = JSON.parse(text)
    const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error
    if (typeof message === 'string') out = message
  } catch {
    /* 非 JSON：原文 */
  }
  return out
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-****')
    .slice(0, 400)
}

const FALLBACK_BASE_URL = 'https://api.deepseek.com/anthropic'
const FALLBACK_MODEL = 'deepseek-flash'

/**
 * 从已注册适配器里读出真实端点信息。
 *
 * 这是唯一权威来源：`registerDeepSeekProvider` 的 options() 已经合并了 settings
 * 与启动环境变量（见 dsh-llm-deepseek-api-key/lib/index.js 的
 * `resolveAdapterOptions(plainOptions(config), launchEnvironmentOf(ctx))`），
 * 而 `baseURL` 在那边是**未加 `/v1` 的根**（`DeepSeekAdapter` 构造器才做
 * `messagesApiRoot`，见 dsh-llm-deepseek/lib/index.js:650）。
 */
function adapterEndpoint(ctx, preferredProvider) {
  const found = []
  try {
    const llm = ctx.get('llm')
    const adapters = llm?.adapters
    if (adapters !== undefined && typeof adapters.values === 'function') {
      const entries =
        typeof adapters.entries === 'function'
          ? [...adapters.entries()]
          : [...adapters.values()].map((registration) => [undefined, registration])
      for (const [provider, registration] of entries) {
        let options
        try {
          options = registration?.adapter?.dependencies?.options
          options = typeof options === 'function' ? options() : options
        } catch {
          continue
        }
        if (options === undefined || options === null) continue
        const baseURL = typeof options.baseURL === 'string' && options.baseURL !== '' ? options.baseURL : undefined
        const apiKeyEnv = typeof options.apiKeyEnv === 'string' && options.apiKeyEnv !== '' ? options.apiKeyEnv : undefined
        const models = Array.isArray(options.models) ? options.models.filter((m) => typeof m === 'string' && m !== '') : []
        found.push({ provider, baseURL, apiKeyEnv, model: models[0] })
      }
    }
  } catch {
    /* llm 不可用：调用方走兜底 */
  }
  if (preferredProvider !== undefined) {
    const hit = found.find((entry) => entry.provider === preferredProvider)
    if (hit !== undefined && (hit.baseURL !== undefined || hit.apiKeyEnv !== undefined)) return hit
  }
  return found.find((entry) => entry.baseURL !== undefined || entry.apiKeyEnv !== undefined)
}

/** 与 dsh-llm-deepseek/lib/index.js:557-560 逐字同构：缺 `/v1` 就补上。 */
function messagesApiRoot(baseURL) {
  const fallback = FALLBACK_BASE_URL
  if (typeof baseURL !== 'string' || baseURL === '') return fallback
  try {
    const base = baseURL.replace(/\/+$/u, '')
    return new URL(base).pathname.endsWith('/v1') ? base : `${base}/v1`
  } catch {
    return fallback
  }
}

function readBaseURL(ctx) {
  const adapter = adapterEndpoint(ctx, 'deepseek-official')
  if (adapter?.baseURL !== undefined) return adapter.baseURL
  try {
    const settings = ctx.get('settings')
    const value = settings?.get?.('llm-deepseek')?.baseURL ?? settings?.get?.('llm-deepseek-api-key')?.baseURL
    if (typeof value === 'string' && value !== '') return value
  } catch {
    /* 忽略：用默认 */
  }
  return FALLBACK_BASE_URL
}

function readDefaultModel(ctx) {
  try {
    const settings = ctx.get('settings')
    const value = settings?.get?.('agent-default-model')?.model
    if (typeof value === 'string' && value !== '') return value
  } catch {
    /* 忽略 */
  }
  const adapter = adapterEndpoint(ctx, 'deepseek-official')
  if (adapter?.model !== undefined) return adapter.model
  return FALLBACK_MODEL
}

/** 真实打一次最小请求来验证 key。 */
async function probeKey(ctx, key) {
  const root = messagesApiRoot(readBaseURL(ctx))
  const model = readDefaultModel(ctx)
  const started = Date.now()
  let res
  try {
    res = await fetch(`${root}/messages`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    const message = String(err?.message ?? err)
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    return {
      ok: false,
      verdict: timedOut ? 'unreachable' : 'unreachable',
      status: 0,
      latencyMs: Date.now() - started,
      detail: timedOut ? `请求超时（${TIMEOUT_MS}ms）：${root}` : `${message}（${root}）`,
    }
  }

  const latencyMs = Date.now() - started
  const raw = await res.text().catch(() => '')
  if (res.ok) {
    return { ok: true, verdict: 'ok', status: res.status, latencyMs, detail: '连接正常，key 可用' }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, verdict: 'invalid', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? 'key 无效（401/403）' }
  }
  if (res.status === 429) {
    return { ok: false, verdict: 'rate-limit', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? '被限流（429），但 key 本身可能有效' }
  }
  if (res.status === 402) {
    return { ok: false, verdict: 'quota', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? '余额/配额不足（402）' }
  }
  if (res.status === 400) {
    // 400 通常是请求参数问题（例如模型名），说明鉴权已经通过。
    return { ok: true, verdict: 'ok', status: res.status, latencyMs, detail: `鉴权通过（HTTP 400：${sanitizeDetail(raw) ?? '请求参数被拒'}）` }
  }
  const endpoint = `${root}/messages`
  const hint = res.status === 404 ? `（404：端点 ${endpoint} 不存在，检查 baseURL）` : `（${endpoint}）`
  return { ok: false, verdict: 'error', status: res.status, latencyMs, detail: `${sanitizeDetail(raw) ?? `HTTP ${res.status}`}${hint}` }
}

/**
 * 验证「新版 Web 搜索 API」这条通道：`POST {baseURL}/search`，最小请求。
 * 与搜索插件自己的调用形状一致（`{ query, count, need_content }`），所以 200 就
 * 说明「key 有效 + 端点正确 + 开关真的生效」三件事同时成立。
 */
async function probeSearch(ctx, state, key, web) {
  const base = String(web?.baseURL ?? FALLBACK_SEARCH_BASE_URL).replace(/\/+$/u, '')
  const endpoint = `${base}/search`
  const started = Date.now()
  let res
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ query: 'deepseek', count: 1, need_content: false }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    const message = String(err?.message ?? err)
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    return {
      ok: false,
      verdict: 'unreachable',
      status: 0,
      latencyMs: Date.now() - started,
      detail: timedOut ? `请求超时（${TIMEOUT_MS}ms）：${endpoint}` : `${message}（${endpoint}）`,
    }
  }

  const latencyMs = Date.now() - started
  const raw = await res.text().catch(() => '')
  if (res.ok) {
    let count
    try {
      const parsed = JSON.parse(raw)
      count = Array.isArray(parsed?.results) ? parsed.results.length : undefined
    } catch {
      /* 非 JSON 也算成功 */
    }
    return {
      ok: true,
      verdict: 'ok',
      status: res.status,
      latencyMs,
      detail: `搜索通道正常${count === undefined ? '' : `，返回 ${count} 条结果`}（${endpoint}）`,
    }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, verdict: 'invalid', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? 'key 无效（401/403）' }
  }
  if (res.status === 402) {
    return { ok: false, verdict: 'quota', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? '余额/配额不足（402）' }
  }
  if (res.status === 429) {
    return { ok: false, verdict: 'rate-limit', status: res.status, latencyMs, detail: sanitizeDetail(raw) ?? '被限流（429），但 key 本身可能有效' }
  }
  if (res.status === 400) {
    return { ok: true, verdict: 'ok', status: res.status, latencyMs, detail: `鉴权通过（HTTP 400：${sanitizeDetail(raw) ?? '请求参数被拒'}）` }
  }
  const hint = res.status === 404
    ? `（404：端点 ${endpoint} 不存在，检查「Search / Fetch API 基础地址」）`
    : web?.apiChannel === false
      ? `（${endpoint}；当前搜索通道是 Messages 版，新版 API 可能还没启用）`
      : `（${endpoint}）`
  return { ok: false, verdict: 'error', status: res.status, latencyMs, detail: `${sanitizeDetail(raw) ?? `HTTP ${res.status}`}${hint}` }
}

// ───────────────────────── 0.4.0 辅助模型路由提示 ─────────────────────────

const AUX_SHARED_NS = 'auxiliary-model'
const AUX_TASKS = [
  { id: 'session-title', defaultModel: 'auxiliary' },
  { id: 'translation', defaultModel: 'auxiliary' },
  { id: 'timeline-report', defaultModel: 'auxiliary' },
  { id: 'auto-review', defaultModel: 'primary' },
]
const AUX_DEFAULT_CANDIDATES = [
  { provider: 'deepseek-account', model: 'deepseek-flash' },
  { provider: 'deepseek-official', model: 'deepseek-flash' },
]

function unwrapAuxValue(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  if (typeof value.config === 'object' && value.config !== null && !Array.isArray(value.config)
    && value.model === undefined && value.candidates === undefined) {
    return value.config
  }
  return value
}

function readAuxRows(ctx) {
  try {
    const settings = ctx.get('settings')
    if (typeof settings?.describe !== 'function') return []
    return settings.describe() ?? []
  } catch {
    return []
  }
}

function auxFixedModel(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const provider = typeof value.provider === 'string' && value.provider !== '' ? value.provider : undefined
  const model = typeof value.model === 'string' && value.model !== '' ? value.model : undefined
  return provider !== undefined && model !== undefined ? { provider, model } : undefined
}

function auxModelChoice(value, allowed) {
  if (typeof value === 'string' && allowed.includes(value)) return value
  return auxFixedModel(value)
}

/**
 * 把「辅助模型」设置投影成面板可读的路由摘要。
 *
 * 自动候选是否真的可用由宿主在每次调用时检查；这里不查询 provider、不读凭据，
 * 只报告「按当前设置会先尝试谁」。因此提示必须用“首选/优先”而不是断言已在使用账号。
 */
function auxiliarySummary(ctx) {
  const rows = readAuxRows(ctx)
  const rowOf = (ns) => rows.find((row) => row?.ns === ns)
  const sharedRow = rowOf(AUX_SHARED_NS)
  const sharedRaw = unwrapAuxValue(sharedRow?.value)
  const sharedFixed = auxFixedModel(sharedRaw.model)
  const sharedChoice = typeof sharedRaw.model === 'string' && sharedRaw.model === 'automatic'
    ? 'automatic'
    : sharedFixed
      ? sharedFixed
      : 'automatic'
  const configuredCandidates = Array.isArray(sharedRaw.candidates)
    ? sharedRaw.candidates.map(auxFixedModel).filter((item) => item !== undefined)
    : []
  // 显式配置空候选数组时，宿主会自动回退到主模型；不要用默认候选覆盖它。
  const candidates = Array.isArray(sharedRaw.candidates) ? configuredCandidates : AUX_DEFAULT_CANDIDATES
  const tasks = []
  let anySharedRow = sharedRow !== undefined
  for (const task of AUX_TASKS) {
    const taskRow = rowOf(`${AUX_SHARED_NS}-${task.id}`)
    if (taskRow !== undefined) anySharedRow = true
    const raw = unwrapAuxValue(taskRow?.value)
    const choice = auxModelChoice(raw.model, ['primary', 'auxiliary']) ?? task.defaultModel
    const resolved = { id: task.id, source: 'primary', kind: 'primary', provider: null, model: null, usesAccountToken: false, managedByPlugin: null }
    if (choice !== 'primary') {
      if (choice === 'auxiliary' || choice === 'automatic') {
        if (sharedChoice === 'automatic') {
          const first = candidates[0]
          if (first !== undefined) {
            resolved.source = 'automatic'
            resolved.provider = first.provider
            resolved.model = first.model
          }
        } else {
          resolved.source = 'fixed'
          resolved.provider = sharedChoice.provider
          resolved.model = sharedChoice.model
        }
      } else {
        resolved.source = 'fixed'
        resolved.provider = choice.provider
        resolved.model = choice.model
      }
      if (resolved.provider !== null) {
        resolved.kind = resolved.provider === 'deepseek-account'
          ? 'account'
          : resolved.provider === 'deepseek-official' ? 'api-key' : 'other'
        resolved.usesAccountToken = resolved.kind === 'account'
        resolved.managedByPlugin = resolved.kind === 'api-key' ? true : resolved.kind === 'account' ? false : null
      } else {
        // 没有任何自动候选：宿主会回退到主模型。
        resolved.source = 'primary-fallback'
      }
    }
    tasks.push(resolved)
  }
  const accountTasks = tasks.filter((task) => task.usesAccountToken === true)
  const warnings = []
  if (accountTasks.length > 0) {
    const automatic = accountTasks.filter((task) => task.source === 'automatic')
    const fixed = accountTasks.filter((task) => task.source === 'fixed')
    warnings.push({
      code: 'auxiliary-account-token',
      level: fixed.length > 0 ? 'warn' : 'info',
      taskIds: accountTasks.map((task) => task.id),
      automatic: automatic.length > 0,
      fixed: fixed.length > 0,
      provider: accountTasks[0].provider,
      model: accountTasks[0].model,
    })
  }
  return {
    available: anySharedRow,
    shared: {
      automatic: sharedChoice === 'automatic',
      provider: sharedChoice === 'automatic' ? null : sharedChoice.provider,
      model: sharedChoice === 'automatic' ? null : sharedChoice.model,
      candidates,
    },
    tasks,
    warnings,
  }
}

// ───────────────────────── 0.4.0 用量与计费统计 ─────────────────────────

function emptyUsage() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function addUsage(target, source) {
  for (const field of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    target[field] += source[field] ?? 0
  }
  return target
}

function usageTotal(usage) {
  return (usage?.uncachedInputTokens ?? 0) + (usage?.outputTokens ?? 0)
    + (usage?.cacheReadTokens ?? 0) + (usage?.cacheWriteTokens ?? 0)
}

/**
 * 只读宿主 dsh-token-meter 的 `tokenUsage` 投影（0.4 的 list() 摘要会带它）。
 * 不自行从事件/模型重建 token，避免和宿主计量口径漂移。
 */
function tokenUsageOfRow(row) {
  const raw = row?.projections?.values?.tokenUsage
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const usage = emptyUsage()
  for (const field of Object.keys(usage)) {
    const value = raw[field]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
    usage[field] = value
  }
  return usage
}

function pricingModelKey(selection) {
  const provider = typeof selection?.provider === 'string' && selection.provider !== '' ? selection.provider : undefined
  const model = typeof selection?.model === 'string' && selection.model !== '' ? selection.model : undefined
  return provider !== undefined && model !== undefined ? `${provider}/${model}` : null
}

function rateForSelection(pricing, selection) {
  const key = pricingModelKey(selection)
  if (key !== null && pricingRateComplete(pricing.models[key])) {
    return { rate: pricing.models[key], source: 'model', key }
  }
  if (pricingRateComplete(pricing.default)) {
    return { rate: pricing.default, source: 'default', key: null }
  }
  return null
}

function estimateCost(usage, rate) {
  if (rate === null || rate === undefined) return null
  return (
    (usage.uncachedInputTokens * rate.input)
    + (usage.outputTokens * rate.output)
    + (usage.cacheReadTokens * rate.cacheRead)
    + (usage.cacheWriteTokens * rate.cacheWrite)
  ) / 1000000
}

function roundCost(value) {
  return value === null || value === undefined ? null : Math.round(value * 1e9) / 1e9
}

/**
 * 聚合宿主会话列表里的 tokenUsage，按工作区/会话汇总并可选估算费用。
 *
 * 关键口径：
 *   - token 数来自 provider 上报并持久化的投影，不是插件估算的文本 token；
 *   - 金额只在用户配置完整单价后计算，未定价时明确返回 null，不伪造 0；
 *   - 子代理会话的用量归到父会话（父会话不在列表时归到工作区的同名子代理行）；
 *   - 显示的是“当前生效 key”，历史请求切换过 key 的归属无法由 tokenUsage 还原。
 */
async function billingStats(ctx, state) {
  const probe = await sessionProbe(ctx)
  const rows = Array.isArray(probe.allRows) ? probe.allRows : probe.rows
  const byId = new Map()
  for (const row of rows) {
    if (typeof row?.sessionId === 'string' && row.sessionId !== '') byId.set(row.sessionId, row)
  }
  const aggregated = new Map()
  let withoutUsage = 0
  let zeroUsage = 0
  for (const row of rows) {
    const sessionId = typeof row?.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : undefined
    if (sessionId === undefined) continue
    const usage = tokenUsageOfRow(row)
    if (usage === undefined) {
      withoutUsage += 1
      continue
    }
    if (usageTotal(usage) === 0) {
      zeroUsage += 1
      continue
    }
    const isSubagent = row?.parentSessionId !== undefined || row?.origin === 'subagent'
    const parent = isSubagent && typeof row?.parentSessionId === 'string'
      ? byId.get(row.parentSessionId)
      : undefined
    const target = parent ?? row
    const targetId = typeof target?.sessionId === 'string' && target.sessionId !== '' ? target.sessionId : sessionId
    const existing = aggregated.get(targetId)
    if (existing !== undefined) {
      addUsage(existing.usage, usage)
      continue
    }
    aggregated.set(targetId, {
      sessionId: targetId,
      title: titleOf(target),
      cwd: typeof target?.cwd === 'string' && target.cwd !== '' ? target.cwd : undefined,
      updatedAt: typeof target?.updatedAt === 'number' ? target.updatedAt : undefined,
      selection: modelSelectionOf(target),
      usage: addUsage(emptyUsage(), usage),
      subagentUsage: parent === undefined && isSubagent,
    })
  }

  const index = workspaceIndex(ctx)
  const pricing = normalizePricing(state.pricing)
  const keyCache = new Map()
  const resolveCached = async (ref) => {
    if (!keyCache.has(ref)) keyCache.set(ref, await resolveKey(ctx, ref))
    return keyCache.get(ref)
  }
  const groups = new Map()
  const modelMap = new Map()
  const totalUsage = emptyUsage()
  let totalCost = 0
  let pricedSessions = 0
  let unpricedSessions = 0

  for (const item of aggregated.values()) {
    const norm = normPath(item.cwd)
    const groupKey = norm ?? '__unknown__'
    const workspace = norm !== undefined ? index.get(norm) : undefined
    const groupTitle = workspace?.title ?? (item.cwd !== undefined ? basename(item.cwd) || item.cwd : '')
    let group = groups.get(groupKey)
    if (group === undefined) {
      const groupEff = effectiveOverride(ctx, state, { cwd: item.cwd }, index)
      const groupRef = groupEff.ref ?? DEFAULT_API_KEY_REF
      const groupKeyHit = await resolveCached(groupRef)
      group = {
        path: item.cwd ?? null,
        title: groupTitle,
        kind: workspace !== undefined ? 'workspace' : item.cwd === undefined ? 'unknown' : 'directory',
        level: groupEff.level,
        effectiveRef: groupRef,
        keyMasked: maskKey(groupKeyHit?.value),
        usage: emptyUsage(),
        rawCost: 0,
        pricedSessions: 0,
        unpricedSessions: 0,
        sessionCount: 0,
        sessions: [],
      }
      groups.set(groupKey, group)
    }

    const eff = effectiveOverride(ctx, state, { sessionId: item.sessionId, cwd: item.cwd }, index)
    const effectiveRef = eff.ref ?? DEFAULT_API_KEY_REF
    const keyHit = await resolveCached(effectiveRef)
    const rateInfo = rateForSelection(pricing, item.selection)
    const cost = rateInfo === null ? null : estimateCost(item.usage, rateInfo.rate)
    if (cost === null) unpricedSessions += 1
    else pricedSessions += 1
    const session = {
      sessionId: item.sessionId,
      title: item.title ?? item.sessionId,
      subagent: item.subagentUsage === true,
      cwd: item.cwd ?? null,
      updatedAt: item.updatedAt ?? null,
      provider: item.selection?.provider ?? null,
      model: item.selection?.model ?? null,
      usage: item.usage,
      totalTokens: usageTotal(item.usage),
      level: eff.level,
      effectiveRef,
      keyMasked: maskKey(keyHit?.value),
      cost: roundCost(cost),
      priceSource: rateInfo?.source ?? null,
      priceKey: rateInfo?.key ?? null,
    }
    group.sessions.push(session)
    addUsage(group.usage, item.usage)
    group.sessionCount += 1
    if (cost === null) {
      group.unpricedSessions += 1
    } else {
      group.rawCost += cost
      group.pricedSessions += 1
    }
    addUsage(totalUsage, item.usage)
    if (cost !== null) totalCost += cost

    const modelKey = pricingModelKey(item.selection)
    if (modelKey !== null) {
      const modelEntry = modelMap.get(modelKey) ?? {
        key: modelKey,
        provider: item.selection.provider,
        model: item.selection.model,
        sessions: 0,
        usage: emptyUsage(),
        totalTokens: 0,
        pricedSessions: 0,
      }
      modelEntry.sessions += 1
      addUsage(modelEntry.usage, item.usage)
      modelEntry.totalTokens = usageTotal(modelEntry.usage)
      if (cost !== null) modelEntry.pricedSessions += 1
      modelMap.set(modelKey, modelEntry)
    }
  }

  const groupList = [...groups.values()].map((group) => ({
    ...group,
    totalTokens: usageTotal(group.usage),
    cost: group.pricedSessions > 0 ? roundCost(group.rawCost) : null,
    rawCost: undefined,
  }))
  groupList.sort((left, right) => right.totalTokens - left.totalTokens
    || String(left.title).localeCompare(String(right.title)))
  for (const group of groupList) {
    group.sessions.sort((left, right) => right.totalTokens - left.totalTokens
      || String(left.title).localeCompare(String(right.title)))
  }
  const models = [...modelMap.values()].sort((left, right) => right.totalTokens - left.totalTokens
    || left.key.localeCompare(right.key))

  const sessionCount = aggregated.size
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    currency: pricing.currency,
    pricing,
    models,
    groups: groupList,
    totals: {
      usage: totalUsage,
      totalTokens: usageTotal(totalUsage),
      sessionCount,
      groupCount: groupList.length,
      cost: pricedSessions > 0 ? roundCost(totalCost) : null,
      pricedSessions,
      unpricedSessions,
      partialCost: unpricedSessions > 0 && pricedSessions > 0,
    },
    coverage: {
      rows: rows.length,
      withoutUsage,
      zeroUsage,
      subagents: probe.subagents ?? 0,
      source: probe.source ?? null,
    },
  }
}

// ─────────────────────────── 插件主体 ───────────────────────────
export function apply(ctx) {
  const state = loadState()

  // ── 1. 包装 credentials.resolve（按 ref 分辨搜索/抓取通道）──────────
  refreshWebCache(ctx)
  // 官方页改了「网页搜索」配置就丢掉缓存：解析热路径只读缓存，不能自己去 describe。
  try {
    ctx.effect(() =>
      ctx.on('settings/document-updated', () => {
        webCache = undefined
      }),
    )
  } catch (err) {
    log('settings listener unavailable: %s', String(err?.message ?? err))
  }
  installResolver(ctx, state)
  // 0.4.0：模型请求显式带 sessionId（含辅助任务），翻译服务另行包一层。
  // 这两处只建立上下文，不读设置、不缓存凭据，不会进入 describe/resolve 递归。
  installSessionBridge(ctx)
  // 「直接禁用官方页面里的搜索 key 设置」：把官方 apiKeyEnv 指到插件自有 ref（异步、失败不影响启动）。
  // 0.2.2-rc.2 起官方改用计费方式（searchBilling/fetchBilling），apiKeyEnv 已不再生效：
  // 这时再写它只会制造「看起来配了、其实没用」的无效配置，所以只在旧模型下接管。
  if (currentWeb(ctx).mode !== 'billing') void reconcileOfficialSearchRef(ctx)

  // ── 2. REST API（loopback 可信）──────────────────────────────────────
  let webServer
  try {
    webServer = ctx.get('webServer')
  } catch {
    webServer = undefined
  }
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(() =>
      webServer.register({ kind: 'prefix', path: API_BASE, handler: (req, res) => handle(ctx, state, req, res) }),
    )
    log(`${API_BASE} routes registered`)
  } else {
    console.warn('[workspace-api-key] webServer 服务不可用：配置界面无法工作（key 映射仍然生效）')
  }

  // ── 3. 失效检测：监听请求错误，标记「哪个目录的 key 失效」─────────────
  ctx.effect(() =>
    ctx.on('agent/request-error', async (payload, next) => {
      try {
        const kind = classifyFailure(payload?.failure)
        if (kind === 'invalid') {
          markInvalid(
            ctx,
            state,
            { cwd: payload?.agent?.session?.header?.cwd, sessionId: payload?.agent?.session?.id },
            payload?.failure,
          )
        }
      } catch (err) {
        log('request-error handler failed', String(err?.message ?? err))
      }
      return next()
    }),
  )

  ctx.effect(() => () => {
    saveState(state)
  }, 'workspace-api-key: flush state')

  // 无条件打一行激活日志：桌面端把宿主 console 收进
  // %APPDATA%\DSH Desktop\logs\host\dsh-YYYY-MM-DD.log，
  // 这样「插件到底有没有装上」可以直接从日志判定，不用靠猜。
  console.log(
    `[workspace-api-key] active: routes=${webServer === undefined ? 'unavailable' : API_BASE} overrides=${Object.keys(state.overrides).length} state=${stateFilePath()}`,
  )
}

/**
 * 装上 resolve wrapper。装不上也不能影响宿主：任何异常都吞掉并退回原行为。
 */
function installResolver(ctx, state) {
  if (globalThis[INSTALL_KEY] !== undefined) {
    log('resolver already installed; skipping')
    return
  }
  let credentials
  try {
    credentials = ctx.get('credentials')
  } catch {
    credentials = undefined
  }
  if (credentials === undefined || typeof credentials.resolve !== 'function') {
    console.warn('[workspace-api-key] credentials 服务不可用：无法按工作区切换 key')
    return
  }

  const original = credentials.resolve.bind(credentials)

  const wrapped = async (ref /*, ...rest */) => {
    try {
      if (!interceptableRefs(ctx, state).has(ref)) return await original(ref)
      // 0.4.0 的辅助任务可能不在 Agent ALS 内（翻译由 Host 服务直接调用），
      // 先看本插件的会话桥接，再回退到当前 Agent。
      const target = requestTarget(ctx)
      const sessionId = target.sessionId
      let cwd = target.cwd
      if (cwd === undefined && sessionId !== undefined) {
        // 翻译等冷会话：live 服务里找不到 cwd 时，按 sessionId 精确读一次持久化 header。
        cwd = await coldSessionCwd(ctx, sessionId)
        const bridged = requestSessionContext.getStore()
        if (cwd !== undefined && bridged !== null && typeof bridged === 'object'
          && bridged.sessionId === sessionId) {
          bridged.cwd = cwd
        }
      }

      // 搜索 / 抓取通道：官方「新版 Web 搜索 API」用的是独立的一套 key 配置，
      // 语义与聊天不同，因此单独处理（旧 Messages 通道仍走下面的聊天层级）。
      // 分辨方式改成「看 ref」：搜索 provider 解析的一定是搜索自己的 ref，聊天不会解析它。
      if (isSearchRefFor(ctx, ref)) {
        const web = currentWeb(ctx)
        if (web.apiChannel) {
          // 实验性「统一搜索 key」：搜索/获取固定用插件自有的那一把，优先于会话/工作区配置。
          // 只在计费模型下生效：旧模型里 searchApiKeyEnv 就是「搜索默认 key」，语义不同。
          if (web.mode === 'billing' && web.ownSearchRef === SEARCH_DEFAULT_REF) {
            const forced = await resolveKey(ctx, SEARCH_DEFAULT_REF)
            if (forced.value !== undefined && forced.value !== '') {
              log(`search ref ${ref} → ${SEARCH_DEFAULT_REF} (unified)`)
              return { value: forced.value, source: forced.source ?? 'plugin' }
            }
          }
          // ① 会话单独设置的 key 永远优先——哪怕官方搜索插件里配了别的 key。
          const sessionKey = sessionOverrideRef(state, sessionId)
          if (sessionKey !== undefined) {
            const value = await original(sessionKey)
            if (value?.value !== undefined && value.value !== '') {
              log(`search ref ${ref} → ${sessionKey} (session)`)
              return value
            }
          }
          // ② 工作区勾了「同步搜索 API」：按会话 → 工作区 → 系统默认的层级。
          if (workspaceSynced(state, cwd)) {
            const hit = effectiveOverride(ctx, state, { sessionId, cwd })
            if (hit.ref !== undefined && hit.level !== 'default') {
              const value = await original(hit.ref)
              if (value?.value !== undefined && value.value !== '') {
                log(`search ref ${ref} → ${hit.ref} (${hit.level}, synced)`)
                return value
              }
            }
            const fallback = await original(DEFAULT_API_KEY_REF)
            if (fallback?.value !== undefined && fallback.value !== '') return fallback
          }
          // ③ 没同步：用「搜索默认 key」。它要么就是官方页绑定的那个 ref（保存时已把
          //    apiKeyEnv 指过来，两处同源），要么是插件自有的 ref（官方还指向聊天那把时）。
          const searchDefaultRef = searchDefaultRefOf(web)
          const searchDefaultHit = await resolveKey(ctx, searchDefaultRef)
          if (searchDefaultHit.value !== undefined && searchDefaultHit.value !== '') {
            log(`search ref ${ref} → ${searchDefaultRef} (search default)`)
            return { value: searchDefaultHit.value, source: searchDefaultHit.source ?? 'plugin' }
          }
          return await original(ref)
        }
      }

      // 1) 会话级覆盖优先，2) 再工作区级，3) 都没有就用系统默认（原 ref）。
      const hit = effectiveOverride(ctx, state, { sessionId, cwd })
      if (hit.ref !== undefined && hit.level !== 'default') {
        const value = await original(hit.ref)
        if (value?.value !== undefined && value.value !== '') {
          log(`ref ${ref} → ${hit.ref} (${hit.level})`)
          return value
        }
        log(`${hit.level} override ${hit.ref} configured but resolved empty; falling back to ${ref}`)
      }
      return await original(ref)
    } catch (err) {
      log('wrapper fallback:', String(err?.message ?? err))
      try {
        return await original(ref)
      } catch {
        return undefined
      }
    }
  }

  try {
    credentials.resolve = wrapped
    globalThis[INSTALL_KEY] = { wrapped, original, credentials }
    ctx.effect(
      () => () => {
        try {
          credentials.resolve = original
        } catch {
          /* ignore */
        }
        delete globalThis[INSTALL_KEY]
      },
      'workspace-api-key: restore credentials.resolve',
    )
    log('credentials.resolve wrapped')
  } catch (err) {
    console.warn('[workspace-api-key] 包装 credentials.resolve 失败:', String(err?.message ?? err))
  }
}

function markInvalid(ctx, state, { cwd, sessionId }, failure) {
  const hit = effectiveOverride(ctx, state, { sessionId, cwd })
  if (hit.ref === undefined) return
  const ref = hit.ref
  const previous = state.invalid[ref]
  if (previous !== undefined && previous.status === 'invalid' && previous.code === failure?.code) return
  state.invalid[ref] = {
    at: new Date().toISOString(),
    status: 'invalid',
    level: hit.level,
    message: String(failure?.message ?? '').slice(0, 500),
    code: failure?.code,
    httpStatus: failure?.status,
    workspacePath: hit.workspace?.path ?? cwd,
    ...(hit.level === 'session' ? { sessionId } : {}),
  }
  saveState(state)
  log('marked invalid', ref, hit.level, hit.entry?.title)
}

// ─────────────────────────── HTTP 处理 ───────────────────────────

function isTrusted(req) {
  const ip = req.socket?.remoteAddress
  if (!(ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) return false
  const host = req.headers?.host
  if (typeof host !== 'string' || host === '') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  const origin = req.headers?.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const body = await readBody(req)
  if (body === '') return {}
  return JSON.parse(body)
}

/** 一个会话的展示 + 生效情况（供面板与会话进入提醒使用）。 */
async function sessionRow(ctx, state, row, fallbackCwd, index) {
  const sessionId = typeof row?.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : undefined
  if (sessionId === undefined) return undefined
  const selection = modelSelectionOf(row)
  const cwd = typeof row?.cwd === 'string' && row.cwd !== '' ? row.cwd : fallbackCwd
  const ref = sessionRef(sessionId)
  const entry = ref !== undefined ? state.overrides[ref] : undefined
  const directHit = entry !== undefined ? await resolveKey(ctx, ref) : undefined
  const eff = effectiveOverride(ctx, state, { sessionId, cwd }, index)
  const effHit = eff.ref !== undefined ? await resolveKey(ctx, eff.ref) : undefined
  return {
    sessionId,
    title: titleOf(row),
    updatedAt: row?.updatedAt,
    running: row?.running === true,
    blank: row?.blank === true,
    parentSessionId: typeof row?.parentSessionId === 'string' ? row.parentSessionId : undefined,
    cwd,
    provider: selection?.provider,
    model: selection?.model,
    ref,
    configured: entry !== undefined,
    keyMasked: maskKey(directHit?.value),
    overrideProvider: entry?.provider,
    overrideModel: entry?.model,
    level: eff.level,
    effectiveRef: eff.ref,
    effectiveKeyMasked: maskKey(effHit?.value),
    effectiveProvider: eff.entry?.provider,
    effectiveModel: eff.entry?.model,
    effectiveTitle: eff.entry?.title,
    invalid: eff.ref !== undefined ? state.invalid[eff.ref] ?? null : null,
    mismatch: mismatchOf(eff.entry, selection),
    // 搜索通道：该会话所在目录是否勾了「同步搜索 API」，以及本会话是否另有
    // 单独的 key（单独设置永远优先于工作区同步与官方搜索插件里的 key）。
    searchSync: workspaceSynced(state, cwd),
    sessionSearchKey: sessionOverrideRef(state, sessionId) !== undefined,
  }
}

async function workspaceRow(ctx, state, { id, path: dir, title, kind }, rows, claimed, env) {
  // 每个工作区行都要的一份上下文（工作区索引、官方搜索配置、搜索默认 key 是否已配）。
  // 由 snapshot() 统一算一次传进来：panel 打开一次要渲染 20+ 行，每行各算一遍
  // settings.describe() + registry.list() 会把事件循环卡住（0.2.16 实测 /state ≈ 50 s）。
  const index = env?.index
  const web = env?.web ?? currentWeb(ctx)
  const ref = derivedRef(dir)
  const configured = ref !== undefined && state.overrides[ref] !== undefined
  const desc = configured ? await describeKey(ctx, ref) : undefined
  const hit = configured ? await resolveKey(ctx, ref) : undefined
  const sessions = []
  for (const row of rows) {
    const item = await sessionRow(ctx, state, row, dir, index)
    if (item !== undefined) sessions.push(item)
  }
  sessions.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
  if (claimed !== undefined) claimed.add(normPath(dir))
  // 搜索通道：只有新版 Search/Fetch API 才有「同步 / 不同步」的区别（旧 Messages
  // 通道本来就用聊天 key）。这里给出「该工作区的搜索请求实际会用哪把 key」，
  // 让用户勾了复选框之后马上能看到效果，而不用等到搜索失败才发现。
  const synced = state.searchSync?.[normPath(dir)] === true
  const searchDefaultConfigured = env?.searchDefaultConfigured
    ?? (web.apiChannel && (await describeKey(ctx, searchDefaultRefOf(web))).configured === true)
  const searchKeyRef = web.apiChannel
    ? synced
      ? configured
        ? ref
        : DEFAULT_API_KEY_REF
      : searchDefaultConfigured
        ? searchDefaultRefOf(web)
        : fallbackSearchRef(web)
    : web.searchKeyEnv
  const searchKeyMasked = web.apiChannel ? maskKey((await resolveKey(ctx, searchKeyRef))?.value) : undefined
  return {
    id,
    path: dir,
    title: typeof title === 'string' && title !== '' ? title : basename(dir) || dir,
    kind,
    ref,
    configured,
    source: desc?.source,
    writable: desc?.writable !== false,
    keyMasked: maskKey(hit?.value),
    overrideProvider: configured ? state.overrides[ref]?.provider : undefined,
    invalid: ref !== undefined ? state.invalid[ref] ?? null : null,
    exists: typeof dir === 'string' ? existsSync(dir) : false,
    searchSync: synced,
    searchKeyRef,
    searchKeyMasked,
    sessions,
  }
}

/**
 * 侧栏会不会真的显示这一行。
 * 侧栏对「还没发过消息的空会话」（sessionController 的 blank 标记）只显示当前打开的那一个，
 * 其余全部藏起来（另见 lib/client.js 同名判据与 @deepseek-ai/dsh-client-ui-workspace 的
 * sessionVisible）。空目录之所以要按这个判据过滤：见 snapshot() 里 ungrouped 的注释。
 */
function sidebarVisibleRow(row) {
  return row?.blank !== true
}

/** 目录里至少有一个「侧栏会显示」的会话（没有会话的目录不算）。 */
function hasVisibleSession(rows) {
  return Array.isArray(rows) && rows.some((row) => sidebarVisibleRow(row))
}

async function snapshot(ctx, state) {
  const startedAt = Date.now()
  // 官方「网页搜索」配置：每次面板刷新都重读一次（缓存只在请求入口更新，解析路径只读）。
  // 整个 snapshot 只读这一次：下面每行都用 currentWeb(ctx) 拿缓存，不再各自 describe。
  const web = refreshWebCache(ctx)
  // 工作区索引也一样：一次 snapshot 只调一次 registry.list()，行渲染复用同一份快照。
  const index = workspaceIndex(ctx)
  const credentials = ctx.get('credentials')
  const defaultRefName = 'DEEPSEEK_API_KEY'
  const defaultInfo = await describeKey(ctx, defaultRefName)
  const defaultHit = await resolveKey(ctx, defaultRefName)
  const probe = await sessionProbe(ctx)
  const probeMs = Date.now() - startedAt
  const searchDefaultConfigured = web.apiChannel
    && (await describeKey(ctx, searchDefaultRefOf(web))).configured === true
  const rowEnv = { index, web, searchDefaultConfigured }
  const rows = probe.rows
  const byCwd = new Map()
  for (const row of rows) {
    const norm = normPath(row?.cwd)
    if (norm === undefined) continue
    const list = byCwd.get(norm) ?? []
    list.push(row)
    byCwd.set(norm, list)
  }

  const claimed = new Set()
  const workspaces = []
  let workspaceRegistry
  try {
    workspaceRegistry = ctx.get('workspaceRegistry')
  } catch {
    workspaceRegistry = undefined
  }
  for (const entity of safeList(ctx)) {
    let id, dir, title
    try {
      id = entity?.id
      dir = workspacePathOf(workspaceRegistry, entity)
      title = entity?.title
    } catch {
      continue
    }
    if (typeof dir !== 'string' || dir === '') continue
    const norm = normPath(dir)
    workspaces.push(await workspaceRow(ctx, state, { id, path: dir, title, kind: 'workspace' }, byCwd.get(norm) ?? [], claimed, rowEnv))
  }

  // 有覆盖记录、但对应工作区已不在注册表里的（被删掉的工作区）也列出来，方便清理。
  const knownRefs = new Set(workspaces.map((ws) => ws.ref))
  for (const [ref, entry] of Object.entries(state.overrides)) {
    if (knownRefs.has(ref)) continue
    if (entry?.scope === 'session') continue
    const desc = await describeKey(ctx, ref)
    const hit = await resolveKey(ctx, ref)
    workspaces.push({
      id: undefined,
      path: entry.path,
      title: entry.title ?? basename(entry.path ?? '') ?? ref,
      kind: 'orphan',
      ref,
      configured: true,
      source: desc?.source,
      writable: desc?.writable !== false,
      keyMasked: maskKey(hit?.value),
      overrideProvider: entry.provider,
      invalid: state.invalid[ref] ?? null,
      exists: typeof entry.path === 'string' ? existsSync(entry.path) : false,
      sessions: [],
    })
  }

  // 未注册成工作区、但确实有会话的目录（侧栏的「未分组」）：也能单独给会话配 key。
  // 注意：**不在这里过滤**。侧栏对一个目录显不显示，取决于「目录里有没有它真的显示出来的
  // 会话」，而「空会话只显示当前打开的那一个」这条规则只有浏览器端知道（会话 store 的
  // retainedBy.mainView）。宿主这边只把目录和 blank 标记原样发出去，由 lib/client.js 按
  // 同一个判据决定列不列 —— 以前面板会冒出侧栏上并不存在的「未分组目录」（用户实测：
  // E:\web 与插件自己的目录，各自只有一个还没说过话的空会话）。
  const ungrouped = []
  const hiddenBlankDirs = []
  for (const [norm, list] of byCwd) {
    if (claimed.has(norm)) continue
    const dir = typeof list[0]?.cwd === 'string' ? list[0].cwd : norm
    // 诊断用：这个目录里一个「真实会话」都没有（界面把它藏起来，但用户能看到原因）。
    if (!hasVisibleSession(list)) hiddenBlankDirs.push(dir)
    ungrouped.push(await workspaceRow(ctx, state, { id: undefined, path: dir, title: basename(dir) || dir, kind: 'directory' }, list, undefined, rowEnv))
  }

  // 会话级覆盖总览（含已不在列表里的会话，便于清理）。
  const seenSessions = new Set()
  for (const group of [...workspaces, ...ungrouped]) {
    for (const session of group.sessions) seenSessions.add(session.sessionId)
  }
  const sessionOverrides = []
  for (const [ref, entry] of Object.entries(state.overrides)) {
    if (entry?.scope !== 'session') continue
    const hit = await resolveKey(ctx, ref)
    sessionOverrides.push({
      ref,
      sessionId: entry.sessionId,
      title: entry.title,
      keyMasked: maskKey(hit?.value),
      provider: entry.provider,
      model: entry.model,
      at: entry.at,
      invalid: state.invalid[ref] ?? null,
      visible: seenSessions.has(entry.sessionId),
    })
  }

  // ── 搜索 / 抓取通道总览 ──────────────────────────────────────────────
  // 上面的 refreshWebCache() 已经把官方配置读到 web 里了，这里直接复用。
  const searchKeyRef = web.searchKeyEnv
  const searchKeyInfo = await describeKey(ctx, searchKeyRef)
  const searchKeyHit = await resolveKey(ctx, searchKeyRef)
  const searchDefaultRef = searchDefaultRefOf(web)
  const officialRef = officialSearchRef(web)
  const defaultSearchInfo = await describeKey(ctx, searchDefaultRef)
  const defaultSearchHit = await resolveKey(ctx, searchDefaultRef)
  const syncPaths = Object.keys(state.searchSync ?? {}).filter((key) => state.searchSync[key] === true)
  const warnings = await searchWarnings(ctx, state, web)
  const auxiliary = auxiliarySummary(ctx)

  const totalMs = Date.now() - startedAt
  return {
    ok: true,
    pluginVersion: PLUGIN_VERSION,
    hostVersion: HOST_VERSION,
    storeVersion: STATE_VERSION,
    // 面板卡顿排查用：会话探针（宿主 list 一次要扫所有会话）与整行的耗时。
    timings: { probeMs, rowsMs: Math.max(0, totalMs - probeMs), totalMs },
    sessionProbe: {
      available: probe.available,
      count: probe.count,
      withoutCwd: probe.withoutCwd ?? 0,
      subagents: probe.subagents ?? 0,
      error: probe.error,
      samples: probe.samples ?? [],
      shape: probe.shape,
      source: probe.source,
    },
    workspacePathSample: workspaces.slice(0, 5).map((ws) => ws.path),
    defaultRef: {
      ref: defaultRefName,
      configured: defaultInfo.configured === true,
      source: defaultInfo.source,
      writable: defaultInfo.writable !== false,
      keyMasked: maskKey(defaultHit?.value),
      error: defaultInfo.error,
    },
    providers: providerList(ctx),
    interceptableRefs: [...interceptableRefs(ctx, state)],
    workspaceCount: index.size,
    credentialsAvailable: credentials !== undefined,
    sessionListAvailable: probe.available,
    sessionControllerAvailable: sessionListAvailable(ctx),
    statePath: stateFilePath(),
    workspaces,
    ungrouped,
    // 诊断：这些未分组目录里只有空会话，界面按侧栏语义会把它藏起来（不直接从这里删，
    // 因为「当前打开的空会话」要显示，而这件事只有浏览器端知道）。
    hiddenBlankDirs,
    sessionOverrides,
    // 搜索 / 抓取通道：官方「设置 → 插件 → 网页搜索」里的配置 + 本插件怎么参与。
    // 面板据此显示通道、生效 key 与提醒；不暴露任何明文。
    search: {
      // 'billing' = 0.2.2-rc.2 起的计费方式模型；'ref' = 旧版 apiKeyEnv 指针模型。
      mode: web.mode ?? 'ref',
      billing: { search: web.searchBilling, fetch: web.fetchBilling },
      ownSearchRef: web.ownSearchRef,
      ownFetchRef: web.ownFetchRef,
      // 实验性「统一搜索 key」：把官方 searchApiKeyEnv 指向插件自有 ref。
      unified: web.mode === 'billing' && web.searchKeyEnv === SEARCH_DEFAULT_REF,
      channel: web.apiChannel ? 'api' : 'messages',
      apiChannel: web.apiChannel,
      searchProvider: web.searchProvider,
      fetchProvider: web.fetchProvider,
      baseURL: web.baseURL,
      count: web.count,
      keyRef: searchKeyRef,
      keyRefConfigured: searchKeyInfo.configured === true,
      keyMasked: maskKey(searchKeyHit?.value),
      keySource: searchKeyInfo.source,
      keyWritable: searchKeyInfo.writable !== false,
      literalKey: web.searchLiteralKey !== undefined,
      // 面板自己持有的「搜索默认 key」。它落在哪个 ref 取决于官方页：
      // 官方还指向聊天那把时用插件自有的 SEARCH_DEFAULT_REF，否则直接用官方那个 ref（两处同源）。
      defaultRef: searchDefaultRef,
      defaultConfigured: defaultSearchInfo.configured === true,
      // 官方网页搜索页绑定的 ref（它的 API Key 输入框写的就是这个 ref）。
      officialRef,
      officialShared: officialRef === DEFAULT_API_KEY_REF,
      // 插件自有 ref：官方仍共用聊天 key 时「同步到官方设置」会把它指过去。
      ownedRef: SEARCH_DEFAULT_REF,
      ownedConfigured: (await describeKey(ctx, SEARCH_DEFAULT_REF)).configured === true,
      defaultKeyMasked: maskKey(defaultSearchHit?.value),
      defaultSource: defaultSearchInfo.source,
      defaultWritable: defaultSearchInfo.writable !== false,
      syncCount: syncPaths.length,
      syncPaths,
      warnings,
    },
    // 0.4.0：辅助任务的预期路由与账号令牌提示（结构化，前端按 code 本地化）。
    auxiliary,
  }
}

function safeList(ctx) {
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return []
    return registry.list() ?? []
  } catch {
    return []
  }
}

/** 解析请求里的配置目标（会话级 or 工作区级）→ 稳定的凭据 ref。 */
function targetOf(body) {
  const scope = body?.scope === 'session' ? 'session' : 'workspace'
  if (scope === 'session') {
    const sessionId = typeof body?.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
    if (sessionId === undefined) return { error: '缺少 sessionId' }
    const ref = sessionRef(sessionId)
    if (ref === undefined) return { error: '无法为该会话生成凭据引用' }
    return {
      scope,
      sessionId,
      ref,
      path: typeof body?.path === 'string' && body.path !== '' ? body.path : undefined,
    }
  }
  const dir = typeof body?.path === 'string' ? body.path : undefined
  if (dir === undefined || dir === '') return { error: '缺少 path' }
  const ref = derivedRef(dir)
  if (ref === undefined) return { error: '无法为该路径生成凭据引用' }
  return { scope, ref, path: dir }
}

/**
 * 「点进某个会话」时的判定：算出该会话当前生效的那把 key，
 * 以及它是否失效 / 是否与当前会话的 provider 不匹配。
 * 只报告，绝不修改任何配置——决定权留给用户。
 */
async function checkSession(ctx, state, params) {
  const sessionId = params.get('sessionId') ?? undefined
  const activeSid = activeSessionId(ctx)
  const sid = sessionId !== undefined && sessionId !== '' ? sessionId : activeSid
  let cwd = params.get('path') ?? undefined
  let selection
  let title
  if (sid !== undefined) {
    const rows = await sessionSummaries(ctx)
    const row = rows.find((item) => item?.sessionId === sid)
    if (row !== undefined) {
      if (typeof row.cwd === 'string' && row.cwd !== '') cwd = row.cwd
      selection = modelSelectionOf(row)
      title = titleOf(row)
    }
  }
  // 会话没出现在宿主列表里时（sessionController 空列表、冷会话未装载等），
  // 用 live 会话服务补 cwd 与模型选择 —— 否则进入会话时的提醒会静默失效。
  if (sid !== undefined && (cwd === undefined || selection === undefined)) {
    const live = liveSessionInfo(ctx, sid)
    if (cwd === undefined && live?.cwd !== undefined) cwd = live.cwd
    if (selection === undefined && live?.selection !== undefined) selection = live.selection
  }
  if (cwd === undefined) cwd = activeCwd(ctx)
  const eff = effectiveOverride(ctx, state, { sessionId: sid, cwd })
  const hit = eff.ref !== undefined ? await resolveKey(ctx, eff.ref) : await resolveKey(ctx, 'DEEPSEEK_API_KEY')
  const invalid = eff.ref !== undefined ? state.invalid[eff.ref] ?? null : null
  const mismatch = mismatchOf(eff.entry, selection)
  const defaultRefName = 'DEEPSEEK_API_KEY'
  const defaultInfo = await describeKey(ctx, defaultRefName)
  const sessionEntry = sid !== undefined ? state.overrides[sessionRef(sid)] : undefined
  const ws = locateWorkspace(ctx, cwd)
  const wsRef = ws !== undefined ? derivedRef(ws.path) : undefined
  const searchState = await searchStateOf(ctx, state, { sessionId: sid, cwd })
  return {
    ok: true,
    sessionId: sid ?? null,
    title: title ?? null,
    cwd: cwd ?? null,
    provider: selection?.provider ?? null,
    model: selection?.model ?? null,
    level: eff.level,
    ref: eff.ref ?? null,
    overrideTitle: eff.entry?.title ?? null,
    keyMasked: maskKey(hit?.value),
    keyConfigured: hit?.value !== undefined && hit.value !== '',
    overrideProvider: eff.entry?.provider ?? null,
    overrideModel: eff.entry?.model ?? null,
    invalid,
    mismatch,
    needsAttention: invalid !== null || mismatch !== null,
    sessionScope: {
      configured: sessionEntry !== undefined,
      ref: sid !== undefined ? sessionRef(sid) : null,
    },
    workspaceScope: {
      configured: wsRef !== undefined && state.overrides[wsRef] !== undefined,
      ref: wsRef ?? null,
      path: ws?.path ?? cwd ?? null,
      title: ws?.title ?? null,
    },
    defaultRef: { ref: defaultRefName, configured: defaultInfo.configured === true },
    providers: providerList(ctx),
    // 搜索通道：进会话时若搜索配置有问题，界面要能立刻提醒（而不是等到搜索失败）。
    search: searchState,
  }
}

/** 进会话提醒用的搜索通道摘要（不含明文 key）。 */
async function searchStateOf(ctx, state, { sessionId, cwd }) {
  // 面板/会话入口不是热路径，但也没必要每次 describe：缓存由请求入口与设置事件维护。
  const web = currentWeb(ctx)
  const sync = workspaceSynced(state, cwd)
  if (!web.apiChannel) {
    const idle = web.apiLiteralKey !== undefined
      || (web.apiKeyEnv !== DEFAULT_API_KEY_REF && (await describeKey(ctx, web.apiKeyEnv)).configured === true)
    return { channel: 'messages', apiChannel: false, sync, leftoverKey: idle }
  }
  return {
    channel: 'api',
    apiChannel: true,
    sync,
    ref: await searchRefFor(ctx, state, { sessionId, cwd, web }),
    sessionOwnKey: sessionOverrideRef(state, sessionId) !== undefined,
    keyConfigured: (await describeKey(ctx, await searchRefFor(ctx, state, { sessionId, cwd, web }))).configured === true,
  }
}

async function handle(ctx, state, req, res) {
  // 每个请求进来先刷新一次网页搜索配置：解析热路径只读缓存。
  refreshWebCache(ctx)
  // 看门狗：任何一次 await 卡住都不该让面板/测试按钮一直转圈。
  const watchdog = setTimeout(() => {
    if (res.writableEnded === true) return
    try {
      res.writeHead(504, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: '面板请求超时（8 秒）：DSH 的某个服务没有响应' }))
    } catch {
      /* 已经写过了就忽略 */
    }
  }, 8000)
  watchdog.unref?.()
  if (typeof res.on === 'function') res.on('close', () => clearTimeout(watchdog))
  if (!isTrusted(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    res.writeHead(400)
    res.end('bad request')
    return
  }
  const pathname = url.pathname
  const method = req.method ?? 'GET'

  try {
    if (pathname === `${API_BASE}/state` && method === 'GET') {
      sendJson(res, 200, await snapshot(ctx, state))
      return
    }

    // 0.4.0：按工作区/会话的 token 用量与可选费用估算。与 /state 分开，
    // 避免每次打开主面板都扫描一次全量会话的用量投影。
    if (pathname === `${API_BASE}/stats` && method === 'GET') {
      sendJson(res, 200, await billingStats(ctx, state))
      return
    }

    if (pathname === `${API_BASE}/pricing` && method === 'POST') {
      const body = await readJson(req)
      const parsed = parsePricingPatch(body, state.pricing)
      if (parsed.error !== undefined) {
        sendJson(res, 400, { ok: false, error: parsed.error })
        return
      }
      state.pricing = parsed.pricing
      saveState(state)
      log('pricing updated')
      sendJson(res, 200, await billingStats(ctx, state))
      return
    }

    if (pathname === `${API_BASE}/resolve` && method === 'GET') {
      const cwd = activeCwd(ctx)
      const sessionId = activeSessionId(ctx)
      const eff = effectiveOverride(ctx, state, { sessionId, cwd })
      const ws = locateWorkspace(ctx, cwd)
      sendJson(res, 200, {
        ok: true,
        activeCwd: cwd ?? null,
        activeSessionId: sessionId ?? null,
        workspace: ws ?? null,
        sessionRef: sessionId !== undefined ? sessionRef(sessionId) : null,
        level: eff.level,
        overrideRef: eff.ref ?? null,
        overrideTitle: eff.entry?.title ?? null,
        overrideActive: eff.ref !== undefined,
        interceptableRefs: [...interceptableRefs(ctx, state)],
      })
      return
    }

    // 客户端「点进某个会话」时问一次：这把 key 需要提醒吗？（绝不改 key）
    if (pathname === `${API_BASE}/check` && method === 'GET') {
      sendJson(res, 200, await checkSession(ctx, state, url.searchParams))
      return
    }

    if (pathname === `${API_BASE}/set` && method === 'POST') {
      const body = await readJson(req)
      const key = typeof body.key === 'string' ? body.key.trim() : ''
      // 搜索默认 key：不是「某个目录/会话」的覆盖。
      // 它写在「官方网页搜索页绑定的那个 ref」上 —— 官方页的 API Key 输入框写的就是这个 ref，
      // 于是面板和官方页改的是同一把 key，不会各存一份。官方还指向聊天那把（DEEPSEEK_API_KEY）时，
      // 先把两套搜索插件的 apiKeyEnv 改到插件自有 ref，再写值。
      if (body.scope === 'search-default') {
        const web = refreshWebCache(ctx)
        const official = officialSearchRef(web)
        const needsBind = official === DEFAULT_API_KEY_REF
        const target = needsBind ? SEARCH_DEFAULT_REF : official
        // 只要求同步（不改 key）：用于「key 已经存过，但官方页还看不到」的一键修复。
        if (body.adopt === true) {
          const bound = await bindOfficialSearchRef(ctx, SEARCH_DEFAULT_REF)
          saveState(state)
          sendJson(res, 200, { ok: true, adopted: true, bound, ...(await snapshot(ctx, state)) })
          return
        }
        if (body.useDefault === true || key === '') {
          await clearKey(ctx, target)
          if (needsBind) await clearKey(ctx, SEARCH_DEFAULT_REF)
          delete state.invalid[target]
          delete state.invalid[SEARCH_DEFAULT_REF]
          saveState(state)
          sendJson(res, 200, { ok: true, cleared: true, ...(await snapshot(ctx, state)) })
          return
        }
        let bound = { ok: true, changed: [], skipped: true }
        if (needsBind) bound = await bindOfficialSearchRef(ctx, SEARCH_DEFAULT_REF)
        await storeKey(ctx, target, key)
        delete state.invalid[target]
        saveState(state)
        sendJson(res, 200, { ok: true, bound, ...(await snapshot(ctx, state)) })
        return
      }
      const target = targetOf(body)
      if (target.error !== undefined) {
        sendJson(res, 400, { ok: false, error: target.error })
        return
      }
      if (body.useDefault === true || key === '') {
        await clearKey(ctx, target.ref)
        delete state.overrides[target.ref]
        delete state.invalid[target.ref]
        saveState(state)
        sendJson(res, 200, { ok: true, cleared: true, ...(await snapshot(ctx, state)) })
        return
      }
      await storeKey(ctx, target.ref, key)
      state.overrides[target.ref] = {
        ref: target.ref,
        scope: target.scope,
        path: target.path,
        ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
        title: typeof body.title === 'string' && body.title !== '' ? body.title : undefined,
        ...(typeof body.provider === 'string' && body.provider !== '' ? { provider: body.provider } : {}),
        ...(typeof body.model === 'string' && body.model !== '' ? { model: body.model } : {}),
        at: new Date().toISOString(),
      }
      delete state.invalid[target.ref]
      saveState(state)
      sendJson(res, 200, { ok: true, ...(await snapshot(ctx, state)) })
      return
    }

    if (pathname === `${API_BASE}/test` && method === 'POST') {
      const body = await readJson(req)
      const web = refreshWebCache(ctx)
      const channel = body.channel === 'search' ? 'search' : 'chat'
      let key = typeof body.key === 'string' && body.key.trim() !== '' ? body.key.trim() : undefined
      let sourceRef = typeof body.ref === 'string' && body.ref !== '' ? body.ref : undefined
      if (key === undefined) {
        if (sourceRef === undefined) {
          if (body.scope === 'search-default') {
            sourceRef = searchDefaultRefOf(web)
          } else if (body.scope === 'session') {
            const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
            const cwd = typeof body.path === 'string' && body.path !== '' ? body.path : activeCwd(ctx)
            sourceRef = channel === 'search'
              ? await searchRefFor(ctx, state, { sessionId, cwd, web })
              : (sessionId === undefined ? undefined : sessionRef(sessionId))
          } else if (channel === 'search') {
            const dir = typeof body.path === 'string' && body.path !== '' ? body.path : undefined
            sourceRef = await searchRefFor(ctx, state, { cwd: dir, web })
          } else {
            const dir = typeof body.path === 'string' ? body.path : undefined
            const overrideRef = dir !== undefined && dir !== '' ? derivedRef(dir) : undefined
            sourceRef = overrideRef !== undefined && state.overrides[overrideRef] !== undefined ? overrideRef : undefined
          }
        }
        if (sourceRef === undefined) sourceRef = DEFAULT_API_KEY_REF
        const hit = await resolveKey(ctx, sourceRef)
        key = hit?.value
      }
      if (typeof key !== 'string' || key === '') {
        const hint = channel === 'search'
          ? `（ref=${sourceRef ?? '未知'}；新版 Web 搜索 API 已启用但该 ref 没有值，搜索会直接失败）`
          : `（ref=${sourceRef ?? '未知'}）`
        sendJson(res, 400, { ok: false, error: `没有可测试的 key${hint}` })
        return
      }
      const result = channel === 'search' ? await probeSearch(ctx, state, key, web) : await probeKey(ctx, key)
      const isOverrideRef = sourceRef !== undefined && state.overrides[sourceRef] !== undefined
      if (result.verdict === 'invalid') {
        if (isOverrideRef) {
          state.invalid[sourceRef] = {
            at: new Date().toISOString(),
            status: 'invalid',
            level: state.overrides[sourceRef]?.scope ?? 'workspace',
            message: result.detail,
            workspacePath: state.overrides[sourceRef]?.path,
            ...(state.overrides[sourceRef]?.sessionId === undefined ? {} : { sessionId: state.overrides[sourceRef].sessionId }),
          }
          saveState(state)
          result.marked = sourceRef
        }
      } else if (result.verdict === 'ok' && isOverrideRef && state.invalid[sourceRef] !== undefined) {
        // 测试通过 = 这把 key 现在可用，顺手把失效标记摘掉。
        delete state.invalid[sourceRef]
        saveState(state)
        result.unmarked = sourceRef
      }
      sendJson(res, 200, { ok: true, test: result, keyMasked: maskKey(key), keyTail: maskTail(key) })
      return
    }

    if (pathname === `${API_BASE}/search-unified` && method === 'POST') {
      const body = await readJson(req)
      const web = refreshWebCache(ctx)
      if (web.mode !== 'billing') {
        sendJson(res, 400, { ok: false, error: '当前宿主还是旧版搜索配置，不支持该实验功能' })
        return
      }
      const enabled = body.enabled !== false
      if (enabled) {
        const key = typeof body.key === 'string' ? body.key.trim() : ''
        if (key === '') {
          sendJson(res, 400, { ok: false, error: '请先填写一把搜索 key' })
          return
        }
        await storeKey(ctx, SEARCH_DEFAULT_REF, key)
        const updated = await updateSearchApiSettings(ctx, {
          searchApiKeyEnv: SEARCH_DEFAULT_REF,
          fetchApiKeyEnv: SEARCH_DEFAULT_REF,
        })
        if (updated.ok !== true) {
          sendJson(res, 500, { ok: false, error: `写入官方搜索配置失败：${updated.reason}` })
          return
        }
      } else {
        const updated = await updateSearchApiSettings(ctx, { searchApiKeyEnv: '', fetchApiKeyEnv: '' })
        if (updated.ok !== true) {
          sendJson(res, 500, { ok: false, error: `写入官方搜索配置失败：${updated.reason}` })
          return
        }
      }
      webCache = undefined
      refreshWebCache(ctx)
      log(`unified search key ${enabled ? 'on' : 'off'}`)
      sendJson(res, 200, { ok: true, enabled, ...(await snapshot(ctx, state)) })
      return
    }

    if (pathname === `${API_BASE}/search-sync` && method === 'POST') {
      const body = await readJson(req)
      const dir = typeof body.path === 'string' ? body.path : undefined
      if (dir === undefined || dir === '') {
        sendJson(res, 400, { ok: false, error: '缺少 path' })
        return
      }
      const norm = normPath(dir)
      if (norm === undefined) {
        sendJson(res, 400, { ok: false, error: '无法规范化该路径' })
        return
      }
      const enabled = body.enabled !== false
      if (enabled) state.searchSync[norm] = true
      else delete state.searchSync[norm]
      saveState(state)
      log(`search sync ${enabled ? 'on' : 'off'}: ${dir}`)
      sendJson(res, 200, { ok: true, enabled, ...(await snapshot(ctx, state)) })
      return
    }

    if (pathname === `${API_BASE}/clear-flag` && method === 'POST') {
      const body = await readJson(req)
      let ref = typeof body.ref === 'string' && body.ref !== '' ? body.ref : undefined
      if (ref === undefined) {
        const target = targetOf(body)
        if (target.error === undefined) ref = target.ref
      }
      if (ref !== undefined) {
        delete state.invalid[ref]
        saveState(state)
      }
      sendJson(res, 200, { ok: true, ...(await snapshot(ctx, state)) })
      return
    }

    res.writeHead(404)
    res.end('not found')
  } catch (err) {
    sendJson(res, 500, { ok: false, error: String(err?.message ?? err) })
  }
}
