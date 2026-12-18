import assert from "node:assert/strict";
import { test } from "node:test";
import { createInference } from "../src/siwc/inference.mjs";

const token = "access-token-must-never-appear";
const rotated = token + "-new";
const privateText = "私密的用户文字";
const secret = token + privateText;
const question = { messages: [{ role: "user", parts: [{ type: "text", text: privateText }] }] };
const row = (slug, display_name = slug) => ({ visibility: "list", slug, display_name });
const ok = body => ({ status: 200, body });
const models = (...rows) => ok(JSON.stringify({ models: rows }));
const catalog = models(row("model-A", "甲"), row("model-B", "乙"));
const delta = text => ({ type: "response.output_text.delta", delta: text });
const complete = { type: "response.completed", response: { status: "completed" } };
const sse = (...events) => ok(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
const answer = sse(delta("好的"), complete);

// 仅注入内存授权和传输函数，测试不调用外部服务。
function setup(...queue) {
	const calls = [], accesses = [];
	const session = { activeId: "first" };
	const api = createInference({
		auth: {
			status: () => session,
			async access(options) {
				accesses.push(options);
				return options.force ? rotated : token;
			},
		},
		async request(options) {
			calls.push(options);
			const next = queue.shift();
			return typeof next === "function" ? next(session) : next;
		},
	});
	return { ...api, calls, accesses, session };
}

test("订阅直连：列表只返回可展示的有效型号，保留账号目录顺序，过滤重复和无关字段", async () => {
	const api = setup(models(null, { ...row("hidden"), visibility: "hide" }, row(""), row("bad slug"), { slug: "private" }, { ...row("beta", "乙"), extra: 123 }, row("alpha"), row("beta")));
	assert.deepEqual(await api.listModels(), [{ slug: "beta", display_name: "乙" }, { slug: "alpha", display_name: "alpha" }]);
	assert.equal(api.calls.length, 1);
	assert.equal(api.calls[0].url, "https://api.openai.com/v1/models");
	assert.equal(api.calls[0].method, "GET");
	assert.equal(api.calls[0].body, undefined);
	for (const reply of [ok("not json"), ok('{"data":[]}'), models(), models({ ...row("only"), visibility: "hidden" })]) {
		await assert.rejects(setup(reply).listModels(), /模型/);
	}
});

test("订阅直连：auto 使用首个可见型号，撰写和追问保留文字上下文，不发送供应商扩展或本地时间", async () => {
	const api = setup(catalog, answer);
	const messages = [
		...question.messages,
		{ role: "assistant", parts: [{ type: "text", text: "好的" }] },
		{ role: "user", parts: [{ type: "text", text: "改成" }, { type: "text", text: "短句" }] },
	];
	const system = "写作指令";
	const result = await api.ask({ model: "auto", system, messages, max_output_tokens: 10, temperature: 0, previous_response_id: "old", tools: [], timeout: 19 });
	assert.deepEqual(result, { text: "好的", toolCalls: [], model: "model-A" });
	assert.equal(api.calls.length, 2);
	const post = api.calls[1];
	assert.equal(post.url, "https://api.openai.com/v1/responses");
	assert.equal(post.method, "POST");
	assert.equal(post.headers.Accept, "text/event-stream");
	assert.equal(post.headers["Content-Type"], "application/json");
	assert.deepEqual(JSON.parse(post.body), {
		input: [{ role: "user", content: privateText }, { role: "assistant", content: "好的" }, { role: "user", content: "改成\n短句" }],
		instructions: system, store: false, stream: true, model: "model-A",
	});
	for (const call of api.calls) {
		assert.ok(call.timeout <= 19 && call.timeout > 0);
		assert.equal(call.headers.Authorization, "Bearer " + token);
		assert.equal(call["auto-redirect"], false);
		assert.equal(call["auto-cookie"], false);
		assert.equal(call.redirection, false);
	}
});

test("订阅直连：指定型号先核对目录，每次检查当前账号，不把历史模型沿用到另一个账号", async () => {
	const api = setup(catalog, answer, models(row("other")));
	assert.equal((await api.ask({ ...question, model: "model-B" })).model, "model-B");
	api.session.activeId = "second";
	await assert.rejects(api.ask({ ...question, model: "model-A" }), /所选模型/);
	assert.equal(api.calls.length, 3);
	assert.deepEqual(api.accesses.map(a => a.accountId), ["first", "second"]);
});

test("订阅直连：收到 401 只强制刷新一次，并用新令牌重新获取目录", async () => {
	const unauthorized = { status: 401, body: secret };
	const api = setup(catalog, unauthorized, models(row("model-C")), answer);
	assert.equal((await api.ask(question)).model, "model-C");
	assert.deepEqual(api.accesses, [{ accountId: "first" }, { accountId: "first", force: true, previousToken: token }]);
	assert.deepEqual(api.calls.map(c => c.headers.Authorization), [token, token, rotated, rotated].map(t => "Bearer " + t));
	const denied = setup(unauthorized, unauthorized);
	await assert.rejects(denied.ask(question), /授权/);
	assert.equal(denied.calls.length, 2);
	const changed = setup(catalog, unauthorized, models(row("model-C")));
	await assert.rejects(changed.ask({ ...question, model: "model-A" }), /所选模型/);
	assert.equal(changed.calls.length, 3);
});

test("订阅直连：模型查询时退出、切号、刷新时变更账号均拒绝发送问题", async () => {
	for (const nextId of [null, "second"]) {
		const api = setup(session => {
			session.activeId = nextId;
			return catalog;
		});
		await assert.rejects(api.ask(question), /切换或退出/);
		assert.equal(api.calls.length, 1);
	}
	let id = "first", calls = 0;
	const api = createInference({
		auth: { status: () => ({ activeId: id }), access({ force }) { if (force) id = "second"; return token; } },
		request: () => { calls++; return { status: 401 }; },
	});
	await assert.rejects(api.ask(question), /切换或退出/);
	assert.equal(calls, 1);
});

test("订阅直连：解析 CRLF、心跳、多行数据和终态，绝不重复拼接或把推理说明当回答", async () => {
	const stream = "\uFEFF: keepalive\r\n\r\nevent: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\r\ndata: \"delta\":\"回答\"}\r\n\r\ndata: " + JSON.stringify(complete) + "\r\n\r\ndata: [DONE]\r\n\r\n";
	assert.equal((await setup(catalog, ok(stream)).ask(question)).text, "回答");
	const output = [
		{ type: "reasoning", summary: [privateText] },
		{ type: "message", phase: "commentary", content: [{ type: "output_text", text: "正在思考" }] },
		{ type: "message", content: [{ type: "output_text", text: "回答" }, { type: "output_text", text: "完毕" }] },
	];
	const finish = { ...complete, response: { status: "completed", output } };
	for (const result of [sse(finish), sse(delta("重复分片"), finish)]) {
		assert.equal((await setup(catalog, result).ask(question)).text, "回答完毕");
	}
});

test("订阅直连：断流、服务端失败、未完成、空回答、事件矛盾、返回工具均拒绝", async () => {
	const first = delta("半句");
	for (const result of [
		sse(first), sse(first, { type: "response.incomplete" }), sse(first, { type: "response.failed" }),
		sse(first, { type: "error" }), sse(first, { type: "response.output_item.added", item: { type: "function_call" } }, complete), sse(complete), sse(first, complete, first), sse(first, complete, complete),
		sse(first, { ...complete, response: { status: "incomplete" } }), sse(first, { ...complete, response: { output: [{ type: "tool_call" }] } }),
		ok("data: [DONE]\n\n"), ok("data: bad json\n\n"), ok("event: response.failed\ndata: " + JSON.stringify(complete)),
		ok(JSON.stringify(complete)), sse(delta(token), complete), ok("event: error\n\n" + answer.body),
	]) {
		const api = setup(catalog, result);
		await assert.rejects(api.ask(question), err => !err.message.includes("半句") && !err.message.includes(token));
		assert.equal(api.calls.length, 2);
	}
});

test("订阅直连：用量不足与暂时不可查分别提示，错误体、网络异常和令牌不出现在输出中", async () => {
	for (const [code, match] of [
		["subscription_sharing_usage_limit_exceeded", /使用限制/],
		["subscription_sharing_usage_unavailable", /无法核对/],
		["subscription_sharing_user_not_eligible", /不允许/],
	]) {
		const error = { code, message: secret };
		for (const response of [
			{ status: 429, body: JSON.stringify({ error }) },
			sse(delta("半句"), { type: "response.failed", response: { error } }),
			sse({ type: "error", code, message: secret }),
		]) {
			const api = setup(catalog, response);
			await assert.rejects(api.ask(question), err => match.test(err.message) && !err.message.includes(secret));
			assert.equal(api.calls.length, 2);
		}
	}
	for (const failure of [() => { throw new Error(secret); }, { status: 403, body: secret }, { status: 503, body: secret }, { status: 302, body: secret }]) {
		const api = setup(catalog, failure);
		await assert.rejects(api.ask(question), err => !err.message.includes(privateText) && !err.message.includes(token));
		assert.equal(api.calls.length, 2);
	}
});

test("订阅直连：无效消息、照片、工具、过期预算不发出任何请求", async () => {
	const api = setup();
	for (const messages of [[], [{ role: "system", parts: [] }], [{ role: "user", parts: [] }], [{ role: "user", parts: [{ type: "image", data: "private" }] }], [{ role: "user", parts: [{ type: "tool_call" }] }]]) {
		await assert.rejects(api.ask({ messages }));
	}
	await assert.rejects(api.ask({ ...question, timeout: 0 }), /超时/);
	assert.equal(api.calls.length, 0);
});

test("订阅直连：续期和授权失败安全提示，不透传内部错误，不请求推理接口", async () => {
	let count = 0;
	for (const [code, match] of [["AUTH_NETWORK", /稍后重试/], ["AUTH_BUSY", /稍后重试/], ["PLAN_DISABLED", /授权使用订阅额度/], ["SIGN_IN_REQUIRED", /登录/]]) {
		const api = createInference({
			auth: { access() { throw Object.assign(new Error(secret), { code }); } },
			request: () => count++,
		});
		await assert.rejects(api.ask(question), err => match.test(err.message) && !err.message.includes(secret));
	}
	assert.equal(count, 0);
});

// 三幅本地生成的 2 × 2 静态纯色小图。测试不下载图片。
const png = { type: "image", mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEUAAIBKwr76AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC" };
const webp = { type: "image", mime: "image/webp", data: "UklGRjYAAABXRUJQVlA4ICoAAABwAQCdASoCAAIAAgA0JaACdAFAAAD++sQ//0JP/+Js//pNnwiowmkjsAA=" };
const jpeg = { type: "image", mime: "image/jpeg", data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAFCP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADSVWEf/2Q==" };
const user = (...parts) => ({ role: "user", parts });
const vision = { messages: [user(jpeg)] };
const web = { ...question, webSearch: true };
const both = { ...vision, webSearch: true };
const imagePart = p => ({ type: "input_image", image_url: "data:" + p.mime + ";base64," + p.data, detail: "auto" });
const capable = { ...row("both"), input_modalities: ["text", "image"], web_search_tool_type: "text" };
const textOnly = { ...row("plain"), input_modalities: ["text"], supports_web_search: false };

test("订阅直连：视觉智能纯图、混排多图和带图追问保持顺序，不上传文件或追加用户位置", async () => {
	const api = setup(catalog, answer, catalog, answer);
	await api.ask(vision);
	assert.deepEqual(JSON.parse(api.calls[1].body), {
		model: "model-A", input: [{ role: "user", content: [imagePart(jpeg), { type: "input_text", text: "请识别图片，按要求用文字回答。" }] }], store: false, stream: true,
	});
	await api.ask({ messages: [
		user(png, { type: "text", text: "比较" }, webp),
		{ role: "assistant", parts: [{ type: "text", text: "相同" }] }, ...question.messages,
	], webSearch: true, tools: [{ type: "web_search", user_location: { city: "private" } }] });
	assert.deepEqual(JSON.parse(api.calls[3].body), {
		model: "model-A", store: false, stream: true, tools: [{ type: "web_search" }],
		input: [
			{ role: "user", content: [imagePart(png), { type: "input_text", text: "比较" }, imagePart(webp)] },
			{ role: "assistant", content: "相同" }, { role: "user", content: privateText },
		],
	});
	assert.deepEqual(api.calls.map(call => call.url), ["models", "responses", "models", "responses"].map(path => "https://api.openai.com/v1/" + path));
});

test("订阅直连：角色、来源、类型或格式无效时整轮拒绝，不发送剩余文本", async () => {
	const api = setup();
	for (const invalid of [
		{ ...png, data: "https://example.com/a.png" }, { ...png, mime: "image/webp" }, { ...png, data: png.data.slice(0, -4) },
		{ ...jpeg, data: jpeg.data.slice(0, -4) + "!!!!" }, { ...webp, mime: "image/gif" }, { ...png, type: "input_image" },
		{ type: "image_ref", id: "local" }, { type: "image_url", url: "https://example.com" }, { type: "file" }, { type: "text", text: {} },
	]) await assert.rejects(api.ask({ messages: [user(...question.messages[0].parts, invalid)] }), /附件/);
	await assert.rejects(api.ask({ messages: [{ role: "assistant", parts: [jpeg] }, ...question.messages] }), /附件/);
	await assert.rejects(api.ask({ ...web, webSearch: "true" }), /开关/);
	assert.equal(api.accesses.length, 0);
	assert.equal(api.calls.length, 0);
});

test("订阅直连：按请求挑选显式支持能力的首个型号，拒绝不兼容的指定型号，不猜测工具检索是联网搜索", async () => {
	const listing = models(textOnly, row("unknown"), { ...row("image"), input_modalities: ["image", "text"] }, { ...row("web"), supports_web_search: true }, capable, { ...capable, slug: "second" });
	for (const [input, expected] of [[question, "plain"], [vision, "image"], [web, "web"], [both, "both"]]) {
		const api = setup(listing, answer);
		assert.equal((await api.ask(input)).model, expected);
		assert.equal(JSON.parse(api.calls[1].body).model, expected);
	}
	const fallback = setup(models(textOnly, { ...row("unknown"), supports_search_tool: false }), answer);
	assert.equal((await fallback.ask(both)).model, "unknown");
	for (const [input, expected] of [[vision, /不支持图片/], [web, /关闭联网搜索/], [both, /关闭联网搜索/]]) {
		for (const [list, model] of [[listing, "plain"], [models(textOnly), "auto"]]) {
			const api = setup(list);
			await assert.rejects(api.ask({ ...input, model }), expected);
			assert.equal(api.calls.length, 1);
		}
	}
});

const citation = (url, title) => ({ type: "url_citation", url, title, start_index: 0, end_index: 2 });
const annotation = item => ({ type: "response.output_text.annotation.added", annotation: item });
const searchItem = status => ({ type: "web_search_call", id: "ws_1", status, action: { type: "search", query: privateText } });
const searchEvent = status => ({ type: "response.web_search_call." + status, item_id: "ws_1" });
const final = (...items) => ({ type: "response.completed", response: { status: "completed", output: items } });
const output = (...annotations) => ({ type: "message", content: [{ type: "output_text", text: "答案", annotations }] });

test("订阅识图：完成帧不重复正文时保留文字分片、文本完成、内容完成或消息完成事件中的回答", async () => {
	const ref = { output_index: 1, item_id: "answer", content_index: 0 };
	const item = { ...output(), id: "answer", role: "assistant", status: "completed", phase: "final_answer" };
	const reasoning = { type: "reasoning", summary: [privateText] };
	for (const events of [
		[delta("答"), delta("案"), final()],
		[delta("答案"), final(reasoning)],
		[{ type: "response.output_item.done", item: reasoning }, delta("答案"), final(reasoning)],
		[{ type: "response.output_item.added", output_index: 0, item: { type: "message", phase: "commentary" } }, final(output())],
		[{ type: "response.output_item.added", output_index: 0, item: { type: "message", phase: "commentary", id: "c" } }, final(item)],
		[{ ...ref, type: "response.output_text.done", text: "答案" }, final(reasoning)],
		[{ ...ref, type: "response.content_part.done", part: item.content[0] }, complete],
		[{ type: "response.output_item.done", output_index: 1, item }, final(reasoning, { ...item, content: [] })],
		[{ ...ref, ...delta("答案") }, { ...ref, type: "response.output_text.done", text: "答案" },
			{ ...ref, type: "response.content_part.done", part: item.content[0] },
			{ type: "response.output_item.done", output_index: 1, item }, final()],
	]) {
		const api = setup(catalog, sse(...events));
		assert.equal((await api.ask(vision)).text, "答案");
		assert.equal(api.calls.length, 2);
	}
});

test("订阅识图：按消息和内容序号还原正文，忽略过程说明、推理、搜索前的预告，不重复附上来源", async () => {
	const commentary = { type: "message", id: "c", phase: "commentary", content: [{ type: "output_text", text: privateText }] };
	const progress = [
		{ type: "response.output_item.added", output_index: 0, item: { ...commentary, content: [] } },
		{ ...delta(privateText), item_id: "c", output_index: 0 },
		{ type: "response.output_item.done", output_index: 0, item: commentary },
	];
	const source = citation("https://example.org/source", "来源");
	const first = { type: "response.content_part.done", output_index: 1, item_id: "a", content_index: 0, part: output(source).content[0] };
	const second = { ...delta("完毕"), output_index: 1, item_id: "a", content_index: 1 };
	const result = await setup(catalog, sse(...progress, second, first, annotation(source), final())).ask(both);
	assert.equal(result.text, "答案完毕");
	assert.equal(result.annotations.length, 1);
	const searched = sse(searchEvent("searching"), searchEvent("completed"), first,
		{ type: "response.output_item.done", item: searchItem("completed") }, final(searchItem("completed")));
	assert.equal((await setup(catalog, searched).ask(both)).text, "答案");
	for (const stream of [
		sse(...progress, complete), sse(delta(privateText), final(commentary)),
		sse(delta(privateText), searchEvent("searching"), searchEvent("completed"), final(searchItem("completed"))),
		sse(first, { type: "response.failed" }), sse(first, { type: "response.incomplete" }), sse(first),
		sse(first, { type: "response.output_item.done", item: { ...output(), status: "incomplete" } }, complete),
		sse(first, { type: "response.refusal.done", refusal: privateText }, complete),
		sse({ type: "response.output_text.done", text: token }, final()),
	]) await assert.rejects(setup(catalog, stream).ask(both), err => !err.message.includes(privateText) && !err.message.includes(token));
});

test("订阅识图：确实没有文字时只报告阶段和计数，不重发图片或显示上游内容", async () => {
	const api = setup(catalog, sse(final({ type: "reasoning", summary: [secret] })));
	await assert.rejects(api.ask(vision), err => /没有返回文字/.test(err.message) && /图片 1/.test(err.message) && /正文 0/.test(err.message) && !err.message.includes(privateText) && !err.message.includes(token));
	assert.equal(api.calls.length, 2);
});

test("订阅直连：搜索由服务端执行，增量及终态引用去重为 Siri 卡片，不泄露搜索词或重复文字", async () => {
	const source = citation("https://example.com/a", "甲 \n 页");
	const stream = sse(
		{ type: "response.output_item.added", item: searchItem("in_progress") },
		searchEvent("in_progress"), searchEvent("searching"), searchEvent("completed"),
		{ type: "response.output_item.done", item: searchItem("completed") },
		delta("重复"), annotation(source),
		final(searchItem("completed"), output(source, citation("javascript:alert(1)", "bad"), citation("https://example.com/b", "乙"))),
	);
	const api = setup(catalog, stream);
	assert.deepEqual(await api.ask(web), {
		model: "model-A", text: "答案", toolCalls: [],
		annotations: [
			{ type: "url_citation", url_citation: { index: 0, url: source.url, title: "甲 页" } },
			{ type: "url_citation", url_citation: { index: 1, url: "https://example.com/b", title: "乙" } },
		],
	});
	assert.equal(api.calls.length, 2);
	for (const event of [
		annotation(source),
		{ type: "response.content_part.done", part: output(source).content[0] },
		{ type: "response.output_item.done", item: output(source) },
	]) {
		assert.equal((await setup(catalog, sse(event, delta("回答"), complete)).ask(web)).annotations.length, 1);
	}
	assert.equal((await setup(catalog, answer).ask(web)).annotations, undefined);
});

test("订阅直连：搜索失败、未完成和未开启却返回搜索事件均不采信，能力被拒绝时不降级重发", async () => {
	for (const stream of [
		sse(delta("半句"), { type: "response.completed" }),
		sse(final({ ...output(), status: "incomplete" })),
		sse(searchEvent("failed"), delta("半句"), complete),
		sse(searchEvent("searching"), delta("半句"), complete),
		sse(final(searchItem("in_progress"), output())),
		sse(final(searchItem("failed"), output())),
		sse(final({ type: "function_call" }, output())),
	]) await assert.rejects(setup(catalog, stream).ask(web), err => !err.message.includes("半句"));
	await assert.rejects(setup(catalog, sse(final(searchItem("completed"), output()))).ask(question));
	const error = { code: "subscription_sharing_unsupported_capability", message: secret };
	for (const response of [{ status: 403, body: JSON.stringify({ error }) }, sse({ type: "response.failed", response: { error } })]) {
		for (const [input, expected] of [[vision, /不支持图片/], [web, /关闭联网搜索/], [both, /关闭联网搜索/]]) {
			const api = setup(catalog, response);
			await assert.rejects(api.ask(input), err => expected.test(err.message) && !err.message.includes(secret));
			assert.equal(api.calls.length, 2);
		}
	}
});

test("订阅直连：续期后重新核对图片与搜索能力；旧令牌、新令牌均不能出现在卡片中", async () => {
	const unauthorized = { status: 401 };
	const denied = setup(catalog, unauthorized, models(textOnly));
	await assert.rejects(denied.ask(both), /关闭联网搜索/);
	assert.equal(denied.calls.length, 3);
	for (const item of [
		citation("https://example.com/", token), citation("https://example.com/", token.replaceAll("-", "%2D")), citation("https://example.com/" + rotated, "标题"),
		citation("https://example.com/" + token.replaceAll("-", "%2D"), "标题"), citation("https://example.com/?access_token=xyz", "标题"),
	]) {
		const api = setup(catalog, unauthorized, models(capable), sse(final(output(item))));
		await assert.rejects(api.ask(both), err => /异常/.test(err.message) && !err.message.includes(token));
		assert.equal(api.calls.length, 4);
		assert.equal(api.calls[3].headers.Authorization, "Bearer " + rotated);
		assert.deepEqual(JSON.parse(api.calls[3].body), { ...JSON.parse(api.calls[1].body), model: "both" });
	}
});

test("订阅思考强度：目录只返回可用档位，按强度排序，过滤未知值和私有描述", async () => {
	const api = setup(models(
		{ ...row("gpt-6.3-astra"), supported_reasoning_levels: [{ effort: "high", description: secret }, "auto", "low", "high", null, secret, { effort: [] }] },
		{ ...row("other"), supported_reasoning_efforts: ["max", { reasoning_effort: "medium" }, "none", "minimal"] },
		{ ...row("third"), supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }, "medium"] },
		{ ...row("gpt-6.2-sol"), supported_reasoning_levels: [], supported_reasoning_efforts: ["low"] },
		{ ...row("gpt-6.1-sol"), supported_reasoning_levels: null },
		{ ...row("gpt-6-luna"), supported_reasoning_levels: ["invalid", "off", "AUTO"] },
		row("gpt-6.3-astra-custom"), row("gpt-6.2-astra"), row("gpt-5.4-pro"),
	));
	const rows = await api.listModels();
	assert.deepEqual(rows.map(r => r.levels), [
		["low", "high"], ["none", "minimal", "medium", "max"], ["medium", "xhigh"], undefined, undefined, undefined, undefined,
		["low", "medium", "high", "xhigh", "max"], ["medium", "high", "xhigh"],
	]);
	assert.ok(!JSON.stringify(rows).includes(secret));
});

test("订阅思考强度：仅显式支持时发送 reasoning.effort，自动不带参数，不改变选型、识图和联网", async () => {
	const listing = models({ ...textOnly, supported_reasoning_levels: ["max", "low", "none"] }, { ...capable, supported_reasoning_levels: ["low", "none", "high"] });
	for (const [effort, expected] of [["auto", undefined], ["max", undefined], ["high", undefined], ["low", "low"], ["none", "none"]]) {
		const api = setup(listing, answer);
		await api.ask({ ...both, effort, reasoning: { effort: "max", summary: "detailed" }, reasoning_effort: "high" });
		const body = JSON.parse(api.calls[1].body);
		assert.equal(body.model, "both");
		assert.deepEqual(body.reasoning, expected ? { effort: expected } : undefined);
		assert.ok(!Object.hasOwn(body, "reasoning_effort"));
		assert.deepEqual(body.tools, [{ type: "web_search" }]);
		assert.deepEqual(body.input[0].content[0], imagePart(jpeg));
	}
	const explicit = setup(listing, answer);
	await explicit.ask({ ...question, model: "plain", effort: "max" });
	assert.deepEqual(JSON.parse(explicit.calls[1].body).reasoning, { effort: "max" });
	const invalid = setup();
	for (const effort of ["off", "HIGH", "medium ", [], null, 1, { effort: "low" }]) {
		await assert.rejects(invalid.ask({ ...question, effort }), /思考强度/);
	}
	assert.equal(invalid.accesses.length, 0);
	assert.equal(invalid.calls.length, 0);
});

test("订阅思考强度：续期后用新目录重新验证，失效档位不发送", async () => {
	const model = "gpt-6.3-astra";
	const api = setup(models(row(model)), { status: 401 }, models({ ...row(model), supported_reasoning_levels: ["low"] }), answer);
	assert.equal((await api.ask({ ...question, model, effort: "max" })).text, "好的");
	assert.deepEqual(JSON.parse(api.calls[1].body).reasoning, { effort: "max" });
	assert.equal(JSON.parse(api.calls[3].body).reasoning, undefined);
	assert.equal(api.calls.length, 4);
});

test("订阅思考强度：上游明确拒绝强度时提示恢复自动，不误报搜索错误，不回显原文或重发", async () => {
	const error = { code: "unsupported_value", param: "reasoning.effort", message: secret };
	for (const response of [
		{ status: 400, body: JSON.stringify({ error }) },
		sse({ type: "response.failed", response: { error } }),
		sse({ type: "error", ...error }),
	]) {
		const api = setup(models(row("gpt-6.3-astra")), response);
		await assert.rejects(api.ask({ ...web, effort: "high" }), err => /思考强度.*自动/.test(err.message) && !err.message.includes(secret) && !err.message.includes("搜索"));
		assert.equal(api.calls.length, 2);
	}
});
