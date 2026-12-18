import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { readSettings, saveSettings } from "../src/settings.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { buildView, handleApi } from "../src/web-api.mjs";
import { openPanel } from "./panel-harness.mjs";

test("仅注册本机宿主后显示订阅入口，刷新不丢草稿，测试和保存均不使用 API 密钥", async () => {
	const before = buildView();
	assert.ok(!("phonePlan" in before));
	assert.ok(!before.providers.some(p => p.id === "siwc"));

	let status = { activeId: null, accounts: [] };
	const calls = [];
	registerPhonePlan({
		status: () => status,
		listModels: async () => [{ slug: "vision", display_name: "视觉模型" }],
		ask: async input => {
			calls.push(input);
			return { text: "pong", model: "auto", toolCalls: [] };
		},
	});
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "unused-secret", ImageProvider: "openai", WebSearch: "1" } });
	const { builtin } = buildView();
	assert.match(builtin.plain, /「当前时间」/);
	assert.doesNotMatch(builtin.subscriptionPlain, /「当前时间」/);
	assert.doesNotMatch(builtin.subscriptionCompose, /「当前时间」/);
	const names = panel.select("对话模型", "服务商").children.map(option => option.textContent);
	assert.deepEqual(names.filter(name => name.includes("ChatGPT")), ["ChatGPT", "ChatGPT 订阅"]);
	panel.choose(panel.select("对话模型", "服务商"), "siwc");
	assert.deepEqual(panel.labels("对话模型"), ["服务商", "当前账号", "订阅状态", "模型"]);
	assert.ok(!panel.titles().includes("绘图"));
	assert.ok(panel.isOn("联网搜索"), "保留已开启的联网开关");
	assert.match(panel.section("联网搜索").textContent, /取决于模型与账号权限/);
	assert.match(panel.activeNote("联网搜索")[0], /引用/);
	const card = panel.section("对话模型");
	assert.match(card.textContent, /未登录/);
	assert.match(card.textContent, /自动续期/);
	const link = card.findAll(el => el.tagName === "A")[0];
	assert.equal(link.textContent, "登录或管理 ChatGPT");
	assert.equal(link.attrs.href, "http://127.0.0.1:6152/siri-llm/");
	assert.equal(link.attrs.target, "_blank");
	assert.equal(link.attrs.rel, "noopener noreferrer");
	const send = () => panel.cardButton("测试连接", "发送测试");
	assert.ok(send().disabled);
	const draft = JSON.stringify({ values: { Provider: "siwc" } });
	assert.equal((await handleApi("test", draft)).ok, false);
	assert.equal((await handleApi("models", draft)).ok, false);

	status = { activeId: "local", accounts: [{ id: "local", label: "A*** 01", enabled: false, signedIn: true }] };
	panel.button("刷新状态").click();
	await panel.settle();
	assert.match(panel.section("对话模型").textContent, /未授权订阅/);
	assert.ok(send().disabled);
	assert.equal((await handleApi("test", draft)).ok, false);
	assert.equal(calls.length, 0);
	await assert.rejects(handleApi("save", JSON.stringify({ set: { Provider: "siwc" } })), /请先登录/);
	assert.deepEqual(readSettings(), {});

	status.accounts[0].enabled = true;
	panel.button("刷新状态").click();
	await panel.settle();
	assert.ok(panel.barShown());
	assert.match(panel.section("对话模型").textContent, /已授权/);
	assert.ok(!send().disabled);
	send().click();
	await panel.settle();
	assert.equal(panel.section("测试连接").querySelector(".reply").textContent, "pong");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, "auto");
	assert.equal(calls[0].webSearch, true);
	assert.deepEqual(readSettings(), {});
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(readSettings(), { Provider: "siwc" });
	assert.deepEqual(await handleApi("models"), { ok: true, models: ["auto", "vision"], labels: { vision: "视觉模型" }, accountId: "local", hidden: [] });
	assert.equal((await handleApi("draw")).ok, false);
	panel.go("概览");
	assert.equal(panel.heroValue("当前账号"), "A*** 01");
	assert.equal(panel.heroValue("订阅状态"), "已授权");
	assert.ok(!panel.hasHeroRow("密钥"));
	assert.ok(!panel.hasHeroRow("配对密钥"));
	assert.ok(!panel.dump().includes("unused-secret"));
	panel.choose(panel.select("对话模型", "服务商"), "openai");
	assert.ok(panel.titles().includes("绘图"));
	assert.equal(surge.calls.length, 0);
});

test("订阅选择以当前账号目录为准，草稿、保存、切换和恢复自动互不串号", async () => {
	surge.reset();
	const state = { activeId: "one", accounts: ["one", "two"].map(id => ({ id, signedIn: true, enabled: true })) };
	const calls = [];
	let switchDuringList = false;
	registerPhonePlan({
		status: () => state,
		listModels: async () => {
			if (switchDuringList) state.activeId = "two";
			return [{ slug: "model-v", display_name: "Vision" }, { slug: "other", display_name: "Other" }];
		},
		ask: async ({ model }) => { calls.push(model); return { model, text: "OK", toolCalls: [] }; },
	});
	const set = { Provider: "siwc", SiwcModel: "model-v" };
	const save = (accountId, values = set) => handleApi("save", JSON.stringify({ set: values, accountId }));
	const draft = JSON.stringify({ values: set, accountId: "one" });
	assert.equal(buildView().values.SiwcModel, "auto");
	assert.equal((await handleApi("test", draft)).model, "model-v");
	assert.deepEqual(calls, ["model-v"]);
	assert.deepEqual(readSettings(), {});
	await assert.rejects(save("one", { ...set, SiwcModel: "unknown" }), /模型/);
	await assert.rejects(save("one", { ...set, SiwcModel: "bad/slug" }), /模型/);
	await assert.rejects(save(undefined), /账号/);
	await assert.rejects(save("two"), /账号/);
	assert.deepEqual(readSettings(), {});
	const view = await save("one");
	assert.equal(view.config.model, "model-v");
	assert.equal(view.values.SiwcModel, "model-v");
	assert.ok(view.saved.includes("SiwcModel"));
	state.activeId = "two";
	assert.equal(buildView().config.model, "auto");
	assert.equal(buildView().values.SiwcModel, "auto");
	assert.ok(!buildView().saved.some(name => name.includes("SiwcModel")));
	await assert.rejects(handleApi("test", draft), /账号/);
	assert.deepEqual(calls, ["model-v"]);
	state.activeId = "one";
	assert.equal(buildView().config.model, "model-v");
	switchDuringList = true;
	await assert.rejects(save("one", { SiwcModel: "other" }), /账号/);
	state.activeId = "one";
	assert.equal(buildView().config.model, "model-v");
	assert.equal((await save("one", { SiwcModel: "auto" })).config.model, "auto");
	assert.deepEqual(readSettings(), { Provider: "siwc" });
});

test("面板使用真实设置接口保存目录中的模型，测试、概览、账号名预览和恢复自动同步", async () => {
	const calls = [];
	registerPhonePlan({
		status: () => ({ activeId: "a", accounts: [{ id: "a", label: "A*** 01", enabled: true, signedIn: true }] }),
		listModels: async () => [{ slug: "auto", display_name: "Auto" }, { slug: "vision-v", display_name: "Vision" }],
		ask: async input => {
			calls.push(input.model);
			return { text: "pong", model: input.model, toolCalls: [] };
		},
	});
	const panel = await openPanel({ args: { Provider: "siwc", AccountText: "助手 · {model}" } });
	const pick = async title => {
		panel.cardButton("对话模型", "选择").click();
		await panel.settle();
		assert.deepEqual(panel.sheetItems(), ["自动", "Vision · vision-v"]);
		panel.button(title).click();
		panel.cardButton("测试连接", "发送测试").click();
		await panel.settle();
		panel.button("保存").click();
		await panel.settle();
	};
	await pick("Vision · vision-v");
	assert.equal(panel.heroValue("设置页账号名"), "助手 · vision-v");
	assert.equal(panel.value("通用", "显示预览"), "助手 · vision-v");
	assert.equal(buildView().config.model, "vision-v");
	await pick("自动");
	assert.equal(panel.value("通用", "显示预览"), "助手 · auto");
	assert.equal(buildView().config.model, "auto");
	assert.deepEqual(calls, ["vision-v", "auto"]);
});

test("本机订阅按需联网和识图，账号名预览随模板、固定名称及接管开关更新", async () => {
	registerPhonePlan({
		status: () => ({ activeId: "local", accounts: [{ id: "local", label: "A*** 01", enabled: true, signedIn: true }] }),
	});
	const panel = await openPanel({ args: { Provider: "siwc", AccountText: "{model} · {balance}" } });
	const preview = () => panel.value("通用", "显示预览");
	const type = text => panel.type(panel.input("通用", "账号名"), text);
	assert.equal(panel.heroValue("设置页账号名"), "ChatGPT 订阅");
	assert.equal(panel.heroValue("账号接口"), "等待重新取名");
	assert.match(panel.section("通用").textContent, /重新登录千问/);
	assert.ok(!panel.hasHeroRow("余额"));
	assert.equal(panel.isOn("联网搜索"), false);
	assert.match(panel.section("对话模型").textContent, /图片会发给 ChatGPT/);
	assert.match(panel.activeNote("视觉智能")[0], /发送照片/);
	assert.match(panel.activeNote("Siri 对话")[0], /带图追问/);
	assert.ok(!panel.expand("视觉智能提示词").textContent.includes("仅处理文字"));
	assert.ok(panel.isOn("设置页账号名"));
	assert.equal(preview(), "ChatGPT 订阅");
	assert.match(panel.section("通用").textContent, /iOS 设置 → 千问/);
	type("{provider} · {account} · {balance} · {model}");
	assert.equal(preview(), "ChatGPT 订阅 · A*** 01 · auto");
	type("我的助手");
	assert.equal(preview(), "我的助手");
	panel.toggle("设置页账号名");
	assert.equal(preview(), "千问原账号");
	panel.toggle("联网搜索");
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(readSettings(), { EnableAccount: "0", WebSearch: "1", AccountText: "我的助手" });
	assert.equal(panel.heroValue("设置页账号名"), "千问原账号");
	assert.equal(panel.heroValue("账号接口"), "已关闭接管");
	panel.toggle("设置页账号名");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(panel.heroValue("设置页账号名"), "我的助手");
	assert.ok(panel.isOn("联网搜索"));
	assert.doesNotMatch(panel.dump(), /Mac 桥接|Mac 地址|配对密钥/);
	assert.equal(surge.calls.length, 0);
});

test("思考强度按账号和模型保留草稿和保存值，自动选模只列共同档位，换号不会串用", async () => {
	const accounts = ["a", "b"].map(id => ({ id, label: id, enabled: true, signedIn: true }));
	let activeId = "a";
	const calls = [];
	registerPhonePlan({
		status: () => ({ activeId, accounts }),
		listModels: async () => [
			{ slug: "one", display_name: "one", levels: activeId === "a" ? ["low", "high"] : ["none", "high"] },
			{ slug: "two", display_name: "two", levels: ["high", "xhigh"] },
		],
		ask: async input => {
			calls.push([input.model, input.effort]);
			return { text: "OK", model: input.model, toolCalls: [] };
		},
	});
	const panel = await openPanel({ args: { Provider: "siwc", ThinkingLevel: "medium" } });
	const select = () => panel.select("对话模型", "思考强度");
	const levels = () => select().children.map(o => o.value);
	const choose = level => panel.choose(select(), level);
	const click = async label => { panel.button(label).click(); await panel.settle(); };
	const pick = async label => {
		panel.cardButton("对话模型", "选择").click();
		await panel.settle();
		panel.button(label).click();
	};
	const refresh = async id => {
		activeId = id;
		panel.cardButton("对话模型", "刷新状态").click();
		await panel.settle();
	};
	assert.equal(panel.calls.filter(c => c.action === "models").length, 0, "概览不拉模型");
	panel.go("模型");
	await panel.settle();
	assert.deepEqual(levels(), ["auto", "high"]);
	choose("high");
	choose("auto");
	assert.equal(panel.barShown(), false, "改回自动即取消草稿");
	choose("high");
	await pick("one");
	assert.deepEqual(levels(), ["auto", "low", "high"]);
	assert.equal(select().value, "auto");
	choose("low");
	await pick("two");
	assert.deepEqual(levels(), ["auto", "high", "xhigh"]);
	choose("xhigh");
	await pick("one");
	assert.equal(select().value, "low");
	await click("发送测试");
	assert.deepEqual(calls, [["one", "low"]]);
	assert.deepEqual(readSettings(), {});
	await click("保存");
	assert.deepEqual(readSettings(), { "SiwcModel@a": "one", "SiwcEffort@a@one": "low", "SiwcEffort@a@two": "xhigh", "SiwcEffort@a@auto": "high" });
	assert.equal(buildView().values.ThinkingLevel, "medium");
	choose("high");
	await refresh("b");
	assert.equal(panel.barShown(), false, "换号清除上个账号的未保存强度");
	assert.equal(select().value, "auto");
	assert.ok(!JSON.stringify(buildView()).includes("SiwcEffort@"));
	assert.ok(!buildView().saved.some(name => name.startsWith("SiwcEffort:")));
	await pick("one");
	assert.deepEqual(levels(), ["auto", "none", "high"]);
	choose("none");
	await click("保存");
	await refresh("a");
	assert.equal(select().value, "low");
	await pick("two");
	assert.equal(select().value, "xhigh");
	choose("auto");
	await click("保存");
	assert.ok(!Object.hasOwn(readSettings(), "SiwcEffort@a@two"));
	await pick("自动");
	assert.equal(select().value, "high");
	await refresh("b");
	assert.equal(select().value, "none");
	assert.equal(readSettings()["SiwcEffort@a@one"], "low");
});

test("拒绝越权、伪造、过期档位和目录切号，恢复自动无需联网且只清当前型号", async () => {
	surge.reset();
	let activeId = "a", offline = false, switchAccount = false;
	const accounts = ["a", "b"].map(id => ({ id, signedIn: true, enabled: true }));
	registerPhonePlan({
		status: () => ({ activeId, accounts }),
		listModels: async () => {
			if (offline) throw new Error("offline");
			if (switchAccount) activeId = "b";
			return [{ slug: "one", levels: ["low"] }, { slug: "two" }];
		},
	});
	const save = (set, accountId = "a", remove = []) => handleApi("save", JSON.stringify({ set, accountId, remove }));
	const first = { "SiwcEffort:one": "low" };
	await assert.rejects(save(first, "b"), /账号/);
	await assert.rejects(handleApi("save", JSON.stringify({ set: first })), /账号/);
	await assert.rejects(save({ "SiwcEffort@b@one": "low" }), /不认识/);
	await assert.rejects(save({ "SiwcEffort:one": "invalid" }), /强度/);
	await assert.rejects(save({ "SiwcEffort:auto": "low" }), /不支持/);
	await assert.rejects(save({ "SiwcEffort:one": "high", WebSearch: "1" }), /不支持/);
	await assert.rejects(save({ "SiwcEffort:constructor": "low" }), /不支持/);
	await assert.rejects(save({}, "a", [null]), /设置项/);
	switchAccount = true;
	await assert.rejects(save(first), /账号/);
	assert.deepEqual(readSettings(), {});
	activeId = "a";
	switchAccount = false;
	await save(first);
	offline = true;
	await assert.rejects(save(first), /无法获取/);
	await save({ "SiwcEffort:one": "auto" });
	assert.deepEqual(readSettings(), {});
});
