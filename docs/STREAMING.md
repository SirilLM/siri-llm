# 无服务器流式输出指南（可选）

代理工具（Surge、Loon、Egern、Stash、Shadowrocket）的脚本引擎只支持一次性返回完整响应，因此纯本地模式下必须等模型写完才能显示。

本方案采用**「本地保留大脑 + 免费 Edge Worker 只做薄流式管道」**的混合 Serverless 架构：

- **零破坏、默认关闭、测通再开**：默认关闭（`EnableStream=0`），完全保持原有的纯本地非流式；在面板一键部署或保存 Worker 地址后自动跑一次连通测试，**测试通过才自动打开开关**，未通过则保持关闭由你决定；开启后也可随时关掉开关 1 秒退回本地非流式。
- **密钥留在手机本地**：所有服务商密钥、提示词、模型选择和接管开关仍在手机本地的设置面板管理，仅在请求时随加密 HTTPS 透传；追问上下文由手机本地随机生成的 256-bit 密钥（`AES-GCM`）加密后在边缘短存 1 小时，云端不保存密钥也不留明文。
- **支持全功能**：Siri 对话、多轮追问、写作工具「撰写」（实时流式正文 + 末尾三条修改建议）、视觉智能（识图 + 首句摘要）、联网搜索来源卡片、画图 / 改图（原生进度动画 + 临时图片转发），以及 `<think>` 思考过程流式过滤。
- **Quantumult X 说明**：Quantumult X 的 `script-analyze-echo-response` 不支持改写转发，会自动保持原有本地非流式，不影响正常使用。

---

## 工作原理

1. 手机端 `SiriLLM.request.js` 解析 Siri 请求、清理唤起词、组装配置，通过 `$done({ url, headers, body })` 把请求转发给你的流式 Worker，**不返回本地响应，也不挂响应拦截脚本**。
2. 代理内核把 Worker 返回的 `text/event-stream` **原样逐块实时透传**给 Siri，实现逐字打字机显示。
3. 画图时，模型发出 `generate_image` 工具调用后，Worker 立刻向 Siri 推送 `image_generator_call` 进度事件；出图后短存 10 分钟，Siri 来取图时由 `SiriLLM.image.js` 透明转发到 Worker 取回字节流。

---

## 快速启用：手机设置面板内一键部署（最简单，无需电脑和命令行）

1. 打开 `iOS 设置 → 千问 → 反馈与申诉` 进入设置面板。
2. 切到「设置」页 → 在「流式输出」卡片里点 **「一键部署到 Cloudflare」**。
3. 点面板里的 **「去打开」** 前往 Cloudflare 令牌页 → 点 **Create Token** → 选 **Edit Cloudflare Workers** 模板 → 创建并复制令牌。
4. 回到设置面板粘贴 Cloudflare 令牌，点 **「开始部署并测试」**。

脚本会在 3~10 秒内自动完成：查询账号与 `workers.dev` 子域（全新账号自动开通）→ 拉取最新 Worker 代码 → 生成随机访问令牌并连同免费 SQLite Durable Object 上传部署 → 启用公网地址并保存 → 自动跑一次健康测试；**测试通过则自动打开流式开关**，若因首次证书签发中或节点问题测试未通过，会保持关闭并显示具体原因，供你稍后重测或手动开启。Cloudflare 令牌**仅保存在手机本地（和其他 API 密钥一样遮罩显示、不回传明文也不进日志）**，后续更新 Worker 时可留空一键覆盖部署，也可随时在弹层里点「清除 CF 令牌」。

> **地区风控提示（重要）**：如果从国内直连或经香港节点访问 Cloudflare Workers，请求可能落到香港（`HKG`）机房，导致调用 OpenAI / Claude / Gemini 官方接口返回 `403`。
> 解决方法：在 Surge / Loon / Stash / Shadowrocket 的分流规则里，让你的 `*.workers.dev` 域名固定走**美国 / 日本 / 新加坡**代理节点。一键部署完成后和点击「测试流式」时都会自动显示命中的机房并在落入受限地区时提醒。

---

## 其他手动部署方式（可选）

### 方式一：Cloudflare Workers（CLI 或粘贴单文件）

#### A. CLI 一键部署（支持多轮加密追问与流式画图缓存）

```bash
cd worker
npx wrangler deploy
# 强烈建议设置访问令牌（防止他人调用你的免费额度）
npx wrangler secret put STREAM_TOKEN
```

`worker/wrangler.toml` 已声明免费版 SQLite Durable Object（`SiriStreamStore`），首次部署会自动创建，到期通过 Alarm 自动清除数据，无需手动建库。

#### B. 零命令行：单文件粘贴部署

先在本地生成单文件（或直接取仓库构建好的 `worker/dist/cloudflare-worker.js`）：

```bash
npm run build:worker
```

在 Cloudflare Dashboard → **Workers & Pages** → 新建 Worker → 把 `worker/dist/cloudflare-worker.js` 全文粘贴进去部署；在 Worker 的 **Settings → Variables and Secrets** 里添加 Secret `STREAM_TOKEN`（可选）。

> **地区风控提示（重要）**：如果从国内直连或经香港节点访问 Cloudflare Workers，请求可能落到香港（`HKG`）机房，导致调用 OpenAI / Claude / Gemini 官方接口返回 `403`。
> 解决方法：在 Surge / Loon / Stash / Shadowrocket 的分流规则里，让你的 Worker 域名固定走**美国 / 日本 / 新加坡**代理节点。设置面板里的「测试流式」会自动显示命中的机房代码并在落入受限地区时给出提醒。

---

### 方式二：Vercel Edge Functions（免费，自动锁定东京 / 新加坡 / 美西节点）

`worker/vercel.mjs` 已通过 `regions: ["hnd1", "sin1", "sfo1"]` 显式锁定非受限区域，避免命中香港机房：

1. 将仓库接入 Vercel，或把 `worker/vercel.mjs` 挂到 Edge 路由（`/health`、`/v1/stream`、`/v1/images/*`）。
2. 在 Vercel 项目环境变量里设置可选的 `STREAM_TOKEN`。
3. 确认代理规则允许访问你的 `*.vercel.app` 或自定义域名。

*(注：Vercel Edge 无内置持久化存储时采用单实例短效内存缓存；若需跨节点强一致追问和画图缓存，优先选方式一 Cloudflare Workers + Durable Objects。)*

---

### 方式三：纯本机 0 云端（仅 macOS / 家宽设备）

完全不经过任何云厂商，直接在 Mac 本机运行 Node（>= 20）：

```bash
STREAM_TOKEN=你的随机令牌 npm run worker:dev
```

默认监听 `http://127.0.0.1:8787`。在 Surge Mac 的设置面板里把「流式输出 → 服务地址」填为 `http://127.0.0.1:8787` 即可实现 100% 本地真流式。

---

## 在手机上启用

1. 打开 `iOS 设置 → 千问 → 反馈与申诉` 进入设置面板。
2. 切到「设置」页 → 找到「流式输出」卡片。
3. 填入你的**服务地址**（如 `https://siri-llm-stream.你的子域.workers.dev`）和**访问令牌**（若设置了 `STREAM_TOKEN`）。
4. 点「**保存**」后会自动测试一次连通性：测试通过将自动打开「流式输出」开关并生效；测试未通过会保持关闭并提示原因，可排查后再点「**测试流式**」或自行手动打开开关。
5. 需要临时切回纯本地非流式时，关闭「流式输出」右上角开关并保存即可，无需删除地址。
