import { secondsLeft } from "./budget.mjs";
import { randomHex } from "./bytes.mjs";
import { USER_AGENT } from "./constants.mjs";
import { Storage, fetch } from "./deps.mjs";
import { failureText } from "./llm.mjs";

const CF_API = "https://api.cloudflare.com/client/v4";
const CF_TOKEN_KEY = "SiriLLMCfToken";
const DEFAULT_SCRIPT_NAME = "siri-llm-stream";
const DEFAULT_COMPAT_DATE = "2025-10-01";
const MIN_WORKER_BYTES = 1024;
const MAX_WORKER_BYTES = 512 * 1024;
const MIN_STEP_SECONDS = 3;
const TEMPLATE_HINT = "Edit Cloudflare Workers";
const RECREATE_HINT = `，请重建（选 ${TEMPLATE_HINT}）。`;

/** 读取手机本地保存的 Cloudflare 部署令牌（仅面板部署使用，不进入对话脚本与日志） */
export const readCfToken = () =>
	String(Storage.getItem(CF_TOKEN_KEY, "") ?? "")
		.trim()
		.replace(/^Bearer\s+/i, "");

/** 保存或清除本地 Cloudflare 部署令牌 */
export const saveCfToken = token => {
	const clean = String(token ?? "")
		.trim()
		.replace(/^Bearer\s+/i, "");
	if (clean) Storage.setItem(CF_TOKEN_KEY, clean);
	else Storage.removeItem(CF_TOKEN_KEY);
};

/** 默认的 Cloudflare Worker 单文件下载地址（构建时可随 SCRIPT_BASE 自动指向自己的 fork） */
const DEFAULT_WORKER_URL =
	typeof __SIRI_LLM_WORKER_URL__ === "string" && __SIRI_LLM_WORKER_URL__
		? __SIRI_LLM_WORKER_URL__
		: "https://raw.githubusercontent.com/SirilLM/siri-llm/main/worker/dist/cloudflare-worker.js";

const isOk = r => r.status >= 200 && r.status < 300;
const isAuthErr = r => r.status === 401 || r.status === 403;

/** 从 Cloudflare API 响应体里取出人能看懂的错误信息 */
function cfErrorMessage(status, body) {
	try {
		const first = JSON.parse(body)?.errors?.[0];
		if (first?.message) return `${first.message}${first.code ? ` (${first.code})` : ""}`;
	} catch {}
	return `HTTP ${status}`;
}

/** 识别 Cloudflare 401/403 原因：IP 过滤拦截、令牌过期/未生效、或未选 Edit Cloudflare Workers 模板导致权限不足 */
function cfAuthError(res) {
	const errs = Array.isArray(res.json?.errors) ? res.json.errors : [];
	const raw = errs.map(e => `${e?.message ?? ""} ${e?.code ?? ""}`).join(" ") || res.text;
	const detail = cfErrorMessage(res.status, res.text);
	if (/from location|client ip|ip\s*(?:address|filter|restrict|not allowed|blocked)/i.test(raw)) {
		const ip = /location:\s*([0-9a-f.:]+)/i.exec(raw)?.[1] ?? "";
		return { specific: true, error: `CF 令牌被 IP 过滤拦截${ip ? `（出口 ${ip}）` : ""}，请关 IP 过滤或放行当前 IP。` };
	}
	if (/not[_ ]?before|not yet valid/i.test(raw)) return { specific: true, error: `CF 令牌未到生效时间（${detail}），请改 TTL。` };
	if (/expir|revoked|disabled|inactive/i.test(raw)) return { specific: true, error: `CF 令牌已过期或停用（${detail}）${RECREATE_HINT}` };
	if (res.status === 403) return { specific: false, error: `CF 令牌权限不足或被 IP 过滤（${detail}），请选 ${TEMPLATE_HINT}（All accounts）并查 IP 过滤。` };
	return { specific: false, error: `CF 令牌无效或已过期（${detail}），请查 TTL/IP 过滤并选 ${TEMPLATE_HINT}。` };
}

/** 检查 /user/tokens/verify 返回的令牌状态与生效/过期时间 */
function verifyTokenProblem(result) {
	if (!result || typeof result !== "object") return "";
	if (result.status === "expired") return `CF 令牌已过期${RECREATE_HINT}`;
	if (result.status === "disabled") return `CF 令牌已停用${RECREATE_HINT}`;
	const now = Date.now();
	const expires = result.expires_on ? Date.parse(result.expires_on) : Number.NaN;
	if (Number.isFinite(expires) && expires <= now) return `CF 令牌已过期（${result.expires_on}）${RECREATE_HINT}`;
	const notBefore = result.not_before ? Date.parse(result.not_before) : Number.NaN;
	if (Number.isFinite(notBefore) && notBefore > now) return `CF 令牌未到生效时间（${result.not_before}），请改 TTL。`;
	return "";
}

/** 构造 Cloudflare Workers REST API 所需的纯文本 multipart/form-data 请求体 */
function buildWorkerMultipart({ metadata, script }) {
	const b = `----SiriLLMWorker${randomHex(16)}`;
	const body = [
		`--${b}`,
		'Content-Disposition: form-data; name="metadata"',
		"Content-Type: application/json",
		"",
		JSON.stringify(metadata),
		`--${b}`,
		'Content-Disposition: form-data; name="worker.js"; filename="worker.js"',
		"Content-Type: application/javascript+module",
		"",
		script,
		`--${b}--`,
		"",
	].join("\r\n");
	return { contentType: `multipart/form-data; boundary=${b}`, body };
}

/**
 * 通过 Cloudflare REST API 在用户自己的账号下一键部署流式 Worker（含随机 STREAM_TOKEN 与免费 SQLite Durable Object）。
 * Cloudflare API 令牌只在本次调用期间用于请求 api.cloudflare.com，不落盘、不打日志、不返回给前端。
 * @param {{cfToken:string,accountId?:string,scriptName?:string,streamToken?:string,workerUrl?:string,policy?:string,timeout?:number,cfApi?:string}} options
 * @returns {Promise<{ok:true,url:string,streamToken:string,accountId:string,subdomain:string,scriptName:string,storage:string}|{ok:false,error:string}>}
 */
export async function deployCloudflareWorker({ cfToken, accountId = "", scriptName = DEFAULT_SCRIPT_NAME, streamToken = "", workerUrl = DEFAULT_WORKER_URL, policy = "", timeout = 50, cfApi = CF_API }) {
	const fail = error => ({ ok: false, error });
	const token = String(cfToken ?? "")
		.trim()
		.replace(/^Bearer\s+/i, "");
	if (!/^[\x21-\x7e]{16,400}$/.test(token)) return fail("CF 令牌格式不对。");
	const name = String(scriptName || DEFAULT_SCRIPT_NAME).trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return fail("Worker 名称格式不对。");
	const manualAccount = String(accountId ?? "").trim();
	if (manualAccount && !/^[0-9a-f]{32}$/i.test(manualAccount)) return fail("Account ID 须为 32 位十六进制。");

	const started = Date.now();
	const left = () => secondsLeft(started, timeout);
	const apiRoot = cfApi.replace(/\/+$/, "");
	const auth = { Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT };
	const optPolicy = policy ? { policy } : {};

	const requestCF = async (path, { method = "GET", headers = {}, body } = {}) => {
		const remain = left();
		if (remain < MIN_STEP_SECONDS) throw new Error("部署超时，请重试。");
		let res;
		try {
			res = await fetch({ url: `${apiRoot}${path}`, method, headers: { Accept: "application/json", ...auth, ...headers }, ...(body !== undefined && { body }), timeout: remain, ...optPolicy });
		} catch (error) {
			throw new Error(`连不上 Cloudflare：${failureText(error)}`);
		}
		const text = typeof res.body === "string" ? res.body : "";
		let json = null;
		try {
			json = JSON.parse(text);
		} catch {}
		return { status: res.status, text, json };
	};

	try {
		// 0. 预检令牌状态（识别已过期、未到生效时间、IP 过滤拦截；404 或手动填 Account ID 的账号令牌则继续走账号接口）
		const verify = await requestCF("/user/tokens/verify");
		if (isOk(verify) && verify.json?.result) {
			const problem = verifyTokenProblem(verify.json.result);
			if (problem) return fail(problem);
		} else if (isAuthErr(verify)) {
			const authErr = cfAuthError(verify);
			if (!manualAccount || authErr.specific) return fail(authErr.error);
		}

		// 1. 解析 Account ID
		let resolvedAccount = manualAccount;
		if (!resolvedAccount) {
			const acc = await requestCF("/accounts?per_page=10");
			if (isAuthErr(acc)) return fail(cfAuthError(acc).error);
			if (!isOk(acc) || !acc.json?.success) return fail(`查账号失败：${cfErrorMessage(acc.status, acc.text)}`);
			resolvedAccount = acc.json.result?.[0]?.id ?? "";
			if (!resolvedAccount) return fail("未查到账号，请手动填 Account ID。");
		}

		// 2. 获取或自动开通 workers.dev 子域
		const subPath = `/accounts/${resolvedAccount}/workers/subdomain`;
		let subdomain = "";
		const sub = await requestCF(subPath);
		if (isOk(sub) && sub.json?.result?.subdomain) {
			subdomain = sub.json.result.subdomain;
		} else if (sub.status === 404 || (isOk(sub) && !sub.json?.result?.subdomain)) {
			const created = await requestCF(subPath, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subdomain: `siri-llm-${randomHex(8)}` }) });
			if (isAuthErr(created)) return fail(cfAuthError(created).error);
			if (!isOk(created) || !created.json?.result?.subdomain) return fail(`开通子域失败（${cfErrorMessage(created.status, created.text)}），请先在 CF 控制台开通 workers.dev。`);
			subdomain = created.json.result.subdomain;
		} else {
			return fail(isAuthErr(sub) ? cfAuthError(sub).error : `查子域失败：${cfErrorMessage(sub.status, sub.text)}`);
		}

		// 3. 下载最新构建好的单文件 Cloudflare Worker
		const remainDownload = left();
		if (remainDownload < MIN_STEP_SECONDS) return fail("部署超时，请重试。");
		let scriptRes;
		try {
			scriptRes = await fetch({ url: workerUrl, method: "GET", headers: { Accept: "text/javascript, */*", "User-Agent": USER_AGENT }, timeout: remainDownload, ...optPolicy });
		} catch (error) {
			return fail(`下载 Worker 失败：${failureText(error)}`);
		}
		const script = typeof scriptRes.body === "string" ? scriptRes.body : "";
		if (!isOk(scriptRes) || script.length < MIN_WORKER_BYTES || script.length > MAX_WORKER_BYTES || !script.includes("SiriStreamStore")) {
			return fail(`下载 Worker 异常（HTTP ${scriptRes.status}）。`);
		}

		// 4. 上传 Worker + 绑定随机访问令牌与免费 SQLite Durable Object
		const finalStreamToken = String(streamToken ?? "").trim() || randomHex(32);
		const secretBinding = { type: "secret_text", name: "STREAM_TOKEN", text: finalStreamToken };
		const doBinding = { type: "durable_object_namespace", name: "STORE", class_name: "SiriStreamStore" };
		const scriptPath = `/accounts/${resolvedAccount}/workers/scripts/${encodeURIComponent(name)}`;
		const upload = (withDO, withMigration) => {
			const metadata = {
				main_module: "worker.js",
				compatibility_date: DEFAULT_COMPAT_DATE,
				bindings: withDO ? [secretBinding, doBinding] : [secretBinding],
				...(withDO && withMigration && { migrations: { tag: "v1", new_sqlite_classes: ["SiriStreamStore"] } }),
			};
			const form = buildWorkerMultipart({ metadata, script });
			return requestCF(scriptPath, { method: "PUT", headers: { "Content-Type": form.contentType }, body: form.body });
		};

		let storage = "durable-object";
		let up = await upload(true, true);
		if (up.status >= 400 && up.status < 500 && /migration|already|tag|exist/i.test(up.text)) up = await upload(true, false);
		if (up.status >= 400 && up.status < 500 && /durable|sqlite|storage|class/i.test(up.text)) {
			storage = "memory";
			up = await upload(false, false);
		}
		if (isAuthErr(up)) return fail(cfAuthError(up).error);
		if (!isOk(up) || !up.json?.success) return fail(`上传失败：${cfErrorMessage(up.status, up.text)}`);

		// 5. 启用 workers.dev 公网路由
		const enabled = await requestCF(`${scriptPath}/subdomain`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true, previews_enabled: false }) });
		if (isAuthErr(enabled)) return fail(cfAuthError(enabled).error);
		if (!isOk(enabled) || !enabled.json?.success) return fail(`启用域名失败：${cfErrorMessage(enabled.status, enabled.text)}`);

		return { ok: true, url: `https://${name}.${subdomain}.workers.dev`, streamToken: finalStreamToken, accountId: resolvedAccount, subdomain, scriptName: name, storage };
	} catch (error) {
		return fail(error?.message ?? String(error));
	}
}
