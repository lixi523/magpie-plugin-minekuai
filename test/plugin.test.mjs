import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { _internal, MinekuaiPlugin } from "../index.mjs"
import {
  browserArgs,
  browserProfileDir,
  findBrowser,
  waitForBrowserSession,
} from "../browser.mjs"

const {
  normalizeResponsesBody,
  pickUserAgent,
  resolveUserAgent,
  uaToken,
  probeToolSupport,
  mapWithLimit,
  classifyCheckin,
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
  UA_PRESETS,
  DEFAULT_UA,
  requiresCodexClient,
} = _internal

test("uaToken 只取斜杠前的客户端名", () => {
  expect(uaToken("omp/18.22.2")).toBe("omp")
  expect(uaToken("opencode/1.0.0 (magpie)")).toBe("opencode")
  expect(uaToken("Bun/1.4.2")).toBe("bun")
  expect(uaToken("omp")).toBe(null)
  expect(uaToken(undefined)).toBe(null)
})

test("保留受支持的 Codex CLI UA，其余替换成符合最低版本要求的默认客户端", () => {
  expect(pickUserAgent("claude-cli/2.0.0")).toBe("claude-cli/2.0.0")
  expect(pickUserAgent("cursor/1.0")).toBe("cursor/1.0")
  expect(pickUserAgent("codex_cli_rs/0.177.4 (Windows; x86_64)")).toBe("codex_cli_rs/0.177.4 (Windows; x86_64)")
  expect(pickUserAgent("Bun/1.4.2")).toBe(DEFAULT_UA)
  expect(pickUserAgent(null)).toBe(DEFAULT_UA)
  expect(DEFAULT_UA).toBe("opencode/2.5.0")
})

test.each([
  "gpt-5.6-sol",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "codex-auto-review",
  "minekuai/gpt-6.1-terra-g4",
])("所有 GPT/Codex 家族模型都走最新 Codex 身份：%s", model => {
  expect(requiresCodexClient(model)).toBe(true)
})

test.each(["claude-opus-5-5", "deepseek-chat", undefined])("非 GPT/Codex 模型保留常规客户端策略：%s", model => {
  expect(requiresCodexClient(model)).toBe(false)
})

test("图标从插件自带的 icon.png 读取，两处图标内容一致", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const png = await readFile(new URL("../icon.png", import.meta.url))
  const expected = `data:image/png;base64,${png.toString("base64")}`
  expect(plugin.auth.icon).toBe(expected)
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.magpie.icon).toBe(expected)
})

test("图标来源可选：站点 logo、指定地址，站点读不到时退回自带图标", async () => {
  const original = globalThis.fetch
  const png = await readFile(new URL("../icon.png", import.meta.url))
  const bundled = `data:image/png;base64,${png.toString("base64")}`
  const requested = []
  try {
    globalThis.fetch = async (input) => {
      requested.push(String(input))
      return Response.json({ code: 0, data: { site_logo: "/uploads/logo.svg" } })
    }
    const site = await MinekuaiPlugin({}, { iconSource: "site" })
    expect(requested).toEqual(["https://minekuai.cn/app/site/banner"])
    expect(site.auth.icon).toBe("https://minekuai.cn/uploads/logo.svg")

    globalThis.fetch = async () => Response.json({ code: 200, data: { site_logo: "" } })
    const blank = await MinekuaiPlugin({}, { iconSource: "site" })
    expect(blank.auth.icon).toBe(bundled)

    globalThis.fetch = async () => {
      throw new TypeError("network down")
    }
    const offline = await MinekuaiPlugin({}, { iconSource: "site" })
    expect(offline.auth.icon).toBe(bundled)

    const picked = await MinekuaiPlugin({}, { iconSource: "https://cdn.example/logo.png" })
    expect(picked.auth.icon).toBe("https://cdn.example/logo.png")
  } finally {
    globalThis.fetch = original
  }
})

test("Responses 请求保留 Codex CLI UA 发往麦块云", async () => {
  const original = globalThis.fetch
  const sent = []
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push(new Headers(init.headers).get("user-agent"))
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MinekuaiPlugin({}, {})
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-key" }))
    const response = await loader.fetch("https://ai-api.minekuai.cn/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "codex_cli_rs/0.178.0" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "ping" }),
    })

    expect(response.ok).toBe(true)
    expect(sent).toEqual(["codex_cli_rs/0.178.0"])
  } finally {
    globalThis.fetch = original
  }
})

test.each([
  ["GPT-6.3 Astra 默认身份", {}, "gpt-6.3-astra", {}],
  ["GPT-6.3 Astra 显式身份", { userAgent: "claude" }, "gpt-6.3-astra", {}],
  ["GPT-6.3 Astra 主 key", {}, "gpt-6.3-astra", {}],
  ["GPT-6.2 Sol 默认身份", {}, "gpt-6.2-sol", {}],
  ["GPT-6.2 Sol 显式身份", { userAgent: "claude" }, "gpt-6.2-sol", {}],
  ["GPT-5.6 Sol 默认身份", {}, "gpt-5.6-sol", {}],
  ["GPT-5.4 Mini 默认身份", {}, "gpt-5.4-mini", {}],
  ["GPT-5.3 Codex Spark 默认身份", {}, "gpt-5.3-codex-spark", {}],
  ["Codex Auto Review 默认身份", {}, "codex-auto-review", {}],
  ["GPT-6.2 Sol 更新旧版 Codex 身份", {}, "gpt-6.2-sol", {}, "codex_cli_rs/0.177.4 (Windows; x86_64)", "codex_cli_rs/0.178.0"],
  ["GPT-6.2 Sol 保留新版 Codex 身份", {}, "gpt-6.2-sol", {}, "codex_cli_rs/0.178.0 (Windows; x86_64)"],
])("需要 Codex 客户端身份的模型使用当前 Codex UA：%s", async (...row) => {
  const [_name, options, model, metadata, currentUa, expectedUa] = row
  const original = globalThis.fetch
  const sent = []
  const expectedModel = model === "gpt-6.3-astra-g4" ? "gpt-6.3-astra" : model
  const requestUa = typeof currentUa === "string" ? currentUa : undefined
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push({
        userAgent: new Headers(init.headers).get("user-agent"),
        authorization: new Headers(init.headers).get("authorization"),
        model: JSON.parse(init.body).model,
      })
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MinekuaiPlugin({}, options)
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "primary-key", ...metadata }))
    const response = await loader.fetch("https://ai-api.minekuai.cn/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", ...(requestUa ? { "user-agent": requestUa } : {}) },
      body: JSON.stringify({ model, input: "ping" }),
    })

    expect(response.status).toBe(200)
    expect(sent).toEqual([{
      userAgent: expectedUa ?? requestUa ?? "codex_cli_rs/0.178.0",
      authorization: `Bearer ${metadata.metadata ? "group-key" : "primary-key"}`,
      model: expectedModel,
    }])
  } finally {
    globalThis.fetch = original
  }
})

test("明确拒绝无头批处理时不伪装成其他客户端重试", async () => {
  const original = globalThis.fetch
  const sent = []
  const rejection = { error: {
    code: "client_not_allowed",
    message: "本站 OpenAI 模型仅支持最新交互式官方编程客户端使用，不支持无头批处理",
  } }
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push(new Headers(init.headers).get("user-agent"))
      return Response.json(rejection, { status: 403 })
    }
    const plugin = await MinekuaiPlugin({}, {})
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-key" }))
    const response = await loader.fetch("https://ai-api.minekuai.cn/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "ping" }),
    })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(rejection)
    expect(sent).toEqual(["codex_cli_rs/0.178.0"])
  } finally {
    globalThis.fetch = original
  }
})

test("其他客户端请求仍可在普通客户端 UA 被拒后回退一次", async () => {
  const original = globalThis.fetch
  const sent = []
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push(new Headers(init.headers).get("user-agent"))
      if (sent.length === 1) {
        return Response.json({ error: { message: "本站仅支持编程客户端使用" } }, { status: 403 })
      }
      return Response.json({ status: "completed", output: [] })
    }
    const plugin = await MinekuaiPlugin({}, { userAgent: "claude" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-key" }))
    const response = await loader.fetch("https://ai-api.minekuai.cn/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "ping" }),
    })

    expect(response.status).toBe(200)
    expect(sent).toEqual(["claude-cli/2.1.327 (external, cli)", "opencode/2.5.0"])
  } finally {
    globalThis.fetch = original
  }
})

test.each(["gpt-6.3-astra", "gpt-6.2-sol"])("%s 的 Codex 身份被拒时不降级成 OpenCode", async model => {
  const original = globalThis.fetch
  const sent = []
  const rejection = { error: { code: "client_not_allowed", message: "client_not_allowed" } }
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push(new Headers(init.headers).get("user-agent"))
      return Response.json(rejection, { status: 403 })
    }
    const plugin = await MinekuaiPlugin({}, { userAgent: "omp" })
    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-key" }))
    const response = await loader.fetch("https://ai-api.minekuai.cn/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "ping" }),
    })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(rejection)
    expect(sent).toEqual(["codex_cli_rs/0.178.0"])
  } finally {
    globalThis.fetch = original
  }
})

test("GPT-6.3 Astra 暴露 persistent 和 Codex Fast 服务档位", async () => {
  const plugin = await MinekuaiPlugin({ client: {} }, {})
  const config = {}
  await plugin.config(config)
  const configured = config.provider.minekuai.models["gpt-6.3-astra"]
  expect(Object.keys(configured.variants)).toEqual([
    "low", "medium", "high", "xhigh", "max", "persistent",
  ])
  expect(configured.serviceTiers).toEqual(["priority"])

  const original = globalThis.fetch
  try {
    globalThis.fetch = async url => {
      expect(new URL(url).pathname).toBe("/v1/models")
      return Response.json({ data: [{ id: "gpt-6.3-astra" }] })
    }
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: "sk-fast-tier-test" },
    })
    expect(models["gpt-6.3-astra"].serviceTiers).toEqual(["priority"])
  } finally {
    globalThis.fetch = original
  }

  const normalized = JSON.parse(normalizeResponsesBody(JSON.stringify({
    model: "gpt-6.3-astra", input: "test", service_tier: "priority",
  })))
  expect(normalized.service_tier).toBe("priority")
})

test("Magpie 回退到内置模型列表时仍可选择 Astra Fast", async () => {
  const plugin = await MinekuaiPlugin({ client: {} }, {})
  // Magpie 从 config 重建的模型不含 serviceTiers，以列表引用识别请求失败时的回退。
  const models = {
    "gpt-6.3-astra": { id: "gpt-6.3-astra", limit: { context: 512000 } },
    "gpt-6.1-sol": { id: "gpt-6.1-sol" },
  }
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(null, { status: 503 })
    const fallback = await plugin.provider.models({ models }, { auth: { type: "api", key: "test" } })
    expect(fallback).toBe(models)
    expect(fallback["gpt-6.3-astra"].serviceTiers).toEqual(["priority"])
    expect(fallback["gpt-6.3-astra"].limit.context).toBe(512000)
    expect(fallback["gpt-6.1-sol"].serviceTiers).toBeUndefined()
  } finally {
    globalThis.fetch = original
  }
})

test("显式配置的 UA 优先", () => {
  expect(pickUserAgent("claude-cli/2.0.0", "omp/18.22.2")).toBe("omp/18.22.2")
  expect(pickUserAgent("Bun/1.4.2", "omp/18.22.2")).toBe("omp/18.22.2")
})

test("UA 预设名解析成真实客户端的 UA", () => {
  expect(resolveUserAgent("opencode")).toBe(UA_PRESETS.opencode)
  expect(resolveUserAgent("Claude")).toBe(UA_PRESETS.claude)
  expect(resolveUserAgent("cline")).toBe(UA_PRESETS.cline)
})

test("UA 预设名大小写不敏感", () => {
  expect(resolveUserAgent("OMP")).toBe(UA_PRESETS.omp)
  expect(resolveUserAgent("Cursor")).toBe(UA_PRESETS.cursor)
})

test("完整 UA 字符串原样使用，未知值返回 null", () => {
  expect(resolveUserAgent("claude-cli/2.1.327 (external, cli)")).toBe("claude-cli/2.1.327 (external, cli)")
  expect(resolveUserAgent("Bun/1.4.2")).toBe("Bun/1.4.2")
  expect(resolveUserAgent("nonsense")).toBe(null)
  expect(resolveUserAgent(undefined)).toBe(null)
})

test("每个 UA 预设的第一段都在网关白名单里", () => {
  for (const [key, ua] of Object.entries(UA_PRESETS)) {
    expect(uaToken(ua)).not.toBe(null)
    expect(_internal.ALLOWED_UA_TOKENS.has(uaToken(ua))).toBe(true)
  }
})

test("删掉 previous_response_id 并关闭 store", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({ model: "gpt-5.6", previous_response_id: "resp_1", store: true, input: "hi" }),
    ),
  )
  expect(out.previous_response_id).toBeUndefined()
  expect(out.store).toBe(false)
  expect(out.input).toBe("hi")
})

test("system / developer 消息提升为 instructions", () => {
  const out = JSON.parse(
    normalizeResponsesBody(
      JSON.stringify({
        model: "gpt-5.6",
        input: [
          { role: "system", content: [{ type: "input_text", text: "sys" }] },
          { role: "developer", content: "dev" },
          { role: "user", content: [{ type: "input_text", text: "hi" }] },
        ],
      }),
    ),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "hi" }] }])
  expect(out.instructions).toBe("sys\n\ndev")
})

test("只有 system 消息时降级成 user 消息", () => {
  const out = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-5.6", input: [{ role: "system", content: "only" }] })),
  )
  expect(out.input).toEqual([{ role: "user", content: [{ type: "input_text", text: "only" }] }])
  expect(out.instructions).toBeUndefined()
})

test("非法 JSON 原样返回", () => {
  expect(normalizeResponsesBody("not json")).toBe("not json")
})

test("max 原样发送，ultra 映射到上游接受的 max", () => {
  const max = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "max" } })),
  )
  expect(max.reasoning.effort).toBe("max")
  expect(max.reasoning.summary).toBe("auto")

  const ultra = JSON.parse(
    normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: "ultra" } })),
  )
  expect(ultra.reasoning.effort).toBe("max")

  // low/medium/high 保持原样
  for (const e of ["low", "medium", "high", "xhigh", "max"]) {
    const out = JSON.parse(
      normalizeResponsesBody(JSON.stringify({ model: "gpt-6.1-sol", input: "hi", reasoning: { effort: e } })),
    )
    expect(out.reasoning.effort).toBe(e)
  }
})

test.each(["claude-opus-4-8", "claude-opus-5-g6", "claude-opus-5-5"])("Claude Responses 保留 max，不套 GPT 档位降级（%s）", (model) => {
  const reasoning = { effort: "max" }
  const out = JSON.parse(normalizeResponsesBody(JSON.stringify({ model, input: "hi", reasoning })))
  expect(out.reasoning).toEqual(reasoning)
})

test("mapWithLimit 限制并发", async () => {
  let running = 0
  let peak = 0
  await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, 5))
    running--
  })
  expect(peak).toBeLessThanOrEqual(3)
  expect(peak).toBeGreaterThan(1)
})

test("mapWithLimit 全部执行", async () => {
  const seen = []
  await mapWithLimit([1, 2, 3, 4], 2, async (n) => {
    seen.push(n)
  })
  expect(seen.sort()).toEqual([1, 2, 3, 4])
})

test("mapWithLimit 空数组不报错", async () => {
  await mapWithLimit([], 4, async () => {
    throw new Error("不该被调用")
  })
})

test("探测把各种网关回答归类", async () => {
  const original = globalThis.fetch
  const reply = async (status, body) => {
    globalThis.fetch = async () => new Response(body, { status })
  }
  try {
    // 成功 → 支持工具
    await reply(200, JSON.stringify({ output: [{ type: "function_call" }] }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(true)

    // 明确不支持工具 → 不支持
    await reply(400, JSON.stringify({ error: { message: "m requires Responses for tool calls; this account only supports Chat Completions" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(false)

    // 模型已不在账号池里 → 没测出来（不是"不支持工具"）
    await reply(400, JSON.stringify({ error: { message: 'Model "m" is not supported by any configured account in this group' } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 限流 → 没测出来
    await reply(429, JSON.stringify({ error: { message: "Upstream rate limit exceeded" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 上游 5xx → 没测出来
    await reply(503, JSON.stringify({ error: { message: "Service temporarily unavailable" } }))
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)

    // 网络异常 → 没测出来
    globalThis.fetch = async () => {
      throw new Error("boom")
    }
    expect(await probeToolSupport("https://x/v1", "k", "m", "omp/1")).toBe(null)
  } finally {
    globalThis.fetch = original
  }
})

test.each(["gpt-6.3-astra", "gpt-6.2-sol"])("%s 工具探测使用与模型请求相同的 Codex 身份", async model => {
  const original = globalThis.fetch
  const sent = []
  try {
    globalThis.fetch = async (_input, init) => {
      sent.push({ userAgent: new Headers(init.headers).get("user-agent"), model: JSON.parse(init.body).model })
      return Response.json({ output: [{ type: "function_call", name: "probe_tool" }] })
    }

    expect(await probeToolSupport("https://ai-api.minekuai.cn/v1", "key", model, "opencode/2.5.0")).toBe(true)
    expect(sent).toEqual([{ userAgent: "codex_cli_rs/0.178.0", model }])
  } finally {
    globalThis.fetch = original
  }
})

// ---- 麦块云适配测试 ----------------------------------------------------

const PANEL_ORIGIN = "https://minekuai.cn"
const GATEWAY_ORIGIN = "https://ai-api.minekuai.cn/v1"

function panelOk(data) {
  return Response.json({ code: 200, msg: "操作成功", data })
}

async function withFetch(fetch, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetch
  try { await run() } finally { globalThis.fetch = original }
}

test("令牌输入支持裸 token、access_token JSON 和 aivideo-auth 整段 JSON", () => {
  expect(parseTokenInput("jwt-abc")).toEqual({ accessToken: "jwt-abc" })
  expect(parseTokenInput("")).toEqual({ accessToken: "" })
  expect(parseTokenInput('{"access_token":"a"}')).toEqual({ accessToken: "a" })
  expect(parseTokenInput('{"state":{"token":"b","expireAt":123},"version":0}')).toEqual({
    accessToken: "b",
  })
  // 坏掉的 JSON 当作裸 token
  expect(parseTokenInput("{oops").accessToken).toBe("{oops")
})

test("面板地址由网关地址推出来", () => {
  expect(panelBaseFrom("https://api.example.com/v1")).toBe("https://api.example.com")
  expect(panelBaseFrom("https://api.example.com/v1/")).toBe("https://api.example.com")
  expect(panelBaseFrom("https://minekuai.cn")).toBe("https://minekuai.cn")
  expect(panelUrl("https://minekuai.cn", "/app/checkin")).toBe(
    "https://minekuai.cn/app/checkin",
  )
})

test("分页容器都能摊平成列表", () => {
  expect(extractList([{ id: 1 }])).toEqual([{ id: 1 }])
  expect(extractList({ items: [{ id: 2 }] })).toEqual([{ id: 2 }])
  expect(extractList({ list: [{ id: 3 }] })).toEqual([{ id: 3 }])
  expect(extractList({ rows: [{ id: 3 }] })).toEqual([{ id: 3 }])
  expect(extractList({ data: [{ id: 4 }] })).toEqual([{ id: 4 }])
  expect(extractList(null)).toEqual([])
  expect(extractList(undefined)).toEqual([])
})

test("签到状态分类：未开启 / 已签 / 可签", () => {
  expect(classifyCheckin({ enabled: false }).outcome).toBe("inactive")
  expect(classifyCheckin({ checkedIn: true }).outcome).toBe("done")
  expect(classifyCheckin({ checkedIn: true }).message).toContain("已签到")
  expect(classifyCheckin({ checkedIn: false, awarded: 0.6 }).outcome).toBe("claimed")

  const claim = classifyCheckin({ checkedIn: false, awardedToday: 0.6 }, 0.8)
  expect(claim.outcome).toBe("claimed")
  expect(claim.credit).toBe(0.8)
  expect(claim.message).toContain("0.8")
})

test("formatTokenAmount 按万 / 亿格式化", () => {
  expect(formatTokenAmount(0)).toBe("0")
  expect(formatTokenAmount(12000)).toBe("1.20 万")
  expect(formatTokenAmount(100000000)).toBe("1.00 亿")
  expect(formatTokenAmount(NaN)).toBe("—")
})

test("resolvePanelApiKey 默认不创建；显式启用时才 POST /app/apikeys", async () => {
  const calls = []
  await withFetch(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body })
    return panelOk({ id: 1, name: "magpie", key: "sk-new" })
  }, async () => {
    expect(await resolvePanelApiKey(PANEL_ORIGIN, "tok", "omp/1")).toBe("")
    expect(calls).toHaveLength(0)
    expect(await resolvePanelApiKey(PANEL_ORIGIN, "tok", "omp/1", true)).toBe("sk-new")
    expect(calls).toEqual([
      { url: `${PANEL_ORIGIN}/app/apikeys`, method: "POST", body: JSON.stringify({ name: "magpie" }) },
    ])
  })
})

test("三种登录方式都在 methods 里", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const labels = plugin.auth.methods.map(item => item.label)
  expect(labels).toHaveLength(3)
  expect(labels[0]).toContain("麦块云浏览器登录")
  expect(labels[1]).toBe("麦块云 API key")
  expect(labels[2]).toContain("麦块云网页令牌")
})

test("网页令牌登录：带显式 API key 时不创建密钥", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  const paths = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    paths.push(`${init.method ?? "GET"} ${path}`)
    if (path.endsWith("/app/member/me")) return panelOk({ email: "person@example.test" })
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt", apiKey: "sk-explicit" })
    expect(result.type).toBe("success")
    expect(result.key).toBe("sk-explicit")
    expect(result.accountId).toBe("person@example.test")
    expect(result.metadata).toEqual({ email: "person@example.test", accessToken: "jwt" })
    expect(paths).toEqual(["GET /app/member/me"])
  })
})

test("网页令牌登录：令牌无效时返回失败", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  await withFetch(async () => Response.json({ code: 401, msg: "认证失败" }, { status: 200 }), async () => {
    const result = await method.authorize({ accessToken: "bad", apiKey: "sk-x" })
    expect(result.type).toBe("failed")
    expect(result.error).toContain("网页令牌无效")
  })
})

test("checkin 钩子：没有网页令牌 → ineligible", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const result = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-x" }))
  expect(result.outcome).toBe("ineligible")
})

test("checkin 钩子：领取成功", async () => {
  await withFetch(async (url, init = {}) => {
    const method = init?.method ?? "GET"
    if (method === "POST") {
      return panelOk({ checkedIn: true, awarded: 0.8, tokens: 100000000 })
    }
    return panelOk({ enabled: true, checkedIn: false, awardable: 0.6 })
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("claimed")
    expect(result.credit).toBe(0.8)
    expect(result.message).toContain("0.8")
    expect(result.message).toContain("1.00 亿 Token")
  })
})

test("checkin 钩子：今天已签 → done", async () => {
  await withFetch(async () => panelOk({ enabled: true, checkedIn: true, awardedToday: 0.6 }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
    expect(result.message).toContain("已签到")
  })
})

test("checkin 钩子：重复领取 → done", async () => {
  await withFetch(async (url, init = {}) => {
    if ((init?.method ?? "GET") === "POST") {
      return Response.json({ code: 409, msg: "已经签到", reason: "already_checked_in" }, { status: 409 })
    }
    return panelOk({ enabled: true, checkedIn: false, awardable: 0.6 })
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("done")
  })
})

test("checkin 钩子：会话 401 → failed 并提示重新登录", async () => {
  await withFetch(async () => Response.json({ code: 401, msg: "认证失败" }, { status: 401 }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "expired" },
    }))
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("会话已过期")
    expect(result.message).toContain("minekuai")
  })
})

test("checkin 钩子：活动未开启 → inactive", async () => {
  await withFetch(async () => panelOk({ enabled: false }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("inactive")
  })
})

test("checkin 钩子：鱼币余额上限 → failed", async () => {
  await withFetch(async () => panelOk({ enabled: true, checkedIn: false, capReached: true }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("failed")
    expect(result.message).toContain("上限")
  })
})

test("checkin 钩子：暂无可领 → inactive 且不发 POST", async () => {
  const methods = []
  await withFetch(async (url, init = {}) => {
    methods.push(init?.method ?? "GET")
    return panelOk({ enabled: true, checkedIn: false, awardable: "0.0000" })
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("没有可领取")
    expect(methods).toEqual(["GET"])
  })
})

test("checkin 钩子：签到名额已满 → inactive", async () => {
  await withFetch(async () => panelOk({ enabled: true, checkedIn: false, awardable: "0.5", ipLimitReached: true }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("inactive")
    expect(result.message).toContain("名额")
  })
})

test("checkin 钩子：领取时名额已满 → inactive", async () => {
  await withFetch(async (url, init = {}) => {
    if ((init?.method ?? "GET") === "POST") {
      return Response.json({ code: 409, msg: "今日名额已满", reason: "checkin_ip_limit" }, { status: 409 })
    }
    return panelOk({ enabled: true, checkedIn: false, awardable: "0.5" })
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.checkin(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.outcome).toBe("inactive")
  })
})

test("usage 钩子：账户余额与签到/Token 窗口来自麦块云面板", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    const auth = new Headers(init.headers).get("authorization")
    const clientid = new Headers(init.headers).get("clientid")
    seen.push({ path, auth, clientid })
    if (path === "/app/checkin") return panelOk({ enabled: true, checkedIn: false, awardable: 5 })
    if (path === "/app/token") {
      return panelOk({
        today: { remaining: 12000 },
        permanent: { balance: 250000000 },
        paid: { balance: 0 },
      })
    }
    if (path === "/app/balance") return panelOk({ balance: 12.345 })
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const plugin = await MinekuaiPlugin({}, { autoCheckin: false })
    const result = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.error).toBeUndefined()
    expect(result.balance).toBe("12.35 CNY")
    const byName = Object.fromEntries(result.windows.map(item => [item.name, item.display]))
    expect(byName["每日签到"]).toBe("今日可签到 · 可领 5 鱼币")
    expect(byName["免费 Token"]).toBe("今日剩余 1.20 万 · 永久 2.50 亿")
    expect(byName["付费 Token"]).toBe("0")
    expect(byName["账户余额"]).toBe("¥12.35")
    for (const item of seen) {
      expect(item.auth).toBe("Bearer jwt")
      expect(item.clientid).toBe("428a8310cd442757ae699df5d894f051")
    }
    expect(seen.map(item => item.path).sort()).toEqual(["/app/balance", "/app/checkin", "/app/token"])
  })
})

test("usage 钩子：默认可领取时自动签到，只发一次 POST", async () => {
  const seen = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    const method = init?.method ?? "GET"
    seen.push(`${method} ${path}`)
    if (path === "/app/checkin" && method === "POST") {
      return panelOk({ checkedIn: true, awarded: 0.5, tokens: 100000 })
    }
    if (path === "/app/checkin") return panelOk({ enabled: true, checkedIn: false, awardable: "0.5000" })
    if (path === "/app/token") return panelOk({ today: { remaining: 1 }, permanent: { balance: 2 } })
    if (path === "/app/balance") return panelOk({ balance: 1 })
    throw new Error(`Unexpected request ${method} ${path}`)
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const result = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.error).toBeUndefined()
    expect(seen.filter(item => item === "POST /app/checkin")).toHaveLength(1)
  })
})

test("usage 钩子：暂无可领或已签到时自动签到不发 POST", async () => {
  const statuses = [
    { enabled: true, checkedIn: false, awardable: "0.0000" },
    { enabled: true, checkedIn: true, awardedToday: "10.0000" },
  ]
  for (const status of statuses) {
    const seen = []
    await withFetch(async (url, init = {}) => {
      const path = new URL(url).pathname
      const method = init?.method ?? "GET"
      seen.push(`${method} ${path}`)
      if (path === "/app/checkin") return panelOk(status)
      if (path === "/app/token") return panelOk({ today: { remaining: 1 }, permanent: { balance: 2 } })
      if (path === "/app/balance") return panelOk({ balance: 1 })
      throw new Error(`Unexpected request ${method} ${path}`)
    }, async () => {
      const plugin = await MinekuaiPlugin({}, {})
      const result = await plugin.auth.usage(async () => ({
        type: "api",
        key: "sk-x",
        metadata: { accessToken: "jwt" },
      }))
      expect(result.error).toBeUndefined()
      expect(seen).not.toContain("POST /app/checkin")
    })
  }
})

test("usage 钩子：未登录报错；面板部分不可用时保留其他窗口", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  expect(await plugin.auth.usage(async () => ({ type: "api" }))).toEqual({
    error: "没有登录",
    windows: [],
  })

  await withFetch(async url => {
    const path = new URL(url).pathname
    if (path === "/app/balance") return panelOk({ balance: 1.5 })
    return Response.json({ code: 401, msg: "认证失败" }, { status: 401 })
  }, async () => {
    const result = await plugin.auth.usage(async () => ({
      type: "api",
      key: "sk-x",
      metadata: { accessToken: "jwt" },
    }))
    expect(result.balance).toBe("1.50 CNY")
    expect(result.windows.map(item => item.name)).toEqual(["账户余额"])
  })
})

test("models 钩子：合并面板元数据与网关模型清单", async () => {
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/app/llm/models")) {
      return panelOk([{
        code: "gpt-meta-model",
        name: "GPT Meta Model",
        contextWindow: 200000,
        maxOutput: 32000,
        capabilities: ["reasoning", "tools"],
      }])
    }
    if (path.endsWith("/models")) {
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-meta")
      return Response.json({ data: [{ id: "gpt-meta-model" }, { id: "unknown-model" }] })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const models = await plugin.provider.models({ models: {} }, {
      auth: { type: "api", key: "sk-meta", metadata: { accessToken: "jwt" } },
    })
    expect(models["gpt-meta-model"]).toMatchObject({
      name: "GPT Meta Model",
      limit: { context: 200000, output: 32000 },
      tool_call: true,
      variants: { low: {}, medium: {}, high: {} },
    })
    expect(models["unknown-model"].tool_call).toBe(true)
  })
})

test("models 钩子：内置规格提供上下文、输出和推理档位", async () => {
  await withFetch(async () => Response.json({ data: [{ id: "gpt-6.1-sol" }] }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const models = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "sk-x" } })
    expect(models["gpt-6.1-sol"].limit).toEqual({ context: 1050000, output: 128000 })
    expect(Object.keys(models["gpt-6.1-sol"].variants)).toEqual(["low", "medium", "high", "xhigh", "max"])
  })
})

test("models 钩子：网关模型清单不可用时退回宿主配置的内置清单", async () => {
  await withFetch(async () => new Response("nope", { status: 503 }), async () => {
    const plugin = await MinekuaiPlugin({}, {})
    const models = await plugin.provider.models(
      { models: { "gpt-test-fallback": { name: "GPT Test" } } },
      { auth: { type: "api", key: "sk-x" } },
    )
    expect(models["gpt-test-fallback"]).toBeDefined()
  })
})

test("loader 不向配置网关以外的地址自动注入 API key", async () => {
  const seen = []
  await withFetch(async (input, init) => {
    const request = new Request(input, init)
    seen.push({ url: request.url, authorization: request.headers.get("authorization") })
    if (request.url.endsWith("/v1/responses")) await request.text()
    return Response.json({ output: [] })
  }, async () => {
    const plugin = await MinekuaiPlugin({ client: {} }, {})
    const loader = await plugin.auth.loader(async () => ({
      type: "api",
      key: "test-key-origin-binding",
    }))
    await loader.fetch("https://other.example/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-supplied-key" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hello" }),
    })
    await loader.fetch(`${GATEWAY_ORIGIN}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", input: "hello" }),
    })
    expect(seen).toEqual([
      { url: "https://other.example/v1/responses", authorization: "Bearer caller-supplied-key" },
      { url: `${GATEWAY_ORIGIN}/responses`, authorization: "Bearer test-key-origin-binding" },
    ])
  })
})
