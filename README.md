# magpie-plugin-minekuai

麦块云（<https://minekuai.cn>）API 网关的 magpie / OpenCode 供应商插件。

- 网关地址：`https://ai-api.minekuai.cn/v1`
- 控制台：<https://minekuai.cn/overview>
- 供应商 id：`minekuai`，模型 id 形如 `minekuai/gpt-6.1-sol`
- 旧网关 `https://minekuai.cn/v1` 已关闭（会返回 `410 endpoint_moved`），必须改用上面的 `ai-api` 地址，密钥不变。

插件支持浏览器登录、API key、网页登录令牌三种接入方式，可读取控制台余额、免费/付费 Token 与每日签到状态。

## 安装

```bash
magpie plugin add lixi523/magpie-plugin-minekuai   # 从 GitHub 装
# 或本地开发
magpie plugin add ./magpie-plugin-minekuai

magpie plugin login minekuai                       # 选一种登录方式
magpie provider test minekuai                      # 冒烟
```

登录后模型以 `minekuai/<模型 ID>` 出现，例如 `minekuai/gpt-6.1-sol`。

## 登录方式

`magpie plugin login minekuai` 会让你选：

| 方式 | 需要什么 | 能调用模型 | 能自动签到 / 读取余额 |
| --- | --- | --- | --- |
| **麦块云浏览器登录** | 在弹出的窗口里正常登录 minekuai.cn | ✅（默认自动新建密钥） | ✅ |
| **麦块云 API key** | 控制台的 `sk-…` | ✅ | ❌ |
| **麦块云网页令牌** | 网页登录令牌 + 可选 API key | ✅（留空则默认新建密钥） | ✅ |

### 浏览器登录

插件会启动一个独立的 Chrome / Edge 窗口并打开 <https://minekuai.cn/login>。你在里面正常完成登录后，插件通过 CDP 读取 `localStorage.aivideo-auth` 里的会话令牌，并调用 `/app/member/me` 验证。

- 浏览器 profile 是临时的，每次登录都会新建，退出后清理：
  - Windows：`%LOCALAPPDATA%\magpie\minekuai-browser`
  - macOS / Linux：`~/.config/magpie/minekuai-browser`
- 环境变量：
  - `MINEKUAI_BROWSER`：指定 Chrome / Edge 可执行文件
  - `MINEKUAI_PROFILE`：指定临时 profile 的父目录
- `MINEKUAI_BROWSER` 必须指向运行 Magpie 的同一台机器上的浏览器。

麦块云的 API key 只在创建时显示一次，控制台列表只返回 `keyPrefix`，插件无法读回已有密钥。因此浏览器登录时：

- 默认启用：浏览器登录或网页令牌登录时若没有可用 API key，插件调用 `POST /app/apikeys` 新建一把名为 `magpie` 的密钥（可能需要先在网页完成 QQ 验证）。
- 如需只读、不修改面板，可设置 `autoProvisionKeys: false`，并在网页令牌登录时手填已有 `sk-…`。

### 网页令牌登录（服务器 / Docker）

无桌面环境时选 **麦块云网页令牌（服务器/Docker 可用，无需浏览器，可自动签到）**。`magpie plugin login minekuai 3` 可直接进入该方式。

在已登录 minekuai.cn 的浏览器控制台执行：

```js
localStorage.getItem("aivideo-auth")
```

把整段 JSON 或其中的 `state.token` 粘贴到「网页登录令牌」输入框；「API key」可填控制台已有的 `sk-…`，留空则默认自动新建。

麦块云没有 refresh_token 会话机制。网页会话过期后签到/余额接口会返回 `401`，需要重新登录；模型请求仍可使用已保存的 API key。

### 只用 API key

选 **麦块云 API key**，填入 `sk-…` 即可。只使用 API key 的账号无法读取控制台签到、余额与 Token 卡片。

## 用量与签到

登录后，账号用量卡片会显示：

- **每日签到**：读取 `/app/checkin`，展示今日是否已签到或可领鱼币；可领取时自动调用 `POST /app/checkin` 领取，成功时把鱼币数量写入用量记录。
- **免费 Token**：读取 `/app/token`，展示今日剩余与永久余额（来自 `today.remaining`、`permanent.balance`）。
- **付费 Token**：展示 `paid.balance`。
- **账户余额**：读取 `/app/balance` 的 `balance`，以 `¥` 显示。

自动签到（默认开启，`autoCheckin`）：Magpie 读取账号用量约每 10 分钟一次，插件在取回签到状态后判断：可领取（`awardable > 0` 且未签到、未达上限/名额未满）时 POST 领取；已签到、暂无可领、名额已满、鱼币余额达上限时不发请求。也可在 Magpie 签到设置里开启「麦块云」每日自动签到，直接调用插件的 `auth.checkin` 钩子。签到需要网页会话令牌，仅用「麦块云 API key」登录的账号无法签到。

签到接口契约：

- `GET /app/checkin`：`{ enabled, checkedIn, awardedToday, awardable, capReached, ipLimitReached, ... }`（金额字段是字符串，如 `"0.0000"`）
- `POST /app/checkin`：`{ checkedIn, awarded, bonus?, streakDays?, tokens?, capReached? }`
- 重复领取返回 `reason: "already_checked_in"`，插件按已完成处理；`reason: "checkin_ip_limit"` 按今日名额已满处理；其他失败按错误提示。

面板请求统一发送 `clientid` 与 `Authorization: Bearer <网页令牌>`，接口成功信封为 `{ code: 200, data }`。

## 插件选项

打开 **插件 → 已安装 → 麦块云 → 选项**，或：

```bash
magpie plugin options magpie-plugin-minekuai '{"userAgent":"claude"}'
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `historyPacking` | `true` | 达到轮次上限时把长历史封装成归档，保留近期原文。关闭后保持原始历史。 |
| `presetTurnLimits` | `true` | 冷启动时预设 100 轮模型预算；上游反馈更低上限时自动学习。 |
| `repackQuantum` | `15` | 归档边界对齐粒度（条），上限 60。 |
| `upstreamRecovery` | `false` | 对开头的临时性 SSE/JSON 故障做有限重试；不重放已输出内容。 |
| `autoProvisionKeys` | `true` | 浏览器/网页令牌登录时调用 `POST /app/apikeys` 新建缺失的 API key。会修改麦块云控制台；设为 `false` 则要求手填已有 key。 |
| `autoCheckin` | `true` | 每次读取账号用量时检查签到状态，可领取则自动 `POST /app/checkin`；设为 `false` 则只展示状态、由 Magpie 签到设置手动或每日调用。 |
| `probeToolCapabilities` | `false` | 对未知工具能力的模型发起真实探测请求，结果缓存；有费用，默认关闭。 |
| `codexAutoHandoff` | `false` | 启用 Codex 会话自动续接钩子，详见 `scripts/codex-handoff.mjs`。 |
| `codexAutoOpen` | `true` | 自动打开续接后的 Codex 会话。 |
| `iconSource` | `""` | 图标来源：留空用自带 `icon.png`；`"site"` 读取 `/app/site/banner` 的 logo；也可填 `https://…` 或 `data:image/…`。 |
| `userAgent` | 空 | 指定客户端 UA 或预设名，见下文。 |
| `baseUrl` | `https://ai-api.minekuai.cn/v1` | 覆盖网关地址。 |
| `panelBaseUrl` | 官方网关时 `https://minekuai.cn` | 覆盖控制台地址。 |

## 客户端 UA

插件按模型保留或设置客户端身份：

- `gpt-*`、`codex-*` 等模型使用当前 Codex CLI UA：`codex_cli_rs/0.178.0`；入站已是较新的 Codex UA 时保留。
- Claude 模型沿用真实客户端 UA，不做改写。
- 其他模型可选用预设名，或直接填完整 UA：

| 预设 | UA |
| --- | --- |
| `opencode`（默认） | `opencode/2.5.0` |
| `deepseek` | `deepseek-harness/0.4.4` |
| `claude` | `claude-cli/2.1.327 (external, cli)` |
| `cline` | `Cline/3.0.74` |
| `cursor` | `Cursor/1.0.3` |
| `omp` | `omp/18.22.2` |
| `pi` | `pi/1.5.2 (darwin; node; arm64)` |
| `kilo` | `kilo-code/7.8.27` |
| `roo` | `Roo-Code/3.0.0` |

```bash
magpie plugin options magpie-plugin-minekuai '{"userAgent":"claude"}'
magpie plugin options magpie-plugin-minekuai '{"userAgent":"codex_cli_rs/0.178.0"}'
```

## 协议与接入

麦块云网关兼容三种文本协议：

- `POST /v1/responses`：Codex / OpenAI Responses 接口
- `POST /v1/chat/completions`：OpenAI Chat Completions
- `POST /v1/messages`：Claude Code / Anthropic Messages（支持 `x-api-key` 或 `Authorization: Bearer`）
- `GET /v1/models`：当前 key 所在分组的模型列表

插件把 GPT 模型声明为 `@ai-sdk/openai`，Claude 模型声明为 `@ai-sdk/anthropic`。加载器会：

- 为 Responses 请求删除 `previous_response_id`、强制 `store: false`，并把 `system` / `developer` 消息提升为 `instructions`。
- 校验请求目标与配置网关同源，避免把 API key 注入其他地址。
- 仅在需要时对临时性连接/上游错误重试；流式响应在开始输出后不重放。
- 对 `gpt-*` / `codex-*` 模型探测和请求使用同一 Codex 客户端身份。

模型清单来自网关 `/v1/models`；如果登录了网页令牌，还会合并 `/app/llm/models` 返回的名称、上下文窗口、输出上限和 `capabilities`（含 `reasoning` / `tools` / `function_calling`）。网关不可用时退回宿主配置的内置模型清单。

## 历史封装与轮次上限

长会话会按模型上游反馈动态学习轮次上限：

- 首次未知上限时保留原始历史，收到限轮错误后按更低预算重试。
- 预算缓存按网关、实际密钥和模型隔离，持久化在 Magpie 配置目录的 `minekuai-turn-limits.json`，不写入密钥原文。
- 只在达到上限时封装；归档边界按 `repackQuantum` 对齐，减少每轮重新打包导致的前缀变化。
- 归档只排除已归档顶层 `reasoning` 的 `encrypted_content`，保留可见摘要和原生工具链。

工具能力探测结果缓存在 `minekuai-tool-probes.json`，键为网关、密钥和模型的哈希；默认关闭。

## Codex 自动续接

`scripts/codex-handoff.mjs` 与 `examples/codex-handoff.hooks.json` 提供 Codex 钩子示例。启用后，Codex 会话在插件切换/续接时会：

- 读取 `minekuai/` 前缀的模型与 `minekuai` / `minekuai#…` 供应商记录；
- 状态文件放在 Codex 配置目录的 `minekuai-handoff/`；
- 可用 `MINEKUAI_MAGPIE_PLUGINS_FILE` 指定 `plugins.json` 路径；
- 交接后标题设为 `麦块云续接 · YYYY-MM-DD HH:mm:ss`。

## 冒烟与探针

```bash
# 真实网关冒烟（会发模型请求）
MINEKUAI_API_KEY=sk-… bun run scripts/smoke.mjs

# 历史/推理契约探针，默认 4 次调用预算
MINEKUAI_API_KEY=sk-… bun probes/history-reasoning.mjs
# 可选：
MINEKUAI_MODEL=gpt-6.1-sol MINEKUAI_PLUGIN_ENTRY=./index.mjs bun probes/history-reasoning.mjs
```

## 排障

| 现象 | 可能原因与处理 |
| --- | --- |
| `410 endpoint_moved` | 仍在使用已关闭的 `https://minekuai.cn/v1`，改为 `https://ai-api.minekuai.cn/v1` |
| `401` / `invalid_api_key` | API key 错误或未填；网页令牌过期时重新 `magpie plugin login minekuai` |
| `403` 权限/分组错误 | key 所属分组不可用或没有模型权限，到控制台检查密钥分组 |
| `400 insufficient_balance` / `403 token_quota_exhausted` / `400 paid_token_insufficient` | 余额或 Token 不足，控制台充值或兑换免费 Token |
| 网页令牌登录提示令牌无效 | 确认粘贴的是 `localStorage.aivideo-auth` 的整段 JSON 或 `state.token`；必要时重新登录控制台 |
| 浏览器登录提示找不到浏览器 | 使用「麦块云网页令牌」登录，或安装 Chrome / Edge 并设置 `MINEKUAI_BROWSER` |
| 浏览器登录提示无法读取 API key | 麦块云只在创建时显示完整 key；填写已有 key，或保留默认 `autoProvisionKeys` 由插件新建 |
| 签到一直失败 | 网页会话过期（重新登录）、站点未开启签到、鱼币达到上限或当前网络签到名额已用完；用「麦块云 API key」登录的账号需改用浏览器或网页令牌登录 |

```bash
magpie provider status minekuai
magpie plugin options magpie-plugin-minekuai   # 先看现有选项，别覆盖掉
magpie provider first-token minekuai 30        # 30 秒没出首字节就切换账号/密钥
```

## 测试

```bash
bun test
```

测试覆盖面板登录/签到/用量/模型接口、UA 预设与 Codex 身份、Responses 规范化、历史轮次封装、SSE 限轮重试、传输重试、上游恢复、Codex 续接脚本与冒烟脚本。
