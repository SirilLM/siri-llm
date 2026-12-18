import http from "node:http";
import { Readable } from "node:stream";
import { MAX_ENVELOPE_BYTES, createWorkerHandler } from "./core.mjs";
import { createMemoryStore } from "./store.mjs";

/**
 * 本地 Node.js 运行入口（Node >= 20）：
 * 1) 本地开发与 E2E 测试（npm run worker:dev）；
 * 2) macOS 用户纯本机 0 云端流式服务（StreamURL 填 http://127.0.0.1:8787）。
 */
export function startNodeWorker({ host = "127.0.0.1", port = 8787, token = "", store = createMemoryStore(), fetchImpl = globalThis.fetch } = {}) {
	const handle = createWorkerHandler({ store, token, region: "local", fetchImpl });
	const server = http.createServer(async (req, res) => {
		const abort = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) abort.abort();
		});
		const url = `http://${req.headers.host || `${host}:${port}`}${req.url || "/"}`;
		const headers = new Headers();
		for (const [k, v] of Object.entries(req.headers)) {
			if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
		}
		const hasBody = req.method !== "GET" && req.method !== "HEAD";
		const init = { method: req.method, headers, signal: abort.signal };
		if (hasBody) {
			const chunks = [];
			let total = 0;
			for await (const chunk of req) {
				total += chunk.length;
				if (total > MAX_ENVELOPE_BYTES) {
					res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ ok: false, error: "Payload Too Large" }));
					req.destroy();
					return;
				}
				chunks.push(chunk);
			}
			init.body = Buffer.concat(chunks);
		}
		try {
			const response = await handle(new Request(url, init));
			const outHeaders = {};
			response.headers.forEach((v, k) => (outHeaders[k] = v));
			res.writeHead(response.status, outHeaders);
			if (!response.body) return res.end();
			const nodeStream = Readable.fromWeb(response.body);
			nodeStream.on("error", () => res.destroy());
			nodeStream.pipe(res);
		} catch (error) {
			if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
		}
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			const addr = server.address();
			resolve({
				url: `http://${host}:${addr.port}`,
				port: addr.port,
				close: () =>
					new Promise(done => {
						server.closeAllConnections?.();
						server.close(done);
					}),
			});
		});
	});
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const host = process.env.HOST || "127.0.0.1";
	const port = Number(process.env.PORT) || 8787;
	const token = process.env.STREAM_TOKEN || "";
	const running = await startNodeWorker({ host, port, token });
	console.log(`Siri LLM 流式服务已启动：${running.url}（健康检查：${running.url}/health）`);
}
