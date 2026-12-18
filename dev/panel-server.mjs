/**
 * 设置面板的本地预览：在电脑上用浏览器看和试面板，不需要手机、不需要 Surge。
 *
 *   npm run dev          然后打开 http://localhost:5191/
 *
 * 做法：把浏览器的请求交给真正的 src/web.mjs 脚本处理（假的 Surge 全局环境来自 test/），
 * 模型、画图、模型列表、余额这些服务商接口由一个本地的假服务代答，所以点「测试」「画一张试试」都有结果。
 * 数据只存在内存里，重启就清空。改了样式或主题脚本，刷新页面就能看到，不用重启。
 */
import { statSync } from "node:fs";
import { createServer } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { surge } from "../test/surge-global.mjs";
import { CODEX_DEFAULT_MODELS } from "../src/codex-auth.mjs";
import { ENTRY_PATH, OAUTH_HOST } from "../src/constants.mjs";
import { recordPass, recordRequest, recordTest } from "../src/state.mjs";
import { run } from "../src/web.mjs";
import { argString, startUpstream } from "../test/helpers.mjs";

const PORT = Number(process.env.PORT) || 5191;
const ORIGIN = `https://${OAUTH_HOST}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 每次出页面都重新读样式和主题脚本，改了刷新就生效
async function fresh(html) {
	const load = async path => {
		const file = new URL(path, import.meta.url);
		return import(`${file.href}?v=${statSync(file).mtimeMs}`);
	};
	const { STYLE } = await load("../src/web-style.mjs");
	const { glass } = await load("../src/web-glass.mjs");
	const swap = (page, from, to, text) => {
		const open = page.indexOf(">", page.indexOf(from)) + 1;
		const close = page.indexOf(to, open);
		return open > 0 && close > 0 ? page.slice(0, open) + text + page.slice(close) : page;
	};
	return swap(swap(html, "<style", "</style>", STYLE), "<script", "</script>", `(${glass.toString()})();`);
}

/** 画一张渐变的 PNG，用来看「测试绘图」的预览 */
function gradientPng(width, height) {
	const rows = [];
	for (let y = 0; y < height; y++) {
		const row = Buffer.alloc(1 + width * 3);
		for (let x = 0; x < width; x++) row.set([90 + Math.floor((x * 100) / width), 140 + Math.floor((y * 80) / height), 220], 1 + x * 3);
		rows.push(row);
	}
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), 8 + data.length);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

const json = (res, body, status = 200) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

const fakeJwt = payload => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

/** 假的服务商：对话、画图、模型列表、余额、以及模拟的 ChatGPT 订阅 OAuth 与 Responses 接口 */
let fakeDeviceApproved = false;
const provider = await startUpstream(async (req, res) => {
	await sleep(Number(process.env.DELAY) || 700);
	const path = req.url.split("?")[0];
	if (path === "/api/accounts/deviceauth/usercode") {
		fakeDeviceApproved = true;
		return json(res, { device_auth_id: "dev_preview_123", user_code: "SIRI-2026", interval: 5 });
	}
	if (path === "/api/accounts/deviceauth/token") {
		return fakeDeviceApproved ? json(res, { authorization_code: "code_preview_123", code_verifier: "verifier_preview_123" }) : json(res, { error: "authorization_pending" }, 403);
	}
	if (path === "/oauth/token") {
		const exp = Math.floor(Date.now() / 1000) + 3600;
		const access = fakeJwt({ exp, email: "preview@chatgpt.com", "https://api.openai.com/auth": { chatgpt_account_id: "acc_preview_8899", chatgpt_plan_type: "plus" } });
		return json(res, { access_token: access, refresh_token: "rt_preview_123456", id_token: access, expires_in: 3600 });
	}
	if (path === "/backend-api/codex/models") {
		return json(res, { models: CODEX_DEFAULT_MODELS.map(slug => ({ slug })) });
	}
	if (path === "/backend-api/wham/usage") {
		return json(res, { plan_type: "plus", rate_limit: { limit_reached: false, primary_window: { used_percent: 18 } } });
	}
	if (path === "/backend-api/codex/responses") {
		const last = req.body?.input?.filter(item => item.role === "user").at(-1)?.content?.[0]?.text ?? "";
		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
		res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: `这是模拟 ChatGPT 订阅的回答。\n你问的是：${last}` })}\n\ndata: [DONE]\n\n`);
		return;
	}
	if (path.endsWith("/chat/completions")) {
		const system = req.body.messages.find(message => message.role === "system")?.content ?? "";
		const user = req.body.messages.filter(message => message.role === "user").at(-1)?.content ?? "";
		return json(res, { choices: [{ message: { content: `这是模拟模型的回答。\n你问的是：${user}\n系统提示词一共 ${system.length} 个字。` } }] });
	}
	if (path.endsWith("/images/generations")) return json(res, { data: [{ b64_json: gradientPng(320, 200).toString("base64") }] });
	if (path.endsWith("/models")) return json(res, { data: ["fake-chat-1", "fake-chat-2", "fake-reasoner", "fake-image-1", "fake-image-2"].map(id => ({ id })) });
	if (path === "/user/balance") return json(res, { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "88.80" }] });
	json(res, { error: { message: `假服务没有 ${path}` } }, 404);
});
// 官方的 DeepSeek 和 ChatGPT 订阅地址指到假服务，这样本地预览时也能完整体验登录与额度
surge.route = url => url.replace("https://api.deepseek.com", provider.url).replace("https://auth.openai.com", provider.url).replace("https://chatgpt.com", provider.url);

/** 模块参数：相当于用户在 Surge 里填的。选「中转」就是本地假服务 */
const ARGUMENT = argString({
	Provider: "relay",
	RelayURL: `${provider.url}/v1`,
	RelayKey: "sk-dev-1234567890abcdef",
	RelayModel: "fake-chat-1",
	DeepSeekKey: "sk-ds-1234567890abcdef",
	ImageProvider: "relay",
	ImageModel: "fake-image-1",
	LogLevel: "INFO",
});

/**
 * 预先放几条请求记录和一次测试结果，这样一打开就能看到「数据」「最近请求」长什么样。
 * 记录的时间是现在往前推的，所以先把 Date.now 临时改一下再还原。
 */
const realNow = Date.now;
const base = { provider: "relay", label: "中转", model: "fake-chat-1", kind: "text" };
const ago = (minutes, write) => {
	Date.now = () => realNow() - minutes * 60_000;
	write();
};
ago(95, () => recordRequest({ ...base, feature: "chat", ok: true, ms: 2300, chars: 168 }));
ago(80, () => recordRequest({ ...base, feature: "compose", ok: true, ms: 3100, chars: 312 }));
ago(60, () => recordRequest({ ...base, feature: "vision", ok: true, ms: 4200, chars: 96 }));
ago(45, () => recordRequest({ ...base, feature: "chat", kind: "image", ok: true, ms: 8600, chars: 0 }));
ago(30, () => recordRequest({ ...base, feature: "vision", ok: false, ms: 1100, chars: 0, error: "上游返回 429：请求太频繁，请稍后再试" }));
ago(20, () => recordPass("vision"));
ago(5, () => recordRequest({ ...base, feature: "chat", ok: true, ms: 1800, chars: 54 }));
ago(2, () => recordTest({ ok: true, ms: 1200, provider: "relay", model: "fake-chat-1" }));
Date.now = realNow;

/** Surge 一次只会给脚本一个请求；这里排队处理，避免共用的全局变量串台 */
let queue = Promise.resolve();

/**
 * 把一个请求交给面板脚本，返回脚本给出的响应。
 * @param {{url:string,method:string,headers:object,body?:string}} request 请求
 * @returns {Promise<{status:number,headers:object,body:string}>} 响应
 */
function runScript(request) {
	const job = queue.then(async () => {
		surge.done.length = 0;
		globalThis.$request = request;
		globalThis.$argument = ARGUMENT;
		await run();
		return surge.done.at(-1).response;
	});
	queue = job.catch(() => {});
	return job;
}

createServer(async (req, res) => {
	try {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = Buffer.concat(chunks).toString();
		// 打开 / 相当于在 iOS 设置里点了「反馈与申诉」
		const url = req.url === "/" ? ENTRY_PATH : req.url;
		const response = await runScript({ url: ORIGIN + url, method: req.method, headers: req.headers, body: body || undefined });
		const headers = { ...response.headers };
		if (headers.Location) headers.Location = headers.Location.replace(ORIGIN, "");
		res.writeHead(response.status, headers);
		res.end(String(headers["Content-Type"]).includes("text/html") ? await fresh(response.body) : response.body);
	} catch (error) {
		res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
		res.end(String(error?.stack ?? error));
	}
}).listen(PORT, () => console.log(`设置面板预览：http://localhost:${PORT}/`));
