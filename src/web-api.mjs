import { describeAccount } from "./account.mjs";
import { ARGUMENTS } from "./arguments.mjs";
import { cachedBalance, getBalance, supportsBalance } from "./balance.mjs";
import { secondsLeft } from "./budget.mjs";
import { bytesToBase64 } from "./bytes.mjs";
import { deployCloudflareWorker, readCfToken, saveCfToken } from "./cf-deploy.mjs";
import { DEFAULT_COMPOSE_PROMPT } from "./compose.mjs";
import { TIMEOUT, defaultSystemPrompt, maskKey, resolveConfig, resolveImageConfig, resolveStreamConfig } from "./config.mjs";
import { STREAM_PROTOCOL_VERSION, USER_AGENT } from "./constants.mjs";
import { CUSTOM_FIELDS, FORMATS, MAX_CUSTOM, TEMPLATES, customName, parseIds, parseProviderId } from "./custom.mjs";
import { $app, fetch } from "./deps.mjs";
import { describeFeatures } from "./features.mjs";
import { generateImage, inspectImage } from "./image.mjs";
import { imageTasks, pendingText, runImageTask, taskScope, validTaskId } from "./image-tasks.mjs";
import { failureText } from "./llm.mjs";
import { isChatModel, listModelsWithMeta } from "./models.mjs";
import { describeEntry, describeTest } from "./panel.mjs";
import { DEFAULT_PROVIDER, PROVIDERS, resolveProviderName } from "./providers.mjs";
import { clearSettings, loadArgs, readSettings, saveSettings } from "./settings.mjs";
import { SETTING_NAMES, isSettingName, normalizeValues } from "./settings-rules.mjs";
import { readState, recordTest, resetStats } from "./state.mjs";
import { canStream, streamSessionKey } from "./stream.mjs";
import { testModel } from "./test-model.mjs";
import { THINKING_CATALOG } from "./thinking.mjs";
import { isGeminiURL, normalizeStreamURL } from "./urls.mjs";
import { DEFAULT_VISION_PROMPT } from "./vision.mjs";

/**
 * 设置面板的后端接口。每个操作是一个函数：收到一份 JSON，返回一份 JSON。
 * 面板里改了还没保存的值（草稿）会随「测试」「列出模型」一起提交，盖在已保存的设置上使用，
 * 所以可以先试、试好了再保存。密钥只进不出：接口永远不会把已保存的密钥发回面板。
 */

/** 各个操作最多等多少秒。浏览器等不到数据超过一分钟就会放弃，所以都要比 60 小 */
const WAIT = { test: 50, models: 15, draw: 55, balance: 8, stream: 10, deploy: 50 };
/** 可能被 OpenAI / Claude / Gemini 地区限制的常见边缘机房代码 */
const RESTRICTED_REGIONS = /^(?:HKG|MAC|CHN|SZX|SHA|BJS|CAN|PVG|PEK)$/i;
const DRAW_PROMPT = "a baby penguin on an ice floe, flat illustration";
/** 版本号：打包时由 esbuild 换成 package.json 里的值（见 bundle-options.mjs）；直接运行源码（测试、本地预览）时没有，面板里显示「开发版」 */
const VERSION = typeof __SIRI_LLM_VERSION__ === "undefined" ? "" : __SIRI_LLM_VERSION__;

/** 请求有问题（令牌不对、内容不合规矩）。message 直接给用户看，status 是 HTTP 状态码 */
export class ApiError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

/**
 * 配置错误的说明里带着模块参数名，如「Grok 的密钥（GrokKey）没填」。在面板里这个括号没用，去掉。
 * 括号用 Unicode 转义写，保证打包后的脚本全是 ASCII。
 * @param {string} text 错误说明
 * @returns {string} 去掉括号里参数名的说明
 */
const plain = text => text.replace(/\uff08[A-Za-z]+\uff09/g, "");

/** 模块和面板共用默认值，打包时省略模块的参数说明。 */
const DEFAULTS = Object.fromEntries(ARGUMENTS.map(({ name, value }) => [name, value]));
/** 存密钥的那些参数：值不会出现在任何响应里 */
const SECRET_NAMES = new Set([...Object.values(PROVIDERS).map(({ arg }) => `${arg}Key`), "StreamToken"]);

/**
 * 给前端用的服务商清单。
 * @returns {{id:string,label:string,arg:string,format:string,model:string,relay:boolean,balance:boolean,image:{model:string}|null}[]} 服务商
 */
const describeProviders = () =>
	Object.entries(PROVIDERS).map(([id, { label, arg, format, model, image }]) => ({ id, label, arg, format, model, relay: id === "relay", balance: supportsBalance({ provider: id }), image: image ? { model: image.model } : null }));

/**
 * 把配置的结果整理成给前端看的一小段（不含密钥）。
 * @param {object} cfg resolveConfig 的结果
 * @param {object|null} image resolveImageConfig 的结果（对话配置不完整时 cfg 里没有它，所以单独传）
 * @returns {{ok:boolean,error?:string,label?:string,model?:string,image:null|{ok:boolean,label?:string,model?:string,error?:string}}} 概况
 */
function summarize(cfg, image, stream) {
	return {
		ok: cfg.ok,
		...(cfg.ok ? {} : { error: plain(cfg.error) }),
		label: cfg.label,
		model: cfg.model,
		image: image === null ? null : image.ok ? { ok: true, label: image.label, model: image.model } : { ok: false, error: plain(image.error) },
		stream: stream ? { enabled: canStream({ stream }) } : null,
	};
}

/**
 * 面板需要的全部信息：当前生效的设置（密钥只给遮蔽后的样子）、服务商清单、内置提示词、运行状态。
 * @returns {object} 一份 JSON
 */
export function buildView() {
	const args = loadArgs();
	const cfg = resolveConfig(args);
	const stream = resolveStreamConfig(args);
	const image = resolveImageConfig(args);
	const features = describeFeatures(args);
	const state = readState();
	const values = {};
	const secrets = {};
	for (const name of SETTING_NAMES) {
		if (name === "CustomIds") continue;
		if (SECRET_NAMES.has(name)) {
			const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
			// 只给前端「有没有填」和遮住的样子；太短的密钥连遮住的样子也不给
			secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
		} else {
			values[name] = args[name] ?? DEFAULTS[name] ?? "";
		}
	}
	// 别名和大小写规范成面板里下拉选项的写法
	values.Provider = resolveProviderName(args.Provider || DEFAULT_PROVIDER) ?? values.Provider;
	values.ImageProvider = resolveProviderName(args.ImageProvider ?? "") ?? values.ImageProvider;
	const format = String(values.RelayFormat ?? "").toLowerCase();
	values.RelayFormat = format === "claude" ? "anthropic" : format || "openai";
	// 开关统一成 1 / 0（接管项没填、填空都是打开；联网搜索只有填 1 才是打开）
	for (const item of features) values[item.arg] = item.enabled ? "1" : "0";
	values.WebSearch = args.WebSearch === "1" ? "1" : "0";
	values.EnableStream = canStream({ stream }) ? "1" : "0";
	const cfKey = readCfToken();
	secrets.CloudflareToken = cfKey ? { hint: cfKey.length > 12 ? maskKey(cfKey) : "" } : null;
	// 自定义服务商：编号清单和每一份的设置；密钥和上面一样，只给「有没有填」和遮住的样子
	const customIds = parseIds(args.CustomIds);
	values.CustomIds = customIds.join(",");
	for (const id of customIds) {
		for (const field of CUSTOM_FIELDS) {
			const name = customName(id, field);
			if (field === "Key") {
				const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
				secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
			} else values[name] = args[name] ?? "";
		}
	}

	const balance = cfg.ok ? cachedBalance(cfg) : undefined;
	const test = state.test?.provider === cfg.provider && state.test?.model === cfg.model ? state.test : null;
	const records = Array.isArray(state.history) ? state.history : [];
	const finished = records.filter(entry => entry.ok === true && typeof entry.ms === "number");
	const total = (state.ok ?? 0) + (state.fail ?? 0);
	const stats = {
		ok: state.ok ?? 0,
		fail: state.fail ?? 0,
		passed: state.passed ?? 0,
		total,
		rate: total ? Math.round(((state.ok ?? 0) / total) * 100) : null,
		average: finished.length ? `${(finished.reduce((sum, entry) => sum + entry.ms, 0) / finished.length / 1000).toFixed(1)} 秒` : "",
	};
	return {
		ok: true,
		version: VERSION,
		values,
		secrets,
		saved: Object.keys(readSettings()),
		providers: describeProviders(),
		builtin: { plain: defaultSystemPrompt(false), draw: defaultSystemPrompt(true), compose: DEFAULT_COMPOSE_PROMPT, vision: DEFAULT_VISION_PROMPT },
		limits: { timeout: TIMEOUT, custom: MAX_CUSTOM },
		defaults: { userAgent: USER_AGENT },
		formats: FORMATS,
		customFields: CUSTOM_FIELDS,
		templates: TEMPLATES,
		thinkingCatalog: THINKING_CATALOG,
		features,
		stats,
		imageTasks: imageTasks(image),
		history: records.map(describeEntry),
		config: summarize(cfg, image, stream),
		status: {
			test: test ? describeTest(test) : "",
			testOk: test ? test.ok : null,
			balance: balance ?? null,
			balanceSupported: cfg.ok && supportsBalance(cfg),
			accountName: describeAccount(cfg, balance),
		},
	};
}

/**
 * 把面板里还没保存的修改盖在当前设置上，得到「现在保存会是什么样」的参数。
 * @param {unknown} values 草稿：名称 → 用户填的文字
 * @returns {Record<string, string>} 参数
 * @throws {ApiError} 草稿里有不合规矩的值时
 */
function draftArgs(values) {
	const { values: clean, errors } = normalizeValues(values ?? {});
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	const args = loadArgs();
	checkStreamAddress(args, clean);
	return { ...args, ...clean };
}

/**
 * 列模型之前，给「必填但还没填的模型名」补一个占位。自建中转没有默认模型名，
 * 不补的话，用户想先看看有哪些模型再选，却被「模型名称没填」挡住了。
 * @param {Record<string, string>} args 参数
 * @returns {Record<string, string>} 补了占位的参数
 */
function withPlaceholderModels(args) {
	const patch = {};
	const chat = resolveProviderName(args.Provider || DEFAULT_PROVIDER);
	const customId = chat && parseProviderId(chat);
	if (customId) {
		if (!args[customName(customId, "Model")]) patch[customName(customId, "Model")] = "-";
	} else if (chat && !PROVIDERS[chat].model && !args[`${PROVIDERS[chat].arg}Model`]) patch[`${PROVIDERS[chat].arg}Model`] = "-";
	const image = resolveProviderName(args.ImageProvider ?? "");
	const imageDefault = image && !parseProviderId(image) ? PROVIDERS[image].image?.model : "";
	if (image && !imageDefault && !args.ImageModel) patch.ImageModel = "-";
	return { ...args, ...patch };
}

// 更换服务地址时，不能把原来的令牌发给新地址（包括保存前的测试）。
function checkStreamAddress(args, values) {
	if (values.StreamURL !== undefined && values.StreamURL !== normalizeStreamURL(args.StreamURL ?? "") && !("StreamToken" in values)) values.StreamToken = "";
}

/**
 * 保存设置。
 * @param {{set?:Record<string,string>,remove?:string[]}} body set 是改过的项；remove 是要删掉的项（删掉后这一项重新用模块参数）
 * @returns {object} 保存后的面板信息
 * @throws {ApiError} 有不合规矩的值时（一项都不保存）
 */
async function save({ set = {}, remove = [] }) {
	const { values, errors } = normalizeValues(set);
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	if (!Array.isArray(remove) || remove.some(name => !isSettingName(name))) throw new ApiError("要恢复的设置项不对。");
	if (remove.includes("StreamURL") !== remove.includes("StreamToken")) throw new ApiError("请一起恢复流式地址和访问令牌。");
	const changed = "StreamURL" in values || "StreamToken" in values;
	const args = loadArgs();
	checkStreamAddress(args, values);
	const stream = resolveStreamConfig({ ...args, ...values });
	if (values.EnableStream === "1" && !stream) throw new ApiError("启用流式需要服务地址和访问令牌。");
	const verify = changed && values.EnableStream !== "0" && $app !== "Quantumult X";
	if (changed) values.EnableStream = "0";
	saveSettings({ set: values, remove });
	if (!verify) return buildView();

	const check = await streamTest({});
	const current = resolveStreamConfig(loadArgs());
	if (check.ok && current && current.url === stream?.url && current.token === stream.token) saveSettings({ set: { EnableStream: "1" } });
	if (!check.ok) check.error += " 未自动开启。";
	return { ...buildView(), streamCheck: check };
}

/**
 * 用草稿里的设置问模型一句话，并记下结果（Surge 里的面板也会显示）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是要问的话，不填就问 pong
 * @returns {Promise<object>} { ok, label, model, ms, reply | error }
 */
async function test({ values, prompt }) {
	const cfg = resolveConfig(draftArgs(values));
	if (!cfg.ok) return { ok: false, error: plain(cfg.error) };
	const text = typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "";
	const { reply, sources, ...result } = await testModel(cfg, { ...(text && { text }), timeout: Math.min(cfg.timeout, WAIT.test) });
	recordTest(result);
	return { ok: result.ok, label: cfg.label, model: cfg.model, ms: result.ms, ...(result.ok ? { reply, ...(sources && { sources }) } : { error: result.error }) };
}

/**
 * 向服务商要模型列表，让面板里可以直接选。
 * @param {{values?:object,target?:"chat"|"image"}} body values 是草稿；target 是给对话还是给绘图选
 * @returns {Promise<object>} { ok, models, hidden } 或 { ok: false, error }。选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）放在 hidden 里，其余在 models 里；选绘图模型时全在 models 里
 */
async function models({ values, target }) {
	const args = withPlaceholderModels(draftArgs(values));
	let source;
	if (target === "image") {
		const image = resolveImageConfig(args);
		if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
		if (!image.ok) return { ok: false, error: plain(image.error) };
		// Google 地址走原生 Gemini 模型列表，其余画图接口走 OpenAI 风格
		source = { ...image, format: isGeminiURL(image.baseURL) ? "gemini" : "openai", ...(args.Policy && { policy: args.Policy }) };
	} else {
		source = resolveConfig(args);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	}
	try {
		const { models: all, meta } = await listModelsWithMeta(source, { timeout: WAIT.models });
		const extra = Object.keys(meta).length > 0 ? { meta } : {};
		return target === "image" ? { ok: true, models: all, hidden: [], ...extra } : { ok: true, models: all.filter(isChatModel), hidden: all.filter(id => !isChatModel(id)), ...extra };
	} catch (error) {
		return { ok: false, error: failureText(error) };
	}
}

// 仅在用户点「取回流式任务」时读取任务号，再由本机按当前服务地址查询，不发送绘图密钥。
async function latestStreamTask(image, policy) {
	const stream = resolveStreamConfig(loadArgs());
	if (!image.protocol || !canStream({ stream })) throw new Error("请先启用流式和异步绘图。");
	const response = await fetch({
		url: stream.url + "/v1/image-task", method: "POST", timeout: WAIT.stream,
		headers: { "Content-Type": "application/json", Authorization: "Bearer " + stream.token },
		body: JSON.stringify({ sessionKey: streamSessionKey(), scope: taskScope(image) }),
		...(policy && { policy }),
	});
	if (response.status !== 200) throw new Error("读取流式任务失败，HTTP " + response.status);
	const { task } = JSON.parse(response.body);
	if (!validTaskId(task?.id)) throw new Error("当前服务没有可取回的流式任务。");
	return { id: task.id, created: task.created };
}

/**
 * 用草稿里的设置画一张图（测试绘图）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是画图的描述，不填就画一只小企鹅
 * @returns {Promise<object>} { ok, label, model, ms, mime, width, height, size, b64 | error }
 */
async function draw({ values, prompt, taskId, streamTask }) {
	const args = draftArgs(values);
	const image = resolveImageConfig(args);
	if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
	if (!image.ok) return { ok: false, error: plain(image.error) };
	const text = (typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "") || DRAW_PROMPT;
	const started = Date.now();
	const base = { label: image.label, model: image.model };
	try {
		const existing = streamTask ? await latestStreamTask(image, args.Policy) : undefined;
		const options = { timeout: streamTask ? secondsLeft(started, WAIT.draw) : WAIT.draw, policy: args.Policy };
		if (taskId !== undefined && !image.protocol) throw new Error("请先选择原来的异步绘图协议。");
		const bytes = image.protocol ? await runImageTask(image, { ...options, prompt: text, id: taskId, existing }) : await generateImage(image, text, options);
		if (!bytes) return { ok: true, pending: true, message: pendingText, tasks: imageTasks(image) };
		// 和 Siri 里画图走同样的检查，面板上能看到的才是真正能用的
		const info = inspectImage(bytes);
		return { ok: true, ...base, tasks: imageTasks(image), ms: Date.now() - started, mime: info.mime, width: info.width, height: info.height, size: bytes.length, b64: bytesToBase64(bytes) };
	} catch (error) {
		return { ok: false, ...base, tasks: imageTasks(image), ms: Date.now() - started, error: failureText(error) };
	}
}

/**
 * 重新查一次余额（忽略缓存）。
 * @returns {Promise<{ok:true,balance:string|null,accountName?:string}>} balance 为 null 表示这家查不了或没查到
 */
async function balance() {
	const cfg = resolveConfig(loadArgs());
	if (!cfg.ok || !supportsBalance(cfg)) return { ok: true, balance: null };
	const text = await getBalance(cfg, { force: true, timeout: WAIT.balance });
	return { ok: true, balance: text ?? null, accountName: describeAccount(cfg, text) };
}

/** 探测流式 Worker 健康状态、延迟、边缘节点与存储类型（供「测试流式」与「一键部署」共用） */
async function probeStreamHealth({ url, token, policy, timeout }) {
	const started = Date.now();
	let response;
	try {
		response = await fetch({
			url: `${url}/health`,
			method: "GET",
			headers: { Accept: "application/json", "User-Agent": USER_AGENT, Authorization: "Bearer " + token },
			timeout,
			...(policy && { policy }),
		});
	} catch (error) {
		const raw = failureText(error);
		const msg = /handshake failure|TLSError|SSL handshake|0A000410/i.test(raw)
			? "TLS 握手失败：新 workers.dev 证书约需 1-3 分钟，请稍后重试；确认 *.workers.dev 走美/日/新节点且 CF 邮箱已验证。"
			: `连不上流式服务：${raw}`;
		return { ok: false, ms: Date.now() - started, error: msg };
	}
	const ms = Date.now() - started;
	if (response.status === 401 || response.status === 403) return { ok: false, ms, error: `流式令牌不对（HTTP ${response.status}）。` };
	if (response.status < 200 || response.status >= 300) return { ok: false, ms, error: `流式服务 HTTP ${response.status}。` };
	let data;
	try {
		data = JSON.parse(typeof response.body === "string" ? response.body : "");
	} catch {
		return { ok: false, ms, error: "健康检查返回非 JSON，请检查地址。" };
	}
	if (!data?.ok) return { ok: false, ms, error: "健康检查未通过。" };
	const region = typeof data.region === "string" ? data.region : "";
	const storage = typeof data.storage === "string" ? data.storage : "";
	const version = Number(data.v) || 0;
	const notes = [];
	if (version !== STREAM_PROTOCOL_VERSION) return { ok: false, ms, error: "流式协议版本不一致，请更新 Worker。" };
	if (region && RESTRICTED_REGIONS.test(region)) notes.push(`命中受限地区节点（${region}），建议让流式域名走美/日/新节点。`);
	return { ok: true, ms, version, region, storage, ...(notes.length && { warning: notes.join("\n") }) };
}

/**
 * 用草稿里的设置测试流式 Worker 是否连通、令牌是否正确，以及命中的边缘节点地区。
 * @param {{values?:object}} body values 是草稿
 * @returns {Promise<object>} { ok, ms, version, region, storage, warning } 或 { ok: false, error }
 */
async function streamTest({ values }) {
	const args = draftArgs(values);
	const stream = resolveStreamConfig(args);
	if (!stream) return { ok: false, error: "请填写服务地址和访问令牌。" };
	return probeStreamHealth({ url: stream.url, token: stream.token, policy: args.Policy, timeout: WAIT.stream });
}

/**
 * 在用户自己的 Cloudflare 账号下一键部署流式 Worker，并自动写入并启用本地流式配置。
 * 部署成功后在本机保存 Cloudflare API 令牌，面板只显示遮罩。
 * @param {{cfToken?:string,accountId?:string,scriptName?:string,values?:object}} body 参数
 * @returns {Promise<object>} 部署结果（成功时含刷新后的 view，不含任何令牌明文）
 */
async function streamDeploy({ cfToken, accountId, scriptName, clearToken, values }) {
	if (clearToken) {
		saveCfToken("");
		return { ok: true, view: buildView() };
	}
	const args = draftArgs(values);
	const resolvedToken = String(cfToken ?? "").trim() || readCfToken();
	const started = Date.now();
	const deployed = await deployCloudflareWorker({
		cfToken: resolvedToken,
		accountId,
		scriptName,
		current: resolveStreamConfig(loadArgs()),
		policy: args.Policy ?? "",
		timeout: WAIT.deploy,
	});
	if (!deployed.ok) return { ok: false, ms: Date.now() - started, error: deployed.error };

	saveCfToken(resolvedToken);
	const probe = await probeStreamHealth({ url: deployed.url, token: deployed.streamToken, policy: args.Policy, timeout: 6 });
	saveSettings({ set: { EnableStream: probe.ok ? "1" : "0", StreamURL: deployed.url, StreamToken: deployed.streamToken } });
	if (!probe.ok) probe.error = "未自动开启，" + probe.error;
	if (probe.ok && deployed.storage !== "durable-object") probe.warning = [probe.warning, "内存缓存无法保证跨节点追问。"].filter(Boolean).join("\n");
	return { ok: true, view: buildView(), streamCheck: probe };
}

const ACTIONS = {
	state: () => buildView(),
	save,
	test,
	models,
	draw,
	balance,
	"stream-test": streamTest,
	"stream-deploy": streamDeploy,
	/** 清掉面板里保存的设置，改回用模块参数（自定义服务商没有模块参数可退，保留） */
	reset: () => {
		clearSettings({ keepCustom: true });
		return buildView();
	},
	/** 清除累计次数、最近一次请求和测试结果 */
	"clear-stats": () => {
		resetStats();
		return buildView();
	},
};

/** 面板能调用的全部操作名 */
export const ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));

/**
 * 处理一次面板接口请求。
 * @param {string} action 操作名，如 save
 * @param {string|undefined} rawBody 请求体（JSON 文本）
 * @returns {Promise<object>} 响应内容（JSON）
 * @throws {ApiError} 操作不存在、请求体不是 JSON、值不合规矩时
 */
export async function handleApi(action, rawBody) {
	const handler = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
	if (!handler) throw new ApiError("没有这个操作。", 404);
	let body = {};
	if (rawBody) {
		try {
			body = JSON.parse(rawBody);
		} catch {
			throw new ApiError("提交的内容不是 JSON。");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("提交的内容格式不对。");
	}
	return handler(body);
}
