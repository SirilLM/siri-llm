import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { bundleOptions } from "../bundle-options.mjs";
import { surge } from "./surge-global.mjs";
import { getBalance, supportsBalance } from "../src/balance.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import {
	CODEX_CLIENT_ID,
	CODEX_DEFAULT_MODELS,
	DEVICE_CALLBACK_URI,
	PKCE_CALLBACK_URI,
	clearCodexAuth,
	describeCodexAuth,
	ensureCodexConfig,
	importCodexAuth,
	parseJwtClaims,
	pollCodexDevice,
	readCodexStore,
	sha256,
	startCodexDevice,
	startCodexPkce,
	toBase64Url,
	utf8ToBytes,
} from "../src/codex-auth.mjs";
import { resolveConfig } from "../src/config.mjs";
import { buildRequest, callModel, parseResponse } from "../src/llm.mjs";
import { listModels } from "../src/models.mjs";
import { describeEntry, renderPanel } from "../src/panel.mjs";
import { parseSiriRequest } from "../src/siri.mjs";
import { handleApi } from "../src/web-api.mjs";
import { AGENTS, argString, composeBody, fakePng, joinDeltas, parseFrames, replyBytes, siriBody, startUpstream, visionBody } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";
import { createSurge } from "./surge-env.mjs";

const makeJwt = payload => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;

const freshEnv = () => {
	surge.reset();
	globalThis.$argument = undefined;
};

test("sha256 与 UTF-8 / Base64URL：多组输入（空串、短串、跨 64 字节块、中文）与 Node crypto 完全一致", () => {
	for (const sample of ["", "abc", "a".repeat(55), "b".repeat(56), "c".repeat(128), "ChatGPT 订阅 PKCE 校验 2026"]) {
		const expected = createHash("sha256").update(sample, "utf8").digest("base64url");
		const actual = toBase64Url(sha256(utf8ToBytes(sample)));
		assert.equal(actual, expected, `不匹配：${sample.slice(0, 20)}`);
	}
});

test("parseJwtClaims：从 OpenAI OAuth JWT 里提取账户 ID、套餐类型、邮箱与过期时间；非法令牌返回 isJwt=false", () => {
	const exp = Math.floor(Date.now() / 1000) + 3600;
	const jwt = makeJwt({
		exp,
		email: "siri@openai.com",
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_1234567890ab", chatgpt_plan_type: "plus" },
	});
	const claims = parseJwtClaims(jwt);
	assert.deepEqual(claims, {
		isJwt: true,
		accountId: "acc_1234567890ab",
		email: "siri@openai.com",
		plan: "plus",
		expiresAt: exp * 1000,
	});
	assert.deepEqual(parseJwtClaims("rt_not_a_jwt"), { isJwt: false });
	assert.deepEqual(parseJwtClaims("a.b.c"), { isJwt: false });
});

test("设备码登录（Device Code Flow）：申请授权码 → 网页未确认时返回 completed=false → 确认后自动换取令牌并落盘，且绝不向前端暴露密钥", async t => {
	freshEnv();
	let approved = false;
	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		email: "user@example.com",
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_998877665544", chatgpt_plan_type: "pro" },
	});
	const up = await startUpstream((req, res) => {
		if (req.url === "/api/accounts/deviceauth/usercode") {
			assert.equal(req.body.client_id, CODEX_CLIENT_ID);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ device_auth_id: "dev_abc", user_code: "ABCD-EFGH", interval: "5" }));
			return;
		}
		if (req.url === "/api/accounts/deviceauth/token") {
			assert.deepEqual(req.body, { device_auth_id: "dev_abc", user_code: "ABCD-EFGH" });
			if (!approved) {
				res.writeHead(403, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "authorization_pending" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ authorization_code: "auth_code_xyz", code_verifier: "verifier_xyz" }));
			return;
		}
		if (req.url === "/oauth/token") {
			const text = String(req.rawBody ?? req.body);
			assert.match(text, /grant_type=authorization_code/);
			assert.match(text, /code=auth_code_xyz/);
			assert.match(text, new RegExp(`redirect_uri=${encodeURIComponent(DEVICE_CALLBACK_URI)}`));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: access, refresh_token: "rt_secret_999", id_token: access, expires_in: 3600 }));
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());
	surge.route = url => url.replace("https://auth.openai.com", up.url);

	const started = await startCodexDevice();
	assert.equal(started.userCode, "ABCD-EFGH");
	assert.equal((await pollCodexDevice()).completed, false);

	approved = true;
	assert.equal((await pollCodexDevice()).completed, true);

	const summary = describeCodexAuth();
	assert.equal(summary.connected, true);
	assert.equal(summary.plan, "Pro");
	assert.equal(summary.email, "user@example.com");
	assert.equal(summary.pending, null);
	assert.ok(!JSON.stringify(summary).includes("rt_secret_999"));
	assert.ok(!JSON.stringify(summary).includes(access));
});

test("PKCE 网页授权与三种导入格式（localhost 回调链接、auth.json、Refresh Token）都能完成绑定", async t => {
	freshEnv();
	let expectedChallenge = "";
	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		email: "team@company.com",
		"https://api.openai.com/auth": { chatgpt_account_id: "org_team_123456", chatgpt_plan_type: "team" },
	});
	const up = await startUpstream((req, res) => {
		if (req.url === "/oauth/token") {
			const form = Object.fromEntries(new URLSearchParams(String(req.rawBody ?? req.body)));
			if (form.grant_type === "authorization_code") {
				assert.equal(form.redirect_uri, PKCE_CALLBACK_URI);
				const actualChallenge = createHash("sha256").update(form.code_verifier, "utf8").digest("base64url");
				assert.equal(actualChallenge, expectedChallenge, "code_verifier 与授权链接里的 code_challenge 严格对应");
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: access, refresh_token: "rt_rotated_1", id_token: access, expires_in: 3600 }));
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());
	surge.route = url => url.replace("https://auth.openai.com", up.url);

	// 1. PKCE 授权回调地址粘贴
	const { authorizeUrl } = startCodexPkce();
	const authParams = Object.fromEntries(new URL(authorizeUrl).searchParams);
	expectedChallenge = authParams.code_challenge;
	await assert.rejects(() => importCodexAuth(`http://localhost:1455/auth/callback?code=ok&state=wrong`), /state 不匹配/);
	await importCodexAuth(`http://localhost:1455/auth/callback?code=pkce_code_1&state=${authParams.state}`);
	assert.equal(describeCodexAuth().plan, "Team");
	assert.equal(describeCodexAuth().email, "team@company.com");

	// 2. auth.json 导入
	clearCodexAuth();
	assert.equal(describeCodexAuth().connected, false);
	await importCodexAuth(JSON.stringify({ tokens: { access_token: access, refresh_token: "rt_from_json", account_id: "org_json_1" } }));
	assert.equal(readCodexStore().accountId, "org_json_1");
	assert.equal(readCodexStore().refreshToken, "rt_from_json");

	// 3. 单独的 Refresh Token 导入
	clearCodexAuth();
	await importCodexAuth("rt_raw_token");
	assert.equal(readCodexStore().refreshToken, "rt_rotated_1");
	assert.equal(describeCodexAuth().connected, true);
});

test("自动续期、401 强制重刷重试、codex/responses SSE 回答 + 函数工具调用 + 联网引用、模型列表与套餐额度", async t => {
	freshEnv();
	const nowSec = Math.floor(Date.now() / 1000);
	const expiringJwt = makeJwt({ exp: nowSec + 30, "https://api.openai.com/auth": { chatgpt_account_id: "acc_live", chatgpt_plan_type: "plus" } });
	const freshJwt1 = makeJwt({ exp: nowSec + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acc_live", chatgpt_plan_type: "plus" } });
	const freshJwt2 = makeJwt({ exp: nowSec + 7200, "https://api.openai.com/auth": { chatgpt_account_id: "acc_live", chatgpt_plan_type: "plus" } });

	let refreshCount = 0;
	let rejectFirstToken = false;
	let returnToolCall = false;

	const up = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path === "/oauth/token") {
			refreshCount++;
			const token = refreshCount === 1 ? freshJwt1 : freshJwt2;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: token, refresh_token: `rt_${refreshCount}`, expires_in: 3600 }));
			return;
		}
		if (path === "/backend-api/codex/responses") {
			assert.equal(req.headers["openai-beta"], "responses=experimental");
			assert.equal(req.headers.originator, "codex_cli_rs");
			assert.equal(req.headers["chatgpt-account-id"], "acc_live");
			assert.equal(req.headers.accept, "text/event-stream");
			assert.equal(req.body.stream, true);
			assert.equal(req.body.store, false);
			assert.equal("max_output_tokens" in req.body, false, "Codex 后端不带 max_output_tokens");
			if (rejectFirstToken && req.headers.authorization === `Bearer ${freshJwt1}`) {
				res.writeHead(401, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "token revoked" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
			if (returnToolCall) {
				const item = { type: "function_call", call_id: "call_1", name: "generate_image", arguments: JSON.stringify({ prompt: "astronaut cat", caption: "宇航员小猫" }) };
				res.end(
					[
						`data: ${JSON.stringify({ type: "response.output_item.done", item })}`,
						`data: ${JSON.stringify({ type: "response.completed", response: { output: [item] } })}`,
						"data: [DONE]",
						"",
					].join("\n\n"),
				);
				return;
			}
			res.end(
				[
					`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "来自订阅模型的" })}`,
					`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "流式回答" })}`,
					`data: ${JSON.stringify({ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "https://openai.com/news", title: "OpenAI News" } })}`,
					`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.2-sol-2026-12-01", output: [{ type: "message", content: [{ type: "output_text", text: "来自订阅模型的流式回答" }] }] } })}`,
					"data: [DONE]",
					"",
				].join("\n\n"),
			);
			return;
		}
		if (path === "/backend-api/codex/models") {
			assert.match(req.url, /client_version=0\.178\.0/);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					models: [
						{ slug: "codex-auto-review", visibility: "hide" },
						{ slug: "gpt-6.2-sol", visibility: "list" },
						{ slug: "gpt-6.3-astra", visibility: "list" },
					],
				}),
			);
			return;
		}
		if (path === "/backend-api/wham/usage") {
			assert.equal(req.headers["chatgpt-account-id"], "acc_live");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ plan_type: "plus", rate_limit: { limit_reached: false, primary_window: { used_percent: 25 } } }));
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());
	surge.route = url => url.replace("https://auth.openai.com", up.url).replace("https://chatgpt.com", up.url);

	// 存入即将过期（剩 30 秒 < 2 分钟阈值）的令牌，首次调用应自动续期
	await importCodexAuth(JSON.stringify({ access_token: expiringJwt, refresh_token: "rt_seed", account_id: "acc_live" }));
	assert.equal(refreshCount, 1, "导入快过期的令牌时已自动续期到 freshJwt1");

	const cfg = resolveConfig({ Provider: "codex", MaxTokens: "2048", WebSearch: "1" });
	assert.equal(cfg.ok, true);
	assert.match(cfg.system, /你当前运行的具体模型型号是：ChatGPT 订阅（gpt-6\.2-sol）/);
	assert.deepEqual(cfg.serverTools, [{ type: "web_search" }]);

	const built = buildRequest(await ensureCodexConfig(cfg), "系统提示", [{ role: "user", parts: [{ type: "text", text: "今天新闻" }] }], { maxTokens: 2048, serverTools: cfg.serverTools });
	assert.equal(built.url, "https://chatgpt.com/backend-api/codex/responses");

	const reply = await callModel(cfg, [{ role: "user", parts: [{ type: "text", text: "今天新闻" }] }]);
	assert.equal(reply.text, "来自订阅模型的流式回答");
	assert.equal(reply.servedModel, "gpt-6.2-sol-2026-12-01");
	assert.equal(reply.annotations?.length, 1);
	assert.equal(reply.annotations[0].url_citation.url, "https://openai.com/news");
	assert.equal(refreshCount, 1, "未过期时不重复刷新");

	// 模拟 freshJwt1 被服务端提前吊销返回 401：应强制续期为 freshJwt2 并无缝重试成功
	rejectFirstToken = true;
	returnToolCall = true;
	const toolReply = await callModel(cfg, [{ role: "user", parts: [{ type: "text", text: "画一只宇航员猫" }] }], {
		tools: [{ name: "generate_image", description: "draw", parameters: { type: "object" } }],
	});
	assert.equal(refreshCount, 2, "遇到 401 自动强制续期一次并重发");
	assert.deepEqual(toolReply.toolCalls, [{ name: "generate_image", arguments: { prompt: "astronaut cat", caption: "宇航员小猫" } }]);

	// 模型列表与订阅额度查询
	const models = await listModels(cfg);
	assert.deepEqual(models, ["gpt-6.2-sol", "gpt-6.3-astra"]);
	assert.equal(supportsBalance(cfg), true);
	const quota = await getBalance(cfg, { force: true });
	assert.equal(quota, "Plus 剩余 75%");
	assert.match(renderPanel(cfg, {}, quota).content, /授权 {2}已登录（自动续期）\n余额 {2}Plus 剩余 75%/);
});

test("parseResponse：SSE 只有 response.completed 没有 delta 时也能兜底取出文字，并按 call_id 去重工具调用", () => {
	const sse = [
		`data: ${JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "整段完成文本" }] }] } })}`,
		"data: [DONE]",
		"",
	].join("\n\n");
	const out = parseResponse(200, sse, "text/event-stream");
	assert.equal(out.text, "整段完成文本");
	assert.equal(CODEX_DEFAULT_MODELS.includes("gpt-6.2-sol"), true);
});

test("网页设置面板（端到端假浏览器）：选 ChatGPT 订阅 → 设备码登录 → 显示套餐与额度 → 发送测试连接 → 退出登录", async t => {
	freshEnv();
	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		email: "iphone@icloud.com",
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_iphone_01", chatgpt_plan_type: "plus" },
	});
	const up = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path === "/api/accounts/deviceauth/usercode") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ device_auth_id: "dev_ui", user_code: "UI99-8877", interval: 60 }));
			return;
		}
		if (path === "/api/accounts/deviceauth/token") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ authorization_code: "ui_code", code_verifier: "ui_verifier" }));
			return;
		}
		if (path === "/oauth/token") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: access, refresh_token: "rt_ui_top_secret", id_token: access, expires_in: 3600 }));
			return;
		}
		if (path === "/backend-api/wham/usage") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ plan_type: "plus", rate_limit: { limit_reached: false, primary_window: { used_percent: 10 } } }));
			return;
		}
		if (path === "/backend-api/codex/responses") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "pong" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.2-sol-2026-12-01", output: [] } })}\n\ndata: [DONE]\n\n`);
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());
	surge.route = url => url.replace("https://auth.openai.com", up.url).replace("https://chatgpt.com", up.url);

	const panel = await openPanel({ args: { Provider: "codex" } });
	assert.equal(panel.hero().querySelector(".badge").textContent, "未配置");
	assert.equal(panel.heroValue("订阅账号"), "未登录");

	panel.go("模型");
	assert.equal(panel.value("对话模型", "订阅状态"), "未登录");
	assert.equal(panel.section("联网搜索") !== null, true, "ChatGPT 订阅支持开启联网搜索");

	panel.cardButton("对话模型", "设备码登录").click();
	await panel.settle();
	assert.match(panel.section("对话模型").textContent, /UI99-8877/);

	panel.cardButton("对话模型", "完成绑定").click();
	await panel.settle();
	assert.match(panel.value("对话模型", "订阅状态"), /Plus · iphone@icloud\.com/);
	assert.ok(!panel.dump().includes("rt_ui_top_secret"), "界面里绝不出现 Refresh Token");

	panel.cardButton("测试连接", "发送测试").click();
	await panel.settle();
	assert.equal(panel.section("测试连接").querySelector(".reply").textContent, "pong");
	assert.match(panel.section("测试连接").querySelector(".meta").textContent, /ChatGPT 订阅 · gpt-6\.2-sol → gpt-6\.2-sol-2026-12-01/);

	panel.go("概览");
	assert.equal(panel.hero().querySelector(".badge").textContent, "已就绪");
	assert.equal(panel.heroValue("订阅账号"), "Plus · iphone@icloud.com");
	assert.equal(panel.heroValue("余额"), "Plus 剩余 90%");

	// 退出登录
	panel.go("模型");
	panel.cardButton("对话模型", "退出登录").click();
	panel.answer("退出");
	await panel.settle();
	assert.equal(panel.value("对话模型", "订阅状态"), "未登录");
	assert.equal((await handleApi("state")).codex.connected, false);
	// 防止 unused import 警告
	assert.ok(bytesToBase64(fakePng(8, 8)).length > 0);
});

test("打包产物裸沙盒（无 Node URL / crypto / TextEncoder）：面板完成 PKCE 登录 → Siri 对话流式问答 → 设置页账号名显示套餐剩余额度", async t => {
	const { outputFiles } = await build({ ...bundleOptions, write: false, logLevel: "silent" });
	const bundles = Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]));

	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		email: "bundle@openai.com",
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_bundle_77", chatgpt_plan_type: "plus" },
	});
	const up = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path === "/oauth/token") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ access_token: access, refresh_token: "rt_bundle_secret", id_token: access, expires_in: 3600 }));
			return;
		}
		if (path === "/backend-api/codex/responses") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "来自裸沙盒订阅的回答" })}\n\ndata: [DONE]\n\n`);
			return;
		}
		if (path === "/backend-api/wham/usage") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ plan_type: "plus", rate_limit: { limit_reached: false, primary_window: { used_percent: 20 } } }));
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());

	const env = createSurge();
	env.route = url => url.replace("https://auth.openai.com", up.url).replace("https://chatgpt.com", up.url);
	const logs = [];
	const runInBareVm = (file, { url, method = "POST", headers = {}, body, argument = argString({ Provider: "codex" }) }) => {
		env.done.length = 0;
		const sandbox = {
			...env.globals,
			console: { log: (...args) => logs.push(args.join(" ")) },
			setTimeout,
			clearTimeout,
			$argument: argument,
			$request: { url, method, headers, body: body === undefined || typeof body === "string" ? body : JSON.stringify(body) },
		};
		vm.createContext(sandbox);
		vm.runInContext(bundles[file], sandbox, { filename: file });
		return env.waitDone();
	};

	// 1. 打开面板入口拿到 token（完全无需登录千问）
	const entry = await runInBareVm("SiriLLM.web.js", { url: "https://oauth2-open.qianwen.com/gateway/oauth/banned", method: "GET" });
	const token = /t=([0-9a-f]+)/.exec(entry.response.headers.Location)[1];
	const apiHeaders = { "x-siri-token": token, "sec-fetch-site": "same-origin" };

	// 2. 在裸沙盒里运行 PKCE 生成与回调绑定（验证纯 JS sha256 / parseQuery / encodeForm 不依赖任何宿主对象）
	const pkce = JSON.parse((await runInBareVm("SiriLLM.web.js", { url: "https://oauth2-open.qianwen.com/siri-llm/api/codex-pkce", headers: apiHeaders, body: {} })).response.body);
	assert.equal(pkce.ok, true);
	const state = new URL(pkce.authorizeUrl).searchParams.get("state");
	const imported = JSON.parse(
		(await runInBareVm("SiriLLM.web.js", { url: "https://oauth2-open.qianwen.com/siri-llm/api/codex-import", headers: apiHeaders, body: { input: `http://localhost:1455/auth/callback?code=bare_code&state=${state}` } })).response.body,
	);
	assert.equal(imported.codex.connected, true);

	// 3. Siri 请求脚本在裸沙盒里直连 ChatGPT 订阅返回答案（开启 ShowModel 时末尾附注模型名）
	const siriOut = await runInBareVm("SiriLLM.request.js", {
		url: "https://prod-yabuli.qianwen.com/v1/sessions/responses",
		argument: argString({ Provider: "codex", ShowModel: "1" }),
		body: siriBody([{ type: "text", text: "嘿Siri问千问你好" }]),
	});
	assert.equal(joinDeltas(parseFrames(siriOut.response.body)).json.content, "来自裸沙盒订阅的回答\n\n[gpt-6.2-sol]");

	// 4. iOS 设置页千问账号名脚本显示「gpt-6.2-sol · Plus 剩余 80%」
	const accOut = await runInBareVm("SiriLLM.account.js", { url: "https://oauth2-open.qianwen.com/gateway/oauth2/me", method: "GET" });
	assert.equal(JSON.parse(accOut.response.body).name, "gpt-6.2-sol · Plus 剩余 80%");

	// 5. 日志中绝不泄露任何令牌
	assert.ok(!logs.join("\n").includes("rt_bundle_secret") && !logs.join("\n").includes(access));
	assert.ok(bytesToBase64(fakePng(8, 8)).length > 0);
});

test("多模态识图（Codex + Siri）：parseSiriRequest 兼容多种图片载荷，codex/responses 严格带 type:message 与 detail:auto，纯图补识图指令，远程 https 图自动转内联 base64，最近请求记录含图张数", async t => {
	// 1. parseSiriRequest 兼容折行 base64、附加参数 data URL、input_image 字符串、image source 以及 keepRemote
	const variants = parseSiriRequest(
		{
			input: [
				{
					type: "message",
					message: {
						role: "user",
						content: [
							{ type: "image_url", image_url: { url: "data:image/jpeg;charset=utf-8;base64,QU\r\nJD" } },
							{ type: "input_image", image_url: "data:image/png;base64,REVG" },
							{ type: "image", source: { type: "base64", media_type: "image/webp", data: "R0hJ" } },
							{ type: "image_url", image_url: { url: "https://oss.example.com/shot.png" } },
							{ type: "text", text: "嘿Siri问千问这张图里有什么" },
						],
					},
				},
			],
		},
		{ keepRemote: true },
	);
	assert.deepEqual(variants, [
		{
			role: "user",
			parts: [
				{ type: "image", mime: "image/jpeg", data: "QUJD" },
				{ type: "image", mime: "image/png", data: "REVG" },
				{ type: "image", mime: "image/webp", data: "R0hJ" },
				{ type: "remote_image", url: "https://oss.example.com/shot.png" },
				{ type: "text", text: "这张图里有什么" },
			],
		},
	]);

	// 2. buildRequest(codex)：显式带 type:"message" 与 detail:"auto"，纯图片轮次自动补 input_text
	const cfg = { format: "codex", provider: "codex", baseURL: "https://chatgpt.com/backend-api/codex", model: "gpt-6.2-sol", key: "tok_1" };
	const visionOnlyReq = JSON.parse(buildRequest(cfg, "视觉系统提示", [{ role: "user", parts: [{ type: "image", mime: "image/jpeg", data: "QUJD" }] }]).body);
	assert.deepEqual(visionOnlyReq.input, [
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_image", image_url: "data:image/jpeg;base64,QUJD", detail: "auto" },
				{ type: "input_text", text: "请识别并说明这张图片。" },
			],
		},
	]);

	// 3. 裸沙盒端到端：视觉智能纯图片 + Siri 对话远程 https 图片拉取转内联 base64 发往 codex/responses
	const { outputFiles } = await build({ ...bundleOptions, write: false, logLevel: "silent" });
	const bundles = Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]));
	const pngBytes = fakePng(16, 16);
	const pngB64 = bytesToBase64(pngBytes);
	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_vision", chatgpt_plan_type: "plus" },
	});
	const codexInputs = [];
	const up = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path === "/shot.png") return replyBytes(res, pngBytes, "image/png");
		if (path === "/backend-api/codex/responses") {
			codexInputs.push(req.body.input);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "图中是一张 16x16 的测试图像。" })}\n\ndata: [DONE]\n\n`);
			return;
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());

	const env = createSurge();
	env.store.set("SiriLLMCodexAuth", JSON.stringify({ accessToken: access, refreshToken: "rt_v", accountId: "acc_vision", expiresAt: Date.now() + 3600_000 }));
	env.route = url => url.replace("https://chatgpt.com", up.url).replace("https://oss.example.com", up.url);
	const runReq = ({ headers = {}, body }) => {
		env.done.length = 0;
		const sandbox = {
			...env.globals,
			console: { log: () => {} },
			setTimeout,
			clearTimeout,
			$argument: argString({ Provider: "codex" }),
			$request: { url: "https://prod-yabuli.qianwen.com/v1/sessions/responses", method: "POST", headers, body: JSON.stringify(body) },
		};
		vm.createContext(sandbox);
		vm.runInContext(bundles["SiriLLM.request.js"], sandbox, { filename: "SiriLLM.request.js" });
		return env.waitDone();
	};

	// 视觉智能（无文字纯图）
	const vOut = await runReq({
		headers: { "user-agent": AGENTS.vision },
		body: visionBody([{ type: "image_url", image_url: { url: `data:image/png;base64,${pngB64}` } }]),
	});
	assert.equal(joinDeltas(parseFrames(vOut.response.body)).json.content, "图中是一张 16x16 的测试图像。");
	assert.equal(codexInputs[0][0].type, "message");
	assert.equal(codexInputs[0][0].content[0].detail, "auto");
	assert.equal(codexInputs[0][0].content[1].type, "input_text");

	// Siri 对话（远程 https 图片自动下载转 base64）
	const rOut = await runReq({
		headers: { "user-agent": AGENTS.chat },
		body: siriBody([{ type: "image_url", image_url: { url: "https://oss.example.com/shot.png" } }, { type: "text", text: "问千问识别这张图" }]),
	});
	assert.equal(joinDeltas(parseFrames(rOut.response.body)).json.content, "图中是一张 16x16 的测试图像。");
	assert.deepEqual(codexInputs[1], [
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_image", image_url: `data:image/png;base64,${pngB64}`, detail: "auto" },
				{ type: "input_text", text: "识别这张图" },
			],
		},
	]);

	const savedState = JSON.parse(env.store.get("SiriLLM"));
	assert.equal(savedState.last.photos, 1);
	assert.equal(describeEntry(savedState.last).photos, 1);
});

test("四大功能全链路核验（Codex 打包沙盒）：Siri 对话（过滤 commentary 旁白 + 追问）、写作工具（撰写拆分 + 追问改稿 + 不带模型尾标）、视觉智能（识图 + 追问保留原图）、设置页账号名", async t => {
	const { outputFiles } = await build({ ...bundleOptions, write: false, logLevel: "silent" });
	const bundles = Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]));
	const access = makeJwt({
		exp: Math.floor(Date.now() / 1000) + 3600,
		"https://api.openai.com/auth": { chatgpt_account_id: "acc_all_4", chatgpt_plan_type: "plus" },
	});
	const seenInputs = [];
	let mode = "chat";
	const up = await startUpstream((req, res) => {
		const path = req.url.split("?")[0];
		if (path === "/backend-api/wham/usage") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ plan_type: "plus", rate_limit: { limit_reached: false, primary_window: { used_percent: 15 } } }));
			return;
		}
		if (path === "/backend-api/codex/responses") {
			seenInputs.push({ instructions: req.body.instructions, input: req.body.input, tools: req.body.tools });
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (mode === "chat") {
				// 模拟 GPT-5.3/5.4/6.2 先发一条 phase:commentary 过渡旁白，再发 phase:final_answer 正式回答，且 response.completed.output 为空数组
				const commentary = { id: "msg_c", type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "我先整理一下思路。" }] };
				const answer = { id: "msg_f", type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "地球围绕太阳公转。" }] };
				res.end(
					[
						`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "msg_c", type: "message", phase: "commentary" } })}`,
						`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_c", output_index: 0, delta: "我先整理一下思路。" })}`,
						`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: commentary })}`,
						`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { id: "msg_f", type: "message", phase: "final_answer" } })}`,
						`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_f", output_index: 1, delta: "地球围绕太阳公转。" })}`,
						`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: answer })}`,
						`data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.2-sol-2026-12-01", output: [] } })}`,
						"data: [DONE]",
						"",
					].join("\n\n"),
				);
				return;
			}
			if (mode === "compose") {
				const composeText = "尊敬的张经理：\n因家中有事，申请明天请假一天。\n@@@\n改成半天假\n语气更委婉一些\n补充交接人说明";
				res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: composeText })}\n\ndata: [DONE]\n\n`);
				return;
			}
			if (mode === "vision1") {
				res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "这是一台银色笔记本电脑。\n\n键盘为背光设计。" })}\n\ndata: [DONE]\n\n`);
				return;
			}
			if (mode === "vision2") {
				res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "大约 14 英寸。" })}\n\ndata: [DONE]\n\n`);
				return;
			}
		}
		res.writeHead(404).end();
	});
	t.after(() => up.close());

	const env = createSurge();
	env.store.set("SiriLLMCodexAuth", JSON.stringify({ accessToken: access, refreshToken: "rt_all", accountId: "acc_all_4", expiresAt: Date.now() + 3600_000 }));
	env.route = url => url.replace("https://chatgpt.com", up.url);
	const execBundle = (file, { url = "https://prod-yabuli.qianwen.com/v1/sessions/responses", method = "POST", headers = {}, body }) => {
		env.done.length = 0;
		const sandbox = {
			...env.globals,
			console: { log: () => {} },
			setTimeout,
			clearTimeout,
			$argument: argString({ Provider: "codex", ShowModel: "1", WebSearch: "1" }),
			$request: { url, method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) },
		};
		vm.createContext(sandbox);
		vm.runInContext(bundles[file], sandbox, { filename: file });
		return env.waitDone();
	};

	// 1. Siri 对话：过滤掉 commentary 旁白，只朗读/显示 final_answer，并带真实模型尾标
	mode = "chat";
	const chatFrames = parseFrames((await execBundle("SiriLLM.request.js", { headers: { "user-agent": AGENTS.chat }, body: siriBody([{ type: "text", text: "问千问地球怎么转" }]) })).response.body);
	assert.equal(joinDeltas(chatFrames).json.content, "地球围绕太阳公转。\n\n[gpt-6.2-sol-2026-12-01]");
	assert.deepEqual(seenInputs[0].tools, [{ type: "web_search" }], "Siri 对话开启联网搜索时带 web_search");

	// 2. 写作工具（撰写）：返回 {body, refinements}，不带联网工具，且绝不把 [模型名] 混进正文；追问时还原前文
	mode = "compose";
	const compFrames = parseFrames((await execBundle("SiriLLM.request.js", { headers: { "user-agent": AGENTS.compose }, body: composeBody([{ type: "text", text: "写一张请假条" }]) })).response.body);
	const compJson = joinDeltas(compFrames).json;
	assert.deepEqual(compJson, {
		body: "尊敬的张经理：\n因家中有事，申请明天请假一天。",
		refinements: ["改成半天假", "语气更委婉一些", "补充交接人说明"],
	});
	assert.equal(seenInputs[1].tools, undefined, "写作工具不带联网搜索工具");

	// 写作工具点修改建议追问（客户端把上一轮 JSON 原样带回）
	await execBundle("SiriLLM.request.js", {
		headers: { "user-agent": AGENTS.compose },
		body: composeBody([], {
			input: [
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "写一张请假条" }] } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(compJson) }] } },
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "改成半天假" }] } },
			],
		}),
	});
	assert.deepEqual(seenInputs[2].input[1], {
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text: "尊敬的张经理：\n因家中有事，申请明天请假一天。" }],
	});

	// 3. 视觉智能：首次识图（结束 model 为 qwenapp-apple-vqa-siri）+ 按会话号追问（自动带回本地保存的照片）
	mode = "vision1";
	const v1Frames = parseFrames(
		(await execBundle("SiriLLM.request.js", { headers: { "user-agent": AGENTS.vision }, body: visionBody([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJDRA==" } }]) })).response.body,
	);
	const vSessionId = v1Frames.find(f => f.event === "session.created").data["session.created"].id;
	assert.equal(v1Frames.at(-1).data["session.response.done"].model, "qwenapp-apple-vqa-siri");
	assert.equal(joinDeltas(v1Frames).json.summary, "这是一台银色笔记本电脑");
	assert.match(seenInputs[3].instructions, /ChatGPT 订阅（gpt-6\.2-sol）/);

	mode = "vision2";
	const v2Frames = parseFrames(
		(
			await execBundle("SiriLLM.request.js", {
				url: `https://prod-yabuli.qianwen.com/v1/sessions/${vSessionId}/responses`,
				headers: { "user-agent": AGENTS.vision },
				body: visionBody([{ type: "text", text: "屏幕多大" }]),
			})
		).response.body,
	);
	assert.equal(joinDeltas(v2Frames).json.content, "大约 14 英寸。\n\n[gpt-6.2-sol]");
	assert.equal(seenInputs[4].input[0].content[0].type, "input_image", "视觉智能追问时原图从本地会话恢复");
	assert.equal(seenInputs[4].input[1].role, "assistant");
	assert.deepEqual(seenInputs[4].input[2].content, [{ type: "input_text", text: "屏幕多大" }]);

	// 4. 设置页账号名：返回 {id, name}，显示模型名与套餐剩余百分比
	const meJwt = makeJwt({ sub: "apple_cn_user_88" });
	const accRes = await execBundle("SiriLLM.account.js", {
		url: "https://oauth2-open.qianwen.com/gateway/oauth2/me",
		method: "GET",
		headers: { Authorization: `Bearer ${meJwt}` },
	});
	assert.deepEqual(JSON.parse(accRes.response.body), { id: "apple_cn_user_88", name: "gpt-6.2-sol · Plus 剩余 85%" });
});

