import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { openPanel } from "./panel-harness.mjs";
import { buildView } from "../src/web-api.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";

// 模拟两个账号的设置与模型目录。通过真实面板事件和请求验证草稿、保存及切换账号。
async function open() {
	let activeId = "first", stale = false;
	const selected = { first: "auto", second: "other" };
	registerPhonePlan({
		status: () => ({ activeId, accounts: [{ id: activeId, label: "A***", enabled: true }] }),
	});
	const panel = await openPanel({
		args: { Provider: "siwc", AccountText: "{model}" },
		transport: async (action, init) => {
			const body = JSON.parse(init.body);
			const json = async () => {
				if (action === "models") {
					const accountId = stale ? "stale" : activeId;
					const slug = accountId === "first" ? "model-a" : "other";
					return { ok: true, models: ["auto", slug], hidden: [], labels: { [slug]: "识图模型" }, accountId };
				}
				if (action === "test") return { ok: true, reply: "OK", model: body.values.SiwcModel };
				if (action === "save" && body.set.SiwcModel) selected[body.accountId] = body.set.SiwcModel;
				const state = buildView();
				state.config.model = state.values.SiwcModel = selected[activeId];
				return state;
			};
			return { status: 200, json };
		},
	});
	const choose = async () => {
		panel.cardButton("对话模型", "选择").click();
		await panel.settle();
	};
	return { panel, choose, selected, switchAccount: () => { activeId = "second"; }, staleCatalog: () => { stale = true; } };
}

test("本机订阅面板从目录选择模型，测试与保存实际型号，概览和账号预览同步，并可切回自动", async () => {
	const { panel, choose, selected } = await open();
	assert.equal(panel.value("对话模型", "模型"), "自动");
	assert.equal(panel.row("对话模型", "模型").querySelector("input"), null);
	await choose();
	assert.deepEqual(panel.sheetItems(), ["自动", "识图模型 · model-a"]);
	panel.type(panel.sheet().querySelector("input"), "识图");
	assert.deepEqual(panel.sheetItems(), ["识图模型 · model-a"]);
	panel.button("识图模型 · model-a").click();
	assert.equal(panel.value("对话模型", "模型"), "model-a");
	assert.equal(panel.value("通用", "显示预览"), "model-a");
	assert.equal(selected.first, "auto");
	panel.cardButton("测试连接", "发送测试").click();
	await panel.settle();
	assert.equal(panel.calls.find(c => c.action === "test").body.values.SiwcModel, "model-a");
	assert.equal(selected.first, "auto");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(selected.first, "model-a");
	assert.equal(panel.hero().querySelector(".big").textContent, "model-a");
	for (const action of ["models", "test", "save"]) assert.equal(panel.calls.find(c => c.action === action).body.accountId, "first");
	await choose();
	panel.button("自动").click();
	panel.button("保存").click();
	await panel.settle();
	assert.equal(selected.first, "auto");
	assert.equal(panel.hero().querySelector(".big").textContent, "模型自动");
	assert.equal(surge.calls.length, 0);
});

test("本机订阅切换账号后清空旧型号草稿，保留其他草稿，拒绝错账号目录", async () => {
	const { panel, choose, switchAccount, staleCatalog } = await open();
	panel.toggle("联网搜索");
	await choose();
	panel.button("识图模型 · model-a").click();
	switchAccount();
	panel.button("刷新状态").click();
	await panel.settle();
	assert.equal(panel.value("对话模型", "模型"), "other");
	assert.equal(panel.isOn("联网搜索"), true);
	assert.equal(panel.barCount(), "1 项未保存");
	await choose();
	assert.deepEqual(panel.sheetItems(), ["自动", "识图模型 · other"]);
	assert.equal(panel.calls.at(-1).body.accountId, "second");
	assert.deepEqual(panel.calls.at(-1).body.values, { WebSearch: "1" });
	panel.button("取消").click();
	staleCatalog();
	await choose();
	assert.deepEqual(panel.sheetItems(), []);
	assert.match(panel.sheet().textContent, /刷新状态/);
});
