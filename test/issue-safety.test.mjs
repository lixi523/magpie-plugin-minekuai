import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MinekuaiPlugin, _internal } from "../index.mjs"
import { browserUnavailableMessage } from "../browser.mjs"

const panel = "https://minekuai.cn"
const response = data => Response.json({ code: 200, data })

async function withFetch(fetch, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetch
  try { await run() } finally { globalThis.fetch = original }
}

test("网页令牌登录默认自动新建 API key，创建失败时给出提示", async () => {
  const writes = []
  const plugin = await MinekuaiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/app/member/me")) return response({ email: "headless@example.test" })
    if (path.endsWith("/app/apikeys")) {
      writes.push(init.method ?? "GET")
      return response({ code: 400, msg: "创建密钥前需要先验证 QQ", reason: "qq_not_verified" })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt" })
    expect(result.type).toBe("failed")
    expect(writes).toEqual(["POST"])
  })
})

test("显式关闭 autoProvisionKeys 时不创建 key，缺少 API key 时失败", async () => {
  const writes = []
  const plugin = await MinekuaiPlugin({}, { autoProvisionKeys: false })
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/app/member/me")) return response({ email: "headless@example.test" })
    if (path.endsWith("/app/apikeys")) {
      writes.push(init.method ?? "GET")
      return response({ key: "unexpected-created-key" })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt" })
    expect(result.type).toBe("failed")
    expect(result.error).toContain("autoProvisionKeys")
    expect(writes).toEqual([])
  })
})

test("显式启用 key provisioning 时才创建 API key", async () => {
  const created = []
  const plugin = await MinekuaiPlugin({}, { autoProvisionKeys: true })
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    if (path.endsWith("/app/member/me")) return response({ email: "provision@example.test" })
    if (path.endsWith("/app/apikeys")) {
      expect(init.method).toBe("POST")
      const body = JSON.parse(init.body)
      created.push(body)
      return response({ id: 1, name: body.name, key: "sk-created-key" })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await method.authorize({ accessToken: "jwt" })
    expect(result.type).toBe("success")
    expect(result.key).toBe("sk-created-key")
    expect(result.metadata.accessToken).toBe("jwt")
    expect(created).toEqual([{ name: "magpie" }])
  })
})

test("tool capability probes are off by default", async () => {
  let probes = 0
  const plugin = await MinekuaiPlugin({}, {})
  await withFetch(async url => {
    const path = new URL(url).pathname
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-probe-test" }] })
    if (path.endsWith("/responses")) { probes++; return response({ output: [] }) }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const models = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "probe-key" } })
    expect(models["gpt-probe-test"].tool_call).toBe(true)
    expect(probes).toBe(0)
  })
})

test("opted-in model probes persist hashed results across plugin reloads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "minekuai-probes-"))
  let probes = 0
  try {
    const auth = { type: "api", key: "billing-key-must-not-be-written" }
    await withFetch(async url => {
      const path = new URL(url).pathname
      if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-probe-test" }] })
      if (path.endsWith("/responses")) {
        probes++
        return Response.json({ error: { message: "This account does not support tools" } }, { status: 400 })
      }
      throw new Error(`Unexpected request ${path}`)
    }, async () => {
      const first = await MinekuaiPlugin({ client: {}, directory }, { probeToolCapabilities: true })
      expect((await first.provider.models({ models: {} }, { auth }))['gpt-probe-test'].tool_call).toBe(false)
      const contents = await readFile(join(directory, "minekuai-tool-probes.json"), "utf8")
      expect(contents).not.toContain("billing-key-must-not-be-written")
      expect(contents).toContain('"version":1')
      const second = await MinekuaiPlugin({ client: {}, directory }, { probeToolCapabilities: true })
      expect((await second.provider.models({ models: {} }, { auth }))['gpt-probe-test'].tool_call).toBe(false)
      expect(probes).toBe(1)
    })
  } finally {
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("探测未得到结论的冷却跨重载生效，不影响其他 key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "minekuai-cooldown-"))
  let attempts = 0
  try {
    await withFetch(async url => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "gpt-cooldown" }] })
      attempts++
      return Response.json({ error: { message: "temporary" } }, { status: 503 })
    }, async () => {
      for (const key of ["test-cold-a", "test-cold-a", "test-cold-b"]) {
        _internal.resetProbeCache()
        const plugin = await MinekuaiPlugin({ directory }, { probeToolCapabilities: true })
        const models = await plugin.provider.models({}, { auth: { type: "api", key } })
        expect(models["gpt-cooldown"].capabilities.toolcall).toBe(true)
      }
      expect(attempts).toBe(2)
      expect(await readFile(join(directory, "minekuai-tool-probes.json"), "utf8")).not.toContain("test-cold-")
    })
  } finally {
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("concurrent model refreshes share one live capability probe", async () => {
  const plugin = await MinekuaiPlugin({}, { probeToolCapabilities: true })
  let probes = 0
  let release
  let signalProbe
  const probeStarted = new Promise(resolve => { signalProbe = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  await withFetch(async url => {
    const path = new URL(url).pathname
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-parallel-probe" }] })
    if (path.endsWith("/responses")) {
      probes++
      signalProbe()
      await barrier
      return Response.json({ output: [{ type: "function_call" }] })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const auth = { type: "api", key: "parallel-probe-key" }
    const first = plugin.provider.models({ models: {} }, { auth })
    const second = plugin.provider.models({ models: {} }, { auth })
    await Promise.race([probeStarted, new Promise(resolve => setTimeout(resolve, 100))])
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a["gpt-parallel-probe"].tool_call).toBe(true)
    expect(b["gpt-parallel-probe"].tool_call).toBe(true)
    expect(probes).toBe(1)
  })
})

test("面板返回模型能力时直接采用，不再发起工具探测", async () => {
  let probes = 0
  const plugin = await MinekuaiPlugin({}, { probeToolCapabilities: true })
  await withFetch(async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith("/app/llm/models")) return response([
      { code: "gpt-meta-test", name: "GPT Meta", contextWindow: 200000, maxOutput: 32000, capabilities: ["reasoning", "tools"] },
    ])
    if (path.endsWith("/models")) return Response.json({ data: [{ id: "gpt-meta-test" }] })
    if (path.endsWith("/responses")) { probes++; return response({ output: [] }) }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const models = await plugin.provider.models({ models: {} }, { auth: {
      type: "api", key: "meta-key", metadata: { panelToken: "jwt" },
    } })
    expect(models["gpt-meta-test"].tool_call).toBe(true)
    expect(models["gpt-meta-test"].limit).toEqual({ context: 200000, output: 32000 })
    expect(models["gpt-meta-test"].name).toBe("GPT Meta")
    expect(models["gpt-meta-test"].variants).toEqual({ low: {}, medium: {}, high: {} })
    expect(probes).toBe(0)
  })
})

const gateway = "https://ai-api.minekuai.cn/v1"
const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }]
const refusal = { message: "Requires Responses for tool calls; this account only supports Chat Completions" }

test("普通请求被拒后刷新即可看到工具限制，按账号隔离，六小时后失效", async () => {
  const directory = await mkdtemp(join(tmpdir(), "minekuai-learn-"))
  const originalNow = Date.now
  const auth = { type: "api", key: "local-learn-key" }
  const model = "gpt-6.3-astra"
  let posts = 0
  try {
    await withFetch(async url => {
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: model }] })
      posts++
      return Response.json({ error: refusal }, { status: 400 })
    }, async () => {
      const plugin = await MinekuaiPlugin({ directory })
      const list = async (p, account = auth) => (await p.provider.models({}, { auth: account }))[model]
      expect((await list(plugin)).tool_call).toBe(true)
      const client = await plugin.auth.loader(async () => auth)
      const result = await client.fetch(`${gateway}/responses`, {
        method: "POST", body: JSON.stringify({ model, input: "hi", tools }),
      })
      expect(result.status).toBe(400)
      expect(await result.json()).toEqual({ error: refusal })
      _internal.resetProbeCache()
      const reloaded = await MinekuaiPlugin({ directory })
      const entry = await list(reloaded)
      expect(entry.tool_call).toBe(false)
      expect(entry.capabilities.toolcall).toBe(false)
      expect(entry.tag).toBe("曾拒绝工具调用")
      expect(entry.serviceTiers).toEqual(["priority"])
      expect((await list(reloaded, { ...auth, key: "another-local-key" })).tool_call).toBe(true)
      const cache = await readFile(join(directory, "minekuai-tool-probes.json"), "utf8")
      expect(cache).not.toContain(auth.key)
      expect(cache).not.toContain(refusal.message)
      Date.now = () => originalNow() + 6 * 60 * 60 * 1000
      const fresh = await list(reloaded)
      expect(fresh.tool_call).toBe(true)
      expect(fresh.tag).toBeUndefined()
      expect(posts).toBe(1)
    })
  } finally {
    Date.now = originalNow
    _internal.resetProbeCache()
    await rm(directory, { recursive: true, force: true })
  }
})

test("网关模型列表不可用时退回内置模型清单", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  await withFetch(async url => {
    if (new URL(url).pathname.endsWith("/models")) return new Response("nope", { status: 503 })
    throw new Error(`Unexpected request ${url}`)
  }, async () => {
    const models = await plugin.provider.models({ models: { "gpt-test-fallback": { name: "GPT Test" } } }, {
      auth: { type: "api", key: "fixture-key" },
    })
    expect(models["gpt-test-fallback"]).toBeDefined()
  })
})

test("工具能力不从成功正文、非工具请求、其他接口或临时错误推断", async () => {
  const auth = { type: "api", key: "local-ignore-key" }
  const model = "gpt-ignore-learn"
  const plugin = await MinekuaiPlugin({})
  const client = await plugin.auth.loader(async () => auth)
  const error = { error: refusal }
  for (const [status, result, path = "responses", offered = tools] of [
    [200, { status: "completed", output_text: refusal.message }],
    [200, { status: "completed", ...error }], [400, error, "responses", []],
    [400, error, "other"], [429, error], [503, error], [403, error],
    [400, { error: { message: "This model does not support tool_choice: required" } }],
    [400, { error: { message: "Model is not supported by any configured account" } }],
    [400, { error: { message: "Parallel tool calls are not supported" } }],
    [400, { error: { message: "Tools not available due to rate limit" } }],
    [400, { error: { message: "This model does not support tools with JSON mode" } }],
    [200, { type: "response.failed", response: { status: "failed", output_text: "partial", ...error } }],
  ]) {
    await withFetch(async url => String(url).endsWith("/models") ? Response.json({ data: [{ id: model }] })
      : Response.json(result, { status }), async () => {
      const res = await client.fetch(`${gateway}/${path}`, {
        method: "POST", body: JSON.stringify({ model, input: "hi", tools: offered }),
      })
      expect(await res.json()).toEqual(result)
      expect((await plugin.provider.models({}, { auth }))[model].tool_call).toBe(true)
    })
  }
})

test("headless browser error points directly to web-token sign-in", () => {
  const message = browserUnavailableMessage()
  expect(message).toContain("magpie plugin login minekuai 3")
  expect(message).toContain("localStorage.aivideo-auth")
  expect(message).toContain("本机")
})

test("web-token method is visibly marked for server and Docker users", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const method = plugin.auth.methods.find(item => item.label.startsWith("麦块云网页令牌"))
  expect(method.label).toContain("服务器/Docker")
  expect(method.label).toContain("无需浏览器")
})

// 签到失败就是失败：只报错，不额外重试。
test("checkin POST failure reports failed without retrying", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const paths = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    paths.push(`${init.method ?? "GET"} ${path}`)
    if (path.endsWith("/app/checkin")) {
      if (!init.method || init.method === "GET") return response({ enabled: true, checkedIn: false, awardable: 1 })
      return Response.json({ code: 500, msg: "temporary checkin failure" }, { status: 503 })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await plugin.auth.checkin(async () => ({ type: "api", key: "key", metadata: { panelToken: "jwt" } }))
    expect(result.outcome).toBe("failed")
    expect(paths.filter(path => path.includes("/app/checkin"))).toHaveLength(2)
  })
})

test("HTTP 200 checkin business errors still report failed", async () => {
  const plugin = await MinekuaiPlugin({}, {})
  const paths = []
  await withFetch(async (url, init = {}) => {
    const path = new URL(url).pathname
    paths.push(`${init.method ?? "GET"} ${path}`)
    if (path.endsWith("/app/checkin")) {
      if (!init.method || init.method === "GET") return response({ enabled: true, checkedIn: false, awardable: 1 })
      return Response.json({ code: 500, msg: "business failure" }, { status: 200 })
    }
    throw new Error(`Unexpected request ${path}`)
  }, async () => {
    const result = await plugin.auth.checkin(async () => ({ type: "api", key: "key", metadata: { panelToken: "jwt" } }))
    expect(result.outcome).toBe("failed")
    expect(paths.filter(path => path.includes("/app/checkin"))).toHaveLength(2)
  })
})
