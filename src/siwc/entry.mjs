import { run as account } from "../account.mjs";
import { PATTERNS, subscriptionWebPattern } from "../constants.mjs";
import { run as siri } from "../main.mjs";
import { runPanel } from "../panel.mjs";
import { run as image } from "../serve-image.mjs";
import { run as web } from "../web.mjs";
import { CALLBACK_PATTERN, LOCAL_PATTERN, createHost } from "./host.mjs";
import { local } from "./local.mjs";
import { registerPhonePlan } from "./runtime.mjs";

// 用一个固定的脚本路径共享 Surge 本机私有存储。只在这个模块的精确匹配范围内处理请求。
async function run() {
	const host = createHost();
	const req = globalThis.$request;
	if (req && [LOCAL_PATTERN, CALLBACK_PATTERN].some(pattern => new RegExp(pattern).test(req.url))) {
		return globalThis.$done(await local(req, host));
	}
	registerPhonePlan(host);
	if (!req) return runPanel();
	for (const [name, handle] of Object.entries({ request: siri, account, image, web })) {
		if (new RegExp(name === "web" ? subscriptionWebPattern() : PATTERNS[name]).test(req.url)) return handle();
	}
	return globalThis.$done({});
}

run().catch(() => globalThis.$done({ response: { status: 503, headers: { "Cache-Control": "no-store" }, body: "" } }));
