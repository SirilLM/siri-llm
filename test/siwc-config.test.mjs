import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { resolveConfig, resolveImageConfig } from "../src/config.mjs";
import { SIRI_HOST } from "../src/constants.mjs";
import { callModel, UpstreamError } from "../src/llm.mjs";
import { run } from "../src/main.mjs";
import { renderPanel, runPanel } from "../src/panel.mjs";
import { recallConversation, rememberConversation } from "../src/session.mjs";
import { saveSettings } from "../src/settings.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { AGENTS, argString, composeBody, joinDeltas, parseFrames, siriBody, visionBody } from "./helpers.mjs";

const args = {
	Provider: "siwc", SiwcModel: "custom", SiwcKey: "ignored-key", OpenAIKey: "old-key", WebSearch: "1",
	ImageProvider: "openai", ImageModel: "gpt-image-1", MaxTokens: "20", ThinkingLevel: "high", Policy: "old-policy",
};
const text = value => [{ type: "text", text: value }];
const user = value => ({ role: "user", parts: text(value) });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const photo = { type: "image_url", image_url: { url: "data:image/png;base64," + png } };
const question = siriBody(text("第一问"));

function setup() {
	surge.reset();
	const accounts = ["a", "b"].map(id => ({ id, signedIn: true, enabled: true }));
	const state = { activeId: "a", accounts, calls: [], answer: "已收到" };
	registerPhonePlan({
		status: () => state,
		async ask(input) {
			state.calls.push(input);
			return { model: "gpt-test", text: state.answer, toolCalls: [] };
		},
	});
	return state;
}

async function submit(body, { url, headers, overrides } = {}) {
	surge.done.length = 0;
	setInput({ body, argument: argString({ ...args, ...overrides }), url, headers });
	await run();
	assert.equal(surge.done.length, 1);
	assert.deepEqual(surge.calls, []);
	assert.deepEqual(surge.blocked, []);
	const result = surge.done[0];
	if (result.response?.status !== 200) return result;
	const frames = parseFrames(result.response.body);
	return { frames, ...joinDeltas(frames) };
}

test("本机订阅配置仅绑定已授权的账号，支持图片与搜索，忽略密钥、自选模型和绘图选项", () => {
	const state = setup();
	const cfg = resolveConfig(args);
	assert.equal(cfg.ok, true);
	assert.equal(cfg.accountId, "a");
	assert.equal(cfg.model, "auto");
	assert.equal(cfg.vision, true);
	assert.deepEqual(cfg.serverTools, [{ type: "web_search" }]);
	assert.equal(resolveConfig({ ...args, WebSearch: "0" }).serverTools, undefined);
	assert.equal(cfg.image, null);
	assert.equal(resolveImageConfig(args), null);
	for (const key of ["key", "body", "maxTokens", "headers"]) assert.equal(cfg[key], undefined);
	assert.doesNotMatch(JSON.stringify(cfg), /ignored-key|old-key|generate_image|当前时间/);
	const panel = renderPanel(cfg, {});
	assert.match(panel.content, /已授权/);
	assert.doesNotMatch(panel.content, /密钥|未填/);
	state.accounts[0].enabled = false;
	assert.match(resolveConfig(args).error, /额度/);
	state.accounts[0].signedIn = false;
	assert.match(resolveConfig(args).error, /登录/);
	state.activeId = null;
	assert.equal(resolveConfig(args).ok, false);
});

test("本机订阅面板的刷新与 Siri 使用同一入口，不向旧服务商发请求", async () => {
	const state = setup();
	setInput({ argument: argString(args), trigger: "button" });
	await runPanel();
	assert.equal(state.calls.length, 1);
	assert.equal(state.calls[0].messages[0].parts[0].text, "只回复：pong");
	assert.deepEqual(surge.calls, []);
	assert.deepEqual(surge.blocked, []);
	assert.match(surge.done[0].content, /已授权/);
});

test("本机订阅完成文字问答、追问与撰写，前文按账号隔离且不复用客户端重放的其他账号回答", async () => {
	const state = setup();
	const first = await submit(question);
	assert.equal(first.json.content, "已收到");
	const id = first.frames.find(frame => frame.event === "session.created").data["session.created"].id;
	assert.ok(!id.includes("siwc/"));
	const url = "https://" + SIRI_HOST + "/v1/sessions/" + id + "/responses";
	assert.equal(recallConversation("siwc/a/" + id).length, 2);
	assert.deepEqual(recallConversation(id), []);
	rememberConversation(id, [user("旧 API 对话")]);
	await submit(siriBody(text("第二问")), { url });
	assert.deepEqual(state.calls[1].messages.map(m => m.parts[0].text), ["第一问", "已收到", "第二问"]);
	state.activeId = "b";
	const replay = { input: [...question.input, { type: "message", message: { role: "assistant", content: text("账号 A 的回答") } }, ...siriBody(text("新账号提问")).input] };
	await submit(replay, { url });
	assert.deepEqual(state.calls[2].messages, [user("新账号提问")]);
	assert.equal(recallConversation("siwc/b/" + id).length, 2);
	assert.equal(recallConversation("siwc/a/" + id).length, 4);
	assert.deepEqual(recallConversation(id), [user("旧 API 对话")]);
	state.answer = "正文\n@@@\n简短\n正式\n详细";
	assert.deepEqual((await submit(composeBody(text("写一封信")))).json, { body: "正文", refinements: ["简短", "正式", "详细"] });
	assert.equal(state.calls[0].webSearch, true);
	assert.equal(state.calls.at(-1).webSearch, false);
	for (const input of state.calls) {
		assert.deepEqual(Object.keys(input).sort(), ["effort", "messages", "model", "system", "timeout", "webSearch"]);
		assert.equal(input.effort, "auto");
		assert.match(input.system, /未提供设备日期、时间和时区/);
		assert.doesNotMatch(JSON.stringify(input), /当前时间：|UTC[+-]|Asia\/Shanghai|America\/Los_Angeles|old-key|old-policy|ignored-key/);
	}
});

test("本机订阅切号前解出的配置不可重用，原始工具、外链、非图片附件均不提交", async () => {
	const state = setup();
	const cfg = resolveConfig(args);
	await assert.rejects(callModel(cfg, [user("问题")], { tools: [{}] }), /工具/);
	await assert.rejects(callModel(cfg, [user("问题")], { serverTools: [{}] }), /工具/);
	await assert.rejects(callModel(cfg, [{ role: "user", parts: [{ type: "image" }] }]), /附件/);
	state.activeId = "b";
	await assert.rejects(callModel(cfg, [user("问题")]), /切换/);
	const remote = { type: "image_url", image_url: { url: "https://example.com/private.jpg" } };
	const unknown = { type: "image_url", image_url: { url: "data:image/svg+xml;base64,AAAA" } };
	for (const body of [siriBody([remote, ...text("看看")]), visionBody([remote]), composeBody([unknown, ...text("写")]), siriBody([{ type: "file", text: "附件" }])]) {
		const result = await submit(body);
		assert.match(result.json.body || result.json.content, /附件/);
	}
	assert.deepEqual(state.calls, []);
});

test("本机订阅无法解析、账号异常或未授权时本地响应，不转交千问，不暴露请求原文", async () => {
	const state = setup();
	saveSettings({ set: { Provider: "siwc" } });
	for (const body of ["{bad", { input: [] }, undefined]) {
		const result = await submit(body, { overrides: { Provider: "openai" } });
		assert.equal(result.response.status, 400);
	}
	state.activeId = null;
	assert.match((await submit(question)).json.content, /登录/);
	registerPhonePlan({ status() { throw new Error("private"); } });
	const failure = await submit(question);
	assert.equal(failure.response.status, 500);
	assert.doesNotMatch(failure.response.body, /private|第一问/);
	assert.deepEqual(surge.notifications, []);
});

test("仅用户明确关闭的功能放行，关闭功能与其他订阅请求互不影响", async () => {
	const state = setup();
	const overrides = { EnableVision: "0", EnableCompose: "0" };
	assert.deepEqual(await submit(visionBody([photo]), { overrides }), {});
	assert.deepEqual(await submit(composeBody(text("写信")), { overrides }), {});
	assert.deepEqual(await submit("bad", { headers: { "user-agent": AGENTS.vision }, overrides }), {});
	assert.deepEqual(await submit(question, { overrides: { EnableChat: "0" } }), {});
	assert.equal((await submit(question, { overrides })).json.content, "已收到");
	assert.equal(state.calls.length, 1);
});

test("相机纯图与同会话追问保留图片，关闭搜索后停用工具，切换账号不带出上一张图", async () => {
	const state = setup();
	const first = await submit(visionBody([photo]), { overrides: { VisionPrompt: "识别图片中的颜色。" } });
	assert.equal(first.json.content, "已收到");
	const id = first.frames.find(frame => frame.event === "session.created").data["session.created"].id;
	const url = "https://" + SIRI_HOST + "/v1/sessions/" + id + "/responses";
	const pic = { type: "image", mime: "image/png", data: png };
	assert.deepEqual(state.calls[0].messages, [{ role: "user", parts: [pic] }]);
	assert.match(state.calls[0].system, /^识别图片中的颜色。/);
	assert.equal(state.calls[0].webSearch, true);
	assert.doesNotMatch(JSON.stringify(state.calls[0]), /zh_CN|call_emergency_services|image_generator/);
	await submit(siriBody(text("是什么颜色？")), { url, overrides: { WebSearch: "0" } });
	assert.deepEqual(state.calls[1].messages[0].parts, [pic]);
	assert.equal(state.calls[1].webSearch, false);
	state.activeId = "b";
	const replay = { input: [...siriBody([photo]).input, { type: "message", message: { role: "assistant", content: text("旧回答") } }, ...question.input] };
	await submit(replay, { url });
	assert.deepEqual(state.calls[2].messages, [user("第一问")]);
	assert.doesNotMatch(JSON.stringify(state.calls[2]), /iVBOR|旧回答/);
});

test("本机订阅的搜索失败后不重复发送或自动去掉搜索工具", async () => {
	const state = setup();
	registerPhonePlan({
		status: () => state,
		ask(input) {
			state.calls.push(input);
			throw new UpstreamError("web_search 工具不可用", 400);
		},
	});
	const result = await submit(siriBody([...text("查询相关资料"), photo]));
	assert.match(result.json.content, /工具不可用/);
	assert.equal(state.calls.length, 1);
	assert.equal(state.calls[0].webSearch, true);
	assert.deepEqual(state.calls[0].messages[0].parts.map(p => p.type), ["text", "image"]);
	assert.equal(surge.store.has("SiriLLMSessions"), false);
});
