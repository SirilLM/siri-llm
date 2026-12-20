import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_REFINEMENTS } from "../src/compose.mjs";
import { createComposeSplitter, createThinkFilter, createUpstreamParser, parseSSEStream } from "../worker/sse.mjs";
import { createMemoryStore, decryptJson, encryptJson, packImage, unpackImage } from "../worker/store.mjs";

const toStream = chunks =>
	new ReadableStream({
		start(controller) {
			const enc = new TextEncoder();
			for (const chunk of chunks) controller.enqueue(enc.encode(chunk));
			controller.close();
		},
	});

test("parseSSEStream：跨分包、CRLF、多行 data、注释与 [DONE] 解析正确；超限中止", async () => {
	const events = [];
	const stream = toStream([": keep-alive\r\n\r\nevent: delta\r\nda", "ta: line1\r\ndata: line2\r\n\r\ndata: {\"ok\":1}\n\ndata: [DONE]\n\n"]);
	await parseSSEStream(stream, e => events.push(e));
	assert.deepEqual(events, [
		{ event: "delta", data: "line1\nline2" },
		{ event: "", data: '{"ok":1}' },
	]);

	await assert.rejects(() => parseSSEStream(toStream(["data: " + "a".repeat(200)]), () => {}, { maxBuffer: 64 }), /异常过长/);

	const ctrl = new AbortController();
	const hanging = new ReadableStream({ start() {} });
	setTimeout(() => ctrl.abort(new Error("请求超时")), 15);
	await assert.rejects(() => parseSSEStream(hanging, () => {}, { signal: ctrl.signal }), /请求超时/);
});

test("createUpstreamParser：OpenAI Chat / Responses / Anthropic / Gemini 文本、流式工具调用与引用解析", () => {
	const cases = [
		{
			name: "OpenAI Chat",
			chunks: [
				{ choices: [{ delta: { content: "你好" } }] },
				{ choices: [{ delta: { content: "世界", annotations: [{ type: "url_citation", url_citation: { url: "https://a.com", title: "A" } }] } }] },
				{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "generate_image", arguments: '{"prompt":"cat",' } }] } }] },
				{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"caption":"猫"}' } }] } }] },
			],
		},
		{
			name: "OpenAI Responses",
			chunks: [
				{ type: "response.output_text.delta", delta: "你好" },
				{ type: "response.output_text.delta", delta: "世界" },
				{ type: "response.output_text.annotation.added", annotation: { url: "https://a.com", title: "A" } },
				{ type: "response.output_item.added", output_index: 1, item: { type: "function_call", name: "generate_image", arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 1, delta: '{"prompt":"cat",' },
				{ type: "response.function_call_arguments.delta", output_index: 1, delta: '"caption":"猫"}' },
			],
		},
		{
			name: "Anthropic Messages",
			chunks: [
				{ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "秘密思考" } },
				{ type: "content_block_delta", delta: { type: "text_delta", text: "你好" } },
				{ type: "content_block_delta", delta: { type: "text_delta", text: "世界" } },
				{ type: "content_block_delta", delta: { type: "citations_delta", citation: { url: "https://a.com", title: "A" } } },
				{ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "generate_image", input: {} } },
				{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"prompt":"cat","caption":"猫"}' } },
			],
		},
		{
			name: "Gemini Native",
			chunks: [
				{ candidates: [{ content: { parts: [{ text: "秘密思考", thought: true }, { text: "你好" }] } }] },
				{
					candidates: [
						{
							content: { parts: [{ text: "世界" }, { functionCall: { name: "generate_image", args: { prompt: "cat", caption: "猫" } } }] },
							finishReason: "STOP",
							groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.com", title: "A" } }] },
						},
					],
				},
			],
		},
	];
	for (const item of cases) {
		const parser = createUpstreamParser();
		let text = "";
		for (const chunk of item.chunks) text += parser.feed(chunk).text;
		const { toolCalls, annotations } = parser.finalize();
		assert.equal(text, "你好世界", item.name);
		assert.deepEqual(toolCalls, [{ name: "generate_image", arguments: { prompt: "cat", caption: "猫" } }], item.name);
		assert.equal(annotations.length, 1, item.name);
		assert.equal(annotations[0].url_citation.url, "https://a.com", item.name);
	}

	const blocked = createUpstreamParser();
	assert.throws(() => blocked.feed({ promptFeedback: { blockReason: "SAFETY" } }), /SAFETY/);
	const safetyEnd = createUpstreamParser();
	safetyEnd.feed({ candidates: [{ finishReason: "SAFETY" }] });
	assert.throws(() => safetyEnd.finalize(), /SAFETY/);
});

test("createThinkFilter：流式剥离开头思考块，非思考立即透传，未闭合标签不吞内容", () => {
	const cases = [
		{ name: "跨分片思考块", parts: ["  <thi", "nk>先想", "一下</th", "ink>\n\n正式", "回答"], expected: "正式回答" },
		{ name: "连续两个思考块", parts: ["<thought>a</thought>\n<reasoning>b</reasoning>正文"], expected: "正文" },
		{ name: "非思考尖括号", parts: ["<3", " 开心"], expected: "<3 开心" },
		{ name: "正文中的标签保留", parts: ["这里讲", "一下 <think> 标签"], expected: "这里讲一下 <think> 标签" },
		{ name: "未闭合思考保留", parts: ["<think>被截断了"], expected: "<think>被截断了" },
	];
	for (const { name, parts, expected } of cases) {
		const filter = createThinkFilter();
		const out = parts.map(p => filter.push(p)).join("") + filter.flush();
		assert.equal(out, expected, name);
	}
});

test("createComposeSplitter：正文逐片实时吐出，跨分片命中 @@@ 后拆分三条建议，无 @@@ 时补默认建议", () => {
	const s1 = createComposeSplitter();
	const streamed = [];
	for (const part of ["正文第一", "行\n正文第二行\n@", "@@\n- 更简短\n2. 更正式\n更温柔"]) {
		const piece = s1.push(part);
		if (piece) streamed.push(piece);
	}
	assert.equal(streamed[0], "正文第一", "普通正文首片立即吐出，不攒整行");
	const done1 = s1.finish();
	assert.equal(streamed.join("") + done1.tail, "正文第一行\n正文第二行");
	assert.deepEqual(done1.refinements, ["更简短", "更正式", "更温柔"]);

	const s2 = createComposeSplitter();
	const body2 = s2.push("没有分隔符的正文") + s2.finish().tail;
	assert.equal(body2, "没有分隔符的正文");
	assert.deepEqual(s2.finish().refinements, DEFAULT_REFINEMENTS);
});

test("worker/store：AES-256-GCM 会话加解密、图片封包与有界内存 TTL 淘汰", async () => {
	const key = "0123456789abcdef".repeat(4);
	const wrongKey = "fedcba9876543210".repeat(4);
	const payload = [{ role: "user", parts: [{ type: "text", text: "秘密消息" }] }];
	const blob = await encryptJson(payload, key);
	assert.ok(blob && !blob.includes("秘密消息"), "密文不含明文");
	assert.deepEqual(await decryptJson(blob, key), payload);
	assert.equal(await decryptJson(blob, wrongKey), null, "错误密钥解不开");

	const packed = packImage("image/png", new Uint8Array([1, 2, 3, 4]));
	const unpacked = unpackImage(packed);
	assert.equal(unpacked.mime, "image/png");
	assert.deepEqual([...unpacked.bytes], [1, 2, 3, 4]);

	let now = 1000;
	const store = createMemoryStore({ maxEntries: 2, now: () => now });
	await store.putText("a", "1", 10);
	await store.putText("b", "2", 10);
	await store.putText("c", "3", 10);
	assert.equal(await store.getText("a"), null, "超出容量上限淘汰最旧项");
	assert.equal(await store.getText("c"), "3");
	now += 11_000;
	assert.equal(await store.getText("c"), null, "TTL 过期后不可读");

	const cache = createMemoryStore({ maxBytes: 8 });
	await cache.putBytes("img", new Uint8Array(7), 10);
	await cache.putBytes("img", new Uint8Array(6), 10);
	await cache.putText("task", "a", 10);
	assert.ok(await cache.getBytes("img"), "覆盖时释放原来占用的容量");
	await cache.putText("task", "ab", 10);
	assert.equal(await cache.getBytes("img"), null, "按字节上限淘汰旧记录");
});
