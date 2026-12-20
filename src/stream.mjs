import { composeSystem } from "./compose.mjs";
import { chatPrompts } from "./config.mjs";
import { STREAM_PROTOCOL_VERSION } from "./constants.mjs";
import { $app, Storage } from "./deps.mjs";
import { imageTasks, isImageQuery } from "./image-tasks.mjs";
import { describeNow } from "./now.mjs";
import { deriveSummary, stripImages, userText } from "./siri.mjs";
import { randomToken } from "./web-auth.mjs";

/** 手机生成并随流式请求发给 Worker 的会话密钥，不写入 Worker 存储。 */
const SESSION_KEY = "SiriLLMStreamKey";

/**
 * 当前运行环境与配置是否可以走流式转发。
 * Quantumult X 使用 script-analyze-echo-response（只能吐整包，不能改写转发），自动保持本地非流式。
 * @param {object} cfg resolveConfig 的成功结果（或仅含 stream 的对象）
 * @returns {boolean} 是否走流式转发
 */
export const canStream = cfg => Boolean($app !== "Quantumult X" && cfg.stream?.enabled && cfg.stream.token);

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
	const created = randomToken(32);
	Storage.setItem(SESSION_KEY, created);
	return created;
}

// 只发送 Worker 所需的头，不能把千问的 Cookie、认证或设备标识转给第三方。
function forwardHeaders({ url, token }, accept) {
	return {
		Host: hostOf(url),
		Authorization: "Bearer " + token,
		Accept: accept,
		"Accept-Encoding": "identity",
		"X-Siri-Stream-Version": String(STREAM_PROTOCOL_VERSION),
	};
}

/**
 * 构造发给流式 Worker 的请求信封（只包含本次调用模型 / 画图 / 会话合并必需的信息）。
 * @param {{cfg:object,feature:"chat"|"compose"|"vision",mode:"chat"|"compose",contentKey:string,messages:object[],session:{id:string,resumed:boolean},hasHistory:boolean,continueUrl:string,now?:Date}} options 参数
 * @returns {object} 可序列化为 JSON 的信封对象
 */
export function buildStreamEnvelope({ cfg, feature, mode, contentKey, messages, session, hasHistory, continueUrl, now = new Date() }) {
	const canDraw = feature === "chat" && cfg.image?.ok === true;
	const prompts = mode === "compose" ? { system: composeSystem(cfg.composePrompt) } : feature === "vision" ? { system: cfg.visionPrompt } : chatPrompts(cfg);
	const llm = {
		provider: cfg.provider,
		label: cfg.label,
		format: cfg.format,
		baseURL: cfg.baseURL,
		key: cfg.key,
		model: cfg.model,
		vision: cfg.vision,
		thirdParty: cfg.thirdParty === true,
		...prompts,
		...(cfg.maxTokens && { maxTokens: cfg.maxTokens }),
		...(cfg.maxTokensField && { maxTokensField: cfg.maxTokensField }),
		...(cfg.apiVersion && { apiVersion: cfg.apiVersion }),
		...(cfg.userAgent && { userAgent: cfg.userAgent }),
		...(cfg.headers && { headers: cfg.headers }),
		...(cfg.body && { body: cfg.body }),
		...((feature === "chat" || feature === "vision") && cfg.serverTools && { serverTools: cfg.serverTools }),
		...(canDraw && cfg.toolsExclusive && { toolsExclusive: true }),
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
		nowLine: describeNow(now),
		messages: cfg.vision || canDraw ? messages : stripImages(messages),
		llm,
		image: canDraw ? cfg.image : null,
		...(canDraw && cfg.image.protocol && isImageQuery(userText(messages)) && { localTask: imageTasks(cfg.image)[0] }),
	};
}

/**
 * 构造交给代理工具 `$done` 的流式对话转发载荷（改写 url / headers / body，不拦截响应，让代理内核原生透传 SSE）。
 * @param {{stream:{url:string,token:string},envelope:object}} options 参数
 * @returns {{url:string,headers:Record<string,string>,body:string}} 交给 `$done` 的对象
 */
export function buildStreamForward({ stream, envelope }) {
	const url = `${stream.url}/v1/stream`;
	return {
		url,
		headers: { ...forwardHeaders(stream, "text/event-stream"), "Content-Type": "application/json" },
		body: JSON.stringify(envelope),
	};
}

/**
 * 构造交给代理工具 `$done` 的流式图片转发载荷（本地找不到图时，把 Siri 的取图请求透明转发到 Worker 缓存）。
 * @param {{stream:{url:string,token:string},file:string}} options 参数；file 如 `<32位hex>.jpg`
 * @returns {{url:string,headers:Record<string,string>}} 交给 `$done` 的对象
 */
export function buildStreamImageForward({ stream, file }) {
	const url = `${stream.url}/v1/images/${file}`;
	return {
		url,
		headers: forwardHeaders(stream, "image/*"),
	};
}
