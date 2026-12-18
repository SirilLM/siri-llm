import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { bytesToBase64 } from "../src/bytes.mjs";
import { resolveConfig } from "../src/config.mjs";
import { generateImage } from "../src/image.mjs";
import { run } from "../src/main.mjs";
import { listModelsWithMeta } from "../src/models.mjs";
import { testModel } from "../src/test-model.mjs";
import { AGENTS, argString, composeBody, fakePng, joinDeltas, parseFrames, reply, siriBody, startFakeProvider, startUpstream, visionBody } from "./helpers.mjs";

const ID = "ab12cd";
const SESSION_HEADER = "x-session-id";
const TEMPLATE_HEADERS = `${SESSION_HEADER}: {session_id}\nX-Title: Siri`;
const ask = text => siriBody([{ type: "text", text }]);
const IMG = { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJDRA==" } };
const openaiReply = content => ({ choices: [{ message: { role: "assistant", content } }] });

/** 用某个假上游当自定义服务商的参数；fields 是它的高级选项，extra 是别的模块参数 */
const customArgs = (up, fields = {}, extra = {}) => ({
	Provider: `custom:${ID}`,
	CustomIds: ID,
	Custom_ab12cd_Name: "会话头测试",
	Custom_ab12cd_URL: up.url,
	Custom_ab12cd_Model: "m-1",
	Custom_ab12cd_Key: "k-1",
	Custom_ab12cd_Headers: TEMPLATE_HEADERS,
	...Object.fromEntries(Object.entries(fields).map(([field, value]) => [`Custom_${ID}_${field}`, value])),
	...extra,
});

/** 触发一次请求脚本，返回 $done 的结果与解析好的响应 */
async function trigger({ args, headers = {}, body = ask("你好"), url } = {}) {
	surge.done.length = 0;
	setInput({ body, argument: argString(args), headers, ...(url && { url }) });
	await run();
	assert.equal(surge.done.length, 1, "$done 必须恰好调用一次");
	assert.deepEqual(surge.blocked, [], "测试不能访问外网");
	const out = surge.done[0];
	if (!out.response) return { out };
	const frames = parseFrames(out.response.body);
	return { out, frames, ...joinDeltas(frames) };
}

const followUpUrl = session => `https://prod-yabuli.qianwen.com/v1/sessions/${session}/responses`;
const storedSessions = () => Object.keys(JSON.parse(surge.store.get("SiriLLMSessions") ?? "{}"));

test("自定义服务商：首轮生成的会话号同时发给模型和 Siri；追问沿用同一个号；新对话换新号；静态头始终保留", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("回答")));
	t.after(() => up.close());
	surge.reset();
	const args = customArgs(up);

	const first = await trigger({ args, body: ask("第一问") });
	assert.equal(up.requests.length, 1);
	const session = up.requests[0].headers[SESSION_HEADER];
	assert.match(session, /^sess_[0-9a-f-]{36}$/, "默认的自定义服务商请求也带上了生成的会话号");
	assert.equal(up.requests[0].headers["x-title"], "Siri", "静态额外请求头不受影响");
	assert.equal(up.requests[0].headers["user-agent"], "SiriLLM/1.0 (Surge)");
	assert.ok(!JSON.stringify(up.requests[0].headers).includes("{session_id}"), "占位符不能原样发出去");
	assert.ok(first.out.response.body.includes(session), "同一个会话号也交回给 Siri");
	assert.deepEqual(storedSessions(), [session], "本地记住的也是这个会话号");

	const second = await trigger({ args, url: followUpUrl(session), body: ask("追问一句") });
	assert.equal(up.requests.length, 2);
	assert.equal(up.requests[1].headers[SESSION_HEADER], session, "追问必须沿用同一个会话号");
	assert.equal(up.requests[1].headers["x-title"], "Siri");
	assert.ok(second.out.response.body.includes(session));
	assert.equal(storedSessions().length, 1, "追问没有新建会话");

	await trigger({ args, body: ask("另起一个话题") });
	assert.equal(up.requests.length, 3);
	const another = up.requests[2].headers[SESSION_HEADER];
	assert.match(another, /^sess_/, "新对话生成新的会话号");
	assert.notEqual(another, session);
	assert.equal(first.json.content, "回答");
});

test("自定义服务商：同一轮里上游拒收工具后自动重试，重试请求仍带同一个会话号", async t => {
	let calls = 0;
	const up = await startUpstream((req, res) => {
		calls++;
		if (req.body.tools) return reply(res, { error: { message: "tools are not supported for this model" } }, 400);
		return reply(res, openaiReply("重试成功"));
	});
	t.after(() => up.close());
	surge.reset();
	const args = customArgs(up, {}, { ImageProvider: `custom:${ID}`, ImageModel: "img-1" });
	const result = await trigger({ args, body: ask("画一只猫") });
	assert.equal(result.json.content, "重试成功");
	assert.equal(up.requests.length, 2, "第一次带工具被拒，去掉工具重试一次");
	assert.ok(up.requests[0].body.tools, "第一次请求带绘图工具");
	assert.equal(up.requests[1].body.tools, undefined, "重试去掉了工具");
	const session = up.requests[0].headers[SESSION_HEADER];
	assert.match(session, /^sess_/);
	assert.equal(up.requests[1].headers[SESSION_HEADER], session, "重试沿用同一会话号");
	assert.equal(up.requests[1].headers["x-title"], "Siri");
});

test("自定义服务商：写作工具「撰写」和视觉智能各自生成会话号并带到请求头，彼此不复用", async t => {
	const up = await startUpstream((_, res) => reply(res, openaiReply("正文\n@@@\n建议一\n建议二\n建议三")));
	t.after(() => up.close());
	surge.reset();
	const args = customArgs(up);

	const compose = await trigger({ args, headers: { "user-agent": AGENTS.compose }, body: composeBody([{ type: "text", text: "帮我写一段" }]) });
	const composeSession = up.requests[0].headers[SESSION_HEADER];
	assert.match(composeSession, /^sess_/);
	assert.ok(compose.out.response.body.includes(composeSession), "创作响应交回同一会话号");

	const vision = await trigger({ args, headers: { "user-agent": AGENTS.vision }, body: visionBody([IMG]) });
	const visionSession = up.requests[1].headers[SESSION_HEADER];
	assert.match(visionSession, /^sess_/);
	assert.notEqual(visionSession, composeSession);
	assert.ok(vision.out.response.body.includes(visionSession), "视觉智能响应交回同一会话号");
});

test("自定义服务商：Siri 对话里触发画图时，绘图请求同样带当前会话号", async t => {
	const up = await startFakeProvider({
		chat: () => ({
			body: {
				choices: [
					{
						message: {
							role: "assistant",
							content: "",
							tool_calls: [{ id: "call-1", type: "function", function: { name: "generate_image", arguments: JSON.stringify({ prompt: "a cat", caption: "一只猫" }) } }],
						},
					},
				],
			},
		}),
		image: () => ({ body: { data: [{ b64_json: bytesToBase64(fakePng(64, 64, 200)) }] } }),
	});
	t.after(() => up.close());
	surge.reset();
	const args = customArgs(up, {}, { ImageProvider: `custom:${ID}`, ImageModel: "img-1" });
	await trigger({ args, body: ask("画一只猫") });
	const chat = up.requests.find(req => req.url === "/v1/chat/completions");
	const draw = up.requests.find(req => req.url === "/v1/images/generations");
	assert.ok(chat && draw, "先请求对话模型，再请求绘图接口");
	const session = chat.headers[SESSION_HEADER];
	assert.match(session, /^sess_/);
	assert.equal(draw.headers[SESSION_HEADER], session, "绘图请求沿用同一会话号");
	assert.equal(draw.headers["x-title"], "Siri");
	assert.equal(draw.body.prompt, "a cat");
});

test("自定义服务商：没有对话的面板入口也带会话头——测试连接、列模型、直接画图各自生成一次性 sess_ 号", async t => {
	const up = await startUpstream((req, res) => {
		if (req.url === "/v1/models") return reply(res, { data: [{ id: "m-1" }] });
		if (req.url === "/v1/images/generations") return reply(res, { data: [{ b64_json: bytesToBase64(fakePng(64, 64, 200)) }] });
		return reply(res, openaiReply("pong"));
	});
	t.after(() => up.close());
	surge.reset();
	const args = customArgs(up, {}, { ImageProvider: `custom:${ID}`, ImageModel: "img-1" });
	const cfg = resolveConfig(args);
	assert.equal(cfg.ok, true);
	assert.equal(cfg.image.ok, true);

	const test = await testModel(cfg, { timeout: 5 });
	assert.equal(test.ok, true);
	const listed = await listModelsWithMeta(cfg, { timeout: 5 });
	assert.deepEqual(listed.models, ["m-1"]);
	const bytes = await generateImage(cfg.image, "a cat", { timeout: 5 });
	assert.ok(bytes.length > 0);

	const sent = ["/v1/chat/completions", "/v1/models", "/v1/images/generations"].map(path => up.requests.find(req => req.url === path));
	for (const req of sent) {
		assert.ok(req, "三种请求都应该到达上游");
		assert.match(req.headers[SESSION_HEADER], /^sess_[0-9a-f-]{36}$/, `${req.url} 必须带合规的一次性会话号`);
		assert.equal(req.headers["x-title"], "Siri");
		assert.ok(!JSON.stringify(req.headers).includes("{session_id}"), "占位符不能原样发出去");
	}
});
