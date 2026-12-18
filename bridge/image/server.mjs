import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createCodex, imageMime } from "./codex.mjs";

const BASE = "/siri-image/v1/";
const JOBS = BASE + "jobs", CHECK = BASE + "check", RESULT = BASE + "result";
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const MAX_PHOTO = 4 * 1024 * 1024;
const MAX_BODY = Math.ceil(MAX_PHOTO / 3) * 4 + 16 * 1024;
const TTL = 15 * 60_000;
const validKey = key => typeof key === "string" && /^(?!sk-)[A-Za-z0-9_-]{43}$/.test(key);
const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);
const bad = status => ({ status });

export async function readKey(path) {
	if (!path || !isAbsolute(path)) throw new Error("请指定独立配对密钥文件的绝对路径。");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 45) throw new Error("密钥文件权限必须为 0600。");
		const key = (await file.readFile("utf8")).replace(/\r?\n$/, "");
		if (!validKey(key)) throw new Error("配对密钥格式无效。");
		return key;
	} finally {
		await file.close();
	}
}

async function bodyOf(req) {
	const limit = req.url === JOBS ? MAX_BODY : 256;
	if (Number(req.headers["content-length"]) > limit) throw bad(413);
	const chunks = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > limit) throw bad(413);
		chunks.push(chunk);
	}
	const body = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
	if (!isObject(body)) throw bad(400);
	return body;
}

function parseJob(body) {
	if (Object.keys(body).some(k => !["id", "prompt", "image"].includes(k))) throw bad(400);
	const { prompt, image } = body;
	if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 2000) throw bad(400);
	const hash = createHash("sha256").update(JSON.stringify(prompt));
	if (image === undefined) return { hash: hash.digest("hex"), input: { prompt } };
	if (!isObject(image) || Object.keys(image).length !== 2 || typeof image.data !== "string" || typeof image.mime !== "string") throw bad(400);
	const bytes = Buffer.from(image.data, "base64");
	if (bytes.length > MAX_PHOTO) throw bad(413);
	if (bytes.toString("base64") !== image.data || imageMime(bytes) !== image.mime) throw bad(400);
	return { hash: hash.update(bytes).digest("hex"), input: { prompt, image: { mime: image.mime, bytes } } };
}

function send(res, status, body = { ok: false }) {
	if (res.destroyed || res.writableEnded) return;
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
	res.end(JSON.stringify(body));
}

export function createImageServer({ key, backend = createCodex(), now = Date.now }) {
	if (!validKey(key)) throw new Error("无效的配对密钥。");
	const expected = Buffer.from("Bearer " + key);
	const jobs = new Map();
	let busy = false, checking = false;
	let calls = 0, windowStart = now();

	// 结果仅保留 15 分钟，另留 24 小时的 ID 和摘要，防止延迟重试重复消耗额度。
	function expire() {
		for (const [id, job] of jobs) {
			if (now() - job.started >= 86_400_000) jobs.delete(id);
			else if (now() >= job.expires) delete job.result;
		}
	}
	async function run(job, input) {
		busy = true;
		try {
			const { mime, b64 } = await backend.generate(input);
			job.result = { status: "done", mime, b64 };
		} catch {
			job.result = { status: "failed" };
		} finally {
			job.expires = now() + TTL;
			busy = false;
		}
	}

	const server = createServer({ headersTimeout: 5000, requestTimeout: 20_000, connectionsCheckingInterval: 1000 }, async (req, res) => {
		if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return send(res, 403);
		const bearer = Buffer.from(req.headers.authorization ?? "");
		if (req.headersDistinct.authorization?.length !== 1 || bearer.length !== expected.length || !timingSafeEqual(bearer, expected)) return send(res, 401);
		if (req.method !== "POST" || ![CHECK, JOBS, RESULT].includes(req.url)) return send(res, 404);
		if (req.headersDistinct["content-type"]?.length !== 1 || !JSON_TYPE.test(req.headers["content-type"]) || req.headers["content-encoding"] !== undefined) return send(res, 415);
		if (now() - windowStart >= 60_000) { calls = 0; windowStart = now(); }
		if (++calls > 120) return send(res, 429);
		try {
			const body = await bodyOf(req);
			if (res.destroyed) return;
			if (req.url === CHECK) {
				if (Object.keys(body).length) return send(res, 400);
				if (checking) return send(res, 429);
				checking = true;
				try {
					if (await backend.check()) return send(res, 200, { ok: true });
				} catch {
					// 不回传 Codex 错误、地址或环境信息。
				} finally {
					checking = false;
				}
				return send(res, 503);
			}
			const { id } = body;
			if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return send(res, 400);
			expire();
			const existing = jobs.get(id);
			if (req.url === RESULT) {
				if (Object.keys(body).length !== 1) return send(res, 400);
				if (!existing?.result) return send(res, 404);
				return send(res, existing.result.status === "pending" ? 202 : 200, { id, ...existing.result });
			}
			const { hash, input } = parseJob(body);
			if (existing) {
				if (hash !== existing.hash || !existing.result) return send(res, 409);
				return send(res, 202, { id, status: existing.result.status });
			}
			if (busy || [...jobs.values()].filter(job => now() - job.started < TTL).length >= 6) return send(res, 429);
			const job = { hash, started: now(), result: { status: "pending" } };
			jobs.set(id, job);
			void run(job, input);
			send(res, 202, { id, status: "pending" });
		} catch (error) {
			send(res, error?.status === 413 ? 413 : 400);
		}
	});
	const timer = setInterval(expire, 30_000).unref();
	server.on("close", () => clearInterval(timer));
	server.maxConnections = 8;
	server.setTimeout(30_000);
	return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const port = Number(process.env.IMAGE_BRIDGE_PORT ?? 18765);
		if (!Number.isInteger(port) || port < 1024 || port > 65535) throw bad(400);
		const key = await readKey(process.env.IMAGE_BRIDGE_KEY_FILE);
		const backend = createCodex({ binary: process.env.IMAGE_BRIDGE_CODEX });
		const server = createImageServer({ key, backend });
		server.once("error", () => { console.error("无法监听本机绘图端口。"); process.exitCode = 1; });
		server.listen(port, "127.0.0.1");
	} catch {
		console.error("绘图服务启动失败，请检查端口、Codex 绝对路径和配对密钥文件。");
		process.exitCode = 1;
	}
}
