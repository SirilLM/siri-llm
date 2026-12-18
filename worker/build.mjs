import { mkdirSync } from "node:fs";
import { build } from "esbuild";

/**
 * 把 Cloudflare Worker 打包成单文件 ESM（worker/dist/cloudflare-worker.js），
 * 方便不想装 CLI 的用户直接复制粘贴到 Cloudflare Dashboard 在线部署。
 */
mkdirSync(new URL("./dist", import.meta.url), { recursive: true });
await build({
	entryPoints: [new URL("./cloudflare.mjs", import.meta.url).pathname],
	outfile: new URL("./dist/cloudflare-worker.js", import.meta.url).pathname,
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
	logLevel: "info",
});
