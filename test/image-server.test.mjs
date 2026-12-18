import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCodex } from "../bridge/image/codex.mjs";
import { createImageServer, readKey } from "../bridge/image/server.mjs";

const key = "A".repeat(43), id = "abc1".repeat(8);
const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json; charset=UTF-8" };
const png = { mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEUAAIBKwr76AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC" };
const job = { id, prompt: "蓝鲸", image: png };
const output = { mime: png.mime, b64: png.data };

async function directory(t) {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "siri-image-test-")));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function setup(t, backend, now) {
	const server = createImageServer({ key, backend, now });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.close(); server.closeAllConnections(); });
	const base = "http://127.0.0.1:" + server.address().port + "/siri-image/v1/";
	const post = (part, data = {}, options = {}) => fetch(base + part, { method: "POST", headers, body: JSON.stringify(data), ...options });
	return { base, post };
}

test("独立绘图：仅接收当前用户 0600 的独立密钥文件", async t => {
	const dir = await directory(t);
	const path = join(dir, "pair.key");
	await writeFile(path, key + "\n", { mode: 0o600 });
	assert.equal(await readKey(path), key);
	await symlink(path, path + ".link");
	await assert.rejects(readKey(path + ".link"));
	await chmod(path, 0o644);
	await assert.rejects(readKey(path));
	await chmod(path, 0o600);
	await link(path, path + ".copy");
	await assert.rejects(readKey(path));
	for (const bad of ["", "short", "sk-" + "a".repeat(40)]) assert.throws(() => createImageServer({ key: bad }));
});

test("独立绘图：配对鉴权、路径、浏览器、内容类型、头部和输入约束", async t => {
	let generated = 0;
	const { base, post } = await setup(t, { check: async () => true, generate: async () => { generated++; return output; } });
	assert.deepEqual(await (await post("check")).json(), { ok: true });
	assert.equal((await post("check", { token: key })).status, 400);
	assert.equal((await post("jobs", job, { headers: { ...headers, Authorization: "Bearer " + "B".repeat(43) } })).status, 401);
	assert.equal((await post("check", {}, { headers: { ...headers, Origin: "null" } })).status, 403);
	assert.equal((await post("check", {}, { headers: { ...headers, "Content-Type": "text/plain" } })).status, 415);
	for (const path of ["jobs?key=bad", "job", "result/", "v1/responses", "../check"]) assert.equal((await post(path, job)).status, 404);
	assert.equal((await fetch(base + "check", { headers })).status, 404);
	const req = request(base + "check", { method: "POST", headers: { ...headers, Authorization: [headers.Authorization, headers.Authorization] } });
	req.end("{}");
	const [response] = await once(req, "response");
	response.resume();
	assert.equal(response.statusCode, 401);
	for (const patch of [
		{ id: "bad" }, { id: [id] }, { prompt: " " }, { prompt: 1 }, { prompt: "X".repeat(2001) }, { messages: [] },
		{ tools: [] }, { image: null }, { image: { ...png, mime: "image/webp" } }, { image: { ...png, url: "https://example.org" } },
		{ image: { ...png, data: "file:///etc/passwd" } }, { image: { ...png, data: png.data + "!" } }, { image: { ...png, data: png.data.slice(0, -4) } },
	]) assert.equal((await post("jobs", { ...job, ...patch })).status, 400);
	assert.equal((await post("result", { id, path: "other" })).status, 400);
	assert.equal((await post("jobs", { ...job, image: { ...png, data: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64") } })).status, 413);
	const chunked = request(base + "check", { method: "POST", headers });
	chunked.write("x".repeat(300));
	chunked.end();
	const [large] = await once(chunked, "response");
	large.resume();
	assert.equal(large.statusCode, 413);
	assert.equal(generated, 0);
});

test("独立绘图：只创建一个任务，禁止同 ID 换内容，结果过期后不能重放", async t => {
	let finish, time = 1, calls = 0;
	const { post } = await setup(t, {
		async generate({ prompt, image }) {
			calls++;
			assert.equal(prompt, job.prompt);
			assert.equal(image.bytes.toString("base64"), png.data);
			return await new Promise(resolve => { finish = resolve; });
		},
	}, () => time);
	const pending = await post("jobs", job);
	assert.equal(pending.status, 202);
	assert.deepEqual(await pending.json(), { id, status: "pending" });
	assert.equal((await post("jobs", job)).status, 202);
	assert.equal((await post("jobs", { ...job, prompt: "重画" })).status, 409);
	assert.equal((await post("jobs", { ...job, id: "f".repeat(32) })).status, 429);
	assert.equal((await post("result", { id })).status, 202);
	finish(output);
	const result = await post("result", { id });
	assert.equal(result.status, 200);
	assert.equal(result.headers.get("cache-control"), "no-store");
	assert.deepEqual(await result.json(), { id, status: "done", ...output });
	assert.equal((await post("jobs", job)).status, 202);
	time += 900_000;
	assert.equal((await post("result", { id })).status, 404);
	assert.equal((await post("jobs", job)).status, 409);
	assert.equal(calls, 1);
});

test("独立绘图：失败不泄露内容、限流，超过窗口后可以再试", async t => {
	let time = 1;
	const { post } = await setup(t, {
		async check() { return false; },
		async generate() { throw new Error("private: " + key); },
	}, () => time);
	assert.equal((await post("check")).status, 503);
	for (let i = 0; i < 6; i++) {
		const current = String(i).repeat(32);
		assert.equal((await post("jobs", { id: current, prompt: "test" })).status, 202);
		assert.deepEqual(await (await post("result", { id: current })).json(), { id: current, status: "failed" });
	}
	assert.equal((await post("jobs", job)).status, 429);
	time += 900_000;
	assert.equal((await post("jobs", job)).status, 202);
});

async function mockCodex(t, variant) {
	const home = await directory(t);
	const binary = join(home, "fake-codex");
	const code = `#!${process.execPath}
import { mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, linkSync, utimesSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
const variant = ${JSON.stringify(variant)};
const argv = process.argv.slice(2);
if (argv.join(" ") === "login status") {
	console.error("Logged in using " + (variant === "wrong" ? "API key" : "ChatGPT"));
	process.exit(0);
}
const root = process.env.HOME;
if (argv[0] !== "exec" || !argv.includes("--ignore-user-config") || !argv.includes("read-only") || !argv.includes("image_generation") || argv.at(-1) !== "-" || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.IMAGE_BRIDGE_KEY_FILE || readdirSync(".").length) process.exit(2);
const ref = argv.indexOf("-i");
if (ref !== -1 && readFileSync(argv[ref + 1]).toString("base64") !== ${JSON.stringify(png.data)}) process.exit(3);
writeFileSync(root + "/record", JSON.stringify({ argv, cwd: process.cwd(), stdin: readFileSync(0, "utf8") }));
if (variant === "timeout") await new Promise(resolve => setTimeout(resolve, 10000));
const thread = randomUUID();
const dir = root + "/.codex/generated_images/" + thread;
const name = "/exec-" + randomUUID() + ".png";
mkdirSync(dir, { recursive: true });
const data = Buffer.from(${JSON.stringify(png.data)}, "base64");
writeFileSync(root + "/private.png", data);
if (variant === "symlink") symlinkSync(root + "/private.png", dir + name);
else if (variant === "hardlink") linkSync(root + "/private.png", dir + name);
else if (variant === "folder") {
	const alias = randomUUID();
	symlinkSync(dir, root + "/.codex/generated_images/" + alias);
	writeFileSync(dir + name, data);
	console.log(JSON.stringify({type:"thread.started", thread_id:alias}));
	console.log('{"type":"turn.completed"}');
	process.exit(0);
} else if (variant !== "empty") writeFileSync(dir + name, variant === "oversize" ? Buffer.alloc(6000000) : variant === "bad" ? "text" : data);
if (variant === "old") utimesSync(dir + name, 1, 1);
console.log(JSON.stringify({type:"thread.started", thread_id:variant === "invalidThread" ? "../bad" : thread}));
if (["ok", "standalone", "unknown"].includes(variant)) {
	const tools = [{type:"tool_call",tool:"exec",id:"0"}, {type:"tool_call",tool:variant==="unknown"?"shell":"image_generation",id:"1"}];
	if (variant==="standalone") tools.pop();
	for (const item of tools) console.log(JSON.stringify({type:"item.started",item}));
	for (const item of tools.reverse()) console.log(JSON.stringify({type:"item.completed",item}));
}
console.log(JSON.stringify({type:"item.completed",item:{type:variant === "tool" ? "command_execution" : "agent_message",text:root + "/private.png"}}));
console.log(JSON.stringify({type:variant === "failed" ? "turn.failed" : "turn.completed"}));
`;
	await writeFile(binary + ".mjs", code, { mode: 0o700 });
	return { home, backend: createCodex({ binary: binary + ".mjs", home, timeoutMs: variant === "timeout" ? 250 : 5000 }) };
}

test("独立绘图：模拟 CLI，输入只进 stdin，清理临时参考图和输出，不读取模型返回的路径", async t => {
	const { home, backend } = await mockCodex(t, "ok");
	assert.equal(await backend.check(), true);
	const prompt = "--output /tmp/test; echo secret";
	const result = await backend.generate({ prompt, image: { mime: png.mime, bytes: Buffer.from(png.data, "base64") } });
	assert.deepEqual(result, output);
	const { cwd, argv, stdin } = JSON.parse(await readFile(join(home, "record"), "utf8"));
	assert.ok(!argv.join(" ").includes(prompt));
	assert.ok(stdin.includes(prompt));
	await assert.rejects(readFile(argv[argv.indexOf("-i") + 1]), { code: "ENOENT" });
	await assert.rejects(readFile(cwd), { code: "ENOENT" });
	assert.equal((await readFile(join(home, "private.png"))).toString("base64"), png.data);
});

test("独立绘图：非订阅、超时、非法线程或文件、其他工具均失败，私有文件不被删除", async t => {
	for (const variant of ["wrong", "timeout", "invalidThread", "symlink", "folder", "hardlink", "old", "failed", "tool", "standalone", "unknown", "bad", "oversize", "empty"]) {
		const { home, backend } = await mockCodex(t, variant);
		await assert.rejects(backend.generate({ prompt: "test" }), /未完成/, variant);
		if (variant === "wrong") await assert.rejects(readFile(join(home, "record")), { code: "ENOENT" });
		else if (variant !== "timeout") assert.equal((await readFile(join(home, "private.png"))).toString("base64"), png.data);
	}
});
