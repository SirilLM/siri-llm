import { extractAnnotations } from "../llm.mjs";
import { EFFORTS, commonEfforts, effortLevels } from "./effort.mjs";
import { validPhoto } from "./photo.mjs";

// https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
// 只向官方端点发送此授权的令牌。既不接受自定义地址，也不继承 API 服务商的额外参数。
const ROOT = "https://api.openai.com/v1";
const EXPIRED = Symbol("unauthorized");
const LOGIN = "请检查当前 ChatGPT 账号的登录和订阅授权。";
const INVALID = "ChatGPT 的流式响应格式异常，请重试。";

function fail(message) {
	throw new Error(message);
}

function json(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function unsupported({ images, webSearch } = {}) {
	if (webSearch) fail(images ? "当前账号或模型不支持识图与联网搜索的组合，请关闭联网搜索后重试。" : "当前账号或模型不支持联网搜索，请关闭联网搜索后重试。");
	if (images) fail("当前 ChatGPT 账号或模型不支持图片输入。");
	fail("当前 ChatGPT 订阅不支持这项请求，请检查所选模型。");
}

// 只解释已知错误码，不将回显的请求体、凭据或服务端诊断交给面板。
function upstreamError(error, status, question) {
	const code = error?.code;
	if (code === "subscription_sharing_usage_limit_exceeded") fail("已达到当前应用或账号的使用限制，请查看 ChatGPT 设置中的用量。");
	if (code === "subscription_sharing_usage_unavailable") fail("暂时无法核对 ChatGPT 用量，请稍后重试。");
	if (code === "subscription_sharing_user_not_eligible") fail("当前账号、工作区或区域不允许使用该 ChatGPT 订阅功能。");
	if (code === "subscription_sharing_invalid_user" || status === 401) fail(LOGIN);
	if (["reasoning.effort", "reasoning_effort", "reasoning[effort]"].includes(error?.param) || code === "unsupported_reasoning_effort") {
		fail("当前账号或模型不支持所选思考强度，请切换为「自动」后重试。");
	}
	if (code === "subscription_sharing_unsupported_capability" || code === "unsupported_tool" || code === "unsupported_value") unsupported(question);
	if ([400, 403, 422].includes(status)) {
		if (question?.webSearch) fail("ChatGPT 拒绝了此次请求，请检查模型权限或关闭联网搜索后重试。");
		if (question?.images) fail("ChatGPT 拒绝了带图请求，请检查图片和模型的识图权限。");
	}
	if (status === 403) fail("当前账号、工作区或区域不允许使用该 ChatGPT 订阅功能。");
	if (status === 429) fail("请求过于频繁或用量受限，请稍后查看 ChatGPT 用量。");
	fail("ChatGPT 请求失败，请稍后重试。");
}

function catalog(body) {
	const rows = json(body)?.models;
	if (!Array.isArray(rows)) fail("ChatGPT 模型列表格式异常。");
	const models = [];
	const seen = new Set();
	for (const row of rows) {
		const { slug, display_name } = row ?? {};
		if (row?.visibility !== "list" || typeof slug !== "string" || !/^[\w.-][\w.:-]{0,127}$/.test(slug) || seen.has(slug)) continue;
		seen.add(slug);
		// supports_search_tool 指工具检索，不等于联网搜索。缺少能力说明时交给官方接口判断。
		const images = Array.isArray(row.input_modalities) ? row.input_modalities.includes("image") : undefined;
		const webSearch = typeof row.supports_web_search === "boolean" ? row.supports_web_search
			: ["text", "text_and_image"].includes(row.web_search_tool_type) ? true
			: ["none", "disabled"].includes(row.web_search_tool_type) ? false : undefined;
		models.push({ slug, display_name: typeof display_name === "string" && display_name.trim() ? display_name.trim() : slug, images, webSearch, levels: effortLevels(row) });
	}
	if (!models.length) fail("当前 ChatGPT 账号没有可用的订阅模型。");
	return models;
}

function selectModel(models, question) {
	const candidates = question.model === "auto" ? models : models.filter(row => row.slug === question.model);
	if (!candidates.length) fail("当前 ChatGPT 账号无法使用所选模型，请重新选择。");
	const needs = ["images", "webSearch"].filter(key => question[key]);
	let best, score = -1;
	for (const row of candidates) {
		if (needs.some(key => row[key] === false)) continue;
		const known = needs.filter(key => row[key] === true).length;
		// 同分时保留账号目录顺序，明确不支持的模型永不尝试。
		if (known > score) {
			best = row;
			score = known;
		}
	}
	if (!best) unsupported(question);
	return best;
}

// Surge 在请求结束后一次交付 SSE。只接受完成回合，不能把失败或断流前的分片当成答案。
function streamText(body, question) {
	let completed = false, finalText = "", reasoning = false;
	const annotations = [], seen = new Set(), pending = new Set(), searches = new Set();
	// 终态不一定重发正文。按输出项和内容序号暂存分片，完整快照覆盖同一段，不能重复拼接。
	const messages = new Set(), keys = new Map();
	const message = (index, id) => {
		if (id !== undefined && (typeof id !== "string" || !id)) fail(INVALID);
		if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) fail(INVALID);
		const key = index ?? id ?? 0;
		// 精简后的终态列表可能省略前面的项，此时不能仅按位置把新消息归到先前的进度说明。
		const prior = keys.get(key);
		const match = keys.get(id) ?? (id && prior?.id && prior.id !== id ? undefined : prior);
		const row = match ?? { index: index ?? messages.size, parts: new Map() };
		messages.add(row);
		keys.set(key, row);
		if (id) {
			row.id = id;
			keys.set(id, row);
		}
		return row;
	};
	const remember = (event, text, delta = false) => {
		if (typeof text !== "string") fail(INVALID);
		const row = message(event.output_index, event.item_id);
		const key = event.content_index ?? 0;
		if (!Number.isSafeInteger(key) || key < 0) fail(INVALID);
		const part = row.parts.get(key) ?? { delta: "", full: "" };
		if (delta) part.delta += text;
		else if (text.trim()) part.full = text;
		row.parts.set(key, part);
	};
	const cite = annotation => {
		if (!question.webSearch || annotation?.type !== "url_citation") return;
		extractAnnotations({ type: "response.output_text.annotation.added", annotation }, annotations, seen);
	};
	const citePart = part => {
		if (part?.type === "output_text" && Array.isArray(part.annotations)) part.annotations.forEach(cite);
	};
	const readItem = (item, index, done) => {
		if (item.type === "reasoning") {
			reasoning = true;
			if ((!completed && (index !== undefined || item.id)) || keys.has(item.id)) message(index, item.id).hidden = true;
			return "";
		}
		if (item.role !== undefined && item.role !== "assistant") fail(INVALID);
		if (item.phase === "commentary") {
			message(index, item.id).hidden = true;
			return "";
		}
		// 完整终态只用明确的 ID 关联旧消息，精简列表中的位置可能已变。
		const row = completed ? keys.get(item.id) : message(index, item.id);
		if (row?.hidden || !done) return "";
		if (!Array.isArray(item.content)) fail(INVALID);
		let text = "";
		for (const part of item.content) {
			if (part?.type !== "output_text" || typeof part.text !== "string") fail(INVALID);
			citePart(part);
			text += part.text;
		}
		if (!completed && text.trim()) row.full = text;
		return text;
	};
	const search = (id, status) => {
		if (!question.webSearch) fail(INVALID);
		// 搜索前的说明不是搜索结果。终态重列工具时保留已经收到的搜索后正文。
		if (!completed && !searches.has(id)) {
			keys.clear();
			messages.clear();
			annotations.length = 0;
			seen.clear();
		}
		searches.add(id);
		if (status === "completed") pending.delete(id);
		else if (status === "in_progress" || status === "searching") pending.add(id);
		else fail("ChatGPT 联网搜索未完成，请重试或关闭联网搜索。");
	};
	for (const frame of body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n\n")) {
		let name = "";
		const parts = [];
		for (const line of frame.split("\n")) {
			if (line.startsWith("event:")) name = line.slice(6).trim();
			if (line.startsWith("data:")) parts.push(line.slice(5).replace(/^ /, ""));
		}
		if (!parts.length) {
			if (name) fail(INVALID);
			continue;
		}
		const data = parts.join("\n");
		if (data === "[DONE]" && completed) continue;
		const event = json(data);
		const type = event?.type;
		if (completed || typeof type !== "string" || (!type.startsWith("response.") && type !== "error") || (name && name !== "message" && name !== type)) fail(INVALID);
		if (type === "error" || type === "response.failed" || event.error || event.response?.error) {
			upstreamError(event.response?.error ?? event.error ?? event, undefined, question);
		}
		if (type === "response.cancelled" || type === "response.incomplete") fail("ChatGPT 未完成回答，请缩短问题后重试。");
		if (type.startsWith("response.refusal.") || event.part?.type === "refusal") fail("ChatGPT 拒绝了此次请求。");
		if (type.startsWith("response.web_search_call.")) search(event.item_id, type.split(".").pop());
		if (type === "response.output_item.added" || type === "response.output_item.done") {
			const item = event.item;
			const done = type === "response.output_item.done";
			if (item?.type === "web_search_call") search(item.id, item.status ?? (done ? "completed" : "in_progress"));
			else if (!["reasoning", "message"].includes(item?.type)) fail(INVALID);
			if (done && item.status !== undefined && item.status !== "completed") fail(INVALID);
			if (item.type !== "web_search_call") readItem(item, event.output_index, done);
		}
		if (type === "response.output_text.annotation.added") cite(event.annotation);
		if (type === "response.content_part.done" && event.part?.type === "output_text") {
			remember(event, event.part.text);
			citePart(event.part);
		}
		if (type === "response.output_text.delta") remember(event, event.delta, true);
		if (type === "response.output_text.done") remember(event, event.text);
		if (type === "response.completed") {
			const response = event.response;
			if (!response || typeof response !== "object" || Array.isArray(response) || (response.status !== undefined && response.status !== "completed")) fail(INVALID);
			completed = true;
			if (response.output === undefined) continue;
			if (!Array.isArray(response.output)) fail(INVALID);
			for (const [index, item] of response.output.entries()) {
				if (item?.type === "web_search_call") {
					search(item.id, item.status ?? "completed");
					continue;
				}
				if (!["message", "reasoning"].includes(item?.type) || (item.status !== undefined && item.status !== "completed")) fail(INVALID);
				finalText += readItem(item, index, true);
			}
		}
	}
	if (!completed) fail("ChatGPT 连接中断，未收到完成事件。");
	if (pending.size) fail("ChatGPT 联网搜索未完成，请重试或关闭联网搜索。");
	const text = finalText.trim() ? finalText : [...messages].filter(row => !row.hidden)
		.sort((a, b) => a.index - b.index)
		.map(row => row.full || [...row.parts].sort(([a], [b]) => a - b).map(([, part]) => part.full || part.delta).join("")).join("");
	if (!text.trim()) {
		const photos = question.input.reduce((n, { content }) => n + (Array.isArray(content) ? content.filter(p => p.type === "input_image").length : 0), 0);
		const detail = [photos && "图片 " + photos, reasoning && "有推理", searches.size && "搜索 " + searches.size, "正文 0"].filter(Boolean).join("，");
		fail("ChatGPT 没有返回文字。已完成（" + detail + "）。" + (searches.size ? "请关闭联网搜索后再试。" : "请换个问法重试。"));
	}
	return { text, ...(annotations.length && { annotations }) };
}

function messageInput(messages) {
	if (!Array.isArray(messages) || messages.at(-1)?.role !== "user") fail("缺少要提交的问题。");
	return messages.map(message => {
		const { role, parts } = message ?? {};
		if (!["user", "assistant"].includes(role) || !Array.isArray(parts)) fail("对话消息格式有误。");
		const mixed = parts.some(part => part?.type === "image");
		const content = parts.map(part => {
			if (part?.type === "text" && typeof part.text === "string") return mixed ? { type: "input_text", text: part.text } : part.text;
			if (role !== "user" || part?.type !== "image" || !validPhoto(part)) fail("附件无效，仅支持用户提供的 JPEG、PNG 或 WebP 图片。");
			return { type: "input_image", image_url: `data:${part.mime};base64,${part.data}`, detail: "auto" };
		});
		if (!mixed) {
			const text = content.join("\n");
			if (!text.trim()) fail("对话中存在空消息。");
			return { role, content: text };
		}
		// 视觉智能常常只传照片。已有提问和专用视觉提示词均保持原样。
		if (!content.some(part => part.type === "input_text" && part.text.trim())) {
			content.push({ type: "input_text", text: "请识别图片，按要求用文字回答。" });
		}
		return { role, content };
	});
}

// 错误代理可能回显旧令牌或新令牌，引用网址还可能经过百分号编码。
function checkAnswer(reply, tokens) {
	const containsToken = value => tokens.some(token => value.includes(token));
	if (containsToken(reply.text)) fail("ChatGPT 返回内容异常。");
	for (const { url_citation: { title, url } } of reply.annotations ?? []) {
		for (const value of [title, url]) {
			// OAuth 令牌为 ASCII。标题包含普通百分号时也能检查其余编码片段。
			const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
			if (containsToken(value) || containsToken(decoded) || /[?&#]access_token=/i.test(decoded)) fail("ChatGPT 返回内容异常。");
		}
	}
}

/** 每次操作绑定同一账号和令牌。401 只重授权一次，再用新令牌重新获取目录。 */
export function createInference({ auth, request }) {
	async function execute(timeout, question) {
		const deadline = Date.now() + timeout * 1000;
		const accountId = auth.status?.()?.activeId;
		const check = () => {
			if (auth.status && (!accountId || auth.status()?.activeId !== accountId)) fail("ChatGPT 账号已切换或退出，请重新选择账号。");
			const remaining = Math.ceil((deadline - Date.now()) / 1000);
			if (!(remaining > 0)) fail("ChatGPT 请求超时。");
			return remaining;
		};
		const tokens = [];
		let token;
		for (let attempt = 0; attempt < 2; attempt++) {
			check();
			try {
				token = await auth.access({ accountId, ...(attempt && { force: true, previousToken: token }) });
			} catch (error) {
				if (error?.code === "AUTH_BUSY" || error?.code === "AUTH_NETWORK") fail("ChatGPT 授权暂时不可用，请稍后重试。");
				if (error?.code === "PLAN_DISABLED") fail("请在 ChatGPT 登录时授权使用订阅额度。");
				fail(LOGIN);
			}
			if (typeof token !== "string" || !token || /\s/.test(token)) fail(LOGIN);
			tokens.push(token);
			const send = async (path, body) => {
				const headers = { Authorization: "Bearer " + token, Accept: body ? "text/event-stream" : "application/json" };
				if (body) headers["Content-Type"] = "application/json";
				const options = {
					url: ROOT + path, method: body ? "POST" : "GET", headers, ...(body && { body: JSON.stringify(body) }),
					timeout: check(), redirection: false, "auto-redirect": false, "auto-cookie": false,
				};
				let response;
				try {
					response = await request(options);
				} catch {
					fail("无法连接 ChatGPT，请检查网络。");
				}
				check();
				if (response?.status === 401 && !attempt) throw EXPIRED;
				if (response?.status !== 200) upstreamError(json(response?.body)?.error, response?.status, body ? question : undefined);
				if (typeof response.body !== "string") fail("ChatGPT 返回内容异常。");
				return response.body;
			};
			try {
				const models = catalog(await send("/models"));
				if (models.some(row => tokens.some(value => row.slug.includes(value) || row.display_name.includes(value)))) fail("ChatGPT 模型列表异常。");
				if (!question) return models.map(({ slug, display_name, levels }) => ({ slug, display_name, ...(levels.length && { levels }) }));
				const { slug: model, levels } = selectModel(models, question);
				const body = { model, input: question.input, ...(question.system && { instructions: question.system }), store: false, stream: true };
				// 每次按本轮实际选中的模型重新校验。自动选型或续期后可用档位可能变化。
				if (levels.includes(question.effort) && (question.model !== "auto" || commonEfforts(models).includes(question.effort))) {
					body.reasoning = { effort: question.effort };
				}
				if (question.webSearch) body.tools = [{ type: "web_search" }];
				const reply = streamText(await send("/responses", body), question);
				checkAnswer(reply, tokens);
				return { ...reply, toolCalls: [], model };
			} catch (error) {
				if (error !== EXPIRED) throw error;
			}
		}
		fail(LOGIN);
	}

	return {
		listModels: ({ timeout = 15 } = {}) => execute(timeout),
		async ask({ model = "auto", effort = "auto", system = "", messages, timeout = 60, webSearch = false }) {
			if (effort !== "auto" && !EFFORTS.includes(effort)) fail("思考强度无效，请重新选择。");
			if (typeof system !== "string") fail("系统提示词格式异常。");
			if (typeof webSearch !== "boolean") fail("联网搜索开关格式异常。");
			const input = messageInput(messages);
			return execute(timeout, { model, effort, system, input, images: input.some(item => Array.isArray(item.content)), webSearch });
		},
	};
}
