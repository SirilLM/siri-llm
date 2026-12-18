import { randomHex } from "./bytes.mjs";
import { composeSystem } from "./compose.mjs";
import { PROMPT_SEARCH, defaultSystemPrompt } from "./config.mjs";
import { STREAM_PROTOCOL_VERSION } from "./constants.mjs";
import { $app, Storage } from "./deps.mjs";
import { describeNow } from "./now.mjs";
import { deriveSummary, stripImages } from "./siri.mjs";

/** 本地随机生成的会话加密密钥（64 位十六进制 = 256 bit AES-GCM），只存手机本地，不写进云端配置 */
const SESSION_KEY = "SiriLLMStreamKey";

/** 转发到 Worker 时需要清掉的旧请求头：由代理内核重新计算连接、长度与伪头，不把千问的认证头带给 Worker */
const DROP_HEADERS = /^(?::.*|host|content-length|content-type|authorization|accept|accept-encoding|transfer-encoding|connection|keep-alive|proxy-connection)$/i;

/**
 * 当前运行环境与配置是否可以走流式转发。
 * Quantumult X 使用 script-analyze-echo-response（只能吐整包，不能改写转发），自动保持本地非流式。
 * @param {object} cfg resolveConfig 的成功结果（或仅含 stream 的对象）
 * @returns {boolean} 是否走流式转发
 */
export const canStream = cfg => Boolean($app !== "Quantumult X" && cfg?.stream?.enabled && cfg?.stream?.url);

/**
 * 取出主机名（含端口），作为转发请求的新 Host 头。
 * @param {string} url 目标网址
 * @returns {string} host（如 xxx.workers.dev 或 127.0.0.1:8787）
 */
export function hostOf(url) {
	const match = /^https?:\/\/([^/?#]+)/i.exec(url);
	return match ? match[1] : "";
}

/**
 * 读取或生成本机 256-bit 会话加密密钥（十六进制 64 字符）。
 * Worker 用这把临时随请求送达的密钥加密/解密短效会话记录，云端不保存明文也不保存密钥。
 * @returns {string} 64 位十六进制密钥
 */
export function streamSessionKey() {
	const existing = Storage.getItem(SESSION_KEY, "");
	if (typeof existing === "string" && /^[0-9a-f]{64}$/.test(existing)) return existing;
	const created = randomHex(64);
	Storage.setItem(SESSION_KEY, created);
	return created;
}

/**
 * 清理原请求头，构造发往流式 Worker 的请求头（同步更新 Host / HTTP/2 :authority 与认证令牌）。
 * @param {{url:string,token?:string,headers?:Record<string,string>,accept:string,contentType?:string}} options 参数
 * @returns {Record<string,string>} 新的请求头
 */
function forwardHeaders({ url, token, headers, accept, contentType }) {
	const host = hostOf(url);
	const clean = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (!DROP_HEADERS.test(name)) clean[name] = value;
	}
	clean.Host = host;
	clean.Accept = accept;
	clean["Accept-Encoding"] = "identity";
	if (contentType) clean["Content-Type"] = contentType;
	if (token) clean.Authorization = `Bearer ${token}`;
	clean["X-Siri-Stream-Version"] = String(STREAM_PROTOCOL_VERSION);
	return clean;
}

/**
 * 构造发给流式 Worker 的请求信封（只包含本次调用模型 / 画图 / 会话合并必需的信息）。
 * @param {{cfg:object,feature:"chat"|"compose"|"vision",mode:"chat"|"compose",contentKey:string,messages:object[],session:{id:string,resumed:boolean},hasHistory:boolean,continueUrl:string,now?:Date}} options 参数
 * @returns {object} 可序列化为 JSON 的信封对象
 */
export function buildStreamEnvelope({ cfg, feature, mode, contentKey, messages, session, hasHistory, continueUrl, now = new Date() }) {
	const canDraw = feature === "chat" && cfg.image?.ok === true;
	const split = Boolean(canDraw && cfg.toolsExclusive && cfg.serverTools);
	const isDefaultDrawPrompt = split && cfg.system === defaultSystemPrompt(true);
	const nowLine = describeNow(now);
	const systemBase = mode === "compose" ? composeSystem(cfg.composePrompt) : feature === "vision" ? cfg.visionPrompt : isDefaultDrawPrompt ? `${cfg.system}\n${PROMPT_SEARCH}` : cfg.system;
	const input = cfg.vision ? messages : stripImages(messages);
	const llm = {
		provider: cfg.provider,
		label: cfg.label,
		format: cfg.format,
		baseURL: cfg.baseURL,
		key: cfg.key,
		model: cfg.model,
		vision: cfg.vision,
		thirdParty: cfg.thirdParty === true,
		system: `${systemBase}\n\n${nowLine}`,
		...(cfg.maxTokens && { maxTokens: cfg.maxTokens }),
		...(cfg.maxTokensField && { maxTokensField: cfg.maxTokensField }),
		...(cfg.apiVersion && { apiVersion: cfg.apiVersion }),
		...(cfg.userAgent && { userAgent: cfg.userAgent }),
		...(cfg.headers && { headers: cfg.headers }),
		...(cfg.body && { body: cfg.body }),
		...((feature === "chat" || feature === "vision") && cfg.serverTools && { serverTools: cfg.serverTools }),
		...(split && { toolsExclusive: true, ...(isDefaultDrawPrompt && { searchSystem: `${defaultSystemPrompt(false)}\n\n${nowLine}` }) }),
	};
	return {
		v: STREAM_PROTOCOL_VERSION,
		feature,
		mode,
		contentKey,
		session,
		sessionKey: streamSessionKey(),
		hasHistory,
		continueUrl,
		summary: deriveSummary(messages),
		timeout: cfg.timeout,
		messages: input,
		llm,
		image: canDraw ? cfg.image : null,
	};
}

/**
 * 构造交给代理工具 `$done` 的流式对话转发载荷（改写 url / headers / body，不拦截响应，让代理内核原生透传 SSE）。
 * @param {{stream:{url:string,token?:string},requestHeaders?:Record<string,string>,envelope:object}} options 参数
 * @returns {{url:string,headers:Record<string,string>,body:string}} 交给 `$done` 的对象
 */
export function buildStreamForward({ stream, requestHeaders, envelope }) {
	const url = `${stream.url}/v1/stream`;
	return {
		url,
		headers: forwardHeaders({ url, token: stream.token, headers: requestHeaders, accept: "text/event-stream", contentType: "application/json" }),
		body: JSON.stringify(envelope),
	};
}

/**
 * 构造交给代理工具 `$done` 的流式图片转发载荷（本地找不到图时，把 Siri 的取图请求透明转发到 Worker 缓存）。
 * @param {{stream:{url:string,token?:string},requestHeaders?:Record<string,string>,file:string}} options 参数；file 如 `<32位hex>.jpg`
 * @returns {{url:string,headers:Record<string,string>}} 交给 `$done` 的对象
 */
export function buildStreamImageForward({ stream, requestHeaders, file }) {
	const url = `${stream.url}/v1/images/${file}`;
	return {
		url,
		headers: forwardHeaders({ url, token: stream.token, headers: requestHeaders, accept: "image/*" }),
	};
}
