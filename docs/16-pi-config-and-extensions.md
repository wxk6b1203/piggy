# 16 · pi 配置与扩展参考（pi 1.10.0 源码级）

> 用途：改 Piggy 里任何碰 `~/.pi/agent/*.json`、provider 环境变量、扩展发现或 RPC 能力的代码前，先查这里，不要靠猜。
> 基线：pi **v1.10.0**（`packages/coding-agent`、`packages/ai`）；完整用户文档在 pi 仓 `packages/coding-agent/docs/`。
> Piggy 侧实现见 [03-module-design.md](03-module-design.md) §2.10/§2.12/§2.15 与 [17-pi-permissions-and-packaging.md](17-pi-permissions-and-packaging.md) §2.4。
> 路径相对 pi 源码根；按「文件 + 符号名」复核（不写易漂移的行号）。

## 1. 环境变量

### 1.1 名称与配置目录

`APP_NAME` 与 `CONFIG_DIR_NAME` 来自 `packages/coding-agent/package.json` 的 `piConfig`（当前为 `pi` / `.pi`），
所以变量名是**算出来的**：`ENV_AGENT_DIR = <APP_NAME>_CODING_AGENT_DIR`，`ENV_SESSION_DIR = <APP_NAME>_CODING_AGENT_SESSION_DIR`
（`src/config.ts`）。当前即 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`。

- `getAgentDir()` 每次读取 `PI_CODING_AGENT_DIR`，否则 `<home>/.pi/agent`；**不要在模块加载时缓存**。
- `--agent-dir` 在 `main.ts` 的 `applyAgentDirArg` 里改写该环境变量，优先于环境变量，对所有子命令生效。
- `--session-dir` 优先于 `PI_CODING_AGENT_SESSION_DIR`，再优先于 `settings.sessionDir`，最后才是 `<agent-dir>/sessions`（`main.ts` 的会话选择链）。
- `getSessionsDir()` 仍只返回 `<agent-dir>/sessions`；env/setting 覆盖只在 `main.ts` 生效，嵌入 SDK 直接调 `SessionManager` 时要自己传 `sessionDir`。
- 会话目录布局：默认根按 cwd 编码成 `--<cwd>--` 分子目录；**自定义会话根是平铺叶子目录**（只读 `*.jsonl`）。Piggy 的 `pi_files::effective_sessions_root` 镜像同一优先级，并只接受绝对路径。
- Piggy 的 `paths::agent_dir_from` 与 `plugin::inventory` 跟随 `PI_CODING_AGENT_DIR`；设置里没有配置项，spawn 也不显式注入（继承进程环境）。见 17 §2.4。

与 Piggy 相关的进程级变量（完整表见 pi `docs/environment-variables.md`）：

| 变量 | 作用 |
|---|---|
| `PI_CODING_AGENT_DIR` | agent 配置目录；`--agent-dir` 优先 |
| `PI_CODING_AGENT_SESSION_DIR` | 会话存储目录；`--session-dir` 优先 |
| `PI_PACKAGE_DIR` | 覆盖 pi 包目录（Nix/Guix 等） |
| `PI_OFFLINE` | 1/true/yes 时关闭启动联网：版本检查、模型目录刷新、包安装/更新 |
| `PI_SKIP_VERSION_CHECK` | 只关闭 pi.dev 版本检查；`--offline` / `PI_OFFLINE` 也会把它设上 |
| `PI_SELF_UPDATE_COMMAND` | `pi update` 自更新的命令，优先于 `selfUpdateCommand` 设置 |
| `PI_CODEMODE_MAX_WORKERS` | codemode worker 上限（默认 2） |
| `PI_CACHE_RETENTION` | `long` 时请求扩展 prompt cache |
| `PI_SHARE_VIEWER_URL` / `PI_RADIUS_GATEWAY` | `/share` 与 `/bug` 的端点覆盖 |
| `PI_HARDWARE_CURSOR` / `PI_CLEAR_ON_SHRINK` | TUI 光标 / 清行行为；对应 setting 优先 |
| `PI_EXPERIMENTAL` | 实验特性开关（`=== "1"`） |
| `PI_TUI_ESC_TIMEOUT`、`PI_HYPERLINKS`、`PI_TRUE_COLOR`、`PI_IMAGE_PROTOCOL` | TUI 终端能力覆盖 |
| `HTTP_PROXY` / `HTTPS_PROXY`、`VISUAL` / `EDITOR` | 代理由 `httpProxy` 设置注入（`??=`，已有环境变量优先）；外部编辑器回退 |

> `PI_OFFLINE` 的口径不统一：`main.ts` 按 1/true/yes 判定并把它归一成 `"1"`，但 `model-runtime.ts` 用 `process.env.PI_OFFLINE === undefined`、`version-check.ts` 用字符串真值判断。**要离线就写 `PI_OFFLINE=1` 或 `--offline`，不要用 `PI_OFFLINE=0` 表示在线。**

### 1.2 进程标记与 shell 会话环境

- CLI/RPC 入口设置 `AI_AGENT=pi` 与 `PI_CODING_AGENT=true`，子进程继承。
- `bash` / `powershell` 工具执行命令时注入当前会话状态：`PI_SESSION_ID`、`PI_SESSION_FILE`（ephemeral 会话不设）、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL`；每次命令启动时取值，切换模型/思考档位后下一条命令即更新。用户手输的 `!` / `!!` 命令不注入。关闭 `exposeSessionEnvironment` 时 pi 会先删除继承值，避免嵌套 pi 读到旧会话信息。

## 2. Provider API key 环境变量

### 2.1 解析链与映射

解析入口在 `packages/ai/src`：

- `getProviderEnvValue(name, env)`：**凭据作用域 `env` → `process.env` → Bun sandbox 的 `/proc/self/environ` 兜底**。
- `env-api-keys.ts` 的 `getApiKeyEnvVars(provider)` 维护 provider → 环境变量映射；`findEnvKeys(provider, env)` 只报告真实 API key 变量（不含 AWS/ADC 这类 ambient 凭据），`getEnvApiKey(provider, env)` 取第一个可用值。
- 特例：`anthropic` 依次认 `ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_OAUTH_TOKEN`、`ANTHROPIC_API_KEY`，但 `getEnvApiKey` 跳过 `ANTHROPIC_AUTH_TOKEN`（它要作为 Bearer 头发送）；`github-copilot` 只认 `COPILOT_GITHUB_TOKEN`；`qwen-token-plan*` 的映射是**数组**（新变量在前、旧共享变量兜底）。
- **没有通配的 `PI_API_KEY` / `AI_API_KEY`**。未在 envMap 中映射的自定义/未知 provider 没有环境变量兜底；其密钥只能来自 `auth.json`、`models.json` 的 `apiKey` 或 `--api-key`（扩展注册的 provider 走扩展自己的认证）。

### 2.2 ambient 凭据与 Piggy 生成物

- `google-vertex` / `amazon-bedrock` 在 ambient 凭据齐全时返回 `<authenticated>` 标记，组合层会把它从请求头里滤掉。
- **Piggy 侧的 provider 目录是编译期生成物**：`provider/catalog_generated.rs`（当前 44 条）由 `gen-provider-catalog.mjs` 从 `KnownProvider`、`providers/all.ts`、各 `createProvider` 与 `env-api-keys.ts` 的 envMap 生成；升级 pi 时重跑并用 `--check` 复核，不要手抄。

## 3. `auth.json`

路径 `<agent-dir>/auth.json`（`config.ts::getAuthPath`）。形状是一个 providerId → 凭据的对象：

```json
{
  "anthropic": { "type": "api_key", "key": "sk-…" },
  "openai": { "type": "oauth", "refresh": "…", "access": "…", "expires": 1700000000000 }
}
```

- `api_key`：`{type:"api_key", key?: string, env?: Record<string,string>}`。`key` 可以是字面值、`$NAME` / `${NAME}` 环境变量插值，或 `!command`（读取时执行并以 stdout 作 key，结果进程内缓存；`$$`/`$!` 转义，执行超时 10s）。`env` 是该凭据作用域的 provider 环境变量（如 Cloudflare 的 account/gateway id）。
- `oauth`：`{type:"oauth", refresh: string, access: string, expires: number, ...}`。
- **校验分两处**：`ReadOnlyAuthStorage.load()`（`--no-refresh` 的 `pi auth check` 等只读路径）校验顶层对象、条目形状、`key`/`env` 类型与 oauth 的 `access`/`refresh`/`expires`，非法即抛 `Invalid auth.json credential for provider "…"`；普通 `AuthStorage`（会话运行用的 `DefaultAuthStorage`）读取时只做 `JSON.parse`，坏条目要到 provider 认证阶段才暴露。改文件时保持条目形状正确是最低要求。
- 正常凭据写入走 `AuthStorage.modify`：用 proper-lockfile 串行化读改写，文件落盘 mode `0600`、父目录 mode `0700`，写后重建内存快照；`delete()` 删除该 provider。`readStoredCredential` 是一次性同步读，**不求值** `$ENV`/`!command`。
- 登录入口：CLI 是 `pi auth login <provider>` / `pi auth logout <provider>`（`--api-key` 可直接存 key；命令名是 `pi auth login`，没有 `pi login` 子命令）；TUI 里是 `/login` 斜杠命令。`pi auth check --provider <id>|--model <id> [--json]`、`print-api-key`、`print-bearer-token` 是查询/打印命令（不写 provider 配置；OAuth 过期时可能刷新并回写凭据）。
- **Piggy 注意**：`pi_files::auth_set_key_at` 只写 `{type:"api_key", key}` 字面值（字段名必须是 `key`）；`auth_list`/`describe_credential` 把不认识的形状报成 unknown，不冒充可用凭据。`provider::resolve_key` 按字面读取 auth/models 的 key，不实现 `$ENV`/`!command` 求值。

## 4. `models.json`

路径 `<agent-dir>/models.json`（`config.ts::getModelsPath`）；**没有项目级 `.pi/models.json`**。`ModelRuntime` 的 `modelsPath: null` 可整体禁用。读取时允许 JSON 注释与 BOM（`stripJsonComments` + `stripBom`），文件不存在视为空配置。

- 顶层：`providers`（必填，`Record<string, ProviderConfig>`），可选 `$schema`（`https://pi.dev/schemas/models.schema.json`；同目录 `schemas/models.schema.json` 随 pi 发布）。
- `ProviderConfig`：`name?`、`baseUrl?`、`apiKey?`（字面 / `$ENV` / `!command`，解析同 `resolveConfigValue`）、`api?`、`oauth?`（当前仅 `"radius"`，要求 `baseUrl`）、`headers?`（值同样支持变量/命令求值）、`compat?`、`authHeader?`（把解析后的 key 作为 `Authorization: Bearer` 发送）、`models?: ModelDefinition[]`、`modelOverrides?: Record<string, ModelOverride>`。
- `ModelDefinition`：`id` 必填；其余可选 `name`、`api`、`baseUrl`、`reasoning`、`thinkingLevelMap`、`input`（`text`/`image`）、`inputLimits`、`cost`、`promptCache`、`contextWindow`（默认 128000）、`maxTokens`（默认 16384）、`samplingParams`、`samplingParamsByThinkingLevel`、`headers`、`compat`。
- `ModelOverride`：不含 `id`/`api`/`baseUrl`；对象字段（如 `cost`）按字段合并，其它字段整体替换；未知模型 id 忽略。
- 校验：TypeBox `ModelsConfigSchema`（`core/model-config.ts`）在加载时编译检查；不合规时 `ModelConfig` 返回错误文本（`Invalid models.json schema: …`），pi 以 `models.json error: …` 警告登记，该文件的 provider 不加载；缺失文件不报错。
- 关联缓存 `<agent-dir>/models-store.json`（或 `modelsPath` 同目录）：形状 `{ "<provider>": { models: Model[], lastModified?, checkedAt?, etag? } }`，由模型目录刷新（`pi update --models` / 自动刷新）维护。Piggy 的「获取可用模型」优先读它，不联网。
- 解析顺序：`apiKey` 走 `resolveConfigValueOrThrow`（`$ENV`、`!command`、`$$`/`$!` 转义；环境变量缺失即报错），`headers` 同规则；凭据优先级见 §7.2。

## 5. `settings.json`

两份同名文件：全局 `<agent-dir>/settings.json`，项目 `<cwd>/.pi/settings.json`（`SettingsManager` / `FileSettingsStorage`）。用户文档 `docs/settings.md` 与 `schemas/settings.schema.json` 列出了完整字段（也可在文件里写 `"$schema": "https://pi.dev/schemas/settings.schema.json"`）。

- **运行时不做 schema 校验**：文件按严格 JSON 解析（不允许注释）；解析失败记 warning 诊断（`Invalid settings file …`），不崩；未知字段保留。写入是「读当前文件 → 只覆盖本次修改的字段」，不会抹掉手写字段；某作用域加载出错时该作用域不写回。
- 合并：默认值（在各 getter / `SETTINGS_DEFAULTS`）→ 全局 → 项目 → 进程内 `applyOverrides`（`--theme` / `-t` 用）。普通键深合并，项目覆盖全局；**数组整体替换**，但 `defaultTools` 特殊：纯工具名替换默认集合，`+name` / `-name` 在继承集合上增删。
- **资源列表不是单值合并**：`packages`、`extensions`、`skills`、`prompts`、`themes` 由 `PackageManager` 分别从全局与项目两处解析；项目条目优先、同身份包去重（项目胜，除非项目条目 `autoload:false` 作为过滤增量）。
- 只能写在全局（agent 目录）的字段：`defaultProjectTrust`、`cacheWarming`、`httpProxy`、`selfUpdateCommand`。`defaultProvider` / `defaultModel` / `defaultThinkingLevel` / `defaultTools` 等走合并后的有效设置。
- `sessionDir`：相对路径按 `cwd` 解析；`--session-dir` 与 `PI_CODING_AGENT_SESSION_DIR` 优先。项目 `sessionDir` 在解析项目信任**之前**就会被读取用于定位会话（安全文档明确的例外）。
- **Piggy 注意**：高级设置只编辑全局 `settings.json`；插件页直接读项目 `.pi/settings.json` 做盘点，并调 `plugin_project_trust` 读 `<agent-dir>/trust.json` 在未信任时给提示；实际是否加载仍由 pi 的信任判定决定（§6）。

## 6. 项目级 `.pi` 与项目信任

项目目录 `<cwd>/.pi/`：

| 路径 | 作用 |
|---|---|
| `.pi/settings.json` | 项目设置与资源声明；信任后加载 |
| `.pi/mcp.json` | 项目 MCP 服务器；信任后加载 |
| `.pi/SYSTEM.md` | 替换项目系统提示（可信项目文件胜过 `<agent-dir>/SYSTEM.md`，不合并） |
| `.pi/APPEND_SYSTEM.md` | 追加项目系统提示（同样胜 agent 目录版本） |
| `.pi/extensions/`、`.pi/skills/`、`.pi/prompts/`、`.pi/themes/` | 项目资源，信任后加载 |
| `.pi/npm/`、`.pi/git/` | 项目级包安装位置（`--local`） |
| `.agents/skills/`（cwd 或祖先） | 项目 skills；信任后加载（`~/.agents/skills` 视为用户资源） |

上下文文件不在 `.pi/` 下：`AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`。加载顺序是 agent 目录在前，随后从最外层祖先到 cwd（每目录先命中者胜），**不受项目信任门控**；`--no-context-files`（CLI）或 `ResourceLoader` 的 `noContextFiles` 选项可关。

**信任模型**（`trust-manager.ts`、`project-trust.ts`）：

- 记录文件 `<agent-dir>/trust.json`，形状 `{ "<canonical cwd>": true|false|null }`；查询按**最近祖先**命中。
- 需要信任的项目资源：`.pi/settings.json`、`.pi/mcp.json`、`.pi/{extensions,skills,prompts,themes}`、`.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md`，以及 cwd/祖先的 `.agents/skills`（用户级除外）。
- 判定顺序：`--approve` / `--no-approve` 覆盖 → 若无上述资源，用信任记录（无记录则视为可信）；有需信任资源时：扩展的 `project_trust` 事件 → 信任记录 → `defaultProjectTrust` 设置（默认 `ask`）→ 交互式提示（无 UI 的 ask 返回 `false`，RPC/print 走这里）。
- 未信任时：项目设置整份丢弃（`SettingsManager.loadFromStorage` 对 project 返回 `{}`）；项目 extensions/skills/prompts/themes 与 `.agents/skills` 不加载；项目包不安装、不解析；写项目设置抛 `Project is not trusted`；`pi config -l` / `pi install --local` 需要 `--approve`（或先在交互式里信任该项目）。
- 信任只决定**加载哪些项目资源**，不是工具沙箱：工具仍以进程的 OS 权限运行。

**Piggy 注意**：它不传 `--approve`/`--no-approve`，所以项目能否加载取决于 `trust.json`、`defaultProjectTrust` 与「无 UI → false」；要启用项目插件，用户需先在 pi 侧建立信任记录（或把 `defaultProjectTrust` 设为 `always`），或由 Piggy 显式传 `--approve`（当前未实现）。插件页的 `plugin_project_trust` 只按项目目录**精确匹配** `trust.json` 里的 `true`，不沿最近祖先查找、也不看「无信任资源 / defaultProjectTrust」两条规则，因此未信任提示是近似判断；真正生效仍以 pi 的判定为准。

## 7. 优先级

### 7.1 settings 值的真实层级

`默认值 → 全局 settings.json → 项目 .pi/settings.json → applyOverrides`。`SettingsManager` 内部**没有** env/CLI 层；环境变量与 CLI 参数在各自使用点读取，通常压过设置。

- 设置优先、env 兜底：`clearOnShrink`、`showHardwareCursor`、`externalEditor`（setting → `VISUAL`/`EDITOR` → 平台默认）。
- 启动期判定：`PI_OFFLINE` 与 `--offline`；`HTTP_PROXY`/`HTTPS_PROXY` 由 `applyHttpProxySettings` 以 `??=` 写入，已有环境变量优先。
- CLI 压过 env：`--session-dir` > `PI_CODING_AGENT_SESSION_DIR` > `settings.sessionDir`；`--offline` 与 `PI_OFFLINE` 任一为真即离线。

### 7.2 凭据顺序

`--api-key`（仅本次运行、内存覆盖）→ `auth.json` 里该 provider 的凭据 → `models.json` 的 `apiKey` → provider 环境变量（`getEnvApiKey`）→ ambient cloud 凭据（AWS/Vertex，返回 `<authenticated>`）。会话运行用的 `RuntimeCredentials` 把一次性 key 叠在存储之上；`AuthStorage.read` 会求出凭据里的 `$ENV`/`!command`。Piggy 的 `provider::resolve_key` 顺序（手填 > auth > models_json > env）与此一致，但不做变量/命令求值（见 §3 的注意）。

### 7.3 pi 不提供、Piggy 需要自备的两类事实

1. **RPC 不能枚举提供商**：`modes/rpc/rpc-types.ts` 的 33 条命令里与模型相关的只有 `set_model` / `cycle_model` / `get_available_models`；后者返回 `ModelRuntime.getAvailableSnapshot()`，只含**已配置可用**的模型。`pi --list-models` 同样只列已配置模型；`pi auth check` 必须显式给 `--provider` 或 `--model`。所以 Piggy 的完整提供商目录来自源码生成物（§2）。
2. **没有扩展管理 RPC**：`pi list` 只列 `settings.packages` 里的包，没有 `--json`，不含 `extensions[]`、发现目录与内置扩展；`pi config` 是交互式 TUI。Piggy 的插件页因此「盘点读文件、装/删/升级调 CLI、启停改 settings」（03 §2.15）。

### 7.4 资源加载优先级

| rank | 来源 | 基准 |
|---|---|---|
| — | CLI `-e/--extension` | 临时，排在所有已启用资源之前 |
| 0 | 项目 `settings.json` 的 `extensions[]`（显式路径） | `<cwd>/.pi` |
| 1 | 项目发现目录 `<cwd>/.pi/extensions/` | `<cwd>/.pi` |
| 2 | 全局 `settings.json` 的 `extensions[]`（显式路径） | `<agent-dir>` |
| 3 | 全局发现目录 `<agent-dir>/extensions/` | `<agent-dir>` |
| 4 | 包资源（`packages[]` 中的 npm/git/本地） | 各作用域的 `npm/`、`git/` |
| 5 | 内置扩展（`builtin:<name>`） | pi 源码/随包 |

同路径去重保留 rank 最小的一条（`toResolvedPaths` + `resourcePrecedenceRank`）；包按身份去重（项目胜全局）。`-e` 路径与已启用资源做并集时，CLI 在前。

## 8. Extensions：来源、停用、冲突与安全

### 8.1 什么算一个扩展

发现只扫**一层**：目录下的 `.ts` / `.js` 直接文件；子目录有 `package.json` 的 `pi.extensions[]` 就按声明入口加载（声明的入口全不存在时回落到 `index.ts`/`index.js`），否则取 `index.ts`/`index.js`；都不满足则跳过。隐藏文件与 `node_modules` 不进自动发现；`.gitignore`/`.ignore`/`.fdignore` 生效。模块必须 **default 导出函数**（`loader.ts::loadExtension`），否则报 `Extension does not export a valid factory function`；返回的 `pi` API 在工厂执行期间收集注册（工具 `parameters` 必须是对象、命令名必须是非空字符串）。扩展在**所有模式**（含 RPC）加载，且在进入模式循环之前完成。

### 8.2 停用 / 启用是通配符与过滤器，不是布尔开关

`extensions[]`（以及 skills/prompts/themes 列表）里的条目：

| 写法 | 含义 | 匹配 |
|---|---|---|
| `path` | 声明资源（相对基准目录或绝对路径） | 路径 |
| `!glob` | 排除 | minimatch（相对路径 / 文件名 / 绝对路径取或） |
| `+path` | 强制包含（压过 `!`） | **精确**匹配 |
| `-path` | 强制排除（压过 `+`） | **精确**匹配 |

判定顺序固定：`!` → `+` → `-`（`package-manager.ts::isEnabledByOverrides`）。**每个作用域只受自己的规则影响**：全局的 `-x` 关不掉项目发现目录里的同名项。
包走自己的过滤器（对象形式 `{source, autoload?, extensions?, skills?, prompts?, themes?}`）：默认情况下省略属性 = 全加载、`[]` = 全不加载、`!glob` 排除、`+`/`-` 精确增删；过滤器只收窄包清单，不能暴露包未声明的资源。`autoload:false` 时只有被 `+`/显式规则命中的入口才加载；项目里同身份包的 `autoload:false` 条目作为对全局包条目的过滤增量。`pi config` TUI 写的就是这些 `-`/`+` 通配符；`settings.packages` 支持字符串或对象形式。

### 8.3 内置扩展（pi 1.10.0 共 4 个）

`packages/coding-agent/src/extensions/index.ts` 的 `builtInExtensions`：

| 名称 | `replaceable` | 说明 |
|---|---|---|
| `llama.cpp` | 否 | 内置 llama.cpp provider/命令 |
| `codemode` | 是 | 可被第三方扩展顶替 |
| `tool-search` | 是 | 同上 |
| `mcp` | 是 | 同上；`--no-mcp` 单独关它 |

它们以合成路径 `builtin:<name>` 走普通资源解析：默认加载、可按 `-builtin:<name>` / `!builtin:<name>` 停用（项目规则压过全局）、`+builtin:<name>` 显式启用、`-e builtin:<name>` 临时加载；`--no-extensions` 会连发现目录、包和内置扩展一起关掉（显式 `-e` 仍有效）。可顶替的内置扩展与另一个非 `replaceable` 扩展注册了同名工具/命令/flag 时**整体不加载**（`omitReplacedExtensions`，并产生警告）。内置扩展在启动列表中隐藏（`extension.hidden`）。Piggy 的 `plugin/builtins_generated.rs` 由 `gen-plugin-builtins.mjs` 从该常量生成，需随 pi 升级重生成。

### 8.4 落盘位置（包与临时加载）

| 来源 | 全局 | 项目 |
|---|---|---|
| npm | `<agent-dir>/npm/node_modules/<pkg>` | `<cwd>/.pi/npm/node_modules/<pkg>` |
| git | `<agent-dir>/git/<host>/<path>` | `<cwd>/.pi/git/<host>/<path>` |
| 本地 | 不复制；`settings` 记录相对设置文件所在目录的路径 | 同左（相对 `.pi`） |
| `-e` 临时 | `<agent-dir>/tmp/extensions/` 下按 source/ref 哈希缓存 | — |

`pi install/remove/update` 是修改包安装与 `settings.packages` 的官方入口（`--local` 写项目设置并需要信任/`--approve`）；启动时包安装失败只告警并跳过该包资源，下次启动或 `/reload` 重试。

### 8.5 冲突与优先级

- 两个扩展注册同名**工具**或 **flag**：`detectExtensionConflicts` 报错；错误进入启动诊断后，任何模式都会在启动时 `process.exit(1)`（`Failed to load extension … Tool "x" conflicts with …`）。
- 同名**命令**不致命：`resolveRegisteredCommands` 把重名命令按出现顺序改成 `name:1`、`name:2`（`runner.ts`）。
- 运行期：工具与 flag **先注册者胜**（`getAllRegisteredTools` / `getFlags`）；快捷键**后注册者胜**，与内置强保留键冲突时扩展快捷键被跳过（警告）。

### 8.6 安全模型

pi 对扩展**没有沙箱、签名或安装前审批**：扩展在 pi 进程内以用户权限执行，能读文件、拿凭据、看会话历史、启动子进程（`docs/security.md`、`docs/extensions.md` 明确警告）。项目信任只控制项目资源是否加载，`--approve` 只管项目信任，不针对单个扩展，也不限制工具调用能访问的路径。需要边界时用 OS 用户隔离或容器/虚拟机；Piggy 的三档权限是 Piggy 侧的 `piggy-guard.js` + `setActiveTools()`（17 §1），不是 pi 的扩展安全机制。

### 8.7 生效时机与能力边界

- 扩展列表在会话启动时加载；改 `settings.json` 后，**新会话生效**。TUI 有 `/reload`；RPC 命令集里没有 reload，扩展命令处理器里的 `ctx.reload()` 也不暴露给 RPC 客户端。
- `pi list` 只列已配置包；`pi config` 是 TUI；`pi update --extensions` 更新已装包。Piggy 插件页的「盘点是读文件、安装走 `pi` CLI、启停写 `settings.json`」分工即由此而来（03 §2.15、04 §2.3）。
