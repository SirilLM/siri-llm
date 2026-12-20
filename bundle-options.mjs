import { readFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { transform } from "esbuild";
import { ARGUMENTS } from "./src/arguments.mjs";
import { client } from "./src/web-client.mjs";
import { STYLE } from "./src/web-style.mjs";
import { workerCode } from "./worker/build.mjs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
// 与手动部署共用一份构建结果。只有打开网页或部署时才解压相应内容。
const pack = text => JSON.stringify(deflateRawSync(text, { level: 9 }).toString("base64"));
const { code } = await transform(client.toString(), { minify: true, target: "es2022" });

/**
 * esbuild 打包选项。build.mjs 和测试共用，保证测试跑的就是最终发布的那份代码。
 * 输出到 dist/，每个入口一个文件：SiriLLM.request.js、SiriLLM.account.js、SiriLLM.image.js、SiriLLM.panel.js、SiriLLM.web.js。
 */
export const bundleOptions = {
	entryPoints: {
		"SiriLLM.request": "src/request.entry.mjs",
		"SiriLLM.account": "src/account.entry.mjs",
		"SiriLLM.image": "src/image.entry.mjs",
		"SiriLLM.panel": "src/panel.entry.mjs",
		"SiriLLM.web": "src/web.entry.mjs",
	},
	outdir: "dist",
	bundle: true,
	// Surge 把脚本当普通脚本执行（不是 ES 模块），所以打成自执行函数
	format: "iife",
	// 取 util 的通用入口，不会带进 Node 专用的 node-fetch
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
	// 固定严格模式，产物不随上级目录里的 tsconfig 变
	tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
	define: {
		__SIRI_LLM_VERSION__: JSON.stringify(version),
		__SIRI_FIELDS__: JSON.stringify(JSON.stringify(ARGUMENTS.map(({ name, value }) => ({ name, value })))),
		__SIRI_CLIENT__: pack(code),
		__SIRI_STYLE__: pack(STYLE),
		__SIRI_WORKER__: pack(workerCode),
	},
};
