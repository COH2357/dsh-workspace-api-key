# dsh-workspace-api-key

[English](README.md) | 中文

一个 DeepSeek Harness 插件：为每个工作区——必要时也可以为单个会话——单独绑定一把 DeepSeek API key。

DSH 只从一个全局凭据 ref（默认 `DEEPSEEK_API_KEY`）解析 DeepSeek key，于是所有工作区的所有会话花的都是同一把 key。这个插件加了一个面板，让单个工作区、甚至单个会话可以用自己的 key，这样一把 key 的花费就只落在你指定的会话上。没有单独配置的层级继续用上层设置：

```
会话 key  →  工作区 key  →  系统默认
```

## 你会得到

- **一行侧栏入口**，叫「API Key 分配」，紧跟在宿主自己的「插件」行下方，点开是全宽页面。
- **按工作区配置的 key** —— 列出 `workspaceRegistry` 服务里注册的全部工作区，各自一个 key 输入框。
- **按会话配置的 key** —— 每个工作区行可以展开（默认折叠），列出该目录下的会话，每个会话有自己的 key；从上层继承的会话会如实标注层级，而不是假装自己配了 key。
- **系统默认卡片** —— 当前生效的 ref、值的来源（`file`、`env` 等）以及打码后的值。
- **测试连接** —— 用该 key 真发一次 `POST <baseURL>/messages`（`max_tokens: 1`），返回 `ok`、`invalid`、`quota`、`rate-limit` 或 `unreachable`；测试成功会顺手清掉失效标记。
- **key 失效提醒** —— 401/403 把绑定的 key 标为 `invalid`，402 标为 `quota`，429 标为 `rate-limit`。当你点进一个生效 key 已失效的会话时，覆盖层会说明情况，并给出**去配置**、**改用上层设置**或**稍后**。
- **不匹配提醒** —— 如果绑 key 时记下的是某个服务商（比如 `deepseek-official`），而该会话现在跑在另一个服务商上，点进这个会话时会提醒你，因为那次请求会拿着对方不认的 key 发出去。
- **绝不悄悄换 key** —— 两种提醒都不会改动实际使用的 key，决定权始终在你手上；自动替换会直接破坏「按会话分离计费」这个初衷。
- **一键回退** —— 清空会话条目回到工作区 key，清空工作区条目回到系统默认。
- **搜索默认 key 单独一把** —— 「搜索默认 key」卡片把这把 key 绑到 `DEEPSEEK_API_KEY_SEARCH`，于是搜索可以和聊天分开计费：会话自己的 key 最优先，其次勾了同步的工作区走聊天层级，再次是这把搜索默认 key，最后才是官方搜索页里配的那把。
- **接管官方搜索 key 设置（先有 key 才接管）** —— 启动时若已启用新版 Web 搜索 API，插件把官方 `web-deepseek-api` / `web-search-deepseek` 条目的 `apiKeyEnv` 指到 `DEEPSEEK_API_KEY_SEARCH`（只改这一个指向，永远不动 key 内容）。此后「设置 → 插件 → 网页搜索」里填的就是本面板这把搜索 key，既不会再顶掉聊天 key，也不存在第二处藏搜索 key 的地方。还没配搜索 key 时，官方条目继续指着聊天那把，所以升级不会让 `web_search` 直接失效，面板会如实提醒「搜索暂时和聊天共用一把 key」。
- **每个工作区一个搜索开关** —— 每个工作区行上都有「同步搜索 API」复选框。勾选后，该目录下会话发出的 `web_search` / `web_fetch` 请求改用它们聊天时用的那把 key（会话 → 工作区 → 系统默认）；不勾选则继续用官方「设置 → 插件 → 网页搜索」里配置的那把 key。会话自己配了 key 时永远优先，所以「工作区同步、会话单独设置」花的是会话那把 key，而不是搜索默认 key。
- **在失败之前就提醒的搜索告警** —— 配了搜索 key 但没打开「启用新版 Web 搜索 API」，或者新版 API 打开了但它的 key ref 是空的，面板会显示提醒条，点进会话时的覆盖层也会用一句可直接照做的话说明；当生效的搜索通道不是新版 API 时，覆盖层不会拿搜索问题打扰你。
- *（上面四条搜索能力只适用于旧版宿主。DSH >= `0.2.2-rc.2` 把搜索/获取改成了「计费方式」，旧字段不再生效；新版宿主上的行为见「宿主版本兼容」。）*
- **使用说明** —— 面板顶部有「使用说明」，推荐两把 key 分工：聊天默认用 `default`，搜索默认用 `search-default`，两份预算互不干扰；里面还画了层级，并列出了会触发提醒的几种情况。
- **面板入口也能从设置里找回来** —— 「设置 → API Key 分配」里还有一个「打开 API Key 分配面板」按钮：侧栏图标被取消固定时，点它就能回到这里；那里也写明了「更多」菜单和刷新页面两条找回途径。
- **界面跟随 DSH 语言** —— 面板跟随 `@deepseek-ai/dsh-client-locale`：Web 界面是英文时显示英文，是中文时保持中文；宿主半边返回的提示（连接测试详情、搜索提醒）也在浏览器半边翻译，界面不会中英混排。
- **辅助模型与计费提示（0.4.0+）** —— 主面板新增「辅助模型与计费」卡片，列出会话标题、翻译、时间线报告、自动审查当前预期走哪条凭据路线。若自动候选首选 `deepseek-account`，会提示：账号路由可用时这些请求走账号令牌，不经过本插件，无法按工作区 / 会话的 API key 隔离计费。插件只提示，不会替你改辅助模型设置。
- **用量与计费统计（0.4.0+，设置里的二级菜单）** —— 「设置 → API Key 分配」现在有两个二级页：「常规与入口」和「用量与计费统计」。统计页按工作区 / 会话汇总全部时间累计的 token（未缓存输入、缓存读、缓存写、输出、合计），显示当前生效 key 的掩码，并可在你填写单价后估算费用。单价按每百万 tokens、由你配置默认价与可选的模型专属价；未定价时费用显示 `—`，绝不伪造金额。数据来自宿主 token meter 的 `tokenUsage` 投影，**不是供应商账单**。

## 宿主版本兼容（0.3.0 起）

插件按**宿主能力**切换界面，不猜版本号：`web-deepseek-api` 的设置里出现 `searchBilling` / `fetchBilling` 字段，就按新版宿主（DSH >= `0.2.2-rc.2`）处理，否则按旧版处理。

- **新版宿主**：主面板只保留一张「搜索与获取」卡片，说明官方设置页已经接管搜索 key，显示当前的搜索/获取计费方式，并提供「打开官方搜索设置」按钮（点击后切到插件面板的「网页搜索与获取」页）。旧版的「搜索默认 key」卡片、「同步搜索 API」开关、「搜索生效 key」提示和三类搜索告警全部隐藏——`apiKeyEnv` 在新版里已不再生效，继续展示只会让人误配。计费方式为「DeepSeek API Key」时，搜索解析的是 `DEEPSEEK_API_KEY`，因此会自动跟随上面讲的会话 → 工作区 → 系统默认级联；计费方式为「已登录的 DeepSeek 账号」时走账号令牌，插件无法覆盖，卡片会如实提示。
- **旧版宿主**：0.2.x 的行为原样保留（搜索默认 key、接管 `apiKeyEnv`、工作区同步开关、搜索告警）。
- **宿主版本**：`/wsk-api/state` 里的 `hostVersion` 是尽力而为读出来的——从能解析到的 `@deepseek-ai/dsh` 的 `package.json` 取 `version`；桌面版宿主打在 asar 里读不到时返回空，设置页显示「未知」。所以兼容性判断始终以设置字段为准，版本号只用于展示。
- **实验性「统一搜索 key」**（只在「设置 → API Key 分配」，不放进主面板）：开启后插件把官方 `searchApiKeyEnv` / `fetchApiKeyEnv` 指向 `DEEPSEEK_API_KEY_SEARCH`，并把这把 key 存进凭据服务，于是所有会话、工作区的 `web_search` / `web_fetch` 都用它（优先于会话/工作区 key）；关闭时清空这两个字段，回到官方计费方式。它需要新版宿主，旧版宿主调用会返回 400。

## DSH 0.4.0 适配（0.4.0 起）

DSH 0.4.0-rc.1 把 DeepSeek API Key 的授权收拢到新的 `deepseekAuth` 服务，但最终仍然通过 `credentials.resolve(ref)` 读取凭据，所以本插件在 DeepSeek API 路由上的按工作区 / 会话映射继续有效；网页搜索的 `searchBilling` / `fetchBilling` / `searchApiKeyEnv` 形状也没有变化，旧适配不需要改。

新宿主带来两类辅助任务上下文问题，0.4.0 的处理是：

- **按 `options.sessionId` 桥接模型流**：插件监听全局 `llm/stream` waterfall，并用 `AsyncLocalStorage` 固定这次请求的会话。返回的流迭代器在每次 `next()` / `return()` / `throw()` 时都恢复该上下文，因此真正取 key 的异步代码（包括适配器内部的 generator）仍落在正确的会话上。没有 `sessionId` 的调用保持原行为。
- **翻译服务单独桥接**：`translator.translate(spec)` 有 `spec.sessionId`，它构造的 LLM options 却没有 `sessionId`，而且由 Host 服务直接调用，不在 Agent 回合的 initiator 作用域内。插件包装 `translator.translate`：有 live Agent 时用 `agents.withInitiator` 建立官方上下文，冷会话则靠插件自己的会话 ALS；两者都保留原来的 `this` 与返回值。冷会话缺少目录时，按 sessionId 从 `sessionQuery` 精确读取持久化 header 的 `cwd`。
- **辅助模型路由提示**：辅助模型「自动」候选默认先试 `deepseek-account`，再试 `deepseek-official`。账号路由用账号令牌，不经过 `credentials.resolve`，插件无法覆盖。主面板因此显示每项辅助任务的预期路线；自动候选首选账号时给出提示，并说明要按工作区 key 计费需到「设置 → 模型」把共用辅助模型改为 DeepSeek API，或把任务设为使用主模型 / 指定 `deepseek-official`。

0.4.0 仍只收集 `registration.adapter.dependencies.options().apiKeyEnv`（官方 DeepSeek 适配器）与默认 ref。通过「添加模型提供商」配置的 pi-ai 自定义 provider 没有 `dependencies` 这一形状，因此不会被按工作区拦截；如果它的 `apiKeyEnv` 恰好也叫 `DEEPSEEK_API_KEY`，却可能被本插件的工作区覆盖影响。这属于 0.4.0 的已知边界，完整的 provider 维度隔离留到后续版本；不要把工作区的 DeepSeek Key 用于非 DeepSeek 的自定义 provider。

### 0.4.1 修复

- **工作区误识别（0.4.0 的回归）**：0.4.0-rc.1 的 `WorkspaceEntity` 不再暴露 `path`，目录改由 `defaultEnvironmentId` 指向的环境资源保存。0.4.0 只读 `entity.path`，结果所有已注册工作区都被过滤掉——面板出现「工作区 0」，已有工作区覆盖被列进「已失效的配置」，会话全部落到「未分组目录」。0.4.1 改为通过 `registry.environments.mainDirectory(entity.defaultEnvironmentId)` 取主目录，并保留旧版 `entity.path` 兼容。
- **失效配置标签**：目录仍然存在、只是不再注册为工作区时显示「未注册工作区」；只有目录真的不存在才显示「目录已不存在」。
- **统计页排版**：表格改成「工作区 / 会话 + Token 明细 + 合计 + 估算费用」四列；每个会话的 Token 明细用 2×2 小格展示（未缓存输入、缓存读、缓存写、输出），数字列使用等宽字体且不换行，窄屏可横向滚动。设置页也补上了与主面板一致的 `.wsk` 样式根节点，标签、卡片和按钮不再丢失主题样式。

## 实现方式

宿主半边（`lib/index.js`）：

- 每个进程包装一次 `credentials.resolve`（通过 `ctx.effect` 在卸载时还原），而不是去注册第二个同名服务或第二条 provider 路由——对一个已被占用的名字，cordis 不允许这两者；
- 从 `agents.currentInitiator()?.session` 取当前会话的目录与 id：agent loop 把整个回合跑在那个异步作用域里，所以解析凭据时这两个值都拿得到，解析器据此选中「有 key 的最具体层级」；
- 0.4.0 起还会从 `llm/stream` 的 `options.sessionId` 建立插件自己的会话桥接（见上一节），并在 `translator.translate` 层面补上翻译服务的会话上下文；两者都只操作上下文与迭代器，不读取设置、不缓存凭据，不进入 `describe` / `resolve` 递归；
- 把该目录与 `workspaceRegistry.list()` 做规范化后比对（绝对化、去掉尾部分隔符、Windows 折大小写）；
- 由每一层派生出稳定的 ref —— 工作区是 `DEEPSEEK_API_KEY_WS_<sha1(规范化路径) 前 16 位十六进制大写>`，会话是 `DEEPSEEK_API_KEY_SS_<sha1(会话 id) 前 16 位十六进制大写>`（会话 id 含 `-`，不能直接当 ref 名）——通过凭据服务写入 key，并返回这个 ref 的值；
- 只改写 provider 真正会读的 ref：默认 ref、每个适配器配置的 `apiKeyEnv`，以及插件自己生成的 ref；其它 ref 原样透传；
- 把「搜索请求」和「聊天请求」分开——**按 ref 分辨，而不是包住 web 服务**。官方新版 Search/Fetch API 自己解析 key，用的是 `web-deepseek-api.apiKeyEnv` 指向的凭据；本插件在启动时（以及面板每次保存搜索 key 时）把它指到插件自有的 `DEEPSEEK_API_KEY_SEARCH`，于是只看 ref 就能认出「这是搜索在要 key」：聊天永远不会解析这个 ref。0.2.15 起删掉了原先「把 `ctx.web.search` / `ctx.web.fetch` 包进 `AsyncLocalStorage`」的做法——包住 web 服务可能让 `web_search` / `web_fetch` 一直挂到工具 30/60 秒预算耗尽（连 `http://127.0.0.1:1/` 这种必然立刻失败的地址也一样挂）。规则本身没变：先看会话自己的 key（永远最优先），再看该工作区有没有勾「同步搜索 API」，勾了就依次用工作区 key、系统默认 key；没勾时先用插件面板自己持有的搜索默认 ref（若配了），最后才用搜索插件配置的那个 ref。旧版基于 Messages 的搜索仍然走原来的聊天层级，因为那条路线本身就是一次 messages 请求。新版计费模型下不再写 `apiKeyEnv`（那是死字段）：`api-key` 计费时搜索解析 `DEEPSEEK_API_KEY`，自然沿着聊天级联走；`account` 计费走账号令牌，插件覆盖不了，只做提示；实验性统一 key 则把 `searchApiKeyEnv` 指到插件自有的 `DEEPSEEK_API_KEY_SEARCH`，并按 ref 分辨、优先返回这把 key；
- 会话列表来自 `sessionController` 服务（`list()`，会拆开它 `{items: […]}` 的信封），控件缺失 / 抛错 / 列表为空时再退到宿主 live 会话服务（`ctx.get('sessions').list()`），所以那种情况下面板仍能列出会话；侧栏藏起来的两种会话这里也藏：子代理会话（`origin: 'subagent'` 或带 `parentSession`）和**空会话**（建了但一句话都没发过，侧栏只显示当前开着的那个）。两种都不过滤的话，一个只有 1 个真实会话的工作区会列出 13 个；
- 不是注册工作区的目录，只有侧栏真的会显示它才会被列出来。这件事宿主判不了：「空会话里只有当前开着的那个算数」是浏览器端才知道的事（`retainedBy.mainView`），所以宿主把这种目录连同每个会话的 `blank` 标记一起发出去，并用 `hiddenBlankDirs` 点名「里面全是空会话」的目录，由浏览器半边套用与侧栏一致的判据；
- `/wsk-api/state` 会带上插件自身版本与会话探针（`available`、`shape`、`source`、`count`、`withoutCwd`、`subagents`、`samples`、`error`，以及工作区路径样本），面板据此说明**为什么**没有列出会话：宿主半边是旧版本（只刷新了页面而没重启应用）、没有 `sessionController`、`list()` 抛错、信封形状不认识，还是会话的 `cwd` 与任何工作区路径都对不上；
- 自己的账本（哪一层对应哪个 ref、失效标记、key 是给哪个服务商记的）落在 `$DSH_HOME/storages/dsh-workspace-api-key.json`；
- 0.4.0 的状态文件版本升到 4，新增 `pricing`（货币符号、默认单价、模型专属单价与「每百万 tokens」口径）；旧状态文件读取时会补上默认计费配置，不影响已有覆盖项；
- 通过 `agent/request-error` waterfall 观察失败，但**从不**返回 `{kind: 'retry'}`——只记录判定结果并 `next()` 放行。

浏览器半边（`lib/client.js`）注册到 `sidebar.panellist` 槽（`order: 1`）、`main` 槽（key 为 `workspace-api-key`）与 `shell.overlay` 槽（点进会话时的提醒），和 `dsh-skill-mcp-panel`、`dsh-429-guard` 用的是同一套槽。全部是朴素的 `React.createElement`，没有构建步骤，也不打包任何依赖。它会把宿主行与浏览器端 `sessions` 存储（`ctx.get('sessions').list.getSnapshot()`，也就是侧栏自己渲染的数据）合并起来，因此标题取自 `displayTitle`，浏览器端只认识一部分会话时也不会把宿主行挤掉，宿主列不出会话时面板也照样有会话可列。这个存储由 `dsh-api-session-controller` 在插件 `apply()` **之后**才提供，所以面板与覆盖层都会为它重试（每 500ms 一次，最多 40 次），而不是首次渲染拿不到就放弃。覆盖层向 `/wsk-api/check?sessionId=…&path=…` 查询当前占据主视图的会话，每个会话最多问一次，它的按钮只负责把你带到面板——改 key 只能由面板里的操作完成。0.4.0 起，主面板还渲染辅助模型路由卡片；「设置 → API Key 分配」内部通过「常规与入口 / 用量与计费统计」两个二级标签切换，统计页只在打开时请求 `/stats`，避免每次打开主面板都扫描全量用量投影。

### HTTP 接口（仅限回环）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/wsk-api/state` | 默认 ref 状态、工作区及其会话、覆盖项、失效标记、搜索摘要与辅助模型路由摘要 |
| GET | `/wsk-api/stats` | 按工作区 / 会话聚合的 `tokenUsage` 用量、覆盖率与可选费用估算（0.4.0+） |
| POST | `/wsk-api/pricing` | 保存计费估算单价：`{currency, default:{input,cacheRead,cacheWrite,output}, models:{'provider/model':{...}}}`；每项按每百万 tokens，四项须全填或全空（0.4.0+） |
| GET | `/wsk-api/resolve` | 当前会话此刻解析到哪一层、哪个 ref |
| GET | `/wsk-api/check` | `?sessionId=…&path=…` 只读判定：生效层级、key、失效标记、服务商不匹配、`needsAttention` |
| POST | `/wsk-api/set`（搜索） | `{scope: 'search-default', key}` 绑定面板自己的搜索默认 key；`{useDefault: true}` 清除 |
| POST | `/wsk-api/set` | `{scope: 'workspace' \| 'session', path \| sessionId, title, key, provider?}` 绑定 key；`{useDefault: true}` 或空 key 为清除 |
| POST | `/wsk-api/test` | `{scope, path \| sessionId \| ref}`（或 `{key}`）真发一次请求并返回判定；`invalid` 打标记，`ok` 清标记 |
| POST | `/wsk-api/clear-flag` | `{ref}` 或一个目标，清掉失效/配额标记 |
| POST | `/wsk-api/search-sync` | `{path, enabled}` —— 打开或关闭某个工作区的「同步搜索 API」 |
| POST | `/wsk-api/search-unified` | `{enabled, key?}` —— 实验性：把所有会话/工作区的搜索与获取固定到同一把 key；开启时写 `searchApiKeyEnv` / `fetchApiKeyEnv`，关闭时清空 |

只接受本机回环调用（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`），且 `Origin` 必须同源或缺失。任何响应都不会包含明文 key，只有掩码。

`/wsk-api/stats` 的金额只是根据你填写的单价与宿主上报的 token 做出的估算，不代表供应商账单。一个会话的 `tokenUsage` 是该会话全部历史请求的累计值，token meter 不保存每次请求用的是哪把 key、哪个模型；所以表格按「会话当前选中的模型」套用单价，并把当前生效 key 作为现在的绑定展示。中途换过模型、混用账号与 API key、或历史上走过账号令牌的会话，实际按 key 账单会与估算有偏差。没有 `tokenUsage` 投影的会话不进入统计，`coverage.withoutUsage` 会如实报告。子代理会话的用量并入父会话；父会话不在列表时并入其所在目录并保留在统计里。

工作区目标也接受不是注册工作区的目录；这类条目会作为「未分组目录」列在面板里，且只列侧栏真的会显示的目录——一个目录里若只有「刚建好、一句话都没发过」的空会话，侧栏不会显示它（空会话里只有当前打开的那个算数），面板也不会列。

## 安装

插件被市场收录后，可以直接在「设置 → 插件市场」里一键安装；也可以从 npm 装：

```sh
# 用 DSH 自带的 CLI 装进某个 profile（web、tui……）。Desktop 自己的 profile
# 由 Electron 应用独占管理，请在它的界面里安装。
dsh plugin --profile web add dsh-workspace-api-key
```

这条命令会把参数原样转交给 profile 目录里的 pnpm，等价的手写形式是：

```sh
# 在 profile 目录里，例如 ~/.dsh/profiles/web
pnpm add dsh-workspace-api-key          # 或者：npm install dsh-workspace-api-key
```

锁版本用 `dsh-workspace-api-key@0.4.1`；直接从仓库装则用 `dsh-workspace-api-key@github:COH2357/dsh-workspace-api-key`（git 来源的插件会在安装时现场构建）。

然后把 `"dsh-workspace-api-key"` 加进该 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。本地开发用 link 代替：

```jsonc
"dependencies": { "dsh-workspace-api-key": "link:/path/to/dsh-workspace-api-key" }
```

## 测试

```sh
node test/host.test.mjs           # 278 条断言
node test/client.test.mjs         # 215 条断言
node test/client-billing.test.mjs # 8 条断言（新版计费模型）
node test/client-i18n.test.mjs    # 9 条断言（中英文界面）
```

两个主套件都不需要启动 DSH。宿主套件用一个假 ctx（假的 `credentials`、`workspaceRegistry`、`agents`、`sessionController`、`sessions`、`sessionQuery`、`translator`、`webServer`，以及打桩的 `fetch`）驱动 `apply()`，覆盖 ref 派生、会话→工作区→默认的级联、工作区匹配、把第二个适配器的 `apiKeyEnv` 一起重定向、清回默认、401/402/429/5xx 的判定、回环与来源校验、状态落盘，以及会话探针（含 `{items}` 信封与 live 兜底）。浏览器套件通过一个极小的 `window.__ModuleLoader__` 与自制 React 运行时加载 `lib/client.js`，渲染出面板与覆盖层，断言槽注册、首屏渲染、会话折叠/展开、会话级保存与测试、宿主列不出会话时从浏览器端存储恢复会话（标题取 `displayTitle`、隐藏子代理会话与空会话、浏览器端只认识一部分会话时不挤掉宿主行）、会话列表服务晚于插件提供时的重试、未分组目录卡片、失效与不匹配提醒、「去配置」的交接、没有会话列表时的降级，以及 `ctx.get('layout')` 在插件 apply 之后才可用时返回键仍然有效。宿主套件还带一个假的 `web` 服务与假的设置服务，验证搜索作用域：旧通道沿用聊天层级、新版通道用它自己的 key、工作区开关接管、会话 key 压过两者、面板自己的搜索默认 key 生效与清除、三类搜索提醒，以及搜索连接测试。浏览器套件覆盖搜索相关界面：每个工作区行的「同步搜索 API」复选框、它发出的 `/wsk-api/search-sync`、提醒条与「使用说明」弹窗；`client-billing.test.mjs` 专门验证新版计费模型下面板不再出现旧搜索 UI、只给官方设置入口，以及统一搜索 key 的提示。i18n 套件（`client-i18n.test.mjs`，9 条断言）验证英文字典与新增辅助模型提示的英文文案。

0.4.0 新增的宿主断言覆盖：`llm/stream` 流在异步 `next()` 时按固定会话取 key、并发流不串 key、没有 `sessionId` 时保持旧行为；翻译的 live Agent `withInitiator` 路径、冷会话 ALS 与持久化 header 查找；辅助模型默认 / 固定 / 空候选数组的路由摘要与账号令牌提示；`tokenUsage` 聚合、子代理并入父会话、缺失投影覆盖率、未定价返回 `null`、默认价与模型专属价、四项完整性校验与状态落盘。浏览器新增断言覆盖：辅助模型卡片、设置的两个二级标签、统计表分组与费用显示、单价回填、保存请求体、未定价时显示 `—`。0.4.1 还增加了 0.4 形状工作区实体（`defaultEnvironmentId` + `environments.mainDirectory`）的识别、`/set` 与 `/resolve` 回归，以及设置页样式根节点、四列统计表结构和「未注册工作区 / 目录已不存在」标签区分。

## 要求与限制

- 已在 DSH Desktop（`@deepseek-ai/dsh*` 0.2.2-rc.2、`@deepseek-ai/cordis` 4.0.4）上验证；0.4.0 的适配基于 DSH 0.4.0-rc.1 的宿主源码与同形状的自动化夹具，没有改桌面 profile。插件没有运行时依赖，也不 import 任何 `@deepseek-ai/*` 包，只用宿主服务（`credentials`、`workspaceRegistry`、`agents`、`sessionController`、`sessions`、`sessionQuery`、`translator`、`webServer`、`llm`、`settings`）与 Node 内置模块；可选服务缺失时会退回旧行为。
- 搜索功能依赖自带官方 Search/Fetch API 的 DSH（`web-deepseek-api`，即「插件 → 网页搜索与获取」里的计费方式设置）。没有这个能力的版本上，插件根本收不到搜索请求：开关照旧显示，面板会如实报告当前是旧版 Messages 通道，而不是瞎猜。新版宿主改用「计费方式」后，`account` 计费走账号令牌，插件无法覆盖，只能提示；需要按会话/工作区 key 计费时请把计费方式设为「DeepSeek API Key」，或使用设置页里的实验性「统一搜索 key」。
- 每一层只有一把 key：一个会话无论被哪个 provider 路由读取，用的都是同一把 key；key 记下的服务商与会话当前服务商不一致时会被报为「不匹配」，但同一服务商内换模型不算不匹配，因为 DeepSeek key 是账号级的。
- 0.4.0 的自定义 provider（`dsh-llm-pi-ai` 的 `providers` profiles）不在按工作区拦截范围内：插件没有它的 `dependencies` 信息，不能确定 ref 归属。只有默认 `DEEPSEEK_API_KEY` 或已知官方适配器的 ref 会被重定向；如果自定义 provider 也把 `apiKeyEnv` 指向 `DEEPSEEK_API_KEY`，工作区覆盖可能影响它，所以不要把 DeepSeek 工作区 Key 配给非 DeepSeek 的自定义 provider。按 provider 隔离留待后续版本。
- 辅助模型默认自动候选先试 DeepSeek 账号。只要账号路由可用，标题 / 翻译 / 时间线报告就不会经过本插件；要按工作区 key 隔离计费，必须由你在 DSH 的辅助模型设置里改为 DeepSeek API 或跟随主模型 / 指定 `deepseek-official`。插件只做提示，从不修改这些设置。
- 计费统计的 token 来自宿主 `tokenUsage` 投影，是会话全部历史请求的累计值；费用是用户填写的单价乘以 token 的估算，不是供应商账单。`tokenUsage` 没有按请求记录 key 或模型，因此换模型、账号 / API key 混用或历史上使用账号令牌时，估算会与按 key 实际账单有偏差；没有 `tokenUsage` 投影的会话被跳过。表格里的「当前生效 key」只是现在的绑定，不代表历史请求使用的 key。宿主需要提供 `tokenUsage` 投影（DSH 0.4+）；旧宿主上统计页会提示没有数据，而不会伪造用量。
- 会话按目录（`cwd`）归入工作区。宿主自己的 `list()` 会跳过从未存过 `cwd` 的历史会话，而 live 兜底只认识当前装载中的会话，所以面板列出的会话可能比侧栏少；只在浏览器端存储里可见的会话，除了侧栏知道的那个 `cwd` 之外没有别的路径信息。
- 「测试连接」说的是 Anthropic Messages 协议（`POST <baseURL>/messages` 带 `x-api-key` 与 `anthropic-version: 2023-06-01`），也就是 DeepSeek 路由用的协议；换了别的协议的 provider 一样可以按层绑 key，只是测试可能把有效的 key 报成失败。
- key 通过凭据服务存放在 `$DSH_HOME/.credentials.yaml` 的 `refs:` 里，明文，和默认 key 完全一样。它不会被写进会话日志、插件状态文件或插件目录。
- 匹配是规范化之后的文本比较。如果某个会话的 `cwd` 是指向已注册工作区路径的符号链接或 junction，则匹配不上，会走上层层级。
- 卸载插件不会删除已生成的 `*_WS_*` / `*_SS_*` ref，可在「设置 → 模型」里清掉。
- 如果面板列出了工作区却没有可展开的会话，请看面板底部的诊断行。出现红色「宿主端插件还是旧版本」横幅，说明 DSH 进程没有重启过：宿主半边只在启动时加载，关窗口和刷新页面都不算——请完全退出 DSH Desktop 再打开。其余情况诊断行会写明宿主看到多少个会话、会话列表来自哪个来源（`sessionController`、live 兜底，还是浏览器端存储）；一个都对不上时，还会并排给出会话 `cwd` 样本与工作区路径样本，便于比对。

## 许可

MIT
