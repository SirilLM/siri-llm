import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { loadArgs, readSettings } from "../src/settings.mjs";
import { bridgeConfig, normalizeImageOrigin, registerPhonePlan } from "../src/siwc/runtime.mjs";
import { imageCommand, runImageJob } from "../src/siwc/image-bridge.mjs";
import { handleApi } from "../src/web-api.mjs";
import { argString } from "./helpers.mjs";

const origin = "https://drawing.example.org:8443";
const settings = { Provider: "siwc", ImageBridgeEnabled: "1", ImageBridgeURL: origin, ImageBridgeKey: "y".repeat(43) };
const config = bridgeConfig(settings);
function setup() {
	surge.reset();
	setInput({ argument: argString(settings) });
	const state = { activeId: "a", accounts: ["a", "b"].map(id => ({ id, enabled: true, signedIn: true })) };
	registerPhonePlan({ status: () => state });
	return state;
}

test("配对只来自面板，旧密钥不会跟着新地址转发，不能重定向、注入路径或凭据", async () => {
	setup();
	assert.deepEqual(loadArgs(), { Provider: "siwc" });
	assert.equal(normalizeImageOrigin("HTTPS://DRAWING.Example.Org:443/"), "https://drawing.example.org");
	for (const value of ["http://example.com", "https://a.org@b.net", origin + "/path", origin + "#test", origin + "?x", "https://a.b:70000", origin + "\\evil", "https://localhost"]) {
		assert.equal(normalizeImageOrigin(value), "");
	}
	const save = set => handleApi("save", JSON.stringify({ set, accountId: "a" }));
	const view = await save(settings);
	assert.equal(JSON.stringify(view).includes(settings.ImageBridgeKey), false);
	const changed = { ImageBridgeURL: "https://other.example.org" };
	await assert.rejects(save(changed), /重新填写/);
	await assert.rejects(handleApi("draw", JSON.stringify({ values: changed, operation: "check", accountId: "a" })), /重新填写/);
	await assert.rejects(save({ ImageBridgeKey: "sk-" + "a".repeat(40) }), /配对/);
	assert.deepEqual(surge.blocked, []);
	assert.equal(readSettings().ImageBridgeURL, origin);
	assert.equal((await save({ ...changed, ImageBridgeKey: "" })).secrets.ImageBridgeKey, null);
	assert.equal(bridgeConfig(readSettings()).ok, false);
});

test("等待超时只取回同一任务，账号或配对改变后不转发任务号，失败响应不回显", async t => {
	const state = setup();
	const sent = [];
	let status = 202;
	t.mock.method(globalThis.$httpClient, "post", (opts, cb) => {
		const { id } = JSON.parse(opts.body);
		sent.push([opts.url, id]);
		cb(null, { status }, JSON.stringify({ id, status: "pending", detail: "private-upstream" }));
	});
	const ask = operation => runImageJob(config, state.activeId, { operation, prompt: "蓝鲸" }, 2);
	assert.deepEqual(await ask("generate"), { pending: true });
	assert.deepEqual(await ask("latest"), { pending: true });
	assert.equal(sent[0][1], sent[1][1]);
	assert.match(sent[1][0], /\/result$/);
	state.activeId = "b";
	await assert.rejects(ask("latest"), /没有可取回/);
	state.activeId = "a";
	await assert.rejects(runImageJob({ ...config, key: "x".repeat(43) }, "a", { operation: "latest" }, 10), /没有可取回/);
	assert.equal(sent.length, 2);
	for (status of [301, 401, 404, 503]) await assert.rejects(ask("latest"), e => !e.message.includes("private-upstream"));
	assert.equal(sent.filter(([u]) => u.endsWith("jobs")).length, 1);
});

test("只识别用户当前的明确绘图口令，拒绝无效参考图", async () => {
	setup();
	const cmd = (text, role = "user") => imageCommand({ role, parts: [{ type: "text", text }] });
	for (const t of ["不要画一张图", "我想知道生图功能怎么用", "这是改图吗？", "生图功能怎么用？", "改图软件推荐", "搜索画一张图的方法"]) assert.equal(cmd(t), null);
	assert.equal(cmd("画一张小猫", "assistant"), null);
	assert.equal(cmd("帮我画一幅小猫").prompt, "小猫");
	assert.equal(cmd("改图，把花改成蓝色").operation, "edit");
	await assert.rejects(runImageJob(config, "a", { ...cmd("改图，白色"), photos: [{ type: "image", mime: "image/png", data: "bad" }] }, 10), /请只附一张/);
	assert.deepEqual(surge.blocked, []);
});
