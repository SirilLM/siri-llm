import { writeFileSync } from "node:fs";
import { build } from "esbuild";
import { bundleOptions } from "./bundle-options.mjs";
import { VERSION, modules } from "./src/siwc/module.mjs";

await build({
	...bundleOptions,
	entryPoints: { "SiriLLM.siwc": "src/siwc/entry.mjs" },
	define: { __SIRI_LLM_VERSION__: JSON.stringify(VERSION), "globalThis.__SIRI_LLM_SIWC__": "true" },
	logLevel: "info",
});
const { login, full } = modules(process.env.SCRIPT_BASE ?? "");
writeFileSync("Siri.LLM.LoginOnly.sgmodule", login);
writeFileSync("Siri.LLM.SurgeLogin.sgmodule", full);
