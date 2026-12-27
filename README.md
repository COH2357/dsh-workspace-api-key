# dsh-workspace-api-key

[English](README.md) | [中文](README.zh.md)

A DeepSeek Harness plugin that binds a separate DeepSeek API key to each workspace — or to a single session.

DSH resolves the DeepSeek key from one global credential ref (default `DEEPSEEK_API_KEY`), so every session in every workspace spends the same key. This plugin adds a panel that gives individual workspaces — and, when you need it, individual sessions — their own key, so the spend of a key stays with the sessions that ran there. Anything without its own key keeps using the level above it:

```
session key  →  workspace key  →  system default
```

## What you get

- **A sidebar row** labelled `API Key 分配`, placed directly under the host's own Plugins row, opening a full-area page.
- **Per-workspace keys** — every workspace registered with the `workspaceRegistry` service is listed, with its own key field.
- **Per-session keys** — each workspace row expands (collapsed by default) to the sessions that live in that directory, each with its own key. Sessions that inherit a key from the level above say so instead of pretending to have one.
- **A system-default card** — which ref is in effect, where its value comes from (`file`, `env`, …), and its masked value.
- **Connection test** — one real `POST <baseURL>/messages` request (`max_tokens: 1`) with that key, reported as `ok`, `invalid`, `quota`, `rate-limit` or `unreachable`. A successful test also clears a stale flag.
- **Stale-key warning** — 401/403 marks a bound key `invalid`, 402 marks it `quota`, 429 marks it `rate-limit`. When you enter a session whose effective key is flagged, an overlay tells you what happened and offers *go configure*, *fall back to the level above*, or dismiss.
- **Mismatch warning** — if the key you bound was recorded for one provider (say `deepseek-official`) and the session now runs on another, entering that session reports it, because that request would be sent with a key the provider does not accept.
- **No silent substitution** — neither warning ever changes which key is used. The decision stays with you, which is the whole point: an automatically swapped key would defeat the billing separation.
- **One-click revert** — clearing a session entry falls back to the workspace key, clearing a workspace entry falls back to the system default.
- **A search default key of its own** — the `搜索默认 key` card binds a key to `DEEPSEEK_API_KEY_SEARCH`, so search can be billed apart from chat: a session's own key wins, then a synced workspace's chat cascade, then this key, then whatever the official search page stores.
- **Takes over the official search key field, once there is a key to put there** — on startup, while the new Web Search API is on, the plugin points the official `web-deepseek-api` / `web-search-deepseek` entry at `DEEPSEEK_API_KEY_SEARCH` (only that `apiKeyEnv` pointer, never a key value). The `设置 → 插件 → 网页搜索` field then edits the same search key this panel does, so it can no longer overwrite your chat key, and there is no second place where a search key can hide. Until you save a search key, the official entry keeps pointing at the chat key, so upgrading never breaks `web_search`; the panel says so instead of failing silently.
- **A search switch per workspace** — every workspace row carries a `同步搜索 API` checkbox. Ticked, the `web_search` / `web_fetch` calls made by sessions in that directory use the key they would use for chat (`session → workspace → system default`); unticked, they keep the key the official 设置 → 插件 → 网页搜索 page manages. A session with its own key always wins, so "sync on, session configured separately" spends the session key, not the search key.
- **Search warnings that arrive before the failure** — when a search key is configured but `启用新版 Web 搜索 API` is off, or when the new API is on but its key ref is empty, the panel shows a warning banner and the entering-session overlay says it too, in one line you can act on. The overlay stays quiet about search problems when the search provider is not the one in use.
- *(The four search features above apply to older hosts only. DSH >= `0.2.2-rc.2` replaced them with a `计费方式` (billing mode) model; the old fields no longer take effect. See "Host compatibility" below for the new behaviour.)*
- **A usage guide** — `使用说明` at the top of the panel recommends two keys: a chat default (`default`) and a search default (`search-default`), so the two budgets stay separate; it also draws the cascade and lists the situations that trigger a warning.
- **A way back from Settings** — Settings → API Key 分配 keeps an "open the panel" button and explains the overflow-menu and reload routes, so an unpinned sidebar icon is never a dead end.
- **Language-aware UI** — the panel follows the web GUI language from `@deepseek-ai/dsh-client-locale`: English when the GUI is English, Chinese when it is Chinese. Answers produced by the host half (connection-test details, search warnings) are translated in the browser half, so the panel does not mix languages.
- **Auxiliary-model billing notice (0.4.0+)** — the main panel adds an "Auxiliary models and billing" card that lists the expected credential route for session titles, translation, timeline reports, and auto review. If automatic candidates try `deepseek-account` first, it warns that these requests use the account token when that route is available, bypass this plugin, and cannot be isolated by workspace/session API key. The plugin only reports this; it never changes auxiliary-model settings.
- **Usage and billing (0.4.0+, a second-level Settings menu)** — Settings → API Key 分配 now has two secondary tabs: "General & entry" and "Usage & billing". The stats tab summarizes all-time token usage by workspace/session (uncached input, cache read, cache write, output, total), shows the current effective key mask, and estimates cost only after you enter rates. Rates are per million tokens, with a default rate and optional model-specific overrides; unpriced sessions show `—`, never a fabricated amount. Data comes from the host token meter's `tokenUsage` projection and is **not a provider invoice**.

## Host compatibility (0.3.0+)

The plugin switches on **host capability**, not on a parsed version: if the `web-deepseek-api` settings row contains `searchBilling` / `fetchBilling`, the host is the new one (DSH >= `0.2.2-rc.2`); otherwise the old behaviour applies.

- **New host**: the main panel keeps a single "搜索与获取" card that explains the official settings page owns the search key, shows the current search/fetch billing mode, and offers an "打开官方搜索设置" button that switches to the 插件 → 网页搜索与获取 page. The old "搜索默认 key" card, the "同步搜索 API" switch, the effective-search-key hint, and all three search warnings are hidden — `apiKeyEnv` no longer takes effect on this host, so showing them would only invite misconfiguration. With "DeepSeek API Key" billing, search resolves `DEEPSEEK_API_KEY` and therefore follows the session → workspace → default cascade automatically; with "已登录的 DeepSeek 账号" billing it uses the account token, which the plugin cannot override, and the card says so.
- **Old host**: the 0.2.x behaviour is unchanged (search default key, `apiKeyEnv` takeover, per-workspace sync switch, search warnings).
- **Host version**: `hostVersion` in `/wsk-api/state` is best-effort — the plugin reads the `version` of a resolvable `@deepseek-ai/dsh` package.json; the desktop host is packed inside app.asar, so when it cannot be resolved the Settings card shows an unknown version. Capability detection, not the version string, drives behaviour.
- **Experimental "unified search key"** (Settings → API Key 分配 only, never in the main panel): when enabled, the plugin points the official `searchApiKeyEnv` / `fetchApiKeyEnv` at `DEEPSEEK_API_KEY_SEARCH` and stores that one key, so every session and workspace uses it for `web_search` / `web_fetch` (ahead of session/workspace keys); disabling clears both fields and returns to the official billing mode. It requires the new host — an old host answers the request with 400.

## DSH 0.4.0 compatibility (0.4.0+)

DSH 0.4.0-rc.1 moved DeepSeek API-key authorization into the new `deepseekAuth` service, but that service still reads credentials through `credentials.resolve(ref)`, so the plugin's workspace/session mapping keeps working on the DeepSeek API route. The web-search shape (`searchBilling`, `fetchBilling`, `searchApiKeyEnv`) is also unchanged, so the existing search adaptation needs no revision.

The new host introduces two auxiliary-task context gaps; 0.4.0 addresses them as follows:

- **Bind model streams by `options.sessionId`**: the plugin listens to the global `llm/stream` waterfall and pins the request's session in `AsyncLocalStorage`. The returned stream restores that context on every `next()` / `return()` / `throw()`, so the asynchronous credential lookup (including adapter generators) still runs for the right session. Calls without `sessionId` keep their previous behaviour.
- **Bridge the translation service separately**: `translator.translate(spec)` has `spec.sessionId`, but the LLM options it builds do not, and the Host calls it outside an Agent turn's initiator scope. The plugin wraps `translator.translate`: a live Agent is applied with `agents.withInitiator`; a cold session relies on the plugin's own session ALS. Both paths preserve `this` and the return value. When a cold session has no known directory, the plugin reads the persisted header's `cwd` by exact sessionId through `sessionQuery`.
- **Report auxiliary-model routing**: the "automatic" auxiliary candidates try `deepseek-account` first and then `deepseek-official`. The account route uses an account token and never calls `credentials.resolve`, so the plugin cannot override it. The main panel shows each task's expected route; when the first automatic candidate is the account, it explains that billing to workspace keys requires changing the shared auxiliary model to DeepSeek API (or setting the task to the primary model / `deepseek-official`) in Settings → Models. The plugin never edits these settings.

0.4.0 still collects only `registration.adapter.dependencies.options().apiKeyEnv` (the official DeepSeek adapters) and the default ref. A pi-ai custom provider configured through "Add model provider" has no `dependencies` shape, so the plugin does not intercept it by workspace. If such a provider also points `apiKeyEnv` at `DEEPSEEK_API_KEY`, the workspace override may still reach it. This is a known 0.4.0 boundary; full provider-scoped isolation is deferred to a later release. Do not configure a DeepSeek workspace key for a non-DeepSeek custom provider.

### 0.4.1 fixes

- **Misidentified workspaces (a 0.4.0 regression)**: a 0.4.0-rc.1 `WorkspaceEntity` no longer exposes `path`; its directory lives in the environment named by `defaultEnvironmentId`. 0.4.0 read only `entity.path`, so every registered workspace was filtered out: the panel showed "Workspaces (0)", existing workspace overrides appeared under stale settings, and every session fell into "Ungrouped directories". 0.4.1 resolves the main directory through `registry.environments.mainDirectory(entity.defaultEnvironmentId)` and keeps compatibility with the older `entity.path` shape.
- **Stale-configuration labels**: a directory that still exists but is no longer a registered workspace is labelled "Unregistered workspace"; "Directory no longer exists" is reserved for a directory that is actually missing.
- **Usage table layout**: the table is now four columns: workspace/session, token breakdown, total, and estimated cost. Each session's token breakdown is a 2×2 grid (uncached input, cache read, cache write, output); numeric columns use tabular numerals and do not wrap, and narrow viewports scroll horizontally. The Settings page also gained the same `.wsk` style root as the main panel, so tabs, cards, and buttons no longer lose the theme styles.

## How it works

Host half (`lib/index.js`):

- wraps `credentials.resolve` once per process (restored on dispose through `ctx.effect`) instead of registering a second service or provider route, neither of which cordis allows for a name that is already taken;
- reads the active session's directory and id from `agents.currentInitiator()?.session` — the agent loop runs the whole turn inside that async scope, so both are available when the credential is resolved, and the resolver picks the most specific level that has a key;
- since 0.4.0, also pins the session from `llm/stream`'s `options.sessionId` and wraps `translator.translate` (see the previous section). Both only establish context and wrap iterators; they never read settings or cache credentials and do not enter a `describe` / `resolve` recursion;
- matches that directory against `workspaceRegistry.list()` after normalizing both sides (absolute, trailing separator removed, lower-cased on Windows);
- derives a stable ref per level — `DEEPSEEK_API_KEY_WS_<first 16 hex chars of sha1(normalized path), upper-cased>` for a workspace and `DEEPSEEK_API_KEY_SS_<first 16 hex chars of sha1(session id), upper-cased>` for a session (a session id contains `-` and cannot be a ref name) — writes the key through the credentials service, and serves that ref's value;
- rewrites only refs a provider actually reads: the default ref, every adapter's configured `apiKeyEnv`, and its own generated refs. Every other ref passes through untouched;
- tells search credentials apart from chat credentials **by ref, not by wrapping the web seam**. The official new Search/Fetch API resolves its key under `web-deepseek-api.apiKeyEnv`, which this plugin points at its own `DEEPSEEK_API_KEY_SEARCH` at startup and whenever the panel saves a search key, so a search resolve is recognisable from the ref alone: chat never asks for it. Earlier 0.2.x releases wrapped `ctx.web.search` / `ctx.web.fetch` in an `AsyncLocalStorage` scope instead; that patch is gone from 0.2.15 on, because a wrapper around the web seam can leave `web_search` / `web_fetch` waiting until their 30/60 s tool budget expires (it hangs even for addresses that fail instantly, e.g. `http://127.0.0.1:1/`). The rule itself is unchanged: a session's own key first (always), then, if the workspace ticked `同步搜索 API`, the workspace key and then the system default, otherwise the panel's search default ref when it holds one, and only then the ref the search plugin configured. The legacy Messages-based search keeps the plain chat cascade, because that route *is* a messages request. On the new billing model the plugin no longer writes `apiKeyEnv` (a dead field there): `api-key` billing resolves `DEEPSEEK_API_KEY`, so search follows the chat cascade; `account` billing uses the account token, which the plugin cannot override, so it only warns; the experimental unified key points `searchApiKeyEnv` at the plugin-owned `DEEPSEEK_API_KEY_SEARCH` and, recognised by ref, wins first;
- builds the session list from the `sessionController` service (`list()`, unwrapping its `{items: […]}` envelope) and falls back to the live `sessions` service (`ctx.get('sessions').list()`), so the panel still has sessions when the controller is missing, throws, or returns an empty list. It hides the two kinds of session the sidebar hides: subagent sessions (`origin: 'subagent'`, or a `parentSession`) and *blank* sessions (created but never prompted — the sidebar shows only the one currently open). Without those two filters one workspace with a single real session listed thirteen;
- reports its own version and a session probe (`available`, `shape`, `source`, `count`, `withoutCwd`, `subagents`, `samples`, `error`, plus sample workspace paths) in `/wsk-api/state`, so the panel can say *why* no sessions are listed: a stale host half (only a page reload instead of an app restart), a missing `sessionController`, a throwing `list()`, an unexpected envelope shape, or a `cwd` that matches no workspace path;
- lists a directory that is not a registered workspace only if the sidebar would show it. It cannot decide that itself, because "only the currently open blank session counts" is knowledge the browser side holds (`retainedBy.mainView`), so it sends every such directory plus a `blank` flag per session and a `hiddenBlankDirs` list naming the ones whose sessions are all blank — the browser half applies the same verdict the sidebar does;
- keeps its own bookkeeping (which level maps to which ref, invalid flags, the provider a key was recorded for) in `$DSH_HOME/storages/dsh-workspace-api-key.json`;
- bumps the state file to version 4 and adds `pricing` (currency symbol, default rates, model-specific rates, all per million tokens). Reading an older state file fills in the default pricing without touching existing overrides;
- observes failures through the `agent/request-error` waterfall without ever returning `{kind: 'retry'}` — it only records the verdict and calls `next()`.

The browser half (`lib/client.js`) registers into the `sidebar.panellist` slot (`order: 1`), the `main` slot (key `workspace-api-key`) and the `shell.overlay` slot (the entering-a-session warning), the same slots `dsh-skill-mcp-panel` and `dsh-429-guard` use. It is plain `React.createElement` with no build step and no bundled dependencies. It merges the host rows with the browser-side `sessions` store (`ctx.get('sessions').list.getSnapshot()`, which is what the sidebar itself renders), so session titles come from `displayTitle`, host rows are never dropped when that store only knows a subset, and sessions stay visible even when the host cannot list them. That store is provided by `dsh-api-session-controller` *after* the plugin's `apply()`, so both the panel and the overlay retry for it (every 500 ms, at most 40 times) instead of giving up on the first render. The overlay asks `/wsk-api/check?sessionId=…&path=…` about the session that currently owns the main view, asks at most once per session, and its buttons only ever navigate to the panel — the panel is where a key can actually be changed. Since 0.4.0 the main panel also renders the auxiliary-model routing card, and Settings → API Key 分配 switches between two secondary tabs, "General & entry" and "Usage & billing"; only opening the stats tab requests `/stats`, so opening the main panel does not scan all usage projections.

### HTTP API (loopback only)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/wsk-api/state` | default ref status, workspaces with their sessions, overrides, invalid flags, plugin version, session probe, search summary and auxiliary-model routing summary |
| GET | `/wsk-api/stats` | workspace/session aggregation of `tokenUsage`, coverage, and optional cost estimates (0.4.0+) |
| POST | `/wsk-api/pricing` | save estimation rates: `{currency, default:{input,cacheRead,cacheWrite,output}, models:{'provider/model':{...}}}`; each is per million tokens and all four fields must be filled or all left empty (0.4.0+) |
| GET | `/wsk-api/resolve` | which level and ref the current session resolves to right now |
| GET | `/wsk-api/check` | `?sessionId=…&path=…` — read-only verdict for one session: effective level, key, stale flag, provider mismatch, `needsAttention` |
| POST | `/wsk-api/set` | `{scope: 'workspace' \| 'session', path \| sessionId, title, key, provider?}` binds a key; `{useDefault: true}` or an empty key clears it |
| POST | `/wsk-api/set` (search) | `{scope: 'search-default', key}` binds the panel's search default key; `{useDefault: true}` clears it |
| POST | `/wsk-api/test` | `{scope, path \| sessionId \| ref}` (or `{key}`) runs one real request and returns the verdict; `invalid` marks the flag, `ok` clears it |
| POST | `/wsk-api/clear-flag` | `{ref}` or a target drops the invalid/quota flag |
| POST | `/wsk-api/search-sync` | `{path, enabled}` turns a workspace's `同步搜索 API` switch on or off |
| POST | `/wsk-api/search-unified` | `{enabled, key?}` — experimental: pins search and fetch for every session/workspace to one key; enabling writes `searchApiKeyEnv` / `fetchApiKeyEnv`, disabling clears them |

Only loopback callers are accepted (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) with a same-origin or absent `Origin`. No response ever contains a plaintext key, only a mask.

Amounts from `/wsk-api/stats` are only estimates from rates you enter and tokens reported by the host; they are not a provider invoice. A session's `tokenUsage` is the lifetime total across all its requests, and the token meter stores neither the key nor the model used by each past request. The table therefore applies the rate of the currently selected session model to the whole total and shows the current effective key only as today's binding. Sessions that switched models, mixed account and API-key requests, or used an account token historically will differ from the actual per-key bill. Sessions without a `tokenUsage` projection are excluded and counted in `coverage.withoutUsage`. Subagent usage is folded into its parent session; when the parent is absent from the list, it is kept in the statistics under its directory.

Workspace targets may be directories that are not registered workspaces; such entries appear as ungrouped directories, and only the ones the sidebar would actually show — a directory whose only sessions are brand-new and still empty (the sidebar shows just the currently open one) is not listed.

## Install

Install through the market (设置 → 插件市场) once the plugin is listed, or from npm:

```sh
# via the DSH CLI, into one profile (web, tui, ...). Desktop's own profile is
# managed by the Electron app, so install there from its UI.
dsh plugin --profile web add dsh-workspace-api-key
```

The command forwards its arguments to pnpm inside the profile directory, so the equivalent manual form is:

```sh
# in the profile directory, e.g. ~/.dsh/profiles/web
pnpm add dsh-workspace-api-key          # or: npm install dsh-workspace-api-key
```

Pin a version with `dsh-workspace-api-key@0.4.1`, or install straight from the repository with `dsh-workspace-api-key@github:COH2357/dsh-workspace-api-key` (a git-hosted plugin is built from source on install).

Then add `"dsh-workspace-api-key"` to `dsh.profile.bundles` in that profile's `package.json` and restart DSH. For local development, use a link instead:

```jsonc
"dependencies": { "dsh-workspace-api-key": "link:/path/to/dsh-workspace-api-key" }
```

## Tests

```sh
node test/host.test.mjs           # 278 assertions
node test/client.test.mjs         # 215 assertions
node test/client-billing.test.mjs # 8 assertions (new billing model)
node test/client-i18n.test.mjs    # 9 assertions (Chinese/English UI)
```

Neither main suite needs a running DSH process. The host suite drives `apply()` against a mock context (fake `credentials`, `workspaceRegistry`, `agents`, `sessionController`, `sessions`, `webServer`, stubbed `fetch`) and covers ref derivation, the session → workspace → default cascade, workspace matching, redirecting a second adapter's `apiKeyEnv`, clearing back to the default, 401/402/429/5xx classification, the loopback and origin checks, state persistence, the session probe including the `{items}` envelope, the live-session fallback, and subagent and blank sessions being hidden, and the search scope with a stand-in `web` service and a stand-in settings service: the legacy route keeping the chat cascade, the new provider keeping its own key, the workspace switch taking over, a session key outranking both, the panel's own search default key being used and cleared, the three search warnings, and the search connection test. The client suite loads `lib/client.js` through a minimal `window.__ModuleLoader__` plus a small React runtime, renders the panel and the overlay, and asserts slot registration, the first render, session expand/collapse, per-session saving and testing, sessions recovered from the browser-side store when the host has none (with `displayTitle` winning and subagent sessions hidden), the ungrouped-directory card, the stale and mismatch prompts, the "go configure" hand-off, graceful degradation without a session list, back-navigation when `ctx.get('layout')` only becomes available after the plugin was applied, and the search UI: the switch on every workspace row, the `/wsk-api/search-sync` call it makes, the warning banner, and the usage dialog. `client-billing.test.mjs` covers the new billing model — no legacy search UI, the official-settings entry, and the unified-key notice — and `client-i18n.test.mjs` checks the English dictionary plus the new auxiliary-model copy (9 assertions).

New 0.4.0 host assertions cover: an `llm/stream` consumes asynchronously and resolves the pinned session key during `next()`, concurrent streams do not cross keys, and a missing `sessionId` keeps the old behaviour; translation's live-Agent `withInitiator` path, cold-session ALS, and persisted-header lookup; auxiliary-model default / fixed / empty-candidate routing summaries and the account-token notice; `tokenUsage` aggregation, subagent folding, missing-projection coverage, `null` cost when unpriced, default and model-specific rates, all-four-fields validation, and state persistence. New browser assertions cover the auxiliary-model card, the two Settings tabs, workspace/session grouping and cost display in the stats table, rate field backfill, the save request body, and the `—` display when unpriced. 0.4.1 adds regressions for the 0.4-shaped workspace entity (`defaultEnvironmentId` + `environments.mainDirectory`) through `/state`, `/set`, and `/resolve`, plus the Settings style root, four-column stats table structure, and the "Unregistered workspace" versus "Directory no longer exists" labels.

## Requirements and limits

- Verified against DSH Desktop with `@deepseek-ai/dsh*` 0.2.2-rc.2 and `@deepseek-ai/cordis` 4.0.4. The 0.4.0 adaptation is based on DSH 0.4.0-rc.1's host source and automated fixtures with the same shapes; no desktop profile was changed. It has no runtime dependency and imports no `@deepseek-ai/*` package — only the host services (`credentials`, `workspaceRegistry`, `agents`, `sessionController`, `sessions`, `sessionQuery`, `translator`, `webServer`, `llm`, `settings`) and Node built-ins; optional services fall back to the previous behaviour when absent.
- One key per level: a session has a single key whichever provider route reads it, and a key recorded for one provider is reported as a mismatch when the session runs on another. Model changes inside one provider are not treated as a mismatch, because a DeepSeek key is account-wide.
- Custom providers configured through "Add model provider" (`dsh-llm-pi-ai`'s `providers` profiles) are outside the per-workspace interception: the plugin lacks their `dependencies` shape and cannot establish ref ownership. Only the default `DEEPSEEK_API_KEY` and known official-adapter refs are redirected. If a custom provider also sets `apiKeyEnv` to `DEEPSEEK_API_KEY`, a workspace override may reach it, so do not configure a DeepSeek workspace key for a non-DeepSeek custom provider. Provider-scoped isolation is deferred to a later release.
- Auxiliary models try the DeepSeek account first in the default automatic candidates. Whenever that account route is available, titles / translation / timeline reports never pass through this plugin. To isolate their billing with workspace keys, you must set the shared auxiliary model to DeepSeek API (or the task to the primary model / `deepseek-official`) in DSH's auxiliary-model settings. The plugin only reports this and never edits those settings.
- Usage tokens come from the host's `tokenUsage` projection: lifetime totals per session. Costs are your entered rates multiplied by tokens, not a provider invoice. `tokenUsage` records neither the key nor the model used by each past request, so switching models, mixing account and API-key requests, or historical account-token use makes the estimate differ from the actual per-key bill; sessions without that projection are skipped. "Current key" in the table is only today's binding, not the key each past request used. The projection requires DSH 0.4+; on an older host the stats page reports that no data is available instead of inventing usage.
- Sessions are matched to a workspace by their directory (`cwd`). The host's own `list()` skips stored sessions that never got a `cwd`, and the live-session fallback only knows sessions that are currently loaded, so the panel may show fewer sessions than the sidebar. Sessions visible only in the browser-side store carry no `cwd` of their own beyond the one the sidebar knows.
- The connection test speaks the Anthropic Messages shape (`POST <baseURL>/messages` with `x-api-key` and `anthropic-version: 2023-06-01`), which is what the DeepSeek route uses. A provider that speaks a different protocol can still have keys bound per level, but the test may report a failure for a key that works.
- Search support needs a DSH build that ships the official Search/Fetch API (`web-deepseek-api`, the 设置 → 插件 → 网页搜索 page with `启用新版 Web 搜索 API`). On a build without it the plugin simply never sees a search request: the switch stays visible, and the panel reports the legacy Messages channel instead of guessing. On the new billing model, `account` billing uses the account token and cannot be overridden by the plugin — it can only be reported; choose "DeepSeek API Key" billing to follow session/workspace keys, or use the experimental unified search key in Settings.
- Keys are stored through the credentials service in `$DSH_HOME/.credentials.yaml` under `refs:`, in plaintext, exactly like the default key. They are not written into session logs, the plugin's state file, or the plugin directory.
- Matching is textual after normalization. If a session's `cwd` is a symlink or junction to a registered workspace path, it will not match and the level above is used.
- Uninstalling the plugin leaves the generated `*_WS_*` / `*_SS_*` refs and `DEEPSEEK_API_KEY_SEARCH` in the credentials file; remove them from the Models page.
- If the panel lists workspaces but no expandable sessions, read the diagnostics line at the bottom of the panel. A red "the host half is still an older version" banner means the DSH process was never restarted: the host half is loaded once at startup, so closing the window or reloading the page is not enough — fully quit DSH Desktop and open it again. Otherwise the diagnostics line shows how many sessions the host sees (and from which source: `sessionController`, its live-session fallback, or the browser store), plus sample session `cwd` values next to sample workspace paths when none of them match.

## License

MIT
