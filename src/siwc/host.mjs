import { forgetSubscriptionHistory } from "../session.mjs";
import { createAuth } from "./auth.mjs";
import { createVerifier, random, sha256 } from "./crypto.mjs";
import { createInference } from "./inference.mjs";

export const ORIGIN = "http://127.0.0.1:6152";
export const PANEL = ORIGIN + "/siri-llm/";
const CALLBACK = ORIGIN + "/auth/callback";
const RECEIPT = "SiriLLMAccountReceipt";
// 只接收本应用的检查或授权。其他本地客户端的回调不进入脚本。
export const CALLBACK_PATTERN = String.raw`^http:\/\/127\.0\.0\.1:6152\/auth\/callback\?(?:check=siri_llm_[\w-]+|(?:[^#]*&)?state=siri_llm_[\w-]+(?:&[^#]*)?)$`;
export const LOCAL_PATTERN = String.raw`^http:\/\/127\.0\.0\.1:6152\/siri-llm\/(?:action)?$`;
const paths = {
	GET: /^https:\/\/(?:auth\.openai\.com\/\.well-known\/(?:jwks\.json|openid-configuration)|api\.openai\.com\/v1\/models)$/,
	POST: /^https:\/\/(?:auth\.openai\.com\/(?:api\/accounts\/oauth\/(?:token|revoke)|oauth\/revoke)|api\.openai\.com\/v1\/responses)$/,
};

// 直接使用 Surge 的请求接口。禁用重定向、自动 Cookie 和第三方提供商自定义请求头。
export function request({ url, method, headers, body, timeout }) {
	return new Promise((resolve, reject) => {
		const fail = () => reject(new Error("OpenAI 请求失败。"));
		if (!Object.hasOwn(paths, method) || !paths[method].test(url)) return fail();
		try {
			globalThis.$httpClient[method.toLowerCase()]({
				url, headers, ...(body && { body }), timeout, "auto-redirect": false, "auto-cookie": false, insecure: false,
			}, (err, response, text) => {
				if (err || !response) return fail();
				resolve({ status: Number(response.status ?? response.statusCode), body: text ?? "" });
			});
		} catch {
			fail();
		}
	});
}

// 无显式键时，Surge 使用当前脚本路径的专属存储项。各个入口必须使用同一个 script-path。
// 不向面板发送令牌，不写入通用设置、浏览器存储或共享配置。
export function createHost(storage = globalThis.$persistentStore, send = request) {
	function read() {
		const raw = storage.read();
		if (raw == null || raw === "") return null;
		const saved = JSON.parse(raw);
		if (!Array.isArray(saved?.accounts)) throw new Error("登录存储无法读取。");
		return saved;
	}
	function write(data) {
		if (!storage.write(JSON.stringify(data))) throw new Error("无法在本机保存授权。");
	}
	const auth = createAuth({ read, write, request: send, random, sha256, verify: createVerifier({ request: send }) });
	const inference = createInference({ auth, request: send });

	// 同源面板用短期防伪令牌。与 OpenAI 签发的令牌完全独立。
	function pageTicket(candidate) {
		const data = read() ?? { accounts: [], activeId: null };
		const now = Date.now();
		const live = data.page && now >= data.page.created && now - data.page.created < 900_000;
		if (candidate !== undefined) return !!live && !!candidate && candidate === data.page.id;
		if (live) return data.page.id;
		data.page = { id: random(24), created: now };
		write(data);
		return data.page.id;
	}

	function preflight({ accountId }) {
		if (typeof globalThis.crypto?.getRandomValues !== "function" || typeof TextEncoder !== "function" || typeof TextDecoder !== "function" || typeof BigInt !== "function" || typeof URLSearchParams !== "function") {
			throw new Error("当前引擎不支持安全登录。请升级 Surge 并使用 WebView。");
		}
		const data = read() ?? { accounts: [], activeId: null };
		if (accountId && !data.accounts.some(a => a.id === accountId)) throw new Error("请重新选择账号。");
		const url = CALLBACK + "?check=siri_llm_" + random(24);
		data.check = { url, accountId, created: Date.now() };
		write(data);
		return url;
	}

	// 由 Safari 实际访问回环地址验证监听。未命中本机脚本时，浏览器不会进入授权页。
	async function callback(url) {
		if (!new RegExp(CALLBACK_PATTERN).test(url)) throw new Error("回调地址不正确。");
		if (url.includes("?check=")) {
			const data = read();
			const check = data?.check;
			if (url !== check?.url || Date.now() < check.created || Date.now() - check.created > 60000) throw new Error("回调检查已过期。");
			delete data.check;
			write(data);
			return { authorize: await auth.begin({ redirectUri: CALLBACK, accountId: check.accountId }) };
		}
		const result = await auth.complete(url);
		return { enabled: result.accounts.some(a => a.id === result.activeId && a.enabled) };
	}

	async function action({ kind, accountId }) {
		try {
			if (kind === "login") return { ok: true, url: preflight({ accountId }) };
			if (typeof accountId === "string" && (kind === "select" || kind === "logout")) {
				const status = kind === "select" ? auth.select(accountId) : await auth.logout(accountId);
				if (kind === "logout") status.historyCleared = forgetSubscriptionHistory(accountId);
				return { ok: true, status };
			}
		} catch (error) {
			return { ok: false, error: error.code === "AUTH_BUSY" ? "订阅正在续期，请稍后重试。" : "操作失败。请确认在新版 Surge 中运行并检查本机存储。" };
		}
		return { ok: false, error: "登录操作无效。" };
	}

	function status() {
		try {
			return auth.status();
		} catch {
			return { accounts: [], activeId: null, unavailable: true };
		}
	}
	// 只记录账号接口生成过哪一版名称，不存千问 ID、请求头或名称明文。
	// 这不是 iOS 已更新界面的证明，诊断存储失败也不能阻断账号响应。
	const tag = (id, name) => sha256(JSON.stringify([id, name]));
	function recordName(id, name, identified) {
		try {
			storage.write(id ? (identified ? "sent:" : "unknown:") + tag(id, name) : "", RECEIPT);
		} catch {}
	}
	function nameStatus(id, name) {
		try {
			const receipt = storage.read(RECEIPT);
			const current = tag(id, name);
			if (receipt === "sent:" + current) return "sent";
			if (receipt === "unknown:" + current) return "unknown";
			return "pending";
		} catch {
			return "unavailable";
		}
	}
	return { ...inference, status, callback, action, pageTicket, recordName, nameStatus };
}
