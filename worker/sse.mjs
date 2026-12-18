import { DEFAULT_REFINEMENTS, splitCompose } from "../src/compose.mjs";
import { UpstreamError, errorMessage, extractAnnotations, toolArguments } from "../src/llm.mjs";

/** 单条 SSE 缓冲上限（2 MB），防止异常上游无换行撑爆内存 */
const MAX_SSE_BUFFER = 2 * 1024 * 1024;
/** 单个工具调用参数流式累积上限（64 KB） */
const MAX_TOOL_ARGS = 64 * 1024;
/** 开头思考块未闭合时的最大缓冲（200 KB） */
const MAX_THINK_BUFFER = 200 * 1024;
/** 写作工具 @@@ 后的建议段缓冲上限（4 KB，足够三条建议） */
const MAX_COMPOSE_TAIL = 4096;

const THINK_TAGS = ["think", "thinking", "thought", "reasoning"];
const OPEN_THINK = /^<(think|thinking|thought|reasoning)>/i;
/** 写作工具分隔行（与 src/compose.mjs 的 DIVIDER 保持一致） */
const COMPOSE_DIVIDER = /^[\s*_`>-]*@{3,}[\s*_`-]*$/;
/** 可能是分隔行前缀（一旦出现其他字符，这行就不可能是 @@@，可立即流式吐出） */
const COMPOSE_MAYBE_DIVIDER = /^[\s*_`>-]*@*[\s*_`-]*$/;

/**
 * 逐块解析标准 SSE（text/event-stream）字节流，跨 TCP 分包、兼容 CRLF 与多行 data。
 * 显式监听 signal 中止（Cloudflare Workers 中 abort fetch 信号不一定打断已锁定的 reader.read()）。
 * @param {ReadableStream<Uint8Array>} readable 上游 response.body
 * @param {(event:{event:string,data:string}) => (void|Promise<void>)} onEvent 每条完整 SSE 事件回调
 * @param {{maxBuffer?:number,signal?:AbortSignal}} [options] 缓冲区上限与中止信号
 * @returns {Promise<void>}
 */
export async function parseSSEStream(readable, onEvent, { maxBuffer = MAX_SSE_BUFFER, signal } = {}) {
	const reader = readable.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	const abortError = () => (signal?.reason instanceof Error ? signal.reason : new Error(typeof signal?.reason === "string" && signal.reason ? signal.reason : "请求超时"));

	const emitBlock = async block => {
		let event = "";
		const dataLines = [];
		for (const rawLine of block.split(/\r?\n/)) {
			if (!rawLine || rawLine.startsWith(":")) continue;
			const colon = rawLine.indexOf(":");
			const field = colon < 0 ? rawLine : rawLine.slice(0, colon);
			let value = colon < 0 ? "" : rawLine.slice(colon + 1);
			if (value.startsWith(" ")) value = value.slice(1);
			if (field === "event") event = value;
			else if (field === "data") dataLines.push(value);
		}
		if (dataLines.length === 0) return;
		const data = dataLines.join("\n").trim();
		if (!data || data === "[DONE]") return;
		await onEvent({ event, data });
	};

	const drain = async flushAll => {
		while (true) {
			const match = /\r?\n\r?\n/.exec(buffer);
			if (!match) break;
			const block = buffer.slice(0, match.index);
			buffer = buffer.slice(match.index + match[0].length);
			await emitBlock(block);
		}
		if (flushAll && buffer.trim()) {
			const tail = buffer;
			buffer = "";
			await emitBlock(tail);
		}
	};

	let onAbort;
	const aborted = signal
		? new Promise((_, reject) => {
				if (signal.aborted) return reject(abortError());
				onAbort = () => {
					const err = abortError();
					reject(err);
					reader.cancel(err).catch(() => {});
				};
				signal.addEventListener("abort", onAbort, { once: true });
			})
		: null;
	aborted?.catch(() => {});

	try {
		while (true) {
			if (signal?.aborted) throw abortError();
			const { value, done } = await (aborted ? Promise.race([reader.read(), aborted]) : reader.read());
			if (signal?.aborted) throw abortError();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			if (buffer.length > maxBuffer) throw new UpstreamError("上游流式响应异常过长，已中止。");
			await drain(false);
		}
		buffer += decoder.decode();
		await drain(true);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
		reader.releaseLock();
	}
}

/**
 * 增量解析 OpenAI Chat / OpenAI Responses / Anthropic / Gemini 四种协议的流式分片：
 * 实时吐出文本 delta，同时收集网址引用（annotations）并拼装流式工具调用参数。
 * @returns {{feed:(json:object)=>{text:string,hasToolCall:boolean},finalize:()=>{toolCalls:{name:string,arguments:object}[],annotations:object[]}}}
 */
export function createUpstreamParser() {
	const annotations = [];
	const seen = new Set();
	/** @type {Map<string, {name:string,args:string,parsed?:object}>} */
	const calls = new Map();
	let sawText = false;
	let abnormalFinish = "";

	const appendArgs = (key, name, delta, full) => {
		const entry = calls.get(key) ?? { name: "", args: "" };
		if (name) entry.name = name;
		if (typeof full === "string") entry.args = full.slice(0, MAX_TOOL_ARGS);
		else if (typeof delta === "string" && entry.args.length < MAX_TOOL_ARGS) entry.args += delta.slice(0, MAX_TOOL_ARGS - entry.args.length);
		calls.set(key, entry);
	};

	const feed = json => {
		if (!json || typeof json !== "object") return { text: "", hasToolCall: calls.size > 0 };
		if (json.type === "error" || json.error) throw new UpstreamError(`上游报错：${errorMessage(JSON.stringify(json))}`);
		extractAnnotations(json, annotations, seen);

		// Gemini 原生 :streamGenerateContent?alt=sse
		if (Array.isArray(json.candidates) || json.promptFeedback) {
			const blocked = json.promptFeedback?.blockReason;
			if (blocked) throw new UpstreamError(`上游拦截了这条请求（${blocked}）。`);
			const candidate = json.candidates?.[0];
			const parts = candidate?.content?.parts ?? [];
			let text = "";
			for (const part of parts) {
				if (part.thought) continue;
				if (typeof part.text === "string") text += part.text;
				else if (part.functionCall?.name) calls.set(`gem:${calls.size}`, { name: part.functionCall.name, args: "", parsed: toolArguments(part.functionCall.args) });
			}
			if (text) sawText = true;
			const reason = candidate?.finishReason;
			if (reason && !["STOP", "MAX_TOKENS"].includes(reason)) abnormalFinish = reason;
			return { text, hasToolCall: calls.size > 0 };
		}

		// OpenAI Responses 流式事件
		if (typeof json.type === "string" && json.type.startsWith("response.")) {
			if (json.type === "response.failed") throw new UpstreamError(`上游报错：${errorMessage(JSON.stringify(json.response?.error ?? json))}`);
			if (json.type === "response.output_text.delta") return { text: String(json.delta ?? ""), hasToolCall: calls.size > 0 };
			if ((json.type === "response.output_item.added" || json.type === "response.output_item.done") && json.item?.type === "function_call") {
				const key = `resp:${json.output_index ?? json.item.id ?? calls.size}`;
				appendArgs(key, json.item.name, undefined, typeof json.item.arguments === "string" ? json.item.arguments : undefined);
			} else if (json.type === "response.function_call_arguments.delta") {
				const key = `resp:${json.output_index ?? json.item_id ?? 0}`;
				appendArgs(key, "", String(json.delta ?? ""));
			} else if (json.type === "response.function_call_arguments.done") {
				const key = `resp:${json.output_index ?? json.item_id ?? 0}`;
				appendArgs(key, json.name ?? "", undefined, String(json.arguments ?? ""));
			}
			return { text: "", hasToolCall: calls.size > 0 };
		}

		// Anthropic Messages 流式事件
		if (json.type === "content_block_start") {
			if (json.content_block?.type === "tool_use") {
				const key = `ant:${json.index ?? calls.size}`;
				const entry = { name: json.content_block.name ?? "", args: "" };
				if (json.content_block.input && typeof json.content_block.input === "object" && Object.keys(json.content_block.input).length > 0) entry.parsed = json.content_block.input;
				calls.set(key, entry);
			}
			return { text: "", hasToolCall: calls.size > 0 };
		}
		if (json.type === "content_block_delta") {
			if (json.delta?.type === "text_delta") return { text: String(json.delta.text ?? ""), hasToolCall: calls.size > 0 };
			if (json.delta?.type === "input_json_delta") appendArgs(`ant:${json.index ?? 0}`, "", String(json.delta.partial_json ?? ""));
			return { text: "", hasToolCall: calls.size > 0 };
		}
		if (json.type === "message_start" || json.type === "message_delta" || json.type === "message_stop" || json.type === "content_block_stop" || json.type === "ping") {
			return { text: "", hasToolCall: calls.size > 0 };
		}

		// OpenAI Chat Completions 流式分片（兼容单包 message 兜底）
		const choice = json.choices?.[0];
		const delta = choice?.delta;
		if (Array.isArray(delta?.tool_calls)) {
			for (const call of delta.tool_calls) {
				const key = `oai:${call.index ?? 0}`;
				appendArgs(key, call.function?.name ?? "", call.function?.arguments ?? "");
			}
		}
		if (Array.isArray(choice?.message?.tool_calls)) {
			for (const [index, call] of choice.message.tool_calls.entries()) {
				appendArgs(`oai:${index}`, call.function?.name ?? "", undefined, typeof call.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}));
			}
		}
		const content = delta?.content ?? choice?.message?.content ?? choice?.message?.refusal;
		const text = Array.isArray(content) ? content.map(part => part.text ?? "").join("") : typeof content === "string" ? content : "";
		return { text, hasToolCall: calls.size > 0 };
	};

	const finalize = () => {
		const toolCalls = [...calls.values()].filter(item => item.name).map(item => ({ name: item.name, arguments: item.parsed ?? toolArguments(item.args) }));
		if (!sawText && toolCalls.length === 0 && abnormalFinish) throw new UpstreamError(`上游没有返回内容（${abnormalFinish}）。`);
		return { toolCalls, annotations };
	};

	return { feed, finalize };
}

/**
 * 流式剥离回答开头一整段 <think>…</think>（以及 thinking / thought / reasoning）。
 * 只要开头确认不是思考标签，立刻透传不再缓冲；开头的标签未闭合时在 flush() 原样吐出，不吞内容。
 * @returns {{push:(chunk:string)=>string,flush:()=>string}}
 */
export function createThinkFilter() {
	let state = "lead";
	let buf = "";
	let openRaw = "";
	let closeTag = "";

	const isTagPrefix = text => {
		const lower = text.toLowerCase();
		return THINK_TAGS.some(tag => `<${tag}>`.startsWith(lower));
	};

	const step = () => {
		let out = "";
		while (true) {
			if (state === "pass") {
				out += buf;
				buf = "";
				return out;
			}
			if (state === "lead") {
				const trimmed = buf.trimStart();
				if (!trimmed) {
					if (buf.length > 64) {
						out += buf;
						buf = "";
						state = "pass";
					}
					return out;
				}
				if (trimmed[0] !== "<") {
					out += buf;
					buf = "";
					state = "pass";
					return out;
				}
				const matched = OPEN_THINK.exec(trimmed);
				if (matched) {
					openRaw = matched[0];
					closeTag = `</${matched[1].toLowerCase()}>`;
					buf = trimmed.slice(matched[0].length);
					state = "inside";
					continue;
				}
				if (isTagPrefix(trimmed)) return out;
				out += buf;
				buf = "";
				state = "pass";
				return out;
			}
			// state === "inside"
			const end = buf.toLowerCase().indexOf(closeTag);
			if (end >= 0) {
				buf = buf.slice(end + closeTag.length).replace(/^\s+/, "");
				openRaw = "";
				closeTag = "";
				state = "lead";
				continue;
			}
			if (buf.length > MAX_THINK_BUFFER) {
				out += openRaw + buf;
				buf = "";
				openRaw = "";
				closeTag = "";
				state = "pass";
				return out;
			}
			return out;
		}
	};

	return {
		push(chunk) {
			if (!chunk) return "";
			if (state === "pass") return chunk;
			buf += chunk;
			return step();
		},
		flush() {
			if (state === "pass") return "";
			const rest = state === "inside" ? openRaw + buf : buf;
			buf = "";
			openRaw = "";
			closeTag = "";
			state = "pass";
			return rest;
		},
	};
}

/**
 * 写作工具流式拆分器：边流式输出正文，边探测独立成行的 `@@@` 分隔符；
 * 命中后停止往正文吐字，攒齐后面的 3 条修改建议在 finish() 返回。
 * 只要当前行出现非分隔符字符就立刻吐出，几乎零缓冲延迟。
 * @returns {{push:(chunk:string)=>string,finish:()=>{tail:string,refinements:string[]}}}
 */
export function createComposeSplitter() {
	let inTail = false;
	let tailBuf = "";
	/** 当前行前导未确认是否分隔行的缓冲；空字符串且 lineStreaming=true 表示本行已确认不是分隔行 */
	let lineBuf = "";
	let lineStreaming = false;
	/** 暂存上一行末尾的换行符，避免把 `@@@` 前面那一个换行提前吐进正文 */
	let pendingBreak = "";
	let emittedAny = false;

	const emitBody = text => {
		if (!text) return "";
		emittedAny = true;
		return text;
	};

	const appendTail = text => {
		if (tailBuf.length < MAX_COMPOSE_TAIL) tailBuf += text.slice(0, MAX_COMPOSE_TAIL - tailBuf.length);
	};

	return {
		push(chunk) {
			if (!chunk) return "";
			if (inTail) {
				appendTail(chunk);
				return "";
			}
			let out = "";
			let i = 0;
			while (i < chunk.length) {
				if (inTail) {
					appendTail(chunk.slice(i));
					break;
				}
				const nl = chunk.indexOf("\n", i);
				if (lineStreaming) {
					if (nl < 0) {
						out += emitBody(chunk.slice(i));
						break;
					}
					const seg = chunk.slice(i, nl).replace(/\r$/, "");
					out += emitBody(seg);
					pendingBreak = "\n";
					lineStreaming = false;
					lineBuf = "";
					i = nl + 1;
					continue;
				}
				if (nl < 0) {
					lineBuf += chunk.slice(i);
					const cleanLine = lineBuf.replace(/\r$/, "");
					if (!COMPOSE_MAYBE_DIVIDER.test(cleanLine)) {
						out += emitBody((emittedAny ? pendingBreak : "") + lineBuf);
						pendingBreak = "";
						lineBuf = "";
						lineStreaming = true;
					}
					break;
				}
				const line = (lineBuf + chunk.slice(i, nl)).replace(/\r$/, "");
				lineBuf = "";
				i = nl + 1;
				if (COMPOSE_DIVIDER.test(line)) {
					inTail = true;
					pendingBreak = "";
					continue;
				}
				out += emitBody((emittedAny ? pendingBreak : "") + line);
				pendingBreak = "\n";
			}
			return out;
		},
		finish() {
			if (inTail) return { tail: "", refinements: splitCompose(`x\n@@@\n${tailBuf}`).refinements };
			const last = lineBuf.replace(/\r$/, "");
			lineBuf = "";
			if (!last || COMPOSE_DIVIDER.test(last)) return { tail: "", refinements: [...DEFAULT_REFINEMENTS] };
			return { tail: (emittedAny ? pendingBreak : "") + last, refinements: [...DEFAULT_REFINEMENTS] };
		},
	};
}
