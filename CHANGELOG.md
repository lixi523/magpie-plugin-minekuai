# Changelog

## Unreleased

### Changed

- 插件从旧站点完整迁移到麦块云（<https://minekuai.cn>）：默认网关改为 `https://ai-api.minekuai.cn/v1`，控制台默认 `https://minekuai.cn`；供应商 id 改为 `minekuai`，显示名改为「麦块云」，模型 id 形如 `minekuai/<模型>`。
- 状态文件、缓存和临时目录统一改名：`minekuai-turn-limits.json`、`minekuai-tool-probes.json`、`minekuai-browser` profile；环境变量改为 `MINEKUAI_API_KEY`、`MINEKUAI_BROWSER`、`MINEKUAI_PROFILE`、`MINEKUAI_MAGPIE_PLUGINS_FILE`。旧账号缓存不继承，需要重新登录。
- 登录方式改为麦块云控制台契约：
  - 浏览器登录打开 `https://minekuai.cn/login`，读取 `localStorage.aivideo-auth` 并通过 `/app/member/me` 校验；控制台只返回密钥前缀，无法读回已有 API key，因此默认启用 `autoProvisionKeys`：浏览器/网页令牌登录时自动调用 `POST /app/apikeys` 新建密钥（可用 `autoProvisionKeys: false` 关闭并改为手填 key）。
  - 网页令牌方式接受 `aivideo-auth` 整段 JSON 或裸 token，可另填 API key。
  - 移除 refresh_token 续期流程；网页会话过期后提示重新登录。
- 签到改用 `/app/checkin` 契约（`checkedIn`、`awarded`、`tokens`、`capReached`、`already_checked_in` 等），签到成功按鱼币数量记账。
- 新增 `autoCheckin` 选项（默认开启）：每次 Magpie 读取账号用量（约每 10 分钟）时检查签到状态，可领取时自动领取；暂无可领（`awardable` 为 0）、当前网络名额已满、鱼币余额达上限时不再发 `POST`，避免被记成失败。
- 用量面板改用麦块云接口：`/app/balance` 账户余额（CNY）、`/app/token` 免费/付费 Token、`/app/checkin` 每日签到；移除旧的 `/v1/usage` 与分组建 key 逻辑。
- 模型清单改为网关 `/v1/models`，并在有网页令牌时合并 `/app/llm/models` 的名称、上下文窗口、输出上限与 `capabilities`；网关不可用时退回内置模型清单。移除分组路由、分组缓存文件 `minekuai-groups.json` 与倍率/分组探测逻辑。
- Claude 请求不再注入 Claude Code 身份提示；GPT/Codex 模型继续统一使用当前 Codex CLI UA。旧站点专用的权限与身份说明已清理。
- 文档与示例全面更新：README 重写为麦块云接入说明；`scripts/smoke.mjs`、`scripts/codex-handoff.mjs`、`probes/history-reasoning.mjs`、`examples/omp-models.yml`、`examples/omp.env.example`、`examples/codex-handoff.hooks.json` 全部改用 `minekuai` 命名、网关和控制台地址。
- 图标来源 `iconSource: "site"` 改为读取 `/app/site/banner` 的站点 logo；读不到时退回自带图标。自带图标从旧 Sub2API SVG 换成麦块云官方 PNG logo（`icon.png`，`package.json` 的 `magpie.icon` 同步更新）。

### Fixed

- 浏览器登录默认会新建缺失的 API key，登录后即可直接使用模型与自动签到；如浏览器/网页令牌登录未自动新建密钥，提示启用 `autoProvisionKeys` 或手填已有 key。
- 加载器对外部地址不再注入插件 API key，但保留调用方自带的凭据头。
- 工具能力探测现在也会对内置规格模型应用已知的拒绝结果；面板返回能力时直接采用，不再发探测请求。
- 测试更新为麦块云面板契约，并保留 UA、Responses 规范化、历史封装、限轮重试、传输重试、上游恢复、Codex 续接与冒烟脚本覆盖。
