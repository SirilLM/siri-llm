import { secondsLeft } from "./budget.mjs";
import { askWithTools, converse } from "./chat.mjs";
import { BLANK_REFINEMENTS, composeSystem, splitCompose } from "./compose.mjs";
import { chatPrompts, resolveConfig } from "./config.mjs";
import { FEATURE_NAMES, identifyFeature, isEnabled } from "./features.mjs";
import { headerOf } from "./headers.mjs";
import { generateImage, publishImage } from "./image.mjs";
import { imageTasks, runImageTask } from "./image-tasks.mjs";
import { callModel, imageRejected } from "./llm.mjs";
import { complete, log, setLogLevel } from "./log.mjs";
import { notify } from "./notify.mjs";
import { APP, FIX_HINT } from "./platform.mjs";
import { recallConversation, rememberConversation } from "./session.mjs";
import { loadArgs } from "./settings.mjs";
import { IMAGE_GONE, SIRI_VISION_MODEL_ID, buildComposeBody, buildSiriBody, buildSiriImageBody, deriveSummary, describeShape, detectRequest, newSessionId, parseSiriRequest, sessionIdOf, stripImages } from "./siri.mjs";
import { loadImage, recordPass, recordRequest } from "./state.mjs";
import { buildStreamEnvelope, buildStreamForward, canStream, hostOf } from "./stream.mjs";
import { noVisionText, visionSummary } from "./vision.mjs";

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" };
/** 配置有问题、拿不到服务商网址时，continue_url 用千问官网 */
const FALLBACK_SITE = "https://m.qianwen.com/";

const reasonOf = error => error?.message ?? String(error);
/** 把几行字拼成一段，空的行去掉 */
const lines = (...parts) => parts.filter(Boolean).join("\n");
/** 请求失败时显示给用户的回答（显示在 Siri 的回答里，或写作工具的正文里）。hint 是原因后面补充的一行建议 */
const failure = (cfg, reason, hint = "") => ({ ok: false, kind: "text", text: lines("请求失败", `服务商：${cfg.label} · ${cfg.model}`, `原因：${reason}`, hint), error: reason });
/** 服务商说图片有问题时，提醒用户这个模型可能不能识图 */
const imageHint = error => (imageRejected(error) ? "提示：这个模型可能不能识图，请换一个能识图的模型。" : "");
/** 日志里怎么称呼这一类请求 */
const ACTION = { chat: "对话", compose: "创作", vision: "视觉" };

/**
 * 通知里能写的出错原因。通知可能显示在锁屏上，所以不写请求的内容：
 * JSON 解析错误的说明里会带上一段原文，只说「数据格式有误」；其余的截短。
 * @param {unknown} error 捕获到的错误
 * @returns {string} 一句话
 */
const safeReason = error => (error instanceof SyntaxError ? "数据格式有误" : reasonOf(error).slice(0, 80));

/**
 * 这条请求没有用上你的模型、原样交给了千问：弹一条通知告诉你。
 * @param {string} subtitle 一句话说明发生了什么
 * @param {string} body 补充说明
 */
const notifyPassThrough = (subtitle, body) => notify("Siri 大模型", subtitle, body);

/**
 * 读出请求里的消息，并判断是 Siri 对话还是写作工具里的「撰写」（见 detectRequest）。
 * @param {string|object|undefined} raw `$request.body`
 * @param {Record<string, string>|undefined} headers `$request.headers`（里面的 User-Agent 用来认是哪一类功能，见 features.mjs）
 * @returns {{messages:{role:string,parts:object[]}[],mode:"chat"|"compose",contentKey:string,feature:"chat"|"compose"|"vision"}|null} 消息和请求种类；不是预期的格式时返回 null
 */
function readRequest(raw, headers) {
	try {
		const body = typeof raw === "string" ? JSON.parse(raw) : raw;
		log.debug("Siri 请求结构：", JSON.stringify(describeShape(body)));
		const format = { ...detectRequest(body), feature: identifyFeature(headerOf(headers, "user-agent"), body) };
		// 只有 Siri 的话是语音转写出来的，才需要去掉「问千问」这类唤起说法；写作工具里是打字输入的要求，视觉智能是照片
		const messages = parseSiriRequest(body, { clean: format.feature === "chat" });
		return messages.length ? { messages, ...format } : null;
	} catch {
		return null;
	}
}

/**
 * 处理写作工具里的「撰写」：只请求模型写文字（不画图），回答按约定的格式拆成正文和三条修改建议。
 * @param {object} cfg resolveConfig 的成功结果
 * @param {object[]} messages 内部消息
 * @param {number} started 开始时间（毫秒），用来算还剩多少时间
 * @returns {Promise<{ok:boolean,kind:"text",text:string,refinements:string[],error?:string}>} 本次结果；失败时 text 是给用户看的说明
 */
async function compose(cfg, messages, started) {
	const input = cfg.vision ? messages : stripImages(messages);
	try {
		const reply = await callModel(cfg, input, { system: composeSystem(cfg.composePrompt), timeout: secondsLeft(started, cfg.timeout) });
		const { body, refinements } = splitCompose(reply.text);
		return body ? { ok: true, kind: "text", text: body, refinements } : { ...failure(cfg, "模型没有返回内容。"), refinements: BLANK_REFINEMENTS };
	} catch (error) {
		return { ...failure(cfg, reasonOf(error)), refinements: BLANK_REFINEMENTS };
	}
}

/**
 * 处理视觉智能（相机识图）：用户消息里只有一张照片。模型不能识图时直接说明、不去问模型；能识图就用视觉智能提示词，开启联网搜索时附带来源卡片（不画图）。
 * @param {object} cfg resolveConfig 的成功结果
 * @param {object[]} messages 内部消息
 * @param {number} started 开始时间（毫秒），用来算还剩多少时间
 * @returns {Promise<{ok:boolean,kind:"text",text:string,annotations?:object[],error?:string}>} 本次结果；失败时 text 是给用户看的说明
 */
async function see(cfg, messages, started) {
	if (!cfg.vision) return { ok: false, kind: "text", text: noVisionText(cfg), error: "当前模型不支持识图" };
	const left = () => secondsLeft(started, cfg.timeout);
	try {
		const reply = await askWithTools(options => callModel(cfg, messages, options), { serverTools: cfg.serverTools, system: cfg.visionPrompt }, left, log.warn);
		const text = reply.text.trim();
		return text ? { ok: true, kind: "text", text, ...(reply.annotations && { annotations: reply.annotations }) } : failure(cfg, "模型没有返回内容。");
	} catch (error) {
		return failure(cfg, reasonOf(error), imageHint(error));
	}
}

async function chat(cfg, messages, started) {
	try {
		return await converse({ ...cfg, ...chatPrompts(cfg) }, messages, {
			log,
			load: loadImage,
			latest: () => imageTasks(cfg.image)[0],
			generate: generateImage,
			runTask: runImageTask,
			left: () => secondsLeft(started, cfg.timeout),
			ask: (input, options) => callModel(cfg, input, options),
			publish: publishImage,
		});
	} catch (error) {
		return failure(cfg, reasonOf(error), imageHint(error));
	}
}

/**
 * 这条请求属于哪段会话、前文是什么。追问发往 /v1/sessions/<会话号>/responses，请求里只有新的一句话，
 * 前文要从自己存的对话里取回来，接在新的话前面；第一次提问就新开一个会话号。
 * @param {string|undefined} url `$request.url`
 * @param {object[]} asked 请求里的内部消息
 * @returns {{session:{id:string,resumed:boolean},messages:object[]}} 会话，以及要发给模型的完整消息
 */
function openSession(url, asked) {
	const id = sessionIdOf(url);
	if (!id) return { session: { id: newSessionId(), resumed: false }, messages: asked, hasHistory: false };
	// 请求里已经带着之前的回答，说明发来的就是完整的对话，不用再接
	const inline = asked.some(message => message.role === "assistant");
	const before = inline ? [] : recallConversation(id);
	const photos = before.flatMap(message => message.parts).filter(part => part.type === "image").length;
	if (before.length) log.info(`追问：带上前文 ${before.length} 条，照片 ${photos} 张`);
	else if (!inline) log.warn("追问：没找到这段对话的前文（已过期或没存下来），只按这一句回答");
	return { session: { id, resumed: true }, messages: [...before, ...asked], hasHistory: inline || before.length > 0 };
}

/**
 * 按请求种类把结果包成响应体：写作工具要 {body, refinements}，Siri 要文字或图片回答。
 * @param {{mode:"chat"|"compose",feature:string,contentKey:string,outcome:object,messages:object[],continueUrl:string,session:{id:string,resumed:boolean}}} options mode 是请求种类；contentKey 是请求要求的放正文的键；outcome 是本次结果；messages 用来取标题；session 是这条响应所属的会话
 * @returns {string} 完整的 SSE 文本
 */
function buildBody({ mode, feature, contentKey, outcome, messages, continueUrl, session }) {
	if (mode === "compose") return buildComposeBody({ text: outcome.text, refinements: outcome.refinements ?? BLANK_REFINEMENTS, contentKey, continueUrl, session });
	if (feature === "vision") return buildSiriBody({ text: outcome.text, continueUrl, summary: visionSummary(outcome.text), model: SIRI_VISION_MODEL_ID, session, annotations: outcome.annotations });
	const summary = deriveSummary(messages);
	return outcome.ok && outcome.kind === "image" ? buildSiriImageBody({ ...outcome.image, caption: outcome.text, summary, continueUrl, session }) : buildSiriBody({ text: outcome.text, continueUrl, summary, session, annotations: outcome.annotations });
}

/**
 * http-request 脚本入口：拦下 Siri 发往千问的请求，改调你配置的模型，再按千问的格式把结果交给 Siri。
 * 任何环节出错都保证只调用一次 `$done`：看不懂的请求原样放行（同时弹一条通知），其余错误显示在 Siri 的回答里。
 * @returns {Promise<void>} `$done` 被调用后结束
 */
export async function run() {
	let finished = false;
	const finish = payload => {
		if (finished) return;
		finished = true;
		complete(payload);
	};
	try {
		const args = loadArgs();
		setLogLevel(args.LogLevel);
		const request = readRequest(globalThis.$request?.body, globalThis.$request?.headers);
		if (!request) {
			log.warn("请求体不是预期的 Siri 格式，已原样放行");
			notifyPassThrough("请求格式看不懂，已交给千问", lines("这条请求不是预期的 Siri 对话，没有用你的模型。", "把日志等级调到 DEBUG 再问一次，日志里会有请求的结构。"));
			return finish({});
		}

		const { mode, contentKey, feature } = request;
		if (!isEnabled(args, feature)) {
			log.info(`${FEATURE_NAMES[feature]}已在设置里关闭，原样放行`);
			recordPass(feature);
			return finish({});
		}
		const { session, messages, hasHistory } = openSession(globalThis.$request?.url, request.messages);
		const cfg = resolveConfig(args);
		const continueUrl = cfg.site || FALLBACK_SITE;
		if (cfg.ok && canStream(cfg) && !(feature === "vision" && !cfg.vision)) {
			const envelope = buildStreamEnvelope({ cfg, feature, mode, contentKey, messages, session, hasHistory, continueUrl });
			recordRequest({ ok: true, kind: "text", feature, provider: cfg.provider, label: cfg.label, model: cfg.model, chars: 0, stream: true });
			log.info(`流式转发 ${ACTION[feature]} ${cfg.label} ${cfg.model} -> ${hostOf(cfg.stream.url)}`);
			return finish(buildStreamForward({ stream: cfg.stream, envelope }));
		}
		const started = Date.now();
		const outcome = cfg.ok ? await (mode === "compose" ? compose : feature === "vision" ? see : chat)(cfg, messages, started) : { ok: false, kind: "text", text: lines("还没配置好", `原因：${cfg.error}`, `处理：${FIX_HINT}`), error: cfg.error };
		const ms = Date.now() - started;
		recordRequest({ ok: outcome.ok, kind: outcome.kind, feature, provider: cfg.provider, label: cfg.label, model: cfg.model, ms, chars: outcome.text.length, error: outcome.error });
		log.info(`${outcome.kind === "image" ? "绘图" : ACTION[feature]} ${cfg.label ?? "-"} ${cfg.model ?? "-"} ${outcome.ok ? "成功" : `失败：${outcome.error}`} · ${ms} 毫秒 · ${outcome.text.length} 字`);

		if (outcome.ok) {
			// 模型看不见照片就不存：存了也用不上，还占着本地存储；生成图只存本地引用，供追问连续改图使用
			const talk = cfg.vision ? messages : stripImages(messages, IMAGE_GONE);
			const assistantParts = [{ type: "text", text: outcome.text }];
			if (outcome.kind === "image" && outcome.image?.id) assistantParts.push({ type: "image_ref", id: outcome.image.id, mime: outcome.image.mime });
			rememberConversation(session.id, [...talk, { role: "assistant", parts: assistantParts }]);
		}

		const body = buildBody({ mode, feature, contentKey, outcome, messages, continueUrl, session });
		finish({ response: { status: 200, headers: SSE_HEADERS, body } });
	} catch (error) {
		log.error(reasonOf(error));
		// 已经交出响应之后才出的错，请求并没有放行，不用通知
		if (!finished) notifyPassThrough("脚本出错，请求已交给千问", lines(`原因：${safeReason(error)}`, `详细情况看 ${APP} 的日志。`));
		finish({});
	}
}
