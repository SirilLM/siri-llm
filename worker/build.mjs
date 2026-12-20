import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * 把 Cloudflare Worker 打包成单文件 ESM（worker/dist/cloudflare-worker.js），
 * 方便不想装 CLI 的用户直接复制粘贴到 Cloudflare Dashboard 在线部署。
 */
const { outputFiles } = await build({
	entryPoints: [fileURLToPath(new URL("./cloudflare.mjs", import.meta.url))],
	write: false,
	bundle: true,
	format: "esm",
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
});

export const workerCode = outputFiles[0].text;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	mkdirSync(new URL("./dist", import.meta.url), { recursive: true });
	writeFileSync(new URL("./dist/cloudflare-worker.js", import.meta.url), workerCode);
}
