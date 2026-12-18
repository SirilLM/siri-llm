import { createWorkerHandler } from "./core.mjs";
import { createDOStore, createKVStore, createMemoryStore } from "./store.mjs";

const fallbackStore = createMemoryStore();
const handle = createWorkerHandler();

/**
 * Cloudflare SQLite Durable Object：单会话 / 单图片强一致短效存储（免费套餐 5GB / 10万次/天）。
 * 写入时设置 Alarm，到期后自动 deleteAll() 彻底释放空间，零残留。
 */
export class SiriStreamStore {
	constructor(ctx) {
		this.ctx = ctx;
		this.sql = ctx.storage.sql;
		this.sql.exec("CREATE TABLE IF NOT EXISTS entry (id INTEGER PRIMARY KEY CHECK (id = 1), val BLOB NOT NULL, exp INTEGER NOT NULL)");
	}

	async fetch(request) {
		const url = new URL(request.url);
		const now = Date.now();
		if (request.method === "GET") {
			const rows = this.sql.exec("SELECT val, exp FROM entry WHERE id = 1").toArray();
			if (rows.length === 0 || rows[0].exp <= now) {
				await this.ctx.storage.deleteAll();
				return new Response("Not Found", { status: 404 });
			}
			const val = rows[0].val;
			return new Response(url.pathname === "/text" ? new TextDecoder().decode(val) : val, { status: 200 });
		}
		if (request.method === "PUT") {
			const ttlSec = Math.min(86400, Math.max(60, Number(url.searchParams.get("ttl")) || 3600));
			const exp = now + ttlSec * 1000;
			const bytes = new Uint8Array(await request.arrayBuffer());
			this.sql.exec("INSERT OR REPLACE INTO entry (id, val, exp) VALUES (1, ?, ?)", bytes, exp);
			await this.ctx.storage.setAlarm(exp);
			return new Response("OK", { status: 200 });
		}
		return new Response("Method Not Allowed", { status: 405 });
	}

	async alarm() {
		await this.ctx.storage.deleteAll();
	}
}

export default {
	fetch(request, env, ctx) {
		const store = env.STORE ? createDOStore(env.STORE) : env.KV ? createKVStore(env.KV) : fallbackStore;
		return handle(request, {
			store,
			token: env.STREAM_TOKEN ?? "",
			region: request.cf?.colo ?? "",
			waitUntil: promise => ctx.waitUntil(promise),
		});
	},
};
