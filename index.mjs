// magpie / OpenCode provider plugin: 麦块云 (minekuai.cn)
//
// 网关特性：
//
// 1) 客户端 UA：默认按白名单挑选编程客户端 UA；上游 agent 自带可用 UA 时原样保留。
//
// 2) 协议：兼容 OpenAI Chat Completions、Responses 和 Anthropic Messages。
//    Responses 不支持 previous_response_id/store，这里强制 store:false、删除
//    previous_response_id，并把 system/developer 消息提升成 instructions。
//
// 3) 每日签到：签到不在网关的 /v1 下，而在麦块云控制台的 /app/checkin，用网页登录令牌
//    （localStorage 的 aivideo-auth）鉴权，不能用 API key。令牌由浏览器登录或用户粘贴。

import { readFile, writeFile, rename, rm, mkdir } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { dirname, join as joinPath } from "node:path"
import { fileURLToPath } from "node:url"

import { openBrowserSession, browserUnavailableMessage } from "./browser.mjs"
import { countResponsesModelTurns, packResponsesHistory } from "./history.mjs"
import { createTurnLimitCache, isTurnLimit, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { inspectStreamTurnLimit } from "./stream-limits.mjs"
import {
  hasResponseOutput, isClientRejection, isNonInteractiveClientRejection, isResponsesPost,
  rejectsToolCalls, recoveryFailure, recoveryKind, recoveryPlan,
  recoveryRequestAllowed, recoveryTransportFailure, readRecoveryText, waitForRecovery,
} from "./recovery.mjs"

const PROVIDER = "minekuai"
const BASE_URL = "https://ai-api.minekuai.cn/v1"
// 面板站点（浏览器登录用）
const PANEL_SITE = "https://minekuai.cn"
const PANEL_LOGIN = `${PANEL_SITE}/login`

// 插件图标：默认读插件目录里的 icon.png 转成 data URI。magpie 的图标字段只认
// https 地址或 data:image URI，写不了本地路径，所以运行时自己读一份。
// 插件选项 iconSource 改来源：留空 / "local" 用自带的 icon.png（不联网）；
// "site" 用站点当前 logo（面板 /app/site/banner 的 site_logo，读不到时退回自带图标）；
// http(s)://… 或 data:image/… 原样交给 magpie。
// package.json 的 magpie.icon 是静态字段，只能放本地这份的快照。
const ICON_FILE = new URL("./icon.png", import.meta.url)

async function bundledIcon() {
  try {
    const png = await readFile(ICON_FILE)
    return `data:image/png;base64,${png.toString("base64")}`
  } catch {
    return undefined
  }
}

// 站点读不到时返回 undefined，由调用方退回自带图标。
async function siteIcon(panelBase, ua) {
  let origin
  try {
    origin = new URL(String(panelBase)).origin
  } catch {
    return undefined
  }
  let state
  try {
    state = await panelRequest(panelBase, "/app/site/banner", {
      ua,
      signal: AbortSignal.timeout(3000),
    })
  } catch {
    return undefined
  }
  if (!panelSucceeded(state)) return undefined
  const logo = typeof state.data?.site_logo === "string"
    ? state.data.site_logo.trim()
    : typeof state.data?.logo === "string"
      ? state.data.logo.trim()
      : ""
  if (!logo) return undefined
  try {
    return new URL(logo, origin).href
  } catch {
    return undefined
  }
}

async function pluginIcon(source, panelBase, ua) {
  const wanted = String(source ?? "").trim()
  if (/^https?:\/\//i.test(wanted) || /^data:image\//i.test(wanted)) return wanted
  if (wanted === "site") {
    const fromSite = await siteIcon(panelBase, ua)
    if (fromSite) return fromSite
  }
  return bundledIcon()
}

// 编程客户端 UA token（用于识别和保留真实客户端身份）。
const ALLOWED_UA_TOKENS = new Set([
  "claude-cli",
  "claude-code",
  "codex_cli_rs",
  "opencode",
  "omp",
  "pi",
  "cline",
  "cursor",
  "trae",
  "qoder",
  "minis",
  "zcode",
  "hermes",
  "hermes-agent",
  "workbuddy",
  "deepseek-harness",
  "kilo-code",
  "roo-code",
])

// User-Agent 预设使用客户端真实的 token 和版本格式。OpenCode 默认版本须符合
// 麦块云当前要求的 >= 2.0；其余预设可通过 options.userAgent 显式选择。
const UA_PRESETS = {
  opencode: "opencode/2.5.0",
  deepseek: "deepseek-harness/0.4.4",
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

const DEFAULT_UA_KEY = "opencode"
const DEFAULT_UA = UA_PRESETS[DEFAULT_UA_KEY]
const CODEX_UA = "codex_cli_rs/0.178.0"

// 文本模型的静态兜底清单（网关另有 gpt-image-* 图片模型，其生图接口对本账号未开通，故不暴露）。
// context/output 取上游模型目录（https://models.dev/api.json，2026-11-20）中的总上下文/输出值。
// GPT-6.1 Sol 按用户指定使用模型 API 规格 1050000/128000；麦块云该 Key 的 Codex 清单
// 单独报告默认 500000、最大 872000。gpt-6 是 gpt-6-astra 的别名；codex-auto-review
// 没有目录记录，保留 128000/32768 通用兜底。
//
// 这份清单只是兜底：登录后 provider.models 钩子会拉网关的实时清单，并逐个实测
// 模型能不能带工具调用（见 probeToolSupport）。网关按模型分上游账号池，池子会变
// （同一个模型昨天不支持工具、今天支持），所以能力不能写死在清单里。
const MODELS = {
  "gpt-5.6": { name: "GPT-5.6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6": { name: "GPT-6", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-sol": { name: "GPT-6 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-luna": { name: "GPT-6 Luna", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.1-terra": { name: "GPT-6.1 Terra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-6.3-astra": { name: "GPT-6.3 Astra", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max", "persistent"], serviceTiers: ["priority"] },
  "gpt-5.5": { name: "GPT-5.5", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4": { name: "GPT-5.4", context: 1050000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.4-mini": { name: "GPT-5.4 Mini", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.3-codex-spark": { name: "GPT-5.3 Codex Spark", context: 128000, output: 32000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "gpt-5.2": { name: "GPT-5.2", context: 400000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "codex-auto-review": { name: "Codex Auto Review", context: 128000, output: 32768, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

const CLAUDE_OPUS_MODELS = {
  "claude-opus-4-8": { name: "Claude Opus 4.8", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5": { name: "Claude Opus 5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
  "claude-opus-5-5": { name: "Claude Opus 5.5", context: 1000000, output: 128000, efforts: ["low", "medium", "high", "xhigh", "max"] },
}

function liveModelLimit(id) {
  const spec = CLAUDE_OPUS_MODELS[id]
  return spec
    ? { context: spec.context, output: spec.output }
    : { context: 128000, output: 32768 }
}

function isClaudeModel(id) {
  return typeof id === "string" && id.startsWith("claude-")
}

function modelDisplayName(id, upstreamName) {
  const name = MODELS[id]?.name ?? upstreamName
  if (name && name !== id) return name
  const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?$/.exec(id)
  if (!match) return id
  const [, family, major, minor] = match
  return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`
}

// ---- 面板 API（每日签到 / 余额） ---------------------------------------
//
// 麦块云控制台与模型网关不同主机：
//   控制台 https://minekuai.cn，接口挂在 /app/*，统一包一层 { code: 200, msg, data }
//   网关   https://ai-api.minekuai.cn/v1
//
// 关键接口：
//   GET  /app/member/me   -> 当前会员信息
//   GET  /app/checkin     -> { enabled, checkedIn, awardedToday, awardable, ... }
//   POST /app/checkin     -> { checkedIn, awarded, bonus?, tokens?, ... }
//   GET  /app/balance     -> { balance, ... }（API 账户余额，单位元）
//   GET  /app/token       -> { today, permanent, paid, exchange, ... }
//   GET  /app/llm/models  -> 当前账号可用模型清单（含上下文、能力）
//   POST /app/apikeys     -> 创建密钥（完整 key 只在创建响应里返回一次）
//
// 鉴权用网页登录令牌：localStorage 的 aivideo-auth（JSON 里 state.token），
// 请求头带 Authorization: Bearer <token>，并带固定的成员 clientid。
const PANEL_PREFIX = ""
const MEMBER_CLIENT_ID = "428a8310cd442757ae699df5d894f051"

function panelBaseFrom(baseUrl) {
  const trimmed = String(baseUrl ?? "").replace(/\/+$/, "")
  if (!trimmed) return ""
  return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

// Credentials may only be added to requests sent to the configured gateway.
// The SDK passes the request URL through to this loader, so treating an
// arbitrary caller-supplied URL as trusted would leak the account key.
function sameOriginAsBase(input, baseUrl) {
  try {
    const target = new URL(input?.url ?? String(input), String(baseUrl))
    const configured = new URL(String(baseUrl))
    return target.origin === configured.origin
  } catch {
    return false
  }
}

function panelUrl(panelBase, path) {
  return `${String(panelBase).replace(/\/+$/, "")}${PANEL_PREFIX}${path}`
}

// 面板响应统一包一层 { code: 200, msg, data }；错误可能带 reason。
// 这里统一拆成 { status, ok, code, data, reason, message }。
async function panelRequest(panelBase, path, options = {}) {
  const { token, method = "GET", body, ua, signal } = options
  const headers = {
    accept: "application/json",
    clientid: MEMBER_CLIENT_ID,
  }
  if (token) headers.authorization = `Bearer ${token}`
  if (ua) headers["user-agent"] = ua
  if (body !== undefined) headers["content-type"] = "application/json"

  const res = await fetch(panelUrl(panelBase, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // 面板挂了就当没有，不能把宿主的额度查询一起拖死
    signal: signal ?? AbortSignal.timeout(10000),
  })

  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const payload =
    parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed

  return {
    status: res.status,
    ok: res.ok,
    code: parsed && typeof parsed === "object" ? parsed.code : undefined,
    data: payload,
    reason: parsed && typeof parsed === "object"
      ? parsed.reason ?? payload?.reason
      : undefined,
    message: parsed && typeof parsed === "object"
      ? parsed.msg ?? parsed.message
      : undefined,
  }
}

function panelSucceeded({ ok, code }) {
  return ok && (code === undefined || code === 0 || code === 200 || code === "200")
}

// 面板的分页返回形状不固定，这里把可能的容器都摊平。
function extractList(data, missing = []) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return missing
  for (const field of ["items", "list", "records", "rows", "data"]) {
    const value = data[field]
    if (Array.isArray(value)) return value
  }
  return missing
}

// 某个 key 能用的模型（走麦块云模型网关）
async function listModelsForKey(baseUrl, key, ua) {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { authorization: `Bearer ${key}`, "user-agent": ua },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return []
    const body = await res.json()
    return Array.isArray(body?.data) ? body.data : []
  } catch {
    return []
  }
}

// 麦块云不提供读取完整 API key 的接口（列表只有 keyPrefix），只能在创建时拿到一次。
// 默认自动新建：浏览器/网页令牌登录时若没有可用 key，插件创建一把；显式关闭则要求手填。
const panelKeyWrites = new Map()
async function withPanelKeyWrite(panelBase, run) {
  const scope = panelUrl(panelBase, "/app/apikeys")
  const previous = panelKeyWrites.get(scope) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(run)
  panelKeyWrites.set(scope, current)
  try {
    return await current
  } finally {
    if (panelKeyWrites.get(scope) === current) panelKeyWrites.delete(scope)
  }
}

async function createPanelKey(panelBase, token, ua, name = "magpie") {
  try {
    const res = await panelRequest(panelBase, "/app/apikeys", {
      method: "POST",
      token,
      ua,
      body: { name },
    })
    if (panelSucceeded(res) && typeof res.data?.key === "string") return res.data.key
  } catch {
    // 结果不确定，不能重发创建请求。
  }
  return ""
}

// 默认开启：面板不返回已有 key 的明文，所以登录时没有可用 key 就新建一把；
// 显式关闭 autoProvisionKeys 时返回空，交由调用方提示用户手填。
async function resolvePanelApiKey(panelBase, token, ua, provision = false) {
  if (!provision) return ""
  return withPanelKeyWrite(panelBase, () => createPanelKey(panelBase, token, ua))
}

// 用户粘贴的令牌可能是裸 token、aivideo-auth 的 JSON 块，或旧的 access_token JSON。
function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return { accessToken: "" }
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text)
      const state = obj?.state && typeof obj.state === "object" ? obj.state : obj
      const token = state?.token ?? obj?.access_token ?? obj?.accessToken ?? obj?.token
      return { accessToken: String(token ?? "").trim() }
    } catch {
      // 不是 JSON，当作裸 token
    }
  }
  return { accessToken: text }
}

// 签到状态的静态判定：命中返回 magpie 的 checkin 结果，未命中（可领取）返回 null。
// 面板金额字段是字符串（如 awardable: "0.0000"），统一用 Number 比较。
function checkinBlock(status) {
  if (!status || typeof status !== "object") {
    return { outcome: "failed", message: "签到状态返回异常" }
  }
  if (status.enabled === false) {
    return { outcome: "inactive", message: "站点当前没有开启每日签到活动" }
  }
  if (status.checkedIn === true || status.checked_in === true) {
    return { outcome: "done", message: "今天已签到" }
  }
  if (status.capReached === true) {
    return { outcome: "failed", message: "鱼币余额已达上限，本次没有签到" }
  }
  if (status.ipLimitReached === true) {
    return { outcome: "inactive", message: "今日名额已满，请明天再来" }
  }
  if (status.awardable !== undefined && status.awardable !== null) {
    const awardable = Number(status.awardable)
    if (Number.isFinite(awardable) && awardable <= 0) {
      return { outcome: "inactive", message: "今天暂时没有可领取的签到鱼币" }
    }
  }
  return null
}

// 把签到状态翻译成 magpie 的 checkin 结果。
// outcome: claimed / done / ineligible / inactive / captcha / failed
function classifyCheckin(status, amount) {
  const blocked = checkinBlock(status)
  if (blocked) return blocked

  const credit = amount ?? status.awarded ?? status.awardedToday
  return {
    outcome: "claimed",
    credit: typeof credit === "number" ? credit : undefined,
    message: `签到成功，获得 ${typeof credit === "number" ? credit : 0} 鱼币`,
  }
}

function uaToken(ua) {
  if (!ua) return null
  const slash = ua.indexOf("/")
  if (slash <= 0) return null
  return ua.slice(0, slash).trim().toLowerCase()
}

// options.userAgent 可以是预设名（opencode / claude / cline / cursor / omp /
// pi / kilo / roo），也可以是完整的 UA 字符串（"claude-cli/2.1.327 (external, cli)"）。
function resolveUserAgent(option) {
  if (!option) return null
  const preset = UA_PRESETS[String(option).trim().toLowerCase()]
  if (preset) return preset
  return uaToken(option) ? String(option) : null
}

function pickUserAgent(current, override) {
  if (override && uaToken(override)) return override
  const token = uaToken(current)
  if (token && ALLOWED_UA_TOKENS.has(token)) return current
  return DEFAULT_UA
}

function requiresCodexClient(model) {
  const id = String(model ?? "").trim().replace(/^minekuai\//i, "").toLowerCase()
  return id.startsWith("gpt-") || id.startsWith("codex-")
}

function hasCurrentCodexUserAgent(userAgent) {
  const versionPattern = /^codex_cli_rs\/(\d+)\.(\d+)\.(\d+)/i
  const current = String(userAgent ?? "").match(versionPattern)
  const minimum = CODEX_UA.match(versionPattern)
  if (!current) return false
  for (let index = 1; index < current.length; index++) {
    const difference = Number(current[index]) - Number(minimum[index])
    if (difference !== 0) return difference > 0
  }
  return true
}

function requestUserAgent(model, current, override) {
  if (!requiresCodexClient(model)) return pickUserAgent(current, override)
  return hasCurrentCodexUserAgent(current) ? current : CODEX_UA
}

// 插件的 fetch 是宿主 RPC 转发，连接级失败会被折成一句 reqwest 措辞
// （error sending request → connection error → connection reset）回给脚本，
// error.code 不一定落在 recovery.mjs 的连接错误集合里，所以正文也认一遍。
// 这类失败发生在响应头之前，客户端一个字节都没收到，重发是安全的。
const TRANSPORT_FAILURE_MARKERS = [
  "connection reset",
  "connection closed",
  "connection error",
  "socket hang up",
  "broken pipe",
  "econnreset",
  "econnaborted",
  "sendrequest",
]

function transportFailure(error) {
  if (["AbortError", "TimeoutError"].includes(error?.name)) return undefined
  const known = recoveryTransportFailure(error)
  if (known) return known
  const text = `${error?.cause?.code ?? ""} ${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase()
  if (!TRANSPORT_FAILURE_MARKERS.some((marker) => text.includes(marker))) return undefined
  return { code: "upstream_unavailable", message: text.trim().slice(0, 160) }
}

function itemText(item) {
  const content = item?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

// 把 Responses 请求体改写成网关能接受的形式。
function normalizeResponsesBody(text, { historyPacking = true, maxTurns, maxModelTurns, repackQuantum } = {}) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return text
  }
  if (!body || typeof body !== "object") return text

  // 只有 Responses 形态（带 input 字段）才做下面这些改写；chat completions 原样放行。
  if (!("input" in body)) return text

  // 网关没有 store 链，previous_response_id 一律被拒。
  // 麦块云 GPT Responses 接受 max，但拒绝 ultra；将 ultra 映射到 max。
  // Claude 支持自己的 effort，不套用 GPT 的降级和摘要规则。
  if (!isClaudeModel(body.model) && body.reasoning && typeof body.reasoning === "object") {
    const effort = String(body.reasoning.effort ?? "").toLowerCase()
    let next = body.reasoning
    if (effort === "ultra") next = { ...next, effort: "max" }
    // 明确要一次摘要（上游愿意转发时一定转发）
    if (next.summary === undefined) next = { ...next, summary: "auto" }
    body.reasoning = next
  }

  if (Array.isArray(body.input)) {
    const kept = []
    const systemParts = []
    for (const item of body.input) {
      const role = item && typeof item === "object" ? item.role : undefined
      if (role === "system" || role === "developer") {
        const t = itemText(item)
        if (t) systemParts.push(t)
        continue
      }
      kept.push(item)
    }
    if (systemParts.length) {
      if (kept.length) {
        body.input = kept
        body.instructions = [body.instructions, ...systemParts].filter(Boolean).join("\n\n")
      } else {
        // 网关要求 input 里至少有 user 内容；只有 system 时降级成一条 user 消息。
        body.input = [{ role: "user", content: [{ type: "input_text", text: systemParts.join("\n\n") }] }]
        delete body.instructions
      }
    }
  }

  if ("previous_response_id" in body) delete body.previous_response_id
  body.store = false
  if (historyPacking) body.input = packResponsesHistory(body.input, maxTurns, maxModelTurns, repackQuantum)
  return JSON.stringify(body)
}

function modelEntry(spec, id, toolCall = true) {
  const variants = {}
  for (const effort of spec.efforts) variants[effort] = {}
  return {
    id,
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: toolCall,
    modalities: { input: ["text"] },
    variants,
    ...(spec.serviceTiers ? { serviceTiers: spec.serviceTiers } : {}),
  }
}

// Magpie 从 config 重建模型时会漏掉 serviceTiers。保留原列表引用，供宿主识别回退。
function fallbackModels(models) {
  for (const [id, model] of Object.entries(models ?? {})) {
    const tiers = MODELS[id]?.serviceTiers
    if (tiers && model) model.serviceTiers ??= tiers
  }
  return models
}

// magpie 的 models 钩子读的是内部形状：推理能力在 capabilities 里，
// 发给厂商的模型名在 api.id 里。形状不对，magpie 会当成"这个模型不推理"。
function wireEntry(entry, { apiId, baseUrl, name, rate, reasoning = true }) {
  const claude = isClaudeModel(entry.id)
  const out = {
    ...entry,
    id: apiId ?? entry.id,
    name: name ?? entry.name,
    api: { id: apiId ?? entry.id, url: baseUrl, npm: claude ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: false,
      toolcall: entry.tool_call !== false,
      input: { text: true },
      output: { text: true },
    },
    variants: entry.variants ?? {},
  }
  if (typeof rate === "number") out.rate = rate
  return out
}

// 探测一个模型能不能带工具调用。
//
// 网关按模型分上游账号池，池子会变：同一个模型今天能带工具、明天可能不能
// （换成了只支持 Chat Completions 的上游，就报
// "requires Responses for tool calls; this account only supports Chat Completions"）。
// 所以能力只能现测，不能写死在清单里。
//
// 用 tool_choice 强制调用来探测：只带 tools 而不强制，模型可以走纯文本回答，
// 网关的通道检查就不会触发（实测 tool_choice:none 在不支持工具的通道上也通过）。
//
// 返回 true / false；探测本身失败（限流、模型已不在池子里、网络问题）返回 null，
// 表示"这次没测出来"，调用方应保留原值而不是当成 false。
async function probeToolSupport(baseUrl, key, model, ua) {
  // 通用 Responses 探测无法测出 Claude Code 的工具能力。
  if (isClaudeModel(model)) return null
  try {
    const res = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "user-agent": requestUserAgent(model, ua),
      },
      body: JSON.stringify({
        model,
        input: "probe",
        tools: [
          {
            type: "function",
            name: "probe_tool",
            description: "Tool support probe. Never call it.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
        tool_choice: { type: "function", name: "probe_tool" },
        max_output_tokens: 16,
      }),
      // 单个探测卡住不能拖垮整个模型列表
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    if (res.redirected) return null
    let failure
    try {
      const payload = JSON.parse(text)
      failure = recoveryFailure(payload, res.ok ? undefined : "error")
      if (res.ok && !failure && payload?.status !== "failed") return true
    } catch {
      if (!res.ok) failure = { message: text }
    }
    return rejectsToolCalls(failure, res.status) ? false : null
  } catch {
    return null
  }
}

// null 只表示暂时没测出来，冷却期间不改模型能力。undefined 表示无缓存。
const PROBE_TTL_MS = 6 * 60 * 60 * 1000
const PROBE_MISS_TTL_MS = 30 * 60 * 1000
const PROBE_CACHE_FILE = "minekuai-tool-probes.json"
const probeCacheStores = new Map()

function validProbe(entry, now) {
  return (typeof entry?.value === "boolean" || entry?.value === null) &&
    Number.isSafeInteger(entry.at) && entry.at >= 0 && entry.at <= now &&
    now - entry.at < (entry.value === null ? PROBE_MISS_TTL_MS : PROBE_TTL_MS)
}

function cacheKey(baseUrl, key, model) {
  return createHash("sha256").update(JSON.stringify([baseUrl, key, model])).digest("hex")
}

async function probeCacheStore(directory) {
  const path = directory ? joinPath(directory, PROBE_CACHE_FILE) : null
  if (!probeCacheStores.has(path)) {
    const loading = (async () => {
      const store = { path, entries: {}, inFlight: new Map(), writing: Promise.resolve() }
      if (path) {
        try {
          const text = await readFile(path, "utf8")
          const data = text.length <= 1024 * 1024 ? JSON.parse(text) : null
          if (data?.version === 1 && data.entries && typeof data.entries === "object" && !Array.isArray(data.entries)) {
            const now = Date.now()
            for (const [scope, entry] of Object.entries(data.entries)) {
              if (/^[a-f0-9]{64}$/.test(scope) && validProbe(entry, now)) {
                store.entries[scope] = { at: entry.at, value: entry.value }
              }
            }
          }
        } catch {}
      }
      return store
    })()
    probeCacheStores.set(path, loading)
  }
  return probeCacheStores.get(path)
}

function resetProbeCache() {
  probeCacheStores.clear()
}

function cachedProbe(store, scope) {
  const hit = store.entries[scope]
  return validProbe(hit, Date.now()) ? hit.value : undefined
}

async function rememberProbe(store, scope, value) {
  const now = Date.now()
  store.entries[scope] = { at: now, value }
  for (const [id, entry] of Object.entries(store.entries)) {
    if (!validProbe(entry, now)) delete store.entries[id]
  }
  if (!store.path) return
  store.writing = store.writing.then(async () => {
    const temporary = `${store.path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(store.path), { recursive: true })
      await writeFile(temporary, JSON.stringify({ version: 1, entries: store.entries }), { mode: 0o600 })
      await rename(temporary, store.path)
    } catch {
      // A failed cache write must not change the current model result.
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  })
  await store.writing
}

async function toolSupportWithCache(store, baseUrl, key, model, ua, allowProbe) {
  const scope = cacheKey(baseUrl, key, model)
  const cached = cachedProbe(store, scope)
  if (cached !== undefined || !allowProbe) return cached
  if (store.inFlight.has(scope)) return store.inFlight.get(scope)
  const pending = (async () => {
    const value = await probeToolSupport(baseUrl, key, model, ua)
    // 探测在途时，普通请求可能已经收到明确的工具拒绝。
    if (cachedProbe(store, scope) === false) return false
    await rememberProbe(store, scope, value)
    return value
  })()
  store.inFlight.set(scope, pending)
  try { return await pending } finally {
    store.inFlight.delete(scope)
  }
}

// 一次最多 limit 个并发。
async function mapWithLimit(items, limit, fn) {
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

function formatTokenAmount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return "—"
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)} 亿`
  if (n >= 10000) return `${(n / 10000).toFixed(2)} 万`
  return String(Math.trunc(n))
}

// 浏览器登录：起一个浏览器窗口，用户正常登录，插件用 CDP 取回面板令牌。
async function browserAuthorize({ panelBase, userAgent, autoProvisionKeys }) {
  const session = await openBrowserSession(PANEL_LOGIN, {
    targetPrefix: `${PANEL_SITE}/`,
  })
  return {
    url: "",
    instructions:
      "在刚打开的浏览器窗口里登录麦块云（minekuai.cn），登录完插件会自动接手。",
    method: "auto",
    opened: true,
    callback: async () => {
      try {
        const found = await session.session(5 * 60 * 1000)
        if (!found?.accessToken) {
          return { type: "failed", error: "登录超时了，请重新发起登录" }
        }
        const ua = pickUserAgent(null, userAgent)
        let me
        try {
          me = await panelRequest(panelBase, "/app/member/me", { token: found.accessToken, ua })
        } catch (err) {
          return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }
        }
        if (!panelSucceeded(me)) {
          return { type: "failed", error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}` }
        }
        const email = me.data?.email ?? me.data?.nickname ?? me.data?.phoneMasked ?? undefined
        const key = await resolvePanelApiKey(panelBase, found.accessToken, ua, autoProvisionKeys)
        if (!key) {
          return {
            type: "failed",
            error: autoProvisionKeys
              ? "未能创建可用的 API key，请重试登录或在麦块云控制台手动创建密钥"
              : "麦块云的 API key 只在创建时显示一次，插件无法读取已有密钥。请改用「麦块云网页令牌 + API key」登录，或在插件选项中启用 autoProvisionKeys 让插件新建一把密钥。",
          }
        }
        return {
          type: "success",
          access: key,
          refresh: "",
          expires: found.expiresAt ?? 0,
          panelToken: found.accessToken,
          accountId: email,
          metadata: {
            email,
            panelToken: found.accessToken,
            expiresAt: found.expiresAt ?? 0,
          },
        }
      } catch (error) {
        return {
          type: "failed",
          error: String(error?.message ?? error).slice(0, 500),
        }
      } finally {
        await session.close()
      }
    },
  }
}

// 面板数据只用于账号卡片展示，不参与路由。
async function readPanelUsageWindows(input, auth, panelBase, ua, signal = AbortSignal.timeout(3000)) {
  const token = String(panelTokenOf(auth) ?? "").trim()
  if (!token) return { windows: [], auth, balance: undefined, checkinToken: "", checkinStatus: null }

  const read = (path) => panelRequest(panelBase, path, { token, ua, signal }).catch(() => null)
  const [checkin, tokenInfo, balanceInfo] = await Promise.all([
    read("/app/checkin"),
    read("/app/token"),
    read("/app/balance"),
  ])

  const windows = []
  if (checkin?.ok) {
    const status = checkin.data ?? {}
    if (status.enabled !== false) {
      const awarded = Number(status.awardedToday)
      const awardable = Number(status.awardable)
      const display = status.checkedIn === true
        ? `今日已签到${Number.isFinite(awarded) && awarded > 0 ? ` · +${awarded} 鱼币` : ""}`
        : status.capReached === true
          ? "鱼币已达上限"
          : status.ipLimitReached === true
            ? "今日名额已满"
            : Number.isFinite(awardable) && awardable > 0
              ? `今日可签到 · 可领 ${awardable} 鱼币`
              : "今日暂无可领"
      windows.push({ name: "每日签到", display, aside: true })
    }
  }

  if (tokenInfo?.ok) {
    const todayRemaining = Number(tokenInfo.data?.today?.remaining)
    const permanent = Number(tokenInfo.data?.permanent?.balance)
    if (Number.isFinite(todayRemaining) || Number.isFinite(permanent)) {
      const parts = []
      if (Number.isFinite(todayRemaining)) parts.push(`今日剩余 ${formatTokenAmount(todayRemaining)}`)
      if (Number.isFinite(permanent)) parts.push(`永久 ${formatTokenAmount(permanent)}`)
      windows.push({ name: "免费 Token", display: parts.join(" · "), aside: true })
    }
    const paid = Number(tokenInfo.data?.paid?.balance)
    if (Number.isFinite(paid)) {
      windows.push({ name: "付费 Token", display: formatTokenAmount(paid), aside: true })
    }
  }

  const balance = balanceInfo?.ok ? Number(balanceInfo.data?.balance) : undefined
  if (Number.isFinite(balance)) {
    windows.push({ name: "账户余额", display: `¥${balance.toFixed(2)}`, aside: true })
  }
  return {
    windows,
    auth,
    balance: Number.isFinite(balance) ? balance : undefined,
    checkinToken: token,
    checkinStatus: checkin?.ok ? checkin.data ?? null : null,
  }
}

// 自动签到：Magpie 读取账号用量约每 10 分钟一次，面板窗口里已取回签到状态，
// 在可领取时顺手 POST 一次；空状态/名额满/已签到时不发请求。
// 失败不阻塞用量读取，下轮用量读取时会再检查。
async function autoClaimCheckin(panelBase, token, ua, status) {
  const blocked = checkinBlock(status)
  if (blocked) return
  try {
    await panelRequest(panelBase, "/app/checkin", {
      method: "POST",
      token,
      ua,
      signal: AbortSignal.timeout(3000),
    })
  } catch {
    // 网络或面板错误：下次用量读取再试，不影响本次用量展示。
  }
}

// 三种登录方式下凭据存放的位置不一样，这里统一读出来：
//   - api 型（粘贴 API key）：key = 网关 key，metadata.accessToken = 面板令牌
//   - oauth 型（浏览器登录）：access = 网关 key，panelToken = 面板令牌
//   - api 型（粘贴面板令牌）：key = 网关 key，metadata.accessToken = 面板令牌
function apiKeyOf(auth) {
  return auth?.key ?? auth?.access ?? auth?.metadata?.apiKey ?? ""
}

function panelTokenOf(auth) {
  return auth?.panelToken ?? auth?.metadata?.panelToken ?? auth?.metadata?.accessToken ?? ""
}

function emailOf(auth) {
  return auth?.accountId ?? auth?.metadata?.email ?? undefined
}

export const _internal = {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  classifyCheckin,
  checkinBlock,
  extractList,
  parseTokenInput,
  apiKeyOf,
  panelTokenOf,
  emailOf,
  panelBaseFrom,
  panelUrl,
  resolvePanelApiKey,
  createPanelKey,
  formatTokenAmount,
  resetProbeCache,
  ALLOWED_UA_TOKENS,
  UA_PRESETS,
  DEFAULT_UA,
  CODEX_UA,
  requiresCodexClient,
  requestUserAgent,
}

export const MinekuaiPlugin = async (input, options) => {
  // magpie 的配置目录：缓存文件放在那里，不能写进插件目录。
  const magpieDir = String(input?.directory ?? input?.worktree ?? "").trim()
  const baseUrl = String(options?.baseUrl ?? BASE_URL).replace(/\/+$/, "")
  // 麦块云控制台与网关不同主机；默认用官方控制台，也可单独配置。
  const panelBase = options?.panelBaseUrl ??
    (baseUrl === BASE_URL ? PANEL_SITE : panelBaseFrom(baseUrl))
  // Responses 可选预设 UA；Claude 请求沿用真实客户端发送的 UA。
  const userAgent = resolveUserAgent(options?.userAgent)
  // 供应商那一行的图标，缺了会显示默认黑图标。
  const icon = await pluginIcon(options?.iconSource, panelBase, userAgent)
  const historyPacking = options?.historyPacking !== false
  // 预设只用于冷启动。packResponsesHistory 按 repackQuantum 留出余量并对齐归档边界。
  const presetModelTurns = options?.presetTurnLimits === false ? undefined : 100
  const repackQuantum = Number.isSafeInteger(options?.repackQuantum) && options.repackQuantum > 0
    ? Math.min(options.repackQuantum, 60)
    : undefined
  const upstreamRecovery = options?.upstreamRecovery === true
  const autoProvisionKeys = options?.autoProvisionKeys !== false
  const autoCheckin = options?.autoCheckin !== false
  const probeToolCapabilities = options?.probeToolCapabilities === true
  const turnLimits = createTurnLimitCache(magpieDir)

  // 两种登录方式都读缓存，只有显式开启且费用允许时才发探测请求。
  async function applyToolSupport(models, ua) {
    const store = await probeCacheStore(magpieDir)
    await mapWithLimit(models, 4, async ({ entry, key, group }) => {
      if (isClaudeModel(entry.id)) return
      const allowProbe = probeToolCapabilities && (!group || group.source !== "dedicated" && Number(group.rate) <= 1)
      const supported = await toolSupportWithCache(store, baseUrl, key, entry.id, ua, allowProbe)
      if (typeof supported !== "boolean") return
      entry.tool_call = supported
      entry.capabilities.toolcall = supported
      if (!supported) entry.tag = "曾拒绝工具调用"
    })
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "麦块云",
        npm: "@ai-sdk/openai", // OpenAI Responses
        api: baseUrl,
        models: Object.fromEntries(Object.entries(MODELS).map(([id, spec]) => [id, modelEntry(spec, id)])),
      }
    },

    auth: {
      provider: PROVIDER,
      ...(icon ? { icon } : {}),
      methods: [
        {
          // 点一下就能登录：起一个浏览器窗口让用户正常登录，
          // 插件用 CDP 把面板的会话令牌取回来。
          type: "oauth",
          label: "麦块云浏览器登录（可自动签到；自动新建缺失的 API key）",
          authorize: () => browserAuthorize({ panelBase, userAgent, autoProvisionKeys }),
        },
        {
          type: "api",
          label: "麦块云 API key",
          placeholder: "sk-…",
        },
        {
          // 网页令牌方式：签到需要控制台登录令牌，API key 干不了这事。
          type: "api",
          label: "麦块云网页令牌（服务器/Docker 可用，无需浏览器，可自动签到）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页登录令牌",
              placeholder: "localStorage 的 aivideo-auth（整段 JSON 或 token）",
            },
            {
              type: "password",
              key: "apiKey",
              message: "API key（留空则自动新建）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken)
            const accessToken = parsed.accessToken
            const explicitKey = String(inputs?.apiKey ?? "").trim()
            const ua = pickUserAgent(null, userAgent)

            if (!accessToken) {
              return { type: "failed", error: "缺少网页登录令牌" }
            }

            // 先验一下令牌，顺便拿到账号标识。
            let email
            try {
              const me = await panelRequest(panelBase, "/app/member/me", { token: accessToken, ua })
              if (!panelSucceeded(me)) {
                return {
                  type: "failed",
                  error: `网页令牌无效：${me.message ?? `HTTP ${me.status}`}`,
                }
              }
              email = me.data?.email ?? me.data?.nickname ?? me.data?.phoneMasked ?? undefined
            } catch (err) {
              return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }
            }

            let key = explicitKey
            if (!key) {
              key = await resolvePanelApiKey(panelBase, accessToken, ua, autoProvisionKeys)
              if (!key) {
                return {
                  type: "failed",
                  error: autoProvisionKeys
                    ? "未能创建可用的 API key，请重试或在麦块云控制台手动创建密钥"
                    : "麦块云的 API key 只在创建时显示一次，插件无法读取已有密钥。请在上面填写 API key，或在插件选项中启用 autoProvisionKeys 让插件新建一把密钥。",
                }
              }
            }

            return {
              type: "success",
              key,
              accountId: email,
              metadata: {
                email,
                accessToken,
              },
            }
          },
        },
      ],
      // 账号余额与用量窗口：余额和 Token 来自麦块云控制台。
      // 顶层 balance 由 magpie 记入 balance-history.json，用来画余额走势。
      async usage(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { error: "没有登录", windows: [] }
        const ua = pickUserAgent(null, userAgent)
        try {
          const panel = await readPanelUsageWindows(
            input,
            auth,
            panelBase,
            ua,
            AbortSignal.timeout(3000),
          )
          if (autoCheckin && panel.checkinToken && panel.checkinStatus) {
            await autoClaimCheckin(panelBase, panel.checkinToken, ua, panel.checkinStatus)
          }
          const out = { windows: panel.windows }
          if (Number.isFinite(panel.balance)) out.balance = `${panel.balance.toFixed(2)} CNY`
          return out
        } catch (err) {
          return { error: String(err?.message ?? err), windows: [] }
        }
      },
      // 每日签到：麦块云控制台的 /app/checkin，用网页会话令牌鉴权。
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!apiKeyOf(auth)) return { outcome: "failed", message: "账号未登录" }

        const ua = pickUserAgent(null, userAgent)
        const token = String(panelTokenOf(auth) ?? "").trim()
        if (!token) {
          return {
            outcome: "ineligible",
            message:
              "该账号没有网页会话令牌，无法自动签到。请用「麦块云浏览器登录」或「麦块云网页令牌」方式登录。",
          }
        }

        let state
        try {
          state = await panelRequest(panelBase, "/app/checkin", { token, ua })
        } catch (err) {
          return { outcome: "failed", message: `无法访问面板：${String(err?.message ?? err)}` }
        }

        if (state.status === 401) {
          return {
            outcome: "failed",
            message: "网页会话已过期，请重新登录（magpie plugin login minekuai）",
          }
        }
        if (!panelSucceeded(state)) {
          return {
            outcome: "failed",
            message: `读取签到状态失败：${state.message ?? `HTTP ${state.status}`}`,
          }
        }

        const status = state.data ?? {}
        const blocked = checkinBlock(status)
        if (blocked) return blocked

        // 领取
        let claim
        try {
          claim = await panelRequest(panelBase, "/app/checkin", { method: "POST", token, ua })
        } catch (err) {
          return { outcome: "failed", message: `签到失败：${String(err?.message ?? err)}` }
        }

        if (panelSucceeded(claim)) {
          const result = claim.data ?? {}
          if (result.checkedIn === false && result.capReached === true) {
            return { outcome: "failed", message: "鱼币余额已达上限，本次没有签到" }
          }
          const amount = result.awarded ?? status.awardable
          const tokens = Number(result.tokens)
          return {
            outcome: "claimed",
            credit: typeof amount === "number" ? amount : undefined,
            message:
              `签到成功，获得 ${typeof amount === "number" ? amount : 0} 鱼币` +
              (Number.isFinite(tokens) && tokens > 0 ? `，另得 ${formatTokenAmount(tokens)} Token` : ""),
          }
        }
        if (claim.reason === "already_checked_in") {
          return { outcome: "done", message: "今天已经签过到了" }
        }
        if (claim.reason === "checkin_ip_limit") {
          return { outcome: "inactive", message: "今日名额已满，请明天再来" }
        }
        return {
          outcome: "failed",
          message: `签到失败：${claim.message ?? `HTTP ${claim.status}`}`,
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return {}
        return {
          baseURL: baseUrl,
          apiKey: key,
          async fetch(input, init) {
            const headers = new Headers(init?.headers ?? input?.headers)
            const credentialAllowed = sameOriginAsBase(input, baseUrl)
            if (credentialAllowed) {
              if (!headers.get("authorization") && !headers.has("x-api-key")) {
                headers.set("authorization", `Bearer ${key}`)
              }
            } else {
              // 其他地址：不注入插件自己的 key，但保留调用方已经自带的凭据。
            }

            let claudeRequest = false
            let requestModel
            const multipart = headers.get("content-type")?.includes("multipart")
            let body = init?.body
            if (body == null && !multipart && input instanceof Request && input.body) {
              body = await input.clone().arrayBuffer()
            }
            let replayable = false
            let originalText
            let serialized
            let scope
            let modelScope
            let responsesPost = false
            let toolScope
            let encode
            let canPack = false
            const packingOptions = async () => {
              const [maxTurns, maxModelTurns] = await Promise.all([turnLimits.get(scope), turnLimits.get(modelScope)])
              return {
                historyPacking,
                maxTurns,
                maxModelTurns: maxModelTurns ?? (responsesPost ? presetModelTurns : undefined),
                repackQuantum,
              }
            }
            if (body != null && !multipart) {
              const sourceBody = body
              const text = typeof sourceBody === "string" ? sourceBody : new TextDecoder().decode(sourceBody)
              let normalized = normalizeResponsesBody(text, { historyPacking: false })

              originalText = normalized
              encode = typeof sourceBody === "string" ? value => value
                : value => value === text ? sourceBody : new TextEncoder().encode(value)
              try {
                const parsed = JSON.parse(originalText)
                requestModel = typeof parsed?.model === "string" ? parsed.model : undefined
                claudeRequest = isClaudeModel(parsed?.model)
                if (parsed && typeof parsed === "object" && "input" in parsed) {
                  canPack = Array.isArray(parsed.input) && (parsed.input.filter(item => item?.role === "user").length > 1 ||
                    countResponsesModelTurns(parsed.input) > 0)
                  const url = input?.url ?? String(input)
                  const credential = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? headers.get("x-api-key")
                  if (credential) {
                    scope = turnLimitScope(url, credential, parsed.model)
                    modelScope = turnLimitScope(url, credential, parsed.model, "model")
                    responsesPost = !!modelScope && credentialAllowed && !claudeRequest && isResponsesPost(input, init, baseUrl)
                    if (responsesPost && Array.isArray(parsed.tools) &&
                        parsed.tools.some(tool => tool?.type === "function" || tool?.type === "custom")) {
                      toolScope = cacheKey(baseUrl, credential, parsed.model)
                    }
                  }
                }
              } catch {}
              serialized = normalizeResponsesBody(originalText, await packingOptions())
              body = encode(serialized)
              replayable = true
            }
            if (!claudeRequest) headers.set("user-agent", requestUserAgent(requestModel, headers.get("user-agent"), userAgent))
            // fetch 不会像 Authorization 一样自动从跨域重定向移除 x-api-key。
            const redirect = headers.has("x-api-key") ? "manual" : init?.redirect

            // 上游路由死循环（loop detected）是节点池的瞬时故障，立即重发基本就能命中正常节点，
            // 所以不必等用户打开 upstreamRecovery，也不占用那 15 秒退避预算。
            const recoverable = replayable && credentialAllowed &&
              recoveryRequestAllowed(input, init, baseUrl, serialized)
            const canRecover = upstreamRecovery && recoverable
            const canRetryLoop = recoverable
            const signal = init?.signal ?? input?.signal
            const recoveryState = { attempts: 0, loopAttempts: 0, waitedMs: 0 }
            const recover = async (failure, response) => {
              const loop = recoveryKind(failure) === "loop"
              if (loop ? !canRetryLoop : !canRecover) return false
              signal?.throwIfAborted()
              const plan = recoveryPlan(failure, recoveryState, response?.headers.get("retry-after"))
              if (!plan) return false
              if (plan.loop) recoveryState.loopAttempts++
              else recoveryState.attempts++
              recoveryState.waitedMs += plan.delay
              if (response?.body) await response.body.cancel().catch(() => {})
              await waitForRecovery(plan.delay, signal)
              return true
            }
            let uaRetried = false
            let transportRetried = false
            let turnRetried = false
            for (;;) {
              const sentHistory = scope ? JSON.parse(serialized).input : undefined
              const sentModels = countResponsesModelTurns(sentHistory)
              const rememberFeedback = async feedback => {
                if (!feedback) return
                if (feedback.metric === "user") return turnLimits.remember(scope, feedback.limit)
                if (feedback.limit === undefined && sentModels === 0) return
                // A reported model count is a rejected count, not an exact ceiling. Back off conservatively.
                const proposed = feedback.limit === undefined
                  ? Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) : Math.max(0, feedback.limit - 5)
                await turnLimits.remember(modelScope, proposed, "model")
              }
              let fetched
              try {
                if (canRecover) signal?.throwIfAborted()
                fetched = await fetch(input, { ...init, headers, body, redirect })
              } catch (error) {
                const failure = transportFailure(error)
                if (await recover(failure)) continue
                // upstreamRecovery 关着时也给连接级失败一次机会：响应头之前就断了，
                // 上游通常还没开始生成，重发不会重复计费；只补一次，不放大问题。
                if (failure && !transportRetried && replayable && credentialAllowed &&
                    recoveryRequestAllowed(input, init, baseUrl, serialized) && !signal?.aborted) {
                  transportRetried = true
                  await waitForRecovery(1200, signal)
                  continue
                }
                throw error
              }
              const canFallbackUa = !claudeRequest && !requiresCodexClient(requestModel) && fetched.status === 403 && replayable && !uaRetried &&
                headers.get("user-agent") !== DEFAULT_UA
              const observeFailure = toolScope && !fetched.redirected ? async failure => {
                if (rejectsToolCalls(failure, fetched.status)) {
                  await rememberProbe(await probeCacheStore(magpieDir), toolScope, false)
                }
              } : undefined
              let inspected
              try {
                inspected = scope || canFallbackUa || canRecover || canRetryLoop ? await inspectStreamTurnLimit(fetched,
                  (_limit, feedback) => rememberFeedback(feedback), {
                    peek: (historyPacking && !turnRetried && canPack) || canFallbackUa || canRecover || canRetryLoop,
                    recovery: canRecover || canRetryLoop,
                    onFailure: observeFailure,
                  }) : { response: fetched }
              } catch (error) {
                // 仅预读阶段抛出的连接错误可恢复；此时还没有向客户端交付输出。
                if (await recover(recoveryTransportFailure(error))) continue
                throw error
              }
              const res = inspected.response
              let feedback = inspected.feedback
              let clientNotAllowed = inspected.errorCode === "client_not_allowed" || isClientRejection(inspected.failure)
              let nonInteractiveClientRejected = isNonInteractiveClientRejection(inspected.failure)
              let incompleteError = false
              let outputStarted = false
              let failure = inspected.failure
              if (replayable && feedback === undefined &&
                  !res.headers.get("content-type")?.includes("text/event-stream") &&
                  (!res.ok || res.headers.get("content-type")?.includes("application/json"))) {
                let error
                if (canRecover) {
                  const errorText = await readRecoveryText(res, signal)
                  if (errorText === undefined) {
                    incompleteError = true
                  } else {
                    clientNotAllowed ||= isClientRejection(errorText)
                    nonInteractiveClientRejected ||= isNonInteractiveClientRejection(errorText)
                    try { error = JSON.parse(errorText) } catch { error = null }
                    clientNotAllowed ||= isClientRejection(error)
                    nonInteractiveClientRejected ||= isNonInteractiveClientRejection(error)
                    if (error !== undefined && error?.status !== "completed" && error?.response?.status !== "completed") {
                      failure = recoveryFailure(error, res.ok ? undefined : "error")
                      if (failure || !res.ok) failure = { ...failure, status: failure?.status ?? res.status }
                    }
                  }
                } else {
                  const peek = await res.clone().text()
                  clientNotAllowed ||= isClientRejection(peek)
                  nonInteractiveClientRejected ||= isNonInteractiveClientRejection(peek)
                  try { error = JSON.parse(peek) } catch {}
                  // 路由死循环在 upstreamRecovery 关闭时也要能识别出来。
                  failure = recoveryFailure(error, res.ok ? undefined : "error")
                  if (failure || !res.ok) failure = { ...failure, status: failure?.status ?? res.status }
                }
                if (!res.ok || error?.status !== "completed") feedback = parseTurnFeedback(error)
                outputStarted = hasResponseOutput(error)
                if (observeFailure && !outputStarted && !feedback) {
                  await observeFailure(failure ?? recoveryFailure(error, res.ok ? undefined : "error"))
                }
              }
              if (canFallbackUa && clientNotAllowed && !nonInteractiveClientRejected && !outputStarted && !incompleteError) {
                uaRetried = true
                headers.set("user-agent", DEFAULT_UA)
                if (res.body) await res.body.cancel().catch(() => {})
                continue
              }
              if (scope && feedback !== undefined) {
                await rememberFeedback(feedback)
                if (historyPacking && !turnRetried && !outputStarted) {
                  const limits = await packingOptions()
                  const retry = normalizeResponsesBody(originalText, limits)
                  const packed = JSON.parse(retry).input
                  if (retry !== serialized && Array.isArray(packed) &&
                      (!isTurnLimit(limits.maxTurns) || packed.filter(item => item?.role === "user").length <= limits.maxTurns) &&
                      (limits.maxModelTurns === undefined || countResponsesModelTurns(packed) <= limits.maxModelTurns) &&
                      (feedback.metric !== "model" || countResponsesModelTurns(packed) < sentModels)) {
                    turnRetried = true
                    serialized = retry
                    body = encode(retry)
                    if (res.body) await res.body.cancel().catch(() => {})
                    continue
                  }
                }
              }
              if ((canRecover || canRetryLoop) && feedback === undefined && !outputStarted && !incompleteError && failure &&
                  await recover({ ...failure, status: failure.status ?? res.status }, res)) continue
              return res
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = apiKeyOf(auth)
        if (!key) return fallbackModels(provider.models)
        const ua = pickUserAgent(null, userAgent)
        const token = String(panelTokenOf(auth) ?? "").trim()

        // 控制台模型清单提供上下文长度、输出上限和能力标签。
        const meta = new Map()
        if (token) {
          try {
            const res = await panelRequest(panelBase, "/app/llm/models", { token, ua })
            if (panelSucceeded(res)) {
              for (const row of extractList(res.data)) {
                if (row?.code) meta.set(String(row.code), row)
              }
            }
          } catch {}
        }

        let data
        try {
          const res = await fetch(`${baseUrl}/models`, {
            headers: { authorization: `Bearer ${key}`, "user-agent": ua },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return fallbackModels(provider.models)
          const body = await res.json()
          if (!Array.isArray(body?.data)) return fallbackModels(provider.models)
          data = body.data
        } catch {
          return fallbackModels(provider.models)
        }

        const out = {}
        const toolProbes = []
        for (const row of data) {
          const id = row?.id
          if (!id || id.startsWith("gpt-image")) continue
          const panelRow = meta.get(id)
          const spec = MODELS[id] ?? CLAUDE_OPUS_MODELS[id]
          const context = Number(panelRow?.contextWindow ?? panelRow?.maxInputTokens)
          const output = Number(panelRow?.maxOutput)
          const capabilities = Array.isArray(panelRow?.capabilities)
            ? panelRow.capabilities.map(String)
            : []
          const capabilitiesKnown = capabilities.length > 0
          const reasoning = spec ? true : capabilities.includes("reasoning")
          const toolCall = capabilitiesKnown
            ? capabilities.includes("tools") || capabilities.includes("function_calling")
            : true
          const name = modelDisplayName(id, panelRow?.name ?? row.display_name ?? row.name)
          const entry = wireEntry(
            spec
              ? modelEntry(spec, id)
              : {
                  id,
                  name,
                  limit: {
                    context: Number.isFinite(context) && context > 0
                      ? context
                      : liveModelLimit(id).context,
                    output: Number.isFinite(output) && output > 0
                      ? output
                      : liveModelLimit(id).output,
                  },
                  reasoning,
                  tool_call: toolCall,
                  modalities: { input: ["text"] },
                  variants: reasoning ? { low: {}, medium: {}, high: {} } : {},
                },
            { apiId: id, baseUrl, name, reasoning },
          )
          if (!toolCall) {
            entry.tool_call = false
            entry.capabilities.toolcall = false
          } else if (!capabilitiesKnown) {
            toolProbes.push({ entry, key, group: null })
          }
          out[id] = entry
        }

        await applyToolSupport(toolProbes, ua)
        return out
      },
    },
  }
}
