import { base64ToBytes, bytesToBase64 } from "../src/bytes.mjs";
import { TASK_TTL_MS } from "../src/image-tasks.mjs";
import { KEEP_MS } from "../src/session.mjs";

/** 会话保留时间（秒）：与本地 session.mjs 一致（1 小时） */
export const SESSION_TTL_SEC = KEEP_MS / 1000;
/** 临时图片保留时间（秒）：10 分钟足够 Siri 拉取和渲染 */
export const IMAGE_TTL_SEC = 600;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 十六进制字符串 -> Uint8Array */
function hexToBytes(hex) {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return bytes;
}

/** Uint8Array -> 小写十六进制字符串 */
const bytesToHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** 导入 256-bit AES-GCM 密钥（64 位十六进制） */
async function importKey(hexKey, usage) {
	if (typeof hexKey !== "string" || !/^[0-9a-f]{64}$/i.test(hexKey)) return null;
	return crypto.subtle.importKey("raw", hexToBytes(hexKey), "AES-GCM", false, [usage]);
}

/**
 * 用端侧随请求送达的临时密钥加密 JSON 对象（AES-256-GCM）。
 * 云端存储只保存密文，不保存明文也不保存密钥。
 * @param {unknown} value 要加密的值
 * @param {string} hexKey 64 位十六进制密钥
 * @returns {Promise<string|null>} `<24位iv>.<base64密文>`；密钥不合法时返回 null
 */
export async function encryptJson(value, hexKey) {
	const key = await importKey(hexKey, "encrypt");
	if (!key) return null;
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = encoder.encode(JSON.stringify(value));
	const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
	return `${bytesToHex(iv)}.${bytesToBase64(cipher)}`;
}

/**
 * 用端侧密钥解密 JSON 对象；密钥不匹配或密文损坏时返回 null。
 * @param {string} blob 密文串
 * @param {string} hexKey 64 位十六进制密钥
 * @returns {Promise<unknown|null>}
 */
export async function decryptJson(blob, hexKey) {
	if (typeof blob !== "string") return null;
	const dot = blob.indexOf(".");
	if (dot !== 24) return null;
	const key = await importKey(hexKey, "decrypt");
	if (!key) return null;
	try {
		const iv = hexToBytes(blob.slice(0, 24));
		const cipher = base64ToBytes(blob.slice(25));
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
		return JSON.parse(decoder.decode(plain));
	} catch {
		return null;
	}
}

// 每台设备、每个绘图地址各存一条最新提交。查询只读，旧任务完成不会覆盖新提交。
export function streamTasks(store, sessionKey, scope) {
	const key = async () => "task:" + bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([sessionKey, ...scope])))));
	return {
		async latest() {
			const blob = await store.getText(await key());
			return blob ? decryptJson(blob, sessionKey) : null;
		},
		async save(task) {
			try {
				await store.putText(await key(), await encryptJson(task, sessionKey), TASK_TTL_MS / 1000);
			} catch {
				throw new Error("绘图已提交，但 Worker 未能保存任务号。请到绘图服务查看任务 " + task.id);
			}
		},
	};
}

/** 打包图片（`<mime>\n` + 原始字节），避免在存储里做 base64 膨胀 */
export function packImage(mime, bytes) {
	const head = encoder.encode(`${mime}\n`);
	const out = new Uint8Array(head.length + bytes.length);
	out.set(head, 0);
	out.set(bytes, head.length);
	return out;
}

/** 解包图片字节 -> { mime, bytes } */
export function unpackImage(packed) {
	const data = packed instanceof Uint8Array ? packed : new Uint8Array(packed);
	const nl = data.indexOf(10);
	if (nl <= 0) return null;
	return { mime: decoder.decode(data.subarray(0, nl)), bytes: data.subarray(nl + 1) };
}

/**
 * 有界内存存储（供本地 Node 运行、单测，或无外部存储绑定时的短期回退）。
 * 同时限制条数与总字节，避免 64 张大图占满实例内存。
 * @param {{maxEntries?:number,maxBytes?:number,now?:()=>number}} [options]
 */
export function createMemoryStore({ maxEntries = 64, maxBytes = 24 * 1024 * 1024, now = Date.now } = {}) {
	const map = new Map();
	let bytes = 0;
	const remove = key => {
		bytes -= map.get(key)?.size ?? 0;
		map.delete(key);
	};
	const read = key => {
		const entry = map.get(key);
		if (!entry) return null;
		if (entry.exp <= now()) {
			remove(key);
			return null;
		}
		return entry.value;
	};
	const write = (key, value, ttlSec) => {
		const size = typeof value === "string" ? value.length * 2 : value.byteLength;
		if (size > maxBytes) throw new Error("数据超过 Worker 缓存上限。");
		remove(key);
		const t = now();
		for (const [k, entry] of map) if (entry.exp <= t) remove(k);
		map.set(key, { value, size, exp: t + ttlSec * 1000 });
		bytes += size;
		while (map.size > maxEntries || bytes > maxBytes) remove(map.keys().next().value);
	};
	return {
		name: "memory",
		getText: async key => {
			const v = read(key);
			return typeof v === "string" ? v : null;
		},
		putText: async (key, value, ttlSec) => write(key, value, ttlSec),
		getBytes: async key => {
			const v = read(key);
			return v instanceof Uint8Array ? v : null;
		},
		putBytes: async (key, value, ttlSec) => write(key, value, ttlSec),
	};
}

/**
 * 适配 Cloudflare Workers KV。
 * @param {object} kv Cloudflare KVNamespace 绑定
 */
export function createKVStore(kv) {
	return {
		name: "kv",
		getText: key => kv.get(key, "text"),
		putText: (key, value, ttlSec) => kv.put(key, value, { expirationTtl: Math.max(60, ttlSec) }),
		async getBytes(key) {
			const buf = await kv.get(key, "arrayBuffer");
			return buf ? new Uint8Array(buf) : null;
		},
		putBytes: (key, value, ttlSec) => kv.put(key, value, { expirationTtl: Math.max(60, ttlSec) }),
	};
}

/**
 * 适配 Cloudflare Durable Object（免费 SQLite DO：单会话原子读写、强一致、Alarm 自动清理过期数据）。
 * @param {object} namespace Cloudflare DurableObjectNamespace 绑定
 */
export function createDOStore(namespace) {
	const stubFor = key => namespace.get(namespace.idFromName(key));
	const urlFor = (kind, ttlSec) => `https://do.internal/${kind}${ttlSec ? `?ttl=${ttlSec}` : ""}`;
	return {
		name: "durable-object",
		async getText(key) {
			const res = await stubFor(key).fetch(urlFor("text"));
			if (res.status === 200) return res.text();
			res.body?.cancel?.().catch(() => {});
			return null;
		},
		async putText(key, value, ttlSec) {
			const res = await stubFor(key).fetch(urlFor("text", ttlSec), { method: "PUT", body: value });
			res.body?.cancel?.().catch(() => {});
			if (!res.ok) throw new Error("Worker 存储写入失败");
		},
		async getBytes(key) {
			const res = await stubFor(key).fetch(urlFor("bytes"));
			if (res.status === 200) return new Uint8Array(await res.arrayBuffer());
			res.body?.cancel?.().catch(() => {});
			return null;
		},
		async putBytes(key, value, ttlSec) {
			const res = await stubFor(key).fetch(urlFor("bytes", ttlSec), { method: "PUT", body: value });
			res.body?.cancel?.().catch(() => {});
			if (!res.ok) throw new Error("Worker 存储写入失败");
		},
	};
}
