import { base64ToBytes } from "../bytes.mjs";
import { inspectImage, publishImage } from "../image.mjs";
import { random, sha256 } from "./crypto.mjs";
import { validPhoto } from "./photo.mjs";
import { phonePlan } from "./runtime.mjs";

const LAST = "SiriLLMDrawing";
const PENDING = "图片正在绘制，稍后说「查看刚才的图」，或在「模型 → 绘图桥接」点「查看最近一张」。";
const NETWORK = "绘图桥接连接中断，请检查网络并先查看最近一张，不要重复提交。";
const INVALID = "绘图桥接没有返回有效的图片或任务信息。";
const fail = text => { throw new Error(text); };

// 使用字符串构造正则，打包后中文会转为 ASCII 转义。
const PREFIX = /* @__PURE__ */ new RegExp("^(?:请)?(?:帮我|给我|麻烦你)?\\s*");
const LATEST = /* @__PURE__ */ new RegExp("^查看(?:刚才的图|最近一张(?:图|图片)?)[。！!？?]*$");
const COMMAND = /* @__PURE__ */ new RegExp("^(改图(?=[\\s，,:：把请将给换让去加改])|生图(?=[\\s，,:：])|画一[张幅个只]|(?:生成|绘制)一[张幅](?:图片|图像|照片|图)?)[\\s，,:：]*(.*)$", "s");

// 仅匹配当前用户消息开头的口令，不让对话模型决定何时向桥接发送内容。
export function imageCommand(message) {
	if (message?.role !== "user") return null;
	const text = message.parts.filter(p => p.type === "text").map(p => p.text).join("\n").trim();
	const command = text.replace(PREFIX, "");
	if (LATEST.test(command)) return { operation: "latest" };
	const match = COMMAND.exec(command);
	if (!match) return null;
	const photos = message.parts.filter(p => p.type === "image");
	return { operation: match[1] === "改图" ? "edit" : "generate", prompt: match[2].trim(), photos };
}

// 永远不复用 OpenAI 的令牌、浏览器 Cookie、其他服务商的密钥或自定义请求头。
function post(config, action, body, timeout) {
	return new Promise((resolve, reject) => {
		const error = message => reject(new Error(message));
		try {
			globalThis.$httpClient.post({
				url: config.baseURL + "/siri-image/v1/" + action,
				headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.key },
				body: JSON.stringify(body), timeout, "auto-redirect": false, "auto-cookie": false, insecure: false,
			}, (err, response, raw) => {
				if (err || !response) return error(NETWORK);
				const status = Number(response.status ?? response.statusCode);
				if ([401, 403].includes(status)) return error("绘图配对失败，请检查专用密钥。");
				if (status === 429) return error("绘图桥接正忙或达到频率限制，请稍后查看最近一张。");
				if (status === 404 && action === "result") return error("绘图结果不存在或已过期，结果只保留 15 分钟。");
				if (status === 413) return error("参考图过大，请压缩后再试。");
				if (status === 503) return error("请检查桥接机上的 Codex 是否已登录 ChatGPT。");
				if (![200, 202].includes(status) || typeof raw !== "string" || raw.length > 7_000_000) return error(INVALID);
				try {
					resolve({ status, data: JSON.parse(raw) });
				} catch {
					error(INVALID);
				}
			});
		} catch {
			error(NETWORK);
		}
	});
}

// 仅记住最近一次的随机任务号及账号/配对指纹，不能跨账号、跨桥接地址读取。
export async function runImageJob(config, accountId, { operation, prompt, photos = [] }, seconds) {
	const deadline = Date.now() + seconds * 1000;
	const tag = sha256(JSON.stringify([accountId, config.baseURL, config.key]));
	function active() {
		const current = phonePlan?.status();
		if (!accountId || current?.activeId !== accountId || !current.accounts.some(a => a.id === accountId && a.enabled)) fail("ChatGPT 账号已切换或退出，请刷新状态。");
	}
	async function request(action, body) {
		active();
		const remaining = Math.floor((deadline - Date.now()) / 1000);
		if (remaining < 1) fail(NETWORK);
		const result = await post(config, action, body, Math.min(remaining, 15));
		active();
		if (!result.data || typeof result.data !== "object") fail(INVALID);
		return result;
	}
	if (operation === "check") {
		const { status, data } = await request("check", {});
		if (status !== 200 || data.ok !== true) fail(INVALID);
		return { checked: true };
	}
	function last() {
		const raw = globalThis.$persistentStore.read(LAST);
		const [saved, id] = (raw || "").split(".");
		if (tag !== saved || !/^[a-f0-9]{32}$/.test(id)) fail("没有可取回的图片，请先画一张或随改图指令附一张照片。");
		return id;
	}
	async function result(id) {
		const { status, data } = await request("result", { id });
		if (data.id !== id) fail(INVALID);
		if (status === 202 && data.status === "pending") return { pending: true };
		if (data.status === "failed") fail("桥接机未能完成绘图，请检查订阅额度或更换描述。");
		if (status !== 200 || data.status !== "done" || typeof data.b64 !== "string" || data.b64.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data.b64)) fail(INVALID);
		const bytes = base64ToBytes(data.b64);
		const info = inspectImage(bytes);
		if (info.mime !== data.mime || !info.width || !info.height) fail(INVALID);
		return { ...info, size: bytes.length, b64: data.b64 };
	}
	if (operation === "latest") return result(last());
	if (!["generate", "edit"].includes(operation)) fail("请选择绘图操作。");
	if (!prompt || prompt.length > 2000) fail("请提供 1 到 2000 字的绘图描述。");
	let image;
	if (operation === "edit") {
		if (photos.length) {
			if (photos.length !== 1 || !validPhoto(photos[0])) fail("改图时请只附一张 JPEG、PNG 或静态 WebP 图片。");
			image = { mime: photos[0].mime, data: photos[0].data };
		} else {
			const previous = await result(last());
			if (previous.pending) fail("上一张图片还在绘制，请稍后再改图。");
			if (previous.size > 4 * 1024 * 1024) fail("上一张图片超过 4 MB，请压缩后作为附件改图。");
			image = { mime: previous.mime, data: previous.b64 };
		}
	} else if (photos.length) fail("使用照片作为参考时，请以「改图」开头。");
	const id = Array.from(base64ToBytes(random(16)), n => n.toString(16).padStart(2, "0")).join("");
	const previous = globalThis.$persistentStore.read(LAST) || "";
	const ticket = tag + "." + id;
	// 提交之前记下任务号。连接丢失时可主动查询，绝不自动重发生图。
	if (!globalThis.$persistentStore.write(ticket, LAST)) fail("无法在本机保存绘图任务。");
	try {
		const accepted = await request("jobs", { id, prompt, image });
		if (accepted.status !== 202 || accepted.data.id !== id || accepted.data.status !== "pending") fail(INVALID);
	} catch (error) {
		if (error.message !== NETWORK && globalThis.$persistentStore.read(LAST) === ticket) globalThis.$persistentStore.write(previous, LAST);
		throw error;
	}
	image = null;
	while (Date.now() < deadline - 3500) {
		const value = await result(id);
		if (!value.pending || typeof setTimeout !== "function") return value;
		await new Promise(resolve => setTimeout(resolve, 2500));
	}
	return { pending: true };
}

export async function siriImageJob(cfg, command) {
	try {
		if (!cfg.image.ok) fail(cfg.image.error);
		const result = await runImageJob(cfg.image, cfg.accountId, command, Math.min(90, cfg.timeout));
		if (result.pending) return { ok: true, kind: "text", text: PENDING };
		return { ok: true, kind: "image", text: "图片已完成。", image: { ...publishImage(base64ToBytes(result.b64)), prompt: command.prompt || "最近一张图" } };
	} catch (error) {
		return { ok: false, kind: "image", text: "绘图失败\n" + error.message, error: error.message };
	}
}
