import { base64ToBytes } from "./bytes.mjs";
import { resolveStreamConfig } from "./config.mjs";
import { complete, log, setLogLevel } from "./log.mjs";
import { loadArgs } from "./settings.mjs";
import { loadImage } from "./state.mjs";
import { buildStreamImageForward, canStream, hostOf } from "./stream.mjs";

/** 返回给 Surge 的 404 内容（binary-body-mode 下响应体要是字节） */
const NOT_FOUND = Uint8Array.from("Not Found", char => char.charCodeAt(0));

/**
 * http-request 脚本入口：Siri 来取我们生成的图片时，先从本地存储返回；
 * 本地没有且开启了流式服务时，把取图请求透明转发到流式 Worker 缓存，让代理内核直接流回字节。
 * @returns {void}
 */
export function run() {
	try {
		const args = loadArgs();
		setLogLevel(args.LogLevel);
		const match = /\/(([0-9a-f]+)\.(?:png|jpg|webp))(?:\?.*)?$/.exec(globalThis.$request?.url ?? "");
		const file = match?.[1];
		const id = match?.[2];
		const image = id ? loadImage(id) : null;
		if (!image) {
			const stream = resolveStreamConfig(args);
			if (file && canStream({ stream })) {
				log.info(`流式图片转发 ${file} -> ${hostOf(stream.url)}`);
				return complete(buildStreamImageForward({ stream, requestHeaders: globalThis.$request?.headers, file }));
			}
			log.warn(`本地没有这张图片：${id ?? "地址格式不对"}`);
			return complete({ response: { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: NOT_FOUND } });
		}
		const bytes = base64ToBytes(image.b64);
		log.info(`返回本地图片 ${id} · ${bytes.length} 字节`);
		complete({ response: { status: 200, headers: { "Content-Type": image.mime, "Cache-Control": "public, max-age=86400" }, body: bytes } });
	} catch (error) {
		log.error(error?.message ?? error);
		complete({});
	}
}
