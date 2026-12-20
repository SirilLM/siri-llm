import { createWorkerHandler } from "./core.mjs";
import { createDOStore, createKVStore, createMemoryStore } from "./store.mjs";

const fallbackStore = createMemoryStore();
const handle = createWorkerHandler();

// SQLite 单行容不下完整图片或长会话。每个对象只保留一份数据，按 1 MiB 分行原子替换。
const CHUNK_SIZE = 1024 * 1024;

export class SiriStreamStore {
	constructor(ctx) {
		this.storage = ctx.storage;
		this.storage.sql.exec("CREATE TABLE IF NOT EXISTS chunks (part INTEGER PRIMARY KEY, val BLOB NOT NULL, exp INTEGER NOT NULL)");
	}

	async fetch(request) {
		const { sql } = this.storage;
		if (request.method === "GET") {
			const rows = sql.exec("SELECT val FROM chunks WHERE exp > ? ORDER BY part", Date.now()).toArray();
			if (!rows.length) return new Response("Not Found", { status: 404 });
			return new Response(new Blob(rows.map(row => row.val)));
		}
		if (request.method === "PUT") {
			const ttl = Number(new URL(request.url).searchParams.get("ttl"));
			const exp = Date.now() + Math.min(86400, Math.max(60, ttl || 3600)) * 1000;
			const bytes = new Uint8Array(await request.arrayBuffer());
			this.storage.transactionSync(() => {
				sql.exec("DELETE FROM chunks");
				for (let start = 0; start < bytes.length; start += CHUNK_SIZE) {
					sql.exec("INSERT INTO chunks VALUES (?, ?, ?)", start, bytes.subarray(start, start + CHUNK_SIZE), exp);
				}
			});
			await this.storage.setAlarm(exp);
			return new Response(null, { status: 204 });
		}
		return new Response("Method Not Allowed", { status: 405 });
	}

	async alarm() {
		// 旧闹钟晚到时保留刚被追问续期的记录。
		const [row] = this.storage.sql.exec("SELECT exp FROM chunks LIMIT 1").toArray();
		if (row?.exp > Date.now()) return this.storage.setAlarm(row.exp);
		await this.storage.deleteAll();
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
