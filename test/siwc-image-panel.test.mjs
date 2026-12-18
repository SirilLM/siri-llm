import assert from "node:assert/strict";
import { test } from "node:test";
import { openPanel } from "./panel-harness.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { buildView } from "../src/web-api.mjs";

const card = "绘图桥接";
const key = "k".repeat(43);
const address = "https://example.com:8443";
const image = { ok: true, mime: "image/png", width: 48, height: 48, size: 500, b64: "aW1hZ2U=" };

// 模拟本机设置和绘图服务，页面事件、请求及状态切换由真实面板处理。
async function open(draw) {
	let activeId = "first";
	let saved = { ImageBridgeEnabled: "0", ImageBridgeURL: "" };
	registerPhonePlan({ status: () => ({ activeId, accounts: [{ id: activeId, label: "A***", enabled: true }] }) });
	const panel = await openPanel({
		args: { Provider: "siwc", ImageProvider: "openai" },
		transport: async (action, init) => {
			const body = JSON.parse(init.body);
			if (action === "draw") return { status: 200, json: () => draw(body) };
			if (action === "save") Object.assign(saved, body.set);
			if (action === "reset") saved = { ImageBridgeEnabled: "0", ImageBridgeURL: "" };
			const view = buildView();
			const { ImageBridgeKey, ...values } = saved;
			Object.assign(view.values, values);
			view.secrets.ImageBridgeKey = ImageBridgeKey ? { hint: "" } : null;
			return { status: 200, json: async () => view };
		},
	});
	const pair = () => {
		panel.toggle(card);
		panel.type(panel.input(card, "桥接地址"), address);
		panel.type(panel.input(card, "配对密钥"), key);
	};
	return { panel, pair, switchAccount: () => { activeId = "second"; } };
}

test("绘图桥接默认关闭，测试不生图，保存后不回显密钥，超时后查看不会再次生成", async () => {
	const { panel, pair } = await open(async ({ operation }) => {
		if (operation === "check") return { ok: true, checked: true };
		if (operation === "generate") return { ok: true, pending: true };
		return image;
	});
	assert.equal(panel.isOn(card), false);
	assert.ok(!panel.hasButton("测试桥接"));
	pair();
	assert.equal(panel.barCount(), "3 项未保存");
	panel.button("测试桥接").click();
	assert.ok(panel.button("画一张试试").disabled);
	assert.ok(panel.button("查看最近一张").disabled);
	await panel.settle();
	assert.match(panel.section(card).textContent, /桥接已连接/);
	const values = { ImageBridgeEnabled: "1", ImageBridgeURL: address, ImageBridgeKey: key };
	assert.deepEqual(panel.calls.at(-1).body, { operation: "check", accountId: "first", prompt: "", values });
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(panel.calls.at(-1).body.set, values);
	assert.ok(!panel.dump().includes(key));
	assert.equal(panel.input(card, "配对密钥").value, "");
	panel.type(panel.area(card), "蓝鲸");
	panel.button("画一张试试").click();
	await panel.settle();
	assert.deepEqual(panel.calls.at(-1).body, { operation: "generate", accountId: "first", prompt: "蓝鲸", values: {} });
	assert.match(panel.section(card).textContent, /无需重新生成/);
	panel.button("查看最近一张").click();
	await panel.settle();
	assert.equal(panel.section(card).querySelector("img").attrs.src, "data:image/png;base64," + image.b64);
	assert.deepEqual(panel.calls.filter(c => c.action === "draw").map(c => c.body.operation), ["check", "generate", "latest"]);
	panel.button("清除密钥").click();
	assert.equal(panel.section(card).querySelector("img"), null);
	panel.button("保存").click();
	await panel.settle();
	assert.equal(panel.calls.at(-1).body.set.ImageBridgeKey, "");
	assert.ok(!panel.hasButton("清除密钥"));
});

test("换号后丢弃迟到的图片，切换服务商或恢复设置后不显示上一个结果", async () => {
	let finish;
	const { panel, pair, switchAccount } = await open(async ({ accountId }) => {
		if (accountId === "first") return new Promise(resolve => { finish = resolve; });
		return image;
	});
	pair();
	panel.type(panel.area(card), "蓝鲸");
	panel.button("画一张试试").click();
	switchAccount();
	panel.button("刷新状态").click();
	await panel.settle();
	assert.equal(panel.area(card).value, "");
	assert.equal(panel.button("查看最近一张").disabled, false);
	finish(image);
	await panel.settle();
	assert.equal(panel.section(card).querySelector("img"), null);
	panel.button("查看最近一张").click();
	await panel.settle();
	assert.equal(panel.calls.at(-1).body.accountId, "second");
	assert.ok(panel.section(card).querySelector("img"));
	panel.choose(panel.select("对话模型", "服务商"), "openai");
	assert.ok(!panel.titles().includes(card));
	assert.ok(panel.titles().includes("绘图"));
	assert.equal(panel.section("绘图").querySelector("img"), null);
	panel.choose(panel.select("对话模型", "服务商"), "siwc");
	assert.equal(panel.section(card).querySelector("img"), null);
	panel.button("查看最近一张").click();
	await panel.settle();
	panel.go("设置");
	panel.button("恢复为模块参数").click();
	panel.answer("恢复");
	await panel.settle();
	pair();
	assert.equal(panel.section(card).querySelector("img"), null);
});
