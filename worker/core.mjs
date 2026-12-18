import { secondsLeft } from "../src/budget.mjs";
import { base64ToBytes, bytesToBase64, randomHex } from "../src/bytes.mjs";
import { BLANK_REFINEMENTS, splitCompose } from "../src/compose.mjs";
import { IMAGE_HOST, IMAGE_PATH, STREAM_PROTOCOL_VERSION, USER_AGENT } from "../src/constants.mjs";
import { IMAGE_TOOL, MAX_EDIT_IMAGES, MAX_IMAGE_BYTES, buildImageRequest, canEditImages, inspectImage, parseImageResponse } from "../src/image.mjs";
import { SEARCH_TOOL, UpstreamError, buildRequest, errorMessage, failureText, imageRejected, parseResponse, toolsRejected } from "../src/llm.mjs";
import { IMAGE_GONE, SIRI_VISION_MODEL_ID, createSiriEnvelope, createSiriImageResponse, createSiriResponse, splitText, stripImages, userText } from "../src/siri.mjs";
import { visionSummary } from "../src/vision.mjs";
import { createComposeSplitter, createThinkFilter, createUpstreamParser, parseSSEStream } from "./sse.mjs";
import { IMAGE_TTL_SEC, SESSION_TTL_SEC, createMemoryStore, decryptJson, encryptJson, packImage, trimMessages, unpackImage } from "./store.mjs";

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" };
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
/** 信封大小上限（10 MB，足够 4 张改图照片，防止恶意大包 OOM） */
export const MAX_ENVELOPE_BYTES = 10 * 1024 * 1024;
/** 单次流式保存正文字符上限（防超长流占用内存） */
const MAX_SAVED_REPLY_CHARS = 32_000;
/** 剩余时间低于该秒数不再发起重试或画图 */
const MIN_SECONDS = 5;
const MIN_RETRY_SECONDS = 10;
/** 给代理往返与 siri.finish() 留出安全余量，避免客户端先于 Worker 硬切导致空白卡片 */
const TIMEOUT_GRACE_SEC = 6;
/** 上游思考/联网静默期定时发 SSE 注释保活，防止代理空闲断开 */
const KEEPALIVE_MS = 8000;
/** 粗分片模型（如 Gemini 每次 50-150 字）平滑微切片参数：单块最多拆 10 片，不拖慢总耗时 */
const SMOOTH_THRESHOLD = 16;
const SMOOTH_MAX_SLICES = 10;
const SMOOTH_GAP_MS = 16;
const BUSY_PAUSE_MS = 1000;
const DROPPED = /\bEOF\b|connection reset|broken pipe|socket hang up|stream closed|unexpected end/i;
const encoder = new TextEncoder();

const lines = (...parts) => parts.filter(Boolean).join("\n");
const reasonOf = error => error?.message ?? String(error);
const imageHint = error => (imageRejected(error) ? "提示：这个模型可能不能识图，请换一个能识图的模型。" : "");
const failureTextOf = (llm, reason, hint = "") => lines("请求失败", `服务商：${llm.label} · ${llm.model}`, `原因：${reason}`, hint);
const composeRest = refinements => `, "refinements":[${refinements.map(item => JSON.stringify(item)).join(", ")}]`;

/** 恒定时间字符串比对，防止令牌时序探测 */
function safeEqual(a, b) {
	const left = encoder.encode(a);
	const right = encoder.encode(b);
	const max = Math.max(left.length, right.length);
	let diff = left.length ^ right.length;
	for (let i = 0; i < max; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
	return diff === 0;
}

/** 构造带超时与客户端断开联动的 AbortController，使用完必须调用 clear() 释放定时器与监听 */
function createTimeoutAbort(clientSignal, timeoutSec) {
	const controller = new AbortController();
	const onClientAbort = () => controller.abort(clientSignal.reason);
	if (clientSignal) {
		if (clientSignal.aborted) controller.abort(clientSignal.reason);
		else clientSignal.addEventListener("abort", onClientAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(new Error("请求超时")), Math.max(1000, Math.floor(timeoutSec * 1000)));
	timer.unref?.();
	return {
		signal: controller.signal,
		clear() {
			clearTimeout(timer);
			clientSignal?.removeEventListener("abort", onClientAbort);
		},
	};
}

const pause = ms =>
	new Promise(resolve => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});

/** 发起上游请求：断流或 503 且剩余时间足够时重发一次；非流式返回时由调用方负责或响应结束后释放超时器 */
async function fetchUpstream(fetchImpl, req, { left, signal, keepSignal = false }) {
	const runOnce = async () => {
		const gate = createTimeoutAbort(signal, left());
		try {
			const res = await fetchImpl(req.url, {
				method: req.method ?? "POST",
				headers: req.headers,
				...(req.body !== undefined && { body: req.body }),
				signal: gate.signal,
			});
			if (keepSignal && res.ok) return { res, signal: gate.signal, clear: gate.clear };
			gate.clear();
			return { res, signal: gate.signal, clear: () => {} };
		} catch (error) {
			gate.clear();
			throw error;
		}
	};
	let out;
	try {
		out = await runOnce();
	} catch (error) {
		if (signal?.aborted || !DROPPED.test(failureText(error)) || left() < MIN_RETRY_SECONDS) throw error;
		out = await runOnce();
	}
	if (out.res.status !== 503 || left() < MIN_RETRY_SECONDS || signal?.aborted) return out;
	out.clear();
	await out.res.body?.cancel?.().catch(() => {});
	await pause(BUSY_PAUSE_MS);
	return runOnce();
}

/**
 * 发起流式对话请求：在拿到上游 200 之前自动处理工具被拒降级（联网+画图 -> 只留画图 -> 纯对话）。
 * @returns {Promise<{res:Response,clear:()=>void}>} 上游 2xx 响应及超时器清理函数
 */
async function openUpstreamStream(fetchImpl, llm, messages, { tools, serverTools, left, signal }) {
	const steps = [{ tools, serverTools }];
	if (tools && serverTools) steps.push({ tools });
	if (tools || serverTools) steps.push({});

	for (const [index, step] of steps.entries()) {
		const req = buildRequest(llm, llm.system, messages, { tools: step.tools, serverTools: step.serverTools, stream: true });
		let out;
		try {
			out = await fetchUpstream(fetchImpl, req, { left, signal, keepSignal: true });
		} catch (error) {
			throw new UpstreamError(`连不上模型服务：${failureText(error)}`);
		}
		if (out.res.ok) return out;
		const text = await out.res.text().catch(() => "");
		const error = new UpstreamError(`上游返回 ${out.res.status}：${errorMessage(text)}`, out.res.status);
		if (index === steps.length - 1 || !toolsRejected(error) || left() < MIN_SECONDS || signal?.aborted) throw error;
	}
}

/** 从对话里找最近一条带照片或已生成图片引用的消息，供连续改图使用（从 Worker 存储按 id 异步读回） */
async function resolveSourceImages(messages, store) {
	for (let index = messages.length - 1; index >= 0; index--) {
		const resolved = [];
		for (const part of messages[index].parts) {
			if (resolved.length >= MAX_EDIT_IMAGES) break;
			if (part.type === "image") {
				resolved.push({ mime: part.mime, data: part.data });
			} else if (part.type === "image_ref" && part.id) {
				const packed = await store.getBytes(`img:${part.id}`).catch(() => null);
				const image = packed ? unpackImage(packed) : null;
				if (image) resolved.push({ mime: image.mime || part.mime, data: bytesToBase64(image.bytes) });
			}
		}
		if (resolved.length > 0) return resolved;
	}
	return [];
}

/** 调用画图或改图接口并把图片字节存进 Worker 缓存，返回 Siri 可用的千问 OSS 形态网址 */
async function runImageDraw(fetchImpl, store, imageCfg, messages, call, replyText, { left, signal }) {
	const prompt = String(call.arguments?.prompt ?? "").trim() || userText(messages);
	const caption = String(call.arguments?.caption ?? "").trim() || replyText.trim() || prompt;
	const fail = reason => ({ ok: false, text: lines("画图失败", `绘图：${imageCfg.label} · ${imageCfg.model}`, `原因：${reason}`), prompt, caption });
	if (!prompt) return fail("模型没有给出画图的描述。");
	if (left() < MIN_SECONDS) return fail("等待时间不够了，请把 Timeout 调大一些。");

	const hasLatestPhoto = Boolean(messages.at(-1)?.parts.some(part => part.type === "image"));
	const hasPrevGenerated = Boolean(messages.at(-2)?.role === "assistant" && messages.at(-2)?.parts.some(part => part.type === "image_ref"));
	const useInput = call.arguments?.use_input_images === true || (call.arguments?.use_input_images !== false && (hasLatestPhoto || hasPrevGenerated) && canEditImages(imageCfg));
	const images = useInput ? await resolveSourceImages(messages, store) : [];

	const requestOne = async cfg => {
		const req = buildImageRequest(cfg, prompt, images);
		let res;
		try {
			({ res } = await fetchUpstream(fetchImpl, req, { left, signal }));
		} catch (error) {
			throw new UpstreamError(`连不上画图服务：${failureText(error)}`);
		}
		return parseImageResponse(res.status, await res.text(), res.headers.get("content-type") ?? "");
	};

	try {
		let result;
		try {
			result = await requestOne(imageCfg);
		} catch (error) {
			const optional = (imageCfg.optionalExtra ?? []).filter(key => key in (imageCfg.extra ?? {}));
			if (optional.length === 0 || ![400, 422].includes(error.status) || left() < MIN_SECONDS) throw error;
			const extra = Object.fromEntries(Object.entries(imageCfg.extra).filter(([key]) => !optional.includes(key)));
			result = await requestOne({ ...imageCfg, extra });
		}

		let bytes;
		if (result.b64) {
			bytes = base64ToBytes(result.b64);
		} else {
			let res;
			try {
				({ res } = await fetchUpstream(fetchImpl, { url: result.url, method: "GET", headers: { Accept: "image/*", "User-Agent": USER_AGENT } }, { left, signal }));
			} catch (error) {
				throw new UpstreamError(`下载图片失败：${failureText(error)}`);
			}
			if (!res.ok) throw new UpstreamError(`下载图片失败：HTTP ${res.status}`, res.status);
			const len = Number(res.headers.get("content-length") || 0);
			if (len > MAX_IMAGE_BYTES) throw new UpstreamError("上游返回的图片太大，超过了允许的上限。");
			bytes = new Uint8Array(await res.arrayBuffer());
		}
		if (bytes.length === 0) throw new UpstreamError("上游返回的图片是空的。");
		const info = inspectImage(bytes);
		const id = randomHex(32);
		await store.putBytes(`img:${id}`, packImage(info.mime, bytes), IMAGE_TTL_SEC);
		return { ok: true, prompt, caption, image: { id, mime: info.mime, url: `https://${IMAGE_HOST}${IMAGE_PATH}${id}.${info.ext}`, width: info.width, height: info.height } };
	} catch (error) {
		return fail(reasonOf(error));
	}
}

/**
 * 创建平台无关的流式 Worker 处理器（Cloudflare Workers / Vercel Edge / Deno / Node 共用）。
 * @param {{store?:ReturnType<typeof createMemoryStore>,token?:string,region?:string,fetchImpl?:typeof fetch}} [options]
 * @returns {(request:Request, ctx?:{waitUntil?:(p:Promise<unknown>)=>void,region?:string,store?:ReturnType<typeof createMemoryStore>,token?:string}) => Promise<Response>}
 */
export function createWorkerHandler({ store: defaultStore = createMemoryStore(), token: defaultToken = "", region: defaultRegion = "", fetchImpl = globalThis.fetch } = {}) {
	return async function handle(request, ctx = {}) {
		const store = ctx.store ?? defaultStore;
		const expectedToken = ctx.token ?? defaultToken;
		const region = ctx.region ?? defaultRegion;
		const waitUntil = typeof ctx.waitUntil === "function" ? p => ctx.waitUntil(p) : p => p.catch(() => {});

		if (expectedToken) {
			const auth = request.headers.get("authorization") ?? "";
			const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
			if (!provided || !safeEqual(provided, expectedToken)) {
				return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), { status: 401, headers: JSON_HEADERS });
			}
		}

		const { pathname } = new URL(request.url);

		if (request.method === "GET" && (pathname === "/health" || pathname === "/")) {
			return new Response(JSON.stringify({ ok: true, v: STREAM_PROTOCOL_VERSION, region, storage: store.name }), { status: 200, headers: JSON_HEADERS });
		}

		if (request.method === "GET" && pathname.startsWith("/v1/images/")) {
			const match = /^\/v1\/images\/([0-9a-f]{32})\.(?:png|jpg|webp)$/.exec(pathname);
			if (!match) return new Response("Not Found", { status: 404 });
			const packed = await store.getBytes(`img:${match[1]}`);
			const image = packed ? unpackImage(packed) : null;
			if (!image) return new Response("Not Found", { status: 404 });
			return new Response(image.bytes, { status: 200, headers: { "Content-Type": image.mime, "Cache-Control": `private, max-age=${IMAGE_TTL_SEC}` } });
		}

		if (request.method !== "POST" || pathname !== "/v1/stream") {
			return new Response(JSON.stringify({ ok: false, error: "Not Found" }), { status: 404, headers: JSON_HEADERS });
		}

		const contentLength = Number(request.headers.get("content-length") || 0);
		if (contentLength > MAX_ENVELOPE_BYTES) {
			return new Response(JSON.stringify({ ok: false, error: "Payload Too Large" }), { status: 413, headers: JSON_HEADERS });
		}
		const rawBody = await request.text();
		if (rawBody.length > MAX_ENVELOPE_BYTES) {
			return new Response(JSON.stringify({ ok: false, error: "Payload Too Large" }), { status: 413, headers: JSON_HEADERS });
		}

		let env;
		try {
			env = JSON.parse(rawBody);
		} catch {
			return new Response(JSON.stringify({ ok: false, error: "Invalid JSON" }), { status: 400, headers: JSON_HEADERS });
		}
		if (!env || env.v !== STREAM_PROTOCOL_VERSION || !env.llm?.baseURL || !env.llm?.model || !Array.isArray(env.messages)) {
			return new Response(JSON.stringify({ ok: false, error: "Invalid Stream Envelope" }), { status: 400, headers: JSON_HEADERS });
		}

		const { feature = "chat", mode = "chat", contentKey = "content", session, sessionKey = "", hasHistory = false, continueUrl = "https://m.qianwen.com/", summary = "对话", llm, image } = env;
		const timeoutSec = Math.min(110, Math.max(10, Number(env.timeout) || 60));
		const streamBudget = Math.max(8, timeoutSec - TIMEOUT_GRACE_SEC);
		const started = Date.now();
		const left = () => secondsLeft(started, streamBudget);

		const canDraw = feature === "chat" && image?.ok === true;
		const split = Boolean(canDraw && llm.toolsExclusive && llm.serverTools);
		const tools = canDraw ? (split ? [IMAGE_TOOL, SEARCH_TOOL] : [IMAGE_TOOL]) : undefined;
		const serverTools = feature === "chat" ? (split ? undefined : llm.serverTools) : feature === "vision" ? llm.serverTools : undefined;

		const { readable, writable } = new TransformStream();
		const writer = writable.getWriter();
		const abort = new AbortController();
		const onAbort = () => abort.abort();
		if (request.signal) {
			if (request.signal.aborted) abort.abort();
			else request.signal.addEventListener("abort", onAbort, { once: true });
		}
		writer.closed.catch(() => abort.abort());

		let closed = false;
		let lastWrite = Date.now();
		const send = async text => {
			if (!text || closed || abort.signal.aborted) return;
			lastWrite = Date.now();
			try {
				await writer.write(encoder.encode(text));
			} catch {
				abort.abort();
			}
		};

		const pump = (async () => {
			const shell = createSiriEnvelope({ continueUrl, session });
			const modelEnd = feature === "vision" ? SIRI_VISION_MODEL_ID : undefined;
			let messages = env.messages;
			let upstream = null;
			let clearUpstreamTimer = () => {};
			let siri = null;
			let savedText = "";
			const keepalive = setInterval(() => {
				if (!closed && Date.now() - lastWrite >= KEEPALIVE_MS) send(": keepalive\n\n");
			}, KEEPALIVE_MS);
			keepalive.unref?.();

			const emitText = async text => {
				if (!text) return;
				const body = siri ? text : text.trimStart();
				if (!body) return;
				if (!siri) {
					siri = createSiriResponse({ contentKey, model: modelEnd, shell });
					await send(siri.start({ opened: true }));
				}
				if (savedText.length < MAX_SAVED_REPLY_CHARS) savedText += body;
				const chars = Array.from(body);
				if (chars.length <= SMOOTH_THRESHOLD || left() < MIN_SECONDS) {
					await send(siri.delta(body));
					return;
				}
				const step = Math.max(12, Math.ceil(chars.length / SMOOTH_MAX_SLICES));
				const parts = splitText(body, step);
				for (let i = 0; i < parts.length; i++) {
					if (closed || abort.signal.aborted) return;
					await send(siri.delta(parts[i]));
					if (i < parts.length - 1 && left() >= MIN_SECONDS) await pause(SMOOTH_GAP_MS);
				}
			};

			const emitError = async text => {
				const rest = mode === "compose" ? composeRest(BLANK_REFINEMENTS) : undefined;
				const errRes = createSiriResponse({ contentKey, model: modelEnd, shell });
				await send(errRes.start({ opened: true }) + errRes.delta(text) + errRes.finish({ summary, rest }));
			};

			const remember = (replyText, imageRef = null) => {
				if (!session?.id || !sessionKey || !replyText) return;
				const talk = llm.vision ? messages : stripImages(messages, IMAGE_GONE);
				const assistantParts = [{ type: "text", text: replyText.slice(0, MAX_SAVED_REPLY_CHARS) }];
				if (imageRef?.id) assistantParts.push({ type: "image_ref", id: imageRef.id, mime: imageRef.mime });
				const trimmed = trimMessages([...talk, { role: "assistant", parts: assistantParts }]);
				waitUntil(
					encryptJson(trimmed, sessionKey)
						.then(blob => (blob ? store.putText(`sess:${session.id}`, blob, SESSION_TTL_SEC) : null))
						.catch(() => {}),
				);
			};

			const consumeStream = async (res, { holdToolText, isCompose, onText, signal }) => {
				const ct = (res.headers.get("content-type") ?? "").toLowerCase();
				if (ct.includes("application/json")) {
					// 上游无视 stream:true 返回了完整 JSON：平稳兼容
					const reply = parseResponse(res.status, await res.text(), ct);
					const toolCalls = reply.toolCalls;
					const annotations = reply.annotations ?? [];
					if (isCompose) {
						const splitRes = splitCompose(reply.text);
						await onText(splitRes.body);
						return { toolCalls, annotations, composeRefinements: splitRes.refinements };
					}
					const hasRoutedTool = holdToolText && toolCalls.some(item => item.name === IMAGE_TOOL.name || (split && item.name === SEARCH_TOOL.name));
					if (reply.text && !hasRoutedTool) await onText(reply.text);
					else if (reply.text) savedText += reply.text;
					return { toolCalls, annotations, composeRefinements: null };
				}
				if (!res.body) return { toolCalls: [], annotations: [], composeRefinements: null };
				const parser = createUpstreamParser();
				const think = createThinkFilter();
				const splitter = isCompose ? createComposeSplitter() : null;
				const pushVisible = async raw => {
					const clean = think.push(raw);
					if (!clean) return;
					await onText(splitter ? splitter.push(clean) : clean);
				};
				await parseSSEStream(
					res.body,
					async ({ data }) => {
						let json;
						try {
							json = JSON.parse(data);
						} catch {
							return;
						}
						const { text, hasToolCall } = parser.feed(json);
						if (!text) return;
						// 已经确认进入画图或路由联网工具调用时，模型附带的文字仅作保留，不抢先发文本 item
						if (hasToolCall && !siri && holdToolText) {
							savedText += text;
							return;
						}
						await pushVisible(text);
					},
					{ signal },
				);
				const restThink = think.flush();
				if (restThink) await onText(splitter ? splitter.push(restThink) : restThink);
				let composeRefinements = null;
				if (splitter) {
					const done = splitter.finish();
					if (done.tail) await onText(done.tail);
					composeRefinements = done.refinements;
				}
				const { toolCalls, annotations } = parser.finalize();
				return { toolCalls, annotations, composeRefinements };
			};

			try {
				await send(shell.opening());
				// 追问且客户端未携带本地前文时，从加密短效存储取回历史上下文（3 秒上限，避免存储异常卡死）
				if (session?.resumed && !hasHistory && session.id && sessionKey) {
					const blob = await Promise.race([store.getText(`sess:${session.id}`).catch(() => null), pause(3000).then(() => null)]);
					const recalled = blob ? await decryptJson(blob, sessionKey) : null;
					if (Array.isArray(recalled) && recalled.length > 0) messages = [...recalled, ...messages];
				}

				let upstreamSignal;
				({ res: upstream, signal: upstreamSignal, clear: clearUpstreamTimer } = await openUpstreamStream(fetchImpl, llm, messages, { tools, serverTools, left, signal: abort.signal }));
				let { toolCalls, annotations, composeRefinements } = await consumeStream(upstream, {
					holdToolText: Boolean(tools),
					isCompose: mode === "compose",
					onText: emitText,
					signal: upstreamSignal,
				});

				const drawCall = canDraw ? toolCalls.find(item => item.name === IMAGE_TOOL.name) : null;
				if (drawCall && !siri) {
					const prompt = String(drawCall.arguments?.prompt ?? "").trim() || userText(messages);
					const imgRes = createSiriImageResponse({ shell });
					await send(imgRes.progress(prompt));
					const drawn = await runImageDraw(fetchImpl, store, image, messages, drawCall, savedText, { left, signal: abort.signal });
					if (drawn.ok) {
						await send(imgRes.finish({ ...drawn.image, prompt: drawn.prompt, caption: drawn.caption, summary }));
						remember(drawn.caption, drawn.image);
					} else {
						await emitError(drawn.text);
					}
					return;
				}

				if (split && toolCalls.some(item => item.name === SEARCH_TOOL.name)) {
					clearUpstreamTimer();
					clearUpstreamTimer = () => {};
					if (left() < MIN_SECONDS) {
						if (!siri) {
							const fallback = savedText.trim();
							if (fallback) await emitText(fallback);
							else {
								await emitError(failureTextOf(llm, "等待时间不够了，请把 Timeout 调大一些。"));
								return;
							}
						}
					} else {
						const searchLlm = llm.searchSystem ? { ...llm, system: llm.searchSystem } : llm;
						({ res: upstream, signal: upstreamSignal, clear: clearUpstreamTimer } = await openUpstreamStream(fetchImpl, searchLlm, messages, { serverTools: llm.serverTools, left, signal: abort.signal }));
						if (!siri) savedText = "";
						let needSep = Boolean(siri);
						const second = await consumeStream(upstream, {
							holdToolText: false,
							isCompose: false,
							signal: upstreamSignal,
							onText: async text => {
								if (needSep) {
									needSep = false;
									await emitText("\n\n");
								}
								await emitText(text);
							},
						});
						annotations = second.annotations;
					}
				}

				if (!siri) {
					await emitError(failureTextOf(llm, "模型没有返回内容。"));
					return;
				}

				const finalSummary = feature === "vision" ? visionSummary(savedText) : summary;
				const rest = mode === "compose" ? composeRest(composeRefinements ?? BLANK_REFINEMENTS) : undefined;
				await send(siri.finish({ summary: finalSummary, rest, annotations, model: modelEnd }));
				remember(savedText.trim());
			} catch (error) {
				const rawReason = reasonOf(error);
				const reason = /abort|超时/i.test(rawReason) ? "请求超时（可调大 Timeout 或降低思考强度）" : rawReason;
				if (siri) {
					await send(siri.delta(`\n\n[流式中断：${reason}]`));
					const rest = mode === "compose" ? composeRest(BLANK_REFINEMENTS) : undefined;
					await send(siri.finish({ summary: feature === "vision" ? visionSummary(savedText) : summary, rest, model: modelEnd }));
					remember(savedText.trim());
				} else {
					await emitError(failureTextOf(llm, reason, imageHint(error)));
				}
			} finally {
				closed = true;
				clearInterval(keepalive);
				clearUpstreamTimer();
				request.signal?.removeEventListener("abort", onAbort);
				upstream?.body?.cancel?.().catch(() => {});
				await writer.close().catch(() => {});
			}
		})();

		waitUntil(pump);
		return new Response(readable, { status: 200, headers: SSE_HEADERS });
	};
}
