import assert from "node:assert/strict";
import http from "node:http";
import { basename } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import "./surge-global.mjs";
import { bundleOptions } from "../bundle-options.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import { deployCloudflareWorker } from "../src/cf-deploy.mjs";
import { IMAGE_HOST, IMAGE_PATH, SIRI_HOST, STREAM_PROTOCOL_VERSION } from "../src/constants.mjs";
import { readSettings } from "../src/settings.mjs";
import { SIRI_VISION_MODEL_ID } from "../src/siri.mjs";
import { normalizeStreamURL } from "../src/urls.mjs";
import { workerCode } from "../worker/build.mjs";
import { createWorkerHandler } from "../worker/core.mjs";
import { startNodeWorker } from "../worker/node.mjs";
import { createMemoryStore } from "../worker/store.mjs";
import { argString, composeBody, fakePng, joinDeltas, parseFrames, siriBody, startUpstream } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";
import { createQuantumultX } from "./platform-env.mjs";
import { createSurge } from "./surge-env.mjs";
import { surge as globalSurge } from "./surge-global.mjs";

const { outputFiles } = await build({ ...bundleOptions, write: false, logLevel: "silent" });
const code = Object.fromEntries(outputFiles.map(file => [basename(file.path), file.text]));

function runBundle(env, file, { argument, body, url = `https://${SIRI_HOST}/v1/sessions/responses`, headers = {}, method = "POST", logs = [] }) {
	env.done.length = 0;
	const quietTimeout = (fn, ms, ...args) => {
		const timer = setTimeout(fn, ms, ...args);
		timer.unref?.();
		return timer;
	};
	const sandbox = {
		setTimeout: quietTimeout,
		clearTimeout,
		...env.globals,
		console: { log: (...args) => logs.push(args.join(" ")) },
		$argument: argument,
		$request: { url, method, headers, body: body === undefined || typeof body === "string" ? body : JSON.stringify(body) },
	};
	vm.createContext(sandbox);
	vm.runInContext(code[file], sandbox, { filename: file });
	return env.waitDone();
}

/** 启动模拟流式 SSE 上游（支持按顺序分块推送并记录收到的请求） */
function startStreamLLM(handler) {
	const requests = [];
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString();
		let body = raw;
		try {
			body = JSON.parse(raw);
		} catch {}
		requests.push({ method: req.method, url: req.url, headers: req.headers, body });
		await handler(req, res, body, requests.length);
	});
	return new Promise(resolve => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({
				url: `http://127.0.0.1:${port}`,
				requests,
				close: () =>
					new Promise(done => {
						server.closeAllConnections?.();
						server.close(done);
					}),
			});
		});
	});
}

const sseChunk = obj => `data: ${JSON.stringify(obj)}\n\n`;

/** 模拟代理内核：按 $done({ url, headers, body }) 透明转发并逐块读取 SSE 响应 */
async function proxyForward(donePayload, method = "POST") {
	const response = await fetch(donePayload.url, { method, headers: donePayload.headers, ...(donePayload.body !== undefined && { body: donePayload.body }) });
	const chunks = [];
	if (response.body) {
		const decoder = new TextDecoder();
		for await (const chunk of response.body) chunks.push(decoder.decode(chunk, { stream: true }));
	}
	return { status: response.status, headers: response.headers, chunks, text: chunks.join("") };
}

test("Worker 每个入口都要求令牌，未配置时不读存储、不访问上游", async () => {
	const handle = createWorkerHandler({ fetchImpl: () => assert.fail("不应请求上游") });
	assert.throws(() => startNodeWorker({ port: 0, token: " " }), /STREAM_TOKEN/);
	for (const path of ["/", "/health", "/v1/stream", "/v1/image-task", "/v1/images/" + "a".repeat(32) + ".png"]) {
		const request = new Request("https://stream.test" + path, { method: ["/v1/stream", "/v1/image-task"].includes(path) ? "POST" : "GET" });
		for (const token of ["", " "]) assert.equal((await handle(request, { token })).status, 503);
		assert.equal((await handle(request, { token: "required" })).status, 401);
	}
});

test("Worker 先鉴权，再按实际分块字节数限制任务查询", async () => {
	const handle = createWorkerHandler({ token: "test" });
	const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(6000)); c.enqueue(new Uint8Array(3000)); c.close(); } });
	const request = new Request("https://stream.test/v1/image-task", { method: "POST", body, duplex: "half" });
	assert.equal((await handle(request)).status, 401);
	assert.equal(request.bodyUsed, false);
	request.headers.set("Authorization", "Bearer test");
	assert.equal((await handle(request)).status, 413);
});

test("切换流式地址不复用旧令牌，非本机 HTTP 和含凭据地址不可用", async () => {
	for (const url of ["http://example.org", "http://localhost.example.org", "https://secret@host", "https://host/?token=x", "https://host#path", "http://127.0.0.1\\@host"]) {
		assert.equal(normalizeStreamURL(url), "");
	}
	const panel = await openPanel({ args: { StreamURL: "https://old.test", StreamToken: "old-secret", EnableStream: "1" } });
	panel.go("设置");
	panel.type(panel.input("流式输出", "服务地址"), "https://new.test");
	panel.button("测试流式").click();
	await panel.settle();
	panel.button("保存").click();
	await panel.settle();
	assert.equal(globalSurge.calls.length, 0);
	assert.equal(readSettings().EnableStream, "0");
	assert.equal(readSettings().StreamToken, "");
});

test("端到端流式对话 + 加密多轮追问 + 思考过滤 + 联网引用卡片", async t => {
	const llm = await startStreamLLM(async (req, res, body, callIndex) => {
		assert.equal(body.stream, true, "流式模式向上游发 stream:true");
		assert.equal(req.headers.accept, "text/event-stream");
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
		if (callIndex === 1) {
			res.write(sseChunk({ choices: [{ delta: { content: "<think>内部推理" } }] }));
			await new Promise(r => setTimeout(r, 15));
			res.write(sseChunk({ choices: [{ delta: { content: "</think>流式第一段，" } }] }));
			await new Promise(r => setTimeout(r, 15));
			res.write(sseChunk({ choices: [{ delta: { content: "流式第二段。", annotations: [{ type: "url_citation", url_citation: { url: "https://example.com/news", title: "示例新闻" } }] } }] }));
		} else {
			res.write(sseChunk({ choices: [{ delta: { content: "记住上一句了" } }] }));
		}
		res.end("data: [DONE]\n\n");
	});
	const store = createMemoryStore();
	const worker = await startNodeWorker({ port: 0, token: "stream-secret-token-1234", store });
	t.after(async () => {
		await llm.close();
		await worker.close();
	});

	const surge = createSurge();
	const logs = [];
	const argument = argString({
		Provider: "relay",
		RelayURL: `${llm.url}/v1`,
		RelayModel: "stream-model",
		RelayKey: "sk-llm-key",
		StreamURL: worker.url,
		StreamToken: "stream-secret-token-1234",
		EnableStream: "1",
		LogLevel: "ALL",
	});

	// 第一轮提问：代理脚本改写转发（不返回 response），清理千问认证头并更新 Host
	const forward1 = await runBundle(surge, "SiriLLM.request.js", {
		argument,
		logs,
		body: siriBody([{ type: "text", text: "嘿Siri问千问今天怎么样" }]),
		headers: { Authorization: "Bearer qwen-jwt", Cookie: "private", "X-Device-Id": "device", Host: SIRI_HOST, "User-Agent": "Siri/1.0" },
	});
	assert.equal(forward1.response, undefined, "流式模式不返回本地 response");
	assert.equal(forward1.url, `${worker.url}/v1/stream`);
	assert.equal(forward1.headers.Cookie, undefined);
	assert.equal(forward1.headers["X-Device-Id"], undefined);
	assert.equal(forward1.headers.Host, new URL(worker.url).host);
	assert.equal(forward1.headers.Authorization, "Bearer stream-secret-token-1234");
	assert.equal(forward1.headers["Accept-Encoding"], "identity");
	assert.ok(!forward1.body.includes("qwen-jwt"), "不泄露千问认证头");
	assert.ok(!logs.join("\n").includes("stream-secret-token-1234"), "日志不泄露流式令牌");
	assert.ok(!logs.join("\n").includes("sk-llm-key"), "日志不泄露模型密钥");

	const res1 = await proxyForward(forward1);
	assert.equal(res1.status, 200);
	assert.match(res1.headers.get("cache-control") ?? "", /no-transform/);
	assert.ok(res1.chunks.length >= 2, `响应按多个块流式到达（收到 ${res1.chunks.length} 块）`);
	const frames1 = parseFrames(res1.text);
	assert.equal(joinDeltas(frames1).json.content, "流式第一段，流式第二段。");
	const cites = frames1.filter(f => f.event.endsWith("text.annotations[].added"));
	assert.equal(cites.length, 1);
	assert.equal(cites[0].data[cites[0].event].annotation.url_citation.url, "https://example.com/news");

	// 核验云端存储里全是密文，不含对话明文
	const sessionId = frames1.find(f => f.event === "session.created").data["session.created"].id;
	await new Promise(r => setTimeout(r, 20));
	const storedCipher = await store.getText(`sess:${sessionId}`);
	assert.ok(storedCipher && !storedCipher.includes("流式第一段"), "Worker 存储的会话已加密，不含明文");

	// 第二轮追问：客户端只发新一句，Worker 自动用端侧临时密钥解密接上前文
	const forward2 = await runBundle(surge, "SiriLLM.request.js", {
		argument,
		url: `https://${SIRI_HOST}/v1/sessions/${sessionId}/responses`,
		body: { ...siriBody([{ type: "text", text: "接着说说" }]), previous_choice_id: "choice_1" },
	});
	const res2 = await proxyForward(forward2);
	const frames2 = parseFrames(res2.text);
	assert.equal(frames2[0].event, "session.response.created", "追问不再发 session.created");
	assert.equal(joinDeltas(frames2).json.content, "记住上一句了");
	assert.deepEqual(llm.requests[1].body.messages.slice(1), [
		{ role: "user", content: "今天怎么样" },
		{ role: "assistant", content: "流式第一段，流式第二段。" },
		{ role: "user", content: "接着说说" },
	]);
});

test("端到端流式写作工具与视觉智能", async t => {
	const llm = await startStreamLLM(async (_, res, body) => {
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
		const isVision = JSON.stringify(body.messages).includes("image_url");
		if (isVision) {
			res.write(sseChunk({ choices: [{ delta: { content: "这是一只橘猫。正在晒太阳。" } }] }));
		} else {
			res.write(sseChunk({ choices: [{ delta: { content: "尊敬的客户：\n感谢来信。\n@" } }] }));
			res.write(sseChunk({ choices: [{ delta: { content: "@@\n更简短\n更礼貌\n英文版" } }] }));
		}
		res.end("data: [DONE]\n\n");
	});
	const worker = await startNodeWorker({ port: 0, token: "test-token" });
	t.after(async () => {
		await llm.close();
		await worker.close();
	});

	const surge = createSurge();
	const argument = argString({ Provider: "relay", RelayURL: `${llm.url}/v1`, RelayModel: "m", RelayKey: "k", StreamURL: worker.url, StreamToken: "test-token", EnableStream: "1" });

	// 写作工具
	const fCompose = await runBundle(surge, "SiriLLM.request.js", { argument, body: composeBody([{ type: "text", text: "写一封回复" }]), headers: { "User-Agent": "WritingTools/1.0" } });
	const rCompose = await proxyForward(fCompose);
	assert.deepEqual(joinDeltas(parseFrames(rCompose.text)).json, { body: "尊敬的客户：\n感谢来信。", refinements: ["更简短", "更礼貌", "英文版"] });

	// 视觉智能
	const fVision = await runBundle(surge, "SiriLLM.request.js", {
		argument,
		body: siriBody([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }]),
		headers: { "User-Agent": "VisualIntelligence/1.0" },
	});
	const rVision = await proxyForward(fVision);
	const vFrames = parseFrames(rVision.text);
	assert.equal(joinDeltas(vFrames).json.content, "这是一只橘猫。正在晒太阳。");
	assert.equal(joinDeltas(vFrames).json.summary, "这是一只橘猫");
	assert.equal(vFrames.at(-1).data["session.response.done"].model, SIRI_VISION_MODEL_ID);
});

test("端到端流式画图：先吐进度事件，再经图片脚本透明转发取回原图字节", async t => {
	const png = fakePng(512, 512, 1600);
	const llm = await startStreamLLM(async (req, res) => {
		if (req.url.endsWith("/images/generations")) {
			await new Promise(r => setTimeout(r, 25));
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ data: [{ b64_json: bytesToBase64(png) }] }));
		}
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
		res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "generate_image", arguments: '{"prompt":"a cute fox",' } }] } }] }));
		res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"caption":"画了一只小狐狸"}' } }] } }] }));
		res.end("data: [DONE]\n\n");
	});
	const worker = await startNodeWorker({ port: 0, token: "img-tok" });
	t.after(async () => {
		await llm.close();
		await worker.close();
	});

	const surge = createSurge();
	const argument = argString({ Provider: "relay", RelayURL: `${llm.url}/v1`, RelayModel: "m", RelayKey: "k", ImageProvider: "relay", ImageModel: "img", StreamURL: worker.url, StreamToken: "img-tok", EnableStream: "1" });
	const forward = await runBundle(surge, "SiriLLM.request.js", { argument, body: siriBody([{ type: "text", text: "画一只小狐狸" }]) });
	const res = await proxyForward(forward);
	const frames = parseFrames(res.text);
	assert.ok(frames.some(f => f.event.endsWith("image_generator_call.generating")));
	assert.equal(joinDeltas(frames).json.content, "画了一只小狐狸");
	const imgUrl = frames.find(f => f.event.endsWith("images[].added")).data["session.response.choices[].items[].image_generator_call.images[].added"].image.url;
	assert.ok(imgUrl.startsWith(`https://${IMAGE_HOST}${IMAGE_PATH}`));

	// Siri 来取图时本地没有 -> SiriLLM.image.js 透明转发到 Worker 取回字节
	const imgForward = await runBundle(surge, "SiriLLM.image.js", { argument, url: imgUrl, method: "GET" });
	assert.equal(imgForward.response, undefined, "本地无图时转发到 Worker");
	assert.ok(imgForward.url.startsWith(`${worker.url}/v1/images/`));
	assert.equal(imgForward.headers.Authorization, "Bearer img-tok");
	const fetched = await fetch(imgForward.url, { headers: imgForward.headers });
	assert.equal(fetched.status, 200);
	assert.equal(fetched.headers.get("content-type"), "image/png");
	assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(Buffer.from(png)));
});

test("流式中转改图和 Sub2API 共用地址授权，支持仅提交、跨会话及面板取回", async t => {
	const png = fakePng(160, 120, 400);
	let rejectSubmit = false;
	const llm = await startStreamLLM(async (req, res) => {
		res.setHeader("Content-Type", "application/json");
		if (req.url.endsWith("/chat/completions")) {
			const call = { name: "generate_image", arguments: '{"prompt":"sunset","caption":"日落","use_input_images":true}' };
			return res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ type: "function", function: call }] } }] }));
		}
		if (req.url.endsWith("/edits/async")) {
			if (rejectSubmit) {
				res.writeHead(503);
				return res.end("{}");
			}
			res.writeHead(202);
			return res.end(JSON.stringify({ task_id: "task123", status: "processing" }));
		}
		const result = { data: [{ b64_json: bytesToBase64(png) }] };
		res.end(JSON.stringify(req.method === "GET" ? { task_id: "task123", status: "completed", result } : result));
	});
	const token = "test-token";
	const worker = await startNodeWorker({ port: 0, token });
	t.after(() => Promise.all([llm.close(), worker.close()]));
	const surge = createSurge();
	const args = {
		Provider: "relay", RelayURL: llm.url + "/v1", RelayModel: "chat", RelayKey: "relay-key", ImageProvider: "relay", ImageModel: "img",
		StreamURL: worker.url, EnableStream: "1", StreamToken: token,
	};
	const draw = siriBody([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }, { type: "text", text: "改成日落" }]);
	const retrieve = siriBody([{ type: "text", text: "查看刚才的图片" }]);
	const ask = async (body, override = {}) => {
		const fwd = await runBundle(surge, "SiriLLM.request.js", { argument: argString({ ...args, ...override }), body });
		const frames = parseFrames((await proxyForward(fwd)).text);
		return joinDeltas(frames).json.content;
	};
	assert.match(await ask(draw), /不支持改图/);
	assert.equal(llm.requests.length, 1, "未授权不得发出改图请求");
	args.ImageEditURL = args.RelayURL;
	assert.equal(await ask(draw), "日落");
	assert.equal(llm.requests.at(-1).url, "/v1/images/edits");
	args.ImageProtocol = "sub2api";
	args.ImageWait = "0";
	assert.match(await ask(draw), /图片正在生成/);
	assert.equal(llm.requests.at(-1).url, "/v1/images/edits/async");
	assert.equal(llm.requests.at(-1).body.images[0].image_url, "data:image/jpeg;base64,QUJD");
	assert.match(await ask(retrieve, { RelayURL: llm.url + "/other" }), /没有可取回/);
	assert.equal(await ask(retrieve), "这是刚才的图片。");
	const panel = await openPanel({ args, seed: () => globalSurge.store.set("SiriLLMStreamKey", surge.store.get("SiriLLMStreamKey")) });
	panel.go("模型");
	panel.button("取回流式任务").click();
	await panel.settle();
	assert.match(panel.section("绘图").querySelector(".result").textContent, /160×120/);
	assert.deepEqual(llm.requests.slice(5).map(r => [r.method, r.url]), [["GET", "/v1/images/tasks/task123"], ["GET", "/v1/images/tasks/task123"]]);
	rejectSubmit = true;
	assert.match(await ask(draw), /异步绘图接口返回 HTTP 503/);
	assert.deepEqual(llm.requests.slice(7).map(r => r.url), ["/v1/chat/completions", "/v1/images/edits/async"], "拒绝提交时不能重发或降级到同步绘图");
});

test("工具被拒降级、令牌校验、EnableStream=0 与 Quantumult X 自动退回本地非流式", async t => {
	let attempts = 0;
	const llm = await startStreamLLM(async (_, res) => {
		attempts++;
		if (attempts === 1) {
			res.writeHead(400, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ error: { message: "tools are not supported" } }));
		}
		res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
		res.end(sseChunk({ choices: [{ delta: { content: "降级后成功" } }] }) + "data: [DONE]\n\n");
	});
	const worker = await startNodeWorker({ port: 0, token: "right-token" });
	t.after(async () => {
		await llm.close();
		await worker.close();
	});

	// 令牌不对直接 401
	const badAuth = await fetch(`${worker.url}/health`, { headers: { Authorization: "Bearer wrong" } });
	assert.equal(badAuth.status, 401);

	// 工具被拒自动降级并流式返回
	const surge = createSurge();
	const arg = argString({ Provider: "relay", RelayURL: `${llm.url}/v1`, RelayModel: "m", RelayKey: "k", ImageProvider: "relay", ImageModel: "img", StreamURL: worker.url, StreamToken: "right-token", EnableStream: "1" });
	const fwd = await runBundle(surge, "SiriLLM.request.js", { argument: arg, body: siriBody([{ type: "text", text: "你好" }]) });
	const res = await proxyForward(fwd);
	assert.equal(joinDeltas(parseFrames(res.text)).json.content, "降级后成功");
	assert.equal(attempts, 2);

	// EnableStream 默认关闭（省略或 0）与 Quantumult X 均自动走本地非流式
	const nonStreamLLM = await startUpstream((_, r) => {
		r.writeHead(200, { "Content-Type": "application/json" });
		r.end(JSON.stringify({ choices: [{ message: { content: "本地回答" } }] }));
	});
	t.after(() => nonStreamLLM.close());

	for (const extra of [{ StreamToken: "right-token" }, { EnableStream: "0", StreamToken: "right-token" }, { EnableStream: "1" }, { EnableStream: "1", StreamToken: " " }]) {
		const pausedArg = argString({ Provider: "relay", RelayURL: `${nonStreamLLM.url}/v1`, RelayModel: "m", RelayKey: "k", StreamURL: worker.url, ...extra });
		const pausedOut = await runBundle(surge, "SiriLLM.request.js", { argument: pausedArg, body: siriBody([{ type: "text", text: "你好" }]) });
		assert.equal(joinDeltas(parseFrames(pausedOut.response.body)).json.content, "本地回答");
	}

	const qx = createQuantumultX();
	qx.store.set("SiriLLMSettings", JSON.stringify({ Provider: "relay", RelayURL: `${nonStreamLLM.url}/v1`, RelayModel: "m", RelayKey: "k", StreamURL: worker.url, StreamToken: "test-token", EnableStream: "1" }));
	const qxOut = await runBundle(qx, "SiriLLM.request.js", { body: siriBody([{ type: "text", text: "你好" }]) });
	assert.equal(joinDeltas(parseFrames(qxOut.body)).json.content, "本地回答");
});

test("设置面板「流式输出」卡片：默认关闭、保存后自动测试（通过才自动开，失败由用户自选）、令牌遮蔽不泄露", async t => {
	const mockHealth = await startUpstream((req, res) => {
		if (req.headers.authorization !== "Bearer secret-stream-tok-9999") {
			res.writeHead(401, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ ok: false }));
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true, v: STREAM_PROTOCOL_VERSION, region: "HKG", storage: "durable-object" }));
	});
	t.after(() => mockHealth.close());

	const panel = await openPanel({ args: { Provider: "grok", GrokKey: "xai-abcdefghijkl" } });
	panel.go("设置");
	// 1) 默认关闭，未填地址点开关不会打开
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "false");
	panel.switchOf("启用流式输出").click();
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "false");

	// 2) 手动填地址但令牌错误 -> 保存后自动测试失败，不自动打开开关
	panel.type(panel.input("流式输出", "服务地址"), mockHealth.url);
	panel.type(panel.input("流式输出", "访问令牌"), "wrong-token");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().EnableStream, "0", "测试未通过不应自动开启");
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "false");
	assert.match(panel.section("流式输出").querySelector(".result").textContent, /流式令牌不对.*未自动开启/s);

	// 3) 修正令牌后保存 -> 自动测试通过并自动打开开关（保留受限地区提醒且遮罩不泄露明文）
	panel.type(panel.input("流式输出", "访问令牌"), "secret-stream-tok-9999");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().EnableStream, "1");
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "true");
	const result = panel.section("流式输出").querySelector(".result");
	assert.ok(result.hasClass("good"));
	assert.match(result.querySelector(".meta").textContent, /连通.*节点 HKG.*存储 durable-object/);
	assert.match(result.querySelector(".reply").textContent, /受限地区节点（HKG）/);
	assert.equal(panel.input("流式输出", "访问令牌").attrs.placeholder, "已填写 secr…9999");
	assert.ok(!panel.dump().includes("secret-stream-tok-9999"), "页面不泄露流式令牌明文");

	// 4) 用户主动关闭后，可即使在测试失败时仍手动选择开启；TLS 握手失败给出明确中文排查提示
	panel.switchOf("启用流式输出").click();
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().EnableStream, "0");

	const prevFetch = globalSurge.globals.$httpClient.get;
	globalSurge.globals.$httpClient.get = (req, cb) => cb("Error Domain=LNGCDAsyncSocketTLSError Code=167773200 reasonText:ssl/tls alert handshake failure");
	t.after(() => {
		globalSurge.globals.$httpClient.get = prevFetch;
	});
	panel.button("测试流式").click();
	await panel.settle();
	assert.match(panel.section("流式输出").querySelector(".result").textContent, /TLS 握手失败.*workers\.dev/);
	panel.switchOf("启用流式输出").click();
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().EnableStream, "1", "用户手动选择打开时应尊重用户选择");
});

test("一键部署到 Cloudflare：自动查账号、开通子域、上传 Worker（含重试更新）并回填保存，不泄露 CF 令牌", async t => {
	let hasSubdomain = false;
	let uploadCount = 0;
	const seenMetadata = [];
	let healthOk = false;
	const cf = await startStreamLLM(async (req, res, body) => {
		if (req.url === "/health") {
			if (!healthOk) {
				res.writeHead(502, { "Content-Type": "text/plain" });
				return res.end("Bad Gateway");
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ ok: true, v: STREAM_PROTOCOL_VERSION, region: "NRT", storage: "durable-object" }));
		}
		if (req.headers.authorization === "Bearer cf-ip-blocked-token-1234") {
			res.writeHead(403, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: false, errors: [{ code: 9109, message: "Cannot use the access token from location: 203.0.113.5" }] }));
		}
		if (req.headers.authorization === "Bearer cf-expired-token-123456") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { status: "expired", expires_on: "2026-01-01T00:00:00Z" } }));
		}
		if (req.headers.authorization === "Bearer cf-future-token-1234567") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { status: "active", not_before: "2099-01-01T00:00:00Z" } }));
		}
		if (req.headers.authorization === "Bearer cf-no-perm-token-123456") {
			if (req.url === "/client/v4/user/tokens/verify") {
				res.writeHead(200, { "Content-Type": "application/json" });
				return res.end(JSON.stringify({ success: true, result: { status: "active" } }));
			}
			res.writeHead(403, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
		}
		if (req.headers.authorization !== "Bearer cf-live-secret-token-abcdef") {
			res.writeHead(401, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
		}
		if (req.url === "/client/v4/user/tokens/verify") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { status: "active" } }));
		}
		if (req.url.startsWith("/client/v4/accounts?per_page=10")) {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: [{ id: "a".repeat(32) }] }));
		}
		if (req.url === `/client/v4/accounts/${"a".repeat(32)}/workers/subdomain` && req.method === "GET") {
			if (!hasSubdomain) {
				res.writeHead(404, { "Content-Type": "application/json" });
				return res.end(JSON.stringify({ success: false, errors: [{ message: "not found" }] }));
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { subdomain: "my-demo" } }));
		}
		if (req.url === `/client/v4/accounts/${"a".repeat(32)}/workers/subdomain` && req.method === "PUT") {
			hasSubdomain = true;
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { subdomain: body.subdomain } }));
		}
		if (req.url === `/client/v4/accounts/${"a".repeat(32)}/workers/scripts/siri-llm-stream` && req.method === "PUT") {
			uploadCount++;
			const metaMatch = /name="metadata"\r\nContent-Type: application\/json\r\n\r\n([\s\S]*?)\r\n--/.exec(String(body));
			const meta = JSON.parse(metaMatch[1]);
			seenMetadata.push(meta);
			// 第二次部署模拟 v1 migration 已存在，验证自动去掉 migrations 重试更新
			if (uploadCount === 2 && meta.migrations) {
				res.writeHead(400, { "Content-Type": "application/json" });
				return res.end(JSON.stringify({ success: false, errors: [{ code: 10074, message: "migration tag v1 already applied" }] }));
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { id: "siri-llm-stream" } }));
		}
		if (req.url === `/client/v4/accounts/${"a".repeat(32)}/workers/scripts/siri-llm-stream/subdomain` && req.method === "POST") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ success: true, result: { enabled: true } }));
		}
		res.writeHead(404);
		res.end();
	});
	t.after(() => cf.close());

	// 1) 无效 / 过期 / 未生效 / IP 过滤 / 权限不足 各类报错清晰区分
	const badCases = [
		{ name: "无效或过期 401", token: "bad-token-1234567890", match: /无效或已过期.*Edit Cloudflare Workers/ },
		{ name: "IP 过滤拦截", token: "cf-ip-blocked-token-1234", match: /IP 过滤拦截.*203\.0\.113\.5/ },
		{ name: "令牌已过期", token: "cf-expired-token-123456", match: /已过期.*Edit Cloudflare Workers/ },
		{ name: "未到生效时间", token: "cf-future-token-1234567", match: /未到生效时间/ },
		{ name: "模板权限不足 403", token: "cf-no-perm-token-123456", match: /权限不足.*Edit Cloudflare Workers/ },
	];
	for (const item of badCases) {
		const res = await deployCloudflareWorker({ cfToken: item.token, cfApi: `${cf.url}/client/v4` });
		assert.equal(res.ok, false, item.name);
		assert.match(res.error, item.match, item.name);
	}

	// 2) 全新账号首次部署（自动开通子域 + 绑定 SQLite DO + 自动生成 32 位随机访问令牌）
	const first = await deployCloudflareWorker({ cfToken: "cf-live-secret-token-abcdef", cfApi: `${cf.url}/client/v4` });
	assert.equal(first.ok, true);
	assert.match(first.url, /^https:\/\/siri-llm-stream\.siri-llm-[0-9a-f]{8}\.workers\.dev$/);
	assert.match(first.streamToken, /^[0-9a-f]{32}$/);
	assert.equal(first.storage, "durable-object");
	assert.deepEqual(seenMetadata[0].migrations, { tag: "v1", new_sqlite_classes: ["SiriStreamStore"] });

	// 3) 设置面板 UI 走通一键部署弹层（含重复部署自动去 migration 更新 + 自动保存 + 不泄露 CF 令牌）
	const prevRoute = globalSurge.route;
	globalSurge.route = url => {
		if (url.startsWith("https://api.cloudflare.com")) return url.replace("https://api.cloudflare.com", cf.url);
		if (url.endsWith("/health")) return `${cf.url}/health`;
		throw new Error("意外的部署请求 " + url);
	};
	t.after(() => {
		globalSurge.route = prevRoute;
	});

	const panel = await openPanel({ args: { Provider: "grok", GrokKey: "xai-abcdefghijkl" } });
	panel.go("设置");
	panel.button("一键部署到 Cloudflare").click();
	assert.ok(panel.sheet(), "弹出 Cloudflare 一键部署向导");
	assert.match(panel.dump(), /Edit Cloudflare Workers/, "页面明确提示选择 Edit Cloudflare Workers 模板");
	const inputs = panel.sheet().findAll(el => el.tagName === "INPUT");
	// 失败场景：IP 过滤拦截在弹层与设置卡片均给出清晰报错
	panel.type(inputs[0], "cf-ip-blocked-token-1234");
	panel.button("开始部署并测试").click();
	await panel.settle();
	assert.ok(panel.sheet(), "失败时保留弹层让用户查看报错");
	assert.match(panel.sheet().querySelector(".result").textContent, /IP 过滤拦截.*203\.0\.113\.5/);
	assert.match(panel.section("流式输出").querySelector(".result").textContent, /IP 过滤拦截/);
	// 换成有效令牌但首次健康测试未通过：保存地址与令牌，但不自动开启开关，由用户决定
	panel.type(inputs[0], "cf-live-secret-token-abcdef");
	panel.button("开始部署并测试").click();
	await panel.settle();

	assert.equal(panel.sheet(), null, "部署成功后关闭弹层");
	assert.equal(panel.toast().textContent, "已部署，测试未通过（未开启）");
	const savedPending = readSettings();
	assert.equal(savedPending.EnableStream, "0", "测试未通过时不应自动开启 EnableStream");
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "false");
	assert.equal(savedPending.StreamURL, "https://siri-llm-stream.my-demo.workers.dev");
	assert.match(savedPending.StreamToken, /^[0-9a-f]{32}$/);
	assert.match(panel.section("流式输出").querySelector(".result").textContent, /未自动开启.*HTTP 502/s);
	assert.ok(!JSON.stringify(savedPending).includes("cf-live-secret-token-abcdef"), "CF 令牌不写进对话设置表");
	assert.ok(!panel.dump().includes("cf-live-secret-token-abcdef"), "CF 令牌绝不以明文留在页面");
	assert.ok(!panel.dump().includes(savedPending.StreamToken), "生成的流式访问令牌不以明文显示在页面");
	assert.equal(seenMetadata.at(-1).migrations, undefined, "重复部署自动去掉已执行的 migrations 重试成功");

	// 4) 再次打开一键部署（此时健康测试通过）：CF 令牌已本地保存并按遮罩显示，留空一键更新并自动开启开关，也可一键清除
	healthOk = true;
	panel.button("一键部署到 Cloudflare").click();
	const inputs2 = panel.sheet().findAll(el => el.tagName === "INPUT");
	assert.equal(inputs2[0].attrs.placeholder, "已填写 cf-l…cdef");
	assert.ok(!panel.dump().includes("cf-live-secret-token-abcdef"), "再次打开仍不泄露明文");
	panel.button("开始部署并测试").click();
	await panel.settle();
	assert.equal(panel.sheet(), null, "留空沿用本地已保存 CF 令牌一键更新并通过测试");
	assert.equal(panel.toast().textContent, "已部署并通过测试，已自动开启");
	assert.equal(readSettings().EnableStream, "1", "测试通过后自动打开开关");
	assert.equal(panel.switchOf("启用流式输出").getAttribute("aria-checked"), "true");

	panel.button("一键部署到 Cloudflare").click();
	panel.button("清除 CF 令牌").click();
	await panel.settle();
	assert.equal(panel.sheet().findAll(el => el.tagName === "INPUT")[0].attrs.placeholder, "粘贴 Cloudflare API 令牌");

	// 使用真正的代理脚本部署，核对内嵌代码与本次构建的 Worker 完全一致。
	const surge = createSurge();
	surge.route = globalSurge.route;
	const origin = "https://oauth2-open.qianwen.com";
	const entry = await runBundle(surge, "SiriLLM.web.js", { url: origin + "/gateway/oauth/banned", method: "GET" });
	const token = new URL(entry.response.headers.Location).searchParams.get("t");
	const deploy = await runBundle(surge, "SiriLLM.web.js", {
		url: origin + "/siri-llm/api/stream-deploy", headers: { "x-siri-token": token }, body: { cfToken: "cf-live-secret-token-abcdef" },
	});
	assert.equal(JSON.parse(deploy.response.body).ok, true);
	const upload = cf.requests.findLast(r => r.method === "PUT" && r.url.endsWith("/scripts/siri-llm-stream"));
	assert.ok(upload.body.includes("\r\n\r\n" + workerCode + "\r\n--"));
	assert.equal(surge.calls.some(call => call.url.includes("github")), false);
});

test("端到端流式：Gemini 原生流式、toolsExclusive 路由联网切换、视觉联网与连续改图（image_ref）", async t => {
	const png1 = fakePng(512, 512, 1600);
	const png2 = fakePng(512, 512, 1700);
	const seen = [];
	const worker = await startNodeWorker({
		port: 0, token: "test-token",
		fetchImpl: async (url, init) => {
			const body = init?.body ? JSON.parse(init.body) : null;
			seen.push({ url: String(url), body });
			const u = String(url);
			// Gemini 原生对话流式接口（含 toolsExclusive 首轮调 search_web -> 二轮 google_search 流式）
			if (u.includes(":streamGenerateContent?alt=sse")) {
				if (body.tools?.some(item => item.functionDeclarations)) {
					const payload = sseChunk({ candidates: [{ content: { parts: [{ functionCall: { name: "search_web", args: { query: "今日天气" } } }] } }] });
					return new Response(payload, { status: 200, headers: { "Content-Type": "text/event-stream" } });
				}
				const payload =
					sseChunk({ candidates: [{ content: { parts: [{ text: "草稿", thought: true }, { text: "今天晴，" }] } }] }) +
					sseChunk({
						candidates: [
							{
								content: { parts: [{ text: "25 度。" }] },
								finishReason: "STOP",
								groundingMetadata: { groundingChunks: [{ web: { uri: "https://weather.example.com", title: "天气" } }] },
							},
						],
					});
				return new Response(payload, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			// OpenAI 对话 + 连续改图（第 1 轮画图，第 2 轮基于 image_ref 调 /images/edits）
			if (u.endsWith("/responses")) {
				const turn = seen.filter(item => item.url.endsWith("/responses")).length;
				const args = turn === 1 ? '{"prompt":"a red apple","caption":"画了一个红苹果"}' : '{"prompt":"change background to starry night","caption":"已换成星空背景"}';
				const payload =
					sseChunk({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "generate_image", arguments: "" } }) +
					sseChunk({ type: "response.function_call_arguments.done", output_index: 0, name: "generate_image", arguments: args });
				return new Response(payload, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (u.endsWith("/images/generations")) {
				return new Response(JSON.stringify({ data: [{ b64_json: bytesToBase64(png1) }] }), { status: 200, headers: { "Content-Type": "application/json" } });
			}
			if (u.endsWith("/images/edits")) {
				return new Response(JSON.stringify({ data: [{ b64_json: bytesToBase64(png2) }] }), { status: 200, headers: { "Content-Type": "application/json" } });
			}
			return new Response("not found", { status: 404 });
		},
	});
	t.after(() => worker.close());

	const surge = createSurge();

	// 1) Gemini 原生 + WebSearch=1 + ImageProvider=gemini（toolsExclusive）：首轮路由 search_web -> 二轮 google_search 流式 + 来源卡片
	const geminiArg = argString({ Provider: "gemini", GeminiKey: "g-key", WebSearch: "1", ImageProvider: "gemini", StreamURL: worker.url, StreamToken: "test-token", EnableStream: "1" });
	const fSearch = await runBundle(surge, "SiriLLM.request.js", { argument: geminiArg, body: siriBody([{ type: "text", text: "今天天气怎么样" }]) });
	const rSearch = await proxyForward(fSearch);
	const framesSearch = parseFrames(rSearch.text);
	assert.equal(joinDeltas(framesSearch).json.content, "今天晴，25 度。");
	assert.equal(framesSearch.filter(f => f.event.endsWith("text.annotations[].added")).length, 1);
	assert.equal(seen[0].body.tools[0].functionDeclarations.map(d => d.name).join(","), "generate_image,search_web");
	assert.deepEqual(seen[1].body.tools, [{ google_search: {} }]);

	// 2) 视觉智能开启 WebSearch=1 时，流式转发也携带 google_search
	const fVision = await runBundle(surge, "SiriLLM.request.js", {
		argument: geminiArg,
		body: siriBody([{ type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }]),
		headers: { "User-Agent": "VisualIntelligence/1.0" },
	});
	const rVision = await proxyForward(fVision);
	assert.equal(joinDeltas(parseFrames(rVision.text)).json.content, "今天晴，25 度。");
	assert.deepEqual(seen[2].body.tools, [{ google_search: {} }]);

	// 3) 连续改图：第 1 轮画图写入 image_ref -> 第 2 轮追问自动从 Worker 存储读回原图并调用 /images/edits
	const oaiArg = argString({ Provider: "openai", OpenAIKey: "sk-key", ImageProvider: "openai", StreamURL: worker.url, StreamToken: "test-token", EnableStream: "1" });
	const fDraw1 = await runBundle(surge, "SiriLLM.request.js", { argument: oaiArg, body: siriBody([{ type: "text", text: "画一个红苹果" }]) });
	const rDraw1 = await proxyForward(fDraw1);
	const framesDraw1 = parseFrames(rDraw1.text);
	const sid = framesDraw1.find(f => f.event === "session.created").data["session.created"].id;
	assert.equal(joinDeltas(framesDraw1).json.content, "画了一个红苹果");
	await new Promise(r => setTimeout(r, 20));

	const fDraw2 = await runBundle(surge, "SiriLLM.request.js", {
		argument: oaiArg,
		url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`,
		body: { ...siriBody([{ type: "text", text: "把背景换成星空" }]), previous_choice_id: "c1" },
	});
	const rDraw2 = await proxyForward(fDraw2);
	assert.equal(joinDeltas(parseFrames(rDraw2.text)).json.content, "已换成星空背景");
	const editReq = seen.find(item => item.url.endsWith("/images/edits"));
	assert.ok(editReq, "追问改图自动命中 /images/edits");
	assert.equal(editReq.body.images.length, 1);
	assert.ok(editReq.body.images[0].image_url.startsWith("data:image/png;base64,"));
});

test("粗分片平滑微切片与中途超时优雅封口（不出现空白卡片，并保存已生成前文）", async t => {
	const longChunk = "这是一段模拟 Gemini 一次性返回的大块正文内容，用来验证平滑微切片是否会拆成多帧。".repeat(3);
	const store = createMemoryStore();
	const worker = await startNodeWorker({
		port: 0, token: "test-token",
		store,
		fetchImpl: async (url, init) => {
			const body = JSON.parse(init.body);
			const text = JSON.stringify(body);
			if (text.includes("超时测试")) {
				// 先吐出一小段再故意触发上游中止，模拟长文超时中断
				const stream = new ReadableStream({
					start(controller) {
						const enc = new TextEncoder();
						controller.enqueue(enc.encode(sseChunk({ choices: [{ delta: { content: "已经生成的前半段内容。" } }] })));
						setTimeout(() => controller.error(new Error("This operation was aborted")), 20);
					},
				});
				return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (text.includes("空白测试")) {
				return new Response(sseChunk({ choices: [{ delta: { content: "   \n\n  " } }] }) + "data: [DONE]\n\n", {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			return new Response(sseChunk({ choices: [{ delta: { content: longChunk } }] }) + "data: [DONE]\n\n", {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		},
	});
	t.after(() => worker.close());

	const surge = createSurge();
	const arg = argString({ Provider: "relay", RelayURL: "https://mock.test/v1", RelayModel: "m", RelayKey: "k", StreamURL: worker.url, StreamToken: "test-token", EnableStream: "1" });

	// 1) 单帧 120+ 字粗分片被拆成多帧平滑流出且拼接结果完整
	const fwdSmooth = await runBundle(surge, "SiriLLM.request.js", { argument: arg, body: siriBody([{ type: "text", text: "写一段话" }]) });
	const resSmooth = await proxyForward(fwdSmooth);
	const smoothJoined = joinDeltas(parseFrames(resSmooth.text));
	assert.equal(smoothJoined.json.content, longChunk);
	assert.ok(smoothJoined.count >= 8, `大块正文应拆成多帧微切片（实际 ${smoothJoined.count} 帧）`);

	// 2) 中途超时优雅补齐 JSON 封口与提示，并保存已生成内容供追问续写
	const fwdTimeout = await runBundle(surge, "SiriLLM.request.js", { argument: arg, body: siriBody([{ type: "text", text: "超时测试" }]) });
	const resTimeout = await proxyForward(fwdTimeout);
	const framesTimeout = parseFrames(resTimeout.text);
	const timeoutJoined = joinDeltas(framesTimeout);
	assert.match(timeoutJoined.json.content, /^已经生成的前半段内容。\n\n\[流式中断：请求超时/);
	assert.equal(framesTimeout.at(-1).event, "session.response.done", "超时中断仍须完整封口，避免 Siri 渲染空白卡片");
	const sid = framesTimeout.find(f => f.event === "session.created").data["session.created"].id;
	await new Promise(r => setTimeout(r, 20));
	assert.ok(await store.getText(`sess:${sid}`), "中断前已生成内容应写入加密会话以便续写");

	// 3) 上游只返回纯空白时不误开空卡片，而是明确报「模型没有返回内容」
	const fwdBlank = await runBundle(surge, "SiriLLM.request.js", { argument: arg, body: siriBody([{ type: "text", text: "空白测试" }]) });
	const resBlank = await proxyForward(fwdBlank);
	assert.match(joinDeltas(parseFrames(resBlank.text)).json.content, /模型没有返回内容/);
});
