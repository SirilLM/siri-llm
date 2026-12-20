import { IMAGE_TOOL, canEditImages, sourceImages } from "./image.mjs";
import { isImageQuery, pendingText } from "./image-tasks.mjs";
import { SEARCH_TOOL, UpstreamError, failureText, toolsRejected } from "./llm.mjs";
import { stripImages, userText } from "./siri.mjs";

/** 画图、联网或工具降级都使用同一个请求的剩余时间。 */
export const MIN_SECONDS = 5;
const TIME_HINT = "等待时间不够了，请把 Timeout 调大一些。";
const answer = (text, annotations) => ({ ok: true, kind: "text", text, ...(annotations?.length && { annotations }) });

/** 上游明确拒绝工具时，先去掉联网，再退到普通对话。 */
export async function askWithTools(ask, { tools, serverTools, system }, left, warn) {
	const steps = [{ tools, serverTools }];
	if (tools && serverTools) steps.push({ tools });
	if (tools || serverTools) steps.push({});
	for (const [index, step] of steps.entries()) {
		try {
			return await ask({ ...step, system, timeout: left() });
		} catch (error) {
			if (index === steps.length - 1 || !toolsRejected(error) || left() < MIN_SECONDS) throw error;
			warn?.(steps[index + 1].tools ? "上游不接受联网搜索工具，这次不联网（画图照常）" : "模型或中转不支持工具调用，改用普通对话（不能画图，也不能联网搜索）");
		}
	}
}

/** 本地和流式共用工具路由、改图授权和绘图协议。调用端提供模型读写、图片存取和进度输出。 */
export async function converse(cfg, messages, { left, ask, load, publish, progress, generate, runTask, latest, log }) {
	const { image } = cfg;
	const retrieve = image?.protocol && isImageQuery(userText(messages));
	let prompt, caption, task, images;
	if (retrieve) {
		task = await latest();
		if (!task) return answer("当前服务没有可取回的绘图任务。");
		prompt = "取回图片";
		caption = "这是刚才的图片。";
	} else {
		const input = cfg.vision ? messages : stripImages(messages);
		const query = options => askWithTools(step => ask(input, step), options, left, log?.warn);
		const split = Boolean(image?.ok && cfg.toolsExclusive && cfg.serverTools);
		const tools = image?.ok ? (split ? [IMAGE_TOOL, SEARCH_TOOL] : [IMAGE_TOOL]) : undefined;
		let reply = await query({
			tools,
			serverTools: split ? undefined : cfg.serverTools,
			system: cfg.system,
		});
		const draw = tools && reply.toolCalls.find(item => item.name === IMAGE_TOOL.name);
		if (!draw) {
			if (split && reply.toolCalls.some(item => item.name === SEARCH_TOOL.name)) {
				if (left() >= MIN_SECONDS) {
					log?.info("联网意图：本次改用服务端联网搜索");
					reply = await query({ serverTools: cfg.serverTools, system: cfg.searchSystem ?? cfg.system });
				} else if (!reply.text.trim()) throw new UpstreamError(TIME_HINT);
			}
			if (!reply.text.trim()) throw new UpstreamError("模型没有返回内容。");
			return answer(reply.text.trim(), reply.annotations);
		}

		prompt = String(draw.arguments?.prompt ?? "").trim() || userText(messages);
		caption = String(draw.arguments?.caption ?? "").trim() || reply.text.trim() || prompt;
		const photo = messages.at(-1)?.parts.some(part => part.type === "image");
		const previous = messages.at(-2);
		const generated = previous?.role === "assistant" && previous.parts.some(part => part.type === "image_ref");
		const useInput = draw.arguments?.use_input_images;
		if (useInput === true || (useInput !== false && (photo || generated) && canEditImages(image))) images = await sourceImages(messages, load);
	}

	try {
		if (!prompt) throw new UpstreamError("模型没有给出画图的描述。");
		if (left() < MIN_SECONDS) throw new UpstreamError(TIME_HINT);
		if (!image.protocol) await progress?.(prompt);
		const options = { timeout: left(), policy: cfg.policy };
		const pending = image.protocol ? runTask(image, { ...options, images, prompt, existing: task }) : generate(image, prompt, { ...options, images });
		images = null;
		const bytes = await pending;
		if (!bytes) return answer(pendingText);
		if (image.protocol) await progress?.(prompt);
		return { ok: true, kind: "image", text: caption, image: { ...(await publish(bytes)), prompt } };
	} catch (error) {
		const reason = failureText(error);
		return { ok: false, kind: "image", text: "画图失败\n绘图：" + image.label + " · " + image.model + "\n原因：" + reason, error: reason };
	}
}
