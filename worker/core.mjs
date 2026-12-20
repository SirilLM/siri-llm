import { secondsLeft } from "../src/budget.mjs";
import { bytesToBase64, randomHex } from "../src/bytes.mjs";
import { MIN_SECONDS, askWithTools, converse } from "../src/chat.mjs";
import { BLANK_REFINEMENTS, splitCompose } from "../src/compose.mjs";
import { IMAGE_HOST, IMAGE_PATH, STREAM_PROTOCOL_VERSION } from "../src/constants.mjs";
import { IMAGE_TOOL, MAX_IMAGE_BYTES, inspectImage, renderImage } from "../src/image.mjs";
import { processImageTask, taskScope, validTaskId } from "../src/image-tasks.mjs";
import { UpstreamError, buildRequest, errorMessage, imageRejected, parseResponse, sendWithRetry } from "../src/llm.mjs";
import { trimMessages } from "../src/session.mjs";
import { IMAGE_GONE, SIRI_VISION_MODEL_ID, createSiriEnvelope, createSiriImageResponse, createSiriResponse, splitText, stripImages } from "../src/siri.mjs";
import { visionSummary } from "../src/vision.mjs";
import { createComposeSplitter, createThinkFilter, createUpstreamParser, parseSSEStream, readChunks } from "./sse.mjs";
import { IMAGE_TTL_SEC, SESSION_TTL_SEC, createMemoryStore, decryptJson, encryptJson, packImage, streamTasks, unpackImage } from "./store.mjs";

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" };
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
/** 信封大小上限（10 MB，足够 4 张改图照片，防止恶意大包 OOM） */
const MAX_ENVELOPE_BYTES = 10 * 1024 * 1024;
/** 单次流式保存正文字符上限（防超长流占用内存） */
const MAX_SAVED_REPLY_CHARS = 32_000;
/** 给代理往返与 siri.finish() 留出安全余量，避免客户端先于 Worker 硬切导致空白卡片 */
const TIMEOUT_GRACE_SEC = 6;
/** 上游思考/联网静默期定时发 SSE 注释保活，防止代理空闲断开 */
const KEEPALIVE_MS = 8000;
/** 粗分片模型（如 Gemini 每次 50-150 字）平滑微切片参数：单块最多拆 10 片，不拖慢总耗时 */
const SMOOTH_THRESHOLD = 16;
const SMOOTH_MAX_SLICES = 10;
const SMOOTH_GAP_MS = 16;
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

/** 无 Content-Length 的分块请求也按实际字节数限流，超限立即关闭读端。 */
async function readBytes(response, limit, signal) {
	if (!response.body) return new Uint8Array();
	const chunks = [];
	let size = 0;
	for await (const chunk of readChunks(response.body, limit, signal)) {
		chunks.push(chunk);
		size += chunk.byteLength;
	}
	if (chunks.length === 1) return chunks[0];
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

const readText = async (res, limit, signal) => new TextDecoder().decode(await readBytes(res, limit, signal));

/** 绘图 POST 只发一次。下载和任务查询也受客户端取消、剩余时间、字节上限约束。 */
async function imageRequest(fetchImpl, signal, { url, method, headers, body, timeout, "binary-mode": binary }) {
	if (timeout < 1 || signal.aborted) throw new UpstreamError("请求已取消或超时。");
	const gate = createTimeoutAbort(signal, timeout);
	try {
		const res = await fetchImpl(url, { method, headers, body, signal: gate.signal, redirect: "manual" });
		const data = binary
			? { bodyBytes: await readBytes(res, MAX_IMAGE_BYTES, gate.signal) }
			: { body: await readText(res, MAX_IMAGE_BYTES * 4 / 3 + 65536, gate.signal) };
		return { status: res.status, headers: Object.fromEntries(res.headers), ...data };
	} finally {
		gate.clear();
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
		const expectedToken = (ctx.token ?? defaultToken).trim();
		const region = ctx.region ?? defaultRegion;
		const waitUntil = typeof ctx.waitUntil === "function" ? p => ctx.waitUntil(p) : p => p.catch(() => {});

		if (!expectedToken) {
			return new Response(JSON.stringify({ ok: false, error: "STREAM_TOKEN is required" }), { status: 503, headers: JSON_HEADERS });
		}
		const auth = request.headers.get("authorization") ?? "";
		if (!safeEqual(auth, "Bearer " + expectedToken)) {
			return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), { status: 401, headers: JSON_HEADERS });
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

		if (request.method !== "POST" || !["/v1/stream", "/v1/image-task"].includes(pathname)) {
			return new Response(JSON.stringify({ ok: false, error: "Not Found" }), { status: 404, headers: JSON_HEADERS });
		}

		const limit = pathname === "/v1/image-task" ? 8192 : MAX_ENVELOPE_BYTES;
		if (Number(request.headers.get("content-length")) > limit) {
			return new Response(JSON.stringify({ ok: false, error: "Payload Too Large" }), { status: 413, headers: JSON_HEADERS });
		}
		let env;
		try {
			env = JSON.parse(await readText(request, limit, request.signal));
		} catch (error) {
			const large = error.status === 413;
			return new Response(JSON.stringify({ ok: false, error: large ? "Payload Too Large" : "Invalid JSON" }), { status: large ? 413 : 400, headers: JSON_HEADERS });
		}
		if (!/^[0-9a-f]{64}$/.test(env?.sessionKey)) return new Response("Invalid session key", { status: 400 });
		if (pathname === "/v1/image-task") {
			if (!Array.isArray(env.scope) || env.scope.length !== 3 || !env.scope.every(value => typeof value === "string")) return new Response("Invalid task scope", { status: 400 });
			const task = await streamTasks(store, env.sessionKey, env.scope).latest();
			return new Response(JSON.stringify({ task }), { headers: JSON_HEADERS });
		}
		if (env.v !== STREAM_PROTOCOL_VERSION || typeof env.nowLine !== "string" || !env.llm?.baseURL || !env.llm?.model || !Array.isArray(env.messages)) {
			return new Response(JSON.stringify({ ok: false, error: "Invalid Stream Envelope" }), { status: 400, headers: JSON_HEADERS });
		}

		const { feature = "chat", mode = "chat", contentKey = "content", session, sessionKey, hasHistory = false, continueUrl = "https://m.qianwen.com/", summary = "对话", llm, image } = env;
		const timeoutSec = Math.min(110, Math.max(10, Number(env.timeout) || 60));
		const streamBudget = Math.max(8, timeoutSec - TIMEOUT_GRACE_SEC);
		const started = Date.now();
		const left = () => secondsLeft(started, streamBudget);

		if (image?.protocol && (!image.baseURL || ![0, 10, 20, 40].includes(image.pollSeconds))) return new Response("Invalid image protocol", { status: 400 });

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
			let siri = null;
			let savedText = "";
			let outputChars = 0;
			const keepalive = setInterval(() => {
				if (!closed && writer.desiredSize > 0 && Date.now() - lastWrite >= KEEPALIVE_MS) send(": keepalive\n\n");
			}, KEEPALIVE_MS);
			keepalive.unref?.();

			const emitText = async text => {
				if (!text) return;
				const body = siri ? text : text.trimStart();
				if (!body) return;
				// Siri 完成帧会重复携带全文，限制累计正文而非仅限制单帧。
				outputChars += body.length;
				if (outputChars > 512 * 1024) throw new UpstreamError("回答过长，请分段提问。");
				if (!siri) {
					siri = createSiriResponse({ contentKey, model: modelEnd, shell });
					await send(siri.start({ opened: true }));
				}
				savedText += body.slice(0, Math.max(0, MAX_SAVED_REPLY_CHARS - savedText.length));
				if (body.length <= SMOOTH_THRESHOLD || left() < MIN_SECONDS) {
					await send(siri.delta(body));
					return;
				}
				const step = Math.max(12, Math.ceil(body.length / SMOOTH_MAX_SLICES));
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
				if (!session?.id || !replyText) return;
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

			const consumeStream = async (res, { tools, isCompose, onText, signal }) => {
				const ct = (res.headers.get("content-type") ?? "").toLowerCase();
				if (ct.includes("application/json")) {
					// 上游无视 stream:true 返回了完整 JSON：平稳兼容
					const reply = parseResponse(res.status, await readText(res, MAX_ENVELOPE_BYTES, signal), ct);
					const toolCalls = reply.toolCalls;
					const annotations = reply.annotations ?? [];
					if (isCompose) {
						const splitRes = splitCompose(reply.text);
						await onText(splitRes.body);
						return { toolCalls, annotations, composeRefinements: splitRes.refinements };
					}
					const hasRoutedTool = tools && toolCalls.some(item => tools.some(tool => tool.name === item.name));
					if (reply.text && !hasRoutedTool) await onText(reply.text);
					else if (reply.text) savedText = reply.text.slice(0, MAX_SAVED_REPLY_CHARS);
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
						if (hasToolCall && !siri && tools) {
							savedText += text.slice(0, Math.max(0, MAX_SAVED_REPLY_CHARS - savedText.length));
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
				if (session?.resumed && !hasHistory && session.id) {
					const blob = await Promise.race([store.getText(`sess:${session.id}`).catch(() => null), pause(3000).then(() => null)]);
					const recalled = blob ? await decryptJson(blob, sessionKey) : null;
					if (Array.isArray(recalled) && recalled.length > 0) messages = [...recalled, ...messages];
				}

				const ask = async (input, { tools, serverTools, system = llm.system, timeout }) => {
					const req = buildRequest(llm, system + "\n\n" + env.nowLine, input, { tools, serverTools, stream: true });
					const gate = createTimeoutAbort(abort.signal, timeout);
					try {
						const sendRequest = ({ url, headers, body }) => fetchImpl(url, { method: "POST", headers, body, signal: gate.signal, redirect: "manual" });
						const res = await sendWithRetry({ ...req, timeout }, sendRequest, { pause });
						if (!res.ok) {
							const error = errorMessage(await readText(res, 65536, gate.signal));
							throw new UpstreamError("上游返回 " + res.status + "：" + error, res.status);
						}
						let separate = Boolean(siri);
						if (!siri) savedText = "";
						const reply = await consumeStream(res, {
							tools, isCompose: mode === "compose", signal: gate.signal,
							onText: async text => {
								if (separate && text) {
									await emitText("\n\n");
									separate = false;
								}
								await emitText(text);
							},
						});
						// Siri 的首个 item 一旦以正文开头，就不能再切换成绘图卡片或触发一次用户看不到的付费出图。
						if (siri) reply.toolCalls = reply.toolCalls.filter(call => call.name !== IMAGE_TOOL.name);
						return { ...reply, text: savedText };
					} finally {
						gate.clear();
					}
				};
				let annotations, composeRefinements;
				if (feature === "chat") {
					const imgRes = createSiriImageResponse({ shell });
					const tasks = image?.protocol ? streamTasks(store, sessionKey, taskScope(image)) : null;
					const requestImage = req => imageRequest(fetchImpl, abort.signal, { ...req, timeout: Math.min(req.timeout, left()) });
					const result = await converse({ ...llm, image }, messages, {
						ask, left,
						generate: (cfg, prompt, options) => renderImage(cfg, prompt, { ...options, request: requestImage }),
						runTask: (cfg, options) => processImageTask(cfg, { ...options, request: requestImage, save: tasks.save }),
						async latest() {
							const remote = await tasks.latest();
							const local = env.localTask;
							return validTaskId(local?.id) && (!remote || local.created > remote.created) ? { id: local.id, created: local.created } : remote;
						},
						load: async id => {
							const packed = await store.getBytes("img:" + id);
							const ref = packed && unpackImage(packed);
							return ref && { mime: ref.mime, b64: bytesToBase64(ref.bytes) };
						},
						progress: prompt => send(imgRes.progress(prompt)),
						publish: async bytes => {
							const { mime, width, height, ext } = inspectImage(bytes);
							const id = randomHex(32);
							await store.putBytes("img:" + id, packImage(mime, bytes), IMAGE_TTL_SEC);
							return { id, mime, width, height, url: "https://" + IMAGE_HOST + IMAGE_PATH + id + "." + ext };
						},
					});
					if (!result.ok) return await emitError(result.text);
					if (result.image) {
						await send(imgRes.finish({ ...result.image, caption: result.text, summary }));
						remember(result.text, result.image);
						return;
					}
					if (!siri) {
						savedText = "";
						await emitText(result.text);
					}
					annotations = result.annotations;
				} else {
					({ annotations, composeRefinements } = await askWithTools(options => ask(messages, options), { serverTools: llm.serverTools }, left));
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
				request.signal?.removeEventListener("abort", onAbort);
				await writer.close().catch(() => {});
			}
		})();

		waitUntil(pump);
		return new Response(readable, { status: 200, headers: SSE_HEADERS });
	};
}
