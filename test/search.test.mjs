import assert from "node:assert/strict";
import { test } from "node:test";
import "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { IMAGE_TOOL, generateImage } from "../src/image.mjs";
import { buildRequest, parseResponse } from "../src/llm.mjs";
import { readSettings } from "../src/settings.mjs";
import { screenConfig } from "../src/search.mjs";
import { openPanel } from "./panel-harness.mjs";
import { stubHttp } from "./helpers.mjs";

const messages = [{ role: "user", parts: [{ type: "text", text: "最新消息" }] }];
const config = (Provider, args = {}) => resolveConfig({ Provider, GrokKey: "g", OpenAIKey: "o", ClaudeKey: "c", GeminiKey: "m", DeepSeekKey: "d", WebSearch: "1", ...args });
const request = cfg => {
	const req = buildRequest(cfg, "系统", messages, { tools: [IMAGE_TOOL], serverTools: cfg.serverTools });
	return { ...req, body: JSON.parse(req.body) };
};
const parse = json => parseResponse(200, JSON.stringify(json), "application/json");
const annotation = { type: "url_citation", title: "来源", url: "https://example.org/" };
const message = { type: "message", content: [{ type: "output_text", text: "最新消息", annotations: [annotation] }] };

test("Grok 和 OpenAI 使用 Responses 联网，保留画图工具；Grok 可单独搜索 X", () => {
	for (const id of ["grok", "openai"]) {
		const cfg = config(id);
		const { body, url } = request(cfg);
		assert.equal(url, cfg.baseURL + "/responses");
		assert.equal(body.store, false);
		assert.deepEqual(body.tools.map(t => t.type), ["function", "web_search"]);
		assert.equal(body.tools[0].name, "generate_image");
		const off = request(config(id, { WebSearch: "0" }));
		assert.equal(off.body.tools[0].type, "function");
		assert.equal(off.body.tools[0].name, "generate_image");
	}
	assert.deepEqual(request(config("grok", { XSearch: "1" })).body.tools.map(t => t.type), ["function", "web_search", "x_search"]);
});

test("DeepSeek 和 Claude 沿用原协议，服务端搜索和客户端画图各自声明", () => {
	const ds = request(config("deepseek"));
	assert.ok(ds.url.endsWith("/chat/completions"));
	assert.deepEqual(ds.body.tools.map(t => t.type), ["function", "deepseek_web_search", "deepseek_read_url"]);
	assert.deepEqual(ds.body.thinking, { type: "disabled" });
	assert.equal(request(config("deepseek", { ReadURL: "0" })).body.tools.length, 2);
	const claude = request(config("claude"));
	assert.ok(claude.url.endsWith("/messages"));
	assert.deepEqual(claude.body.tools[1], { name: "web_search", type: "web_search_20250305", max_uses: 5 });
	assert.deepEqual(claude.body.tools[0].input_schema, IMAGE_TOOL.parameters);
});

test("Gemini 联网标记与画图互斥，由主流程按意图切换；原生返回解析引用和思考", () => {
	const cfg = config("gemini");
	assert.equal(cfg.toolsExclusive, true);
	const search = buildRequest(cfg, "系统", messages, { serverTools: cfg.serverTools });
	const body = JSON.parse(search.body);
	assert.ok(search.url.endsWith(":generateContent"));
	assert.equal(search.headers["x-goog-api-key"], "m");
	assert.deepEqual(body.tools, [{ google_search: {} }]);
	const parts = [{ thought: true, text: "思考" }, { text: "结果" }, { functionCall: { name: "generate_image", args: { prompt: "ink" } } }];
	const result = parse({ candidates: [{ content: { parts }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.org/", title: "来源" } }] } }] });
	assert.equal(result.text, "结果");
	assert.equal(result.annotations[0].url_citation.url, "https://example.org/");
	assert.deepEqual(result.toolCalls, [{ name: "generate_image", arguments: { prompt: "ink" } }]);
});

test("识屏只在确有 Responses 联网配置时切协议，DeepSeek 和普通中转保持兼容", () => {
	const relay = config("relay", { RelayURL: "https://example.org/v1/chat/completions", RelayModel: "m" });
	assert.equal(screenConfig(relay).format, "responses");
	const screen = screenConfig(relay);
	const tool = { name: "extract_calendar_event", parameters: { type: "object" } };
	assert.equal(JSON.parse(buildRequest(screen, "", messages, { tools: [tool], requireTool: true }).body).tool_choice, "required");
	assert.equal(JSON.parse(buildRequest(screen, "", messages).body).tool_choice, undefined);
	assert.equal(screenConfig(relay).serverTools, undefined);
	const relayOff = config("relay", { RelayURL: "https://example.org/v1/chat/completions", RelayModel: "m", WebSearch: "0" });
	assert.equal(screenConfig(relayOff).format, "openai");
	assert.equal(screenConfig(relayOff).body.tool_choice, undefined);
	const ds = config("deepseek");
	assert.equal(screenConfig(ds).format, "openai");
	assert.equal(screenConfig(ds).baseURL, ds.baseURL);
});

test("OpenAI 兼容中转只有联网请求切到 Responses，画图参数保持有效", () => {
	const base = config("relay", { RelayURL: "https://example.org/v1/chat/completions", RelayModel: "m" });
	assert.equal(buildRequest(base, "系统", messages).url, "https://example.org/v1/chat/completions");
	const cfg = { ...base, ...base.searchConfig };
	const { url, body } = request(cfg);
	assert.equal(url, "https://example.org/v1/responses");
	assert.deepEqual(body.tools.map(t => t.type), ["function", "web_search"]);
	assert.deepEqual(body.tools[0].parameters, IMAGE_TOOL.parameters);
});

test("联网工具失败会给出中文错误；正文里的内部引用标记会被去掉", () => {
	assert.throws(() => parse({ output: [{ type: "web_search_call", status: "failed" }] }), /联网搜索失败/);
	assert.throws(() => parse({ content: [{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "unavailable" } }] }), /联网搜索失败（unavailable）/);
	const text = "- 第一条。 \uE200cite\uE202turn0search5\uE202turn0search7\uE201\n- [官网](https://example.org/) \uE200cite\uE202turn0view1\uE201\n- cite 和 turn0search0";
	const result = parse({ output: [{ type: "message", content: text }] });
	assert.equal(result.text, "- 第一条。\n- [官网](https://example.org/)\n- cite 和 turn0search0");
});

test("中转 SSE 分片拼接后去掉跨分片的内部引用，保留相邻标点", () => {
	const data = ["消息\uE200ci", "te\uE202turn0sea", "rch5\uE201。"].map(delta => "data: " + JSON.stringify({ type: "response.output_text.delta", delta }));
	const result = parseResponse(200, data.join("\n\n"), "text/event-stream");
	assert.equal(result.text, "消息。");
});

test("中转返回 SSE 时从完整事件读取来源和画图参数，正文只出现一次", () => {
	const response = { output: [message, { type: "function_call", status: "completed", name: "generate_image", arguments: '{"prompt":"ink"}' }] };
	const data = [{ type: "response.output_text.delta", delta: "最新消息" }, { type: "response.completed", response }];
	const reply = parseResponse(200, data.map(e => "data: " + JSON.stringify(e)).join("\n\n"), "text/event-stream");
	assert.equal(reply.text, "最新消息");
	assert.equal(reply.annotations[0].url_citation.url, "https://example.org/");
	assert.equal(reply.toolCalls[0].arguments.prompt, "ink");
});

test("模型页按需联网，关闭时保留独立的 X 搜索偏好", async () => {
	const panel = await openPanel({ args: { GrokKey: "g", WebSearch: "1" } });
	panel.go("模型");
	assert.equal(panel.switchOf("联网搜索").getAttribute("aria-checked"), "true");
	panel.switchOf("搜索 X").click();
	panel.switchOf("联网搜索").click();
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(readSettings(), { WebSearch: "0", XSearch: "1" });
	assert.equal(panel.switchOf("联网搜索").getAttribute("aria-checked"), "false");
});

test("绘图请求提前超时时标明所处阶段、代理和请求时限，避免重复计费", async t => {
	const seen = stubHttp(t, "post", (_, cb) => cb("timeout"));
	const image = { baseURL: "https://example.org/v1/responses", model: "img", extra: {} };
	await assert.rejects(generateImage(image, "ink", { timeout: 55 }), /图片生成超时.*Surge.*55 秒/);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "https://example.org/v1/images/generations");
});

test("自定义工具按名称合并，保留搜索参数和客户端工具定义", () => {
	const tools = [{ type: "web_search", search_context_size: "low" }, { type: "function", name: "generate_image" }];
	const cfg = config("custom:demo", { CustomIds: "demo", Custom_demo_Format: "responses", Custom_demo_URL: "https://example.org/v1", Custom_demo_Model: "m", Custom_demo_Body: JSON.stringify({ tools }) });
	const { body } = request(cfg);
	assert.deepEqual(body.tools.map(t => t.type), ["function", "web_search"]);
	assert.equal(body.tools[1].search_context_size, "low");
	assert.deepEqual(body.tools[0].parameters, IMAGE_TOOL.parameters);
});

test("只有搜索执行记录也能识别联网，工具声明和普通网址不算", () => {
	const message = { type: "message", content: "https://example.org" };
	assert.equal(parse({ output: [{ type: "web_search_call", status: "completed" }, message] }).searched, true);
	assert.ok(!parse({ tools: [{ type: "web_search" }], output: [message] }).searched);
});
