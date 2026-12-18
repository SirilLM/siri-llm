import { createWorkerHandler } from "./core.mjs";
import { createMemoryStore } from "./store.mjs";

/**
 * Vercel Edge Function 入口：显式锁定东京 / 新加坡 / 美西节点，避开香港地区调 OpenAI / Claude / Gemini 的 403 限制。
 * 可选环境变量：STREAM_TOKEN（访问令牌）。
 */
export const config = {
	runtime: "edge",
	regions: ["hnd1", "sin1", "sfo1"],
};

const handle = createWorkerHandler({ store: createMemoryStore() });

export default function vercelHandler(request, ctx) {
	return handle(request, {
		token: globalThis.process?.env?.STREAM_TOKEN ?? "",
		region: globalThis.process?.env?.VERCEL_REGION ?? "edge",
		waitUntil: typeof ctx?.waitUntil === "function" ? p => ctx.waitUntil(p) : undefined,
	});
}
