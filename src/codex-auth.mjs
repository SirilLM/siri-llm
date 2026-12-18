import { base64ToBytes, bytesToBase64, randomHex } from "./bytes.mjs";
import { USER_AGENT } from "./constants.mjs";
import { Storage, fetch } from "./deps.mjs";

/**
 * ChatGPT 订阅（Codex OAuth）本地鉴权与自动续期（纯 ES2022，不依赖 Node / 浏览器专有全局对象）。
 */

export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_CLIENT_VERSION = "0.178.0";
export const CODEX_DEFAULT_MODELS = ["gpt-6-astra", "gpt-6.2-sol", "gpt-6.3-astra"];

export const AUTH_ORIGIN = "https://auth.openai.com";
const DEV_BASE = `${AUTH_ORIGIN}/api/accounts/deviceauth`;
export const OAUTH_AUTHORIZE_URL = `${AUTH_ORIGIN}/oauth/authorize`;
export const OAUTH_TOKEN_URL = `${AUTH_ORIGIN}/oauth/token`;
export const DEVICE_USERCODE_URL = `${DEV_BASE}/usercode`;
export const DEVICE_TOKEN_URL = `${DEV_BASE}/token`;
export const DEVICE_VERIFY_URL = `${AUTH_ORIGIN}/codex/device`;
export const DEVICE_CALLBACK_URI = `${AUTH_ORIGIN}/deviceauth/callback`;
export const PKCE_CALLBACK_URI = "http://localhost:1455/auth/callback";

const STORAGE_KEY = "SiriLLMCodexAuth";
const REFRESH_AHEAD_MS = 120_000;
const PENDING_TTL_MS = 900_000;
const DEFAULT_TTL_MS = 3_300_000;
const NO_JWT = { isJwt: false };

const str = v => String(v ?? "").trim();
const isObj = v => Boolean(v && typeof v === "object" && !Array.isArray(v));
const keepEntry = ([, v]) => v !== undefined && v !== null && v !== "";
const fail = msg => {
	throw new Error(msg);
};
const isFresh = (token, exp, now = Date.now()) => Boolean(token && (!exp || exp - now > REFRESH_AHEAD_MS));

export function formatPlan(raw) {
	const k = str(raw).toLowerCase();
	return k === "prolite" ? "Pro" : k ? k[0].toUpperCase() + k.slice(1) : "";
}

export const utf8ToBytes = text =>
	Uint8Array.from(
		encodeURIComponent(String(text)).replace(/%([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(Number.parseInt(h, 16))),
		c => c.charCodeAt(0),
	);

export function bytesToUtf8(bytes) {
	try {
		return decodeURIComponent([...bytes].map(b => `%${b.toString(16).padStart(2, "0")}`).join(""));
	} catch {
		return String.fromCharCode(...bytes);
	}
}

export const toBase64Url = bytes => bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const rotr = (x, n) => (x >>> n) | (x << (32 - n));

/** 纯 ES2022 SHA-256（FIPS 180-4），供 PKCE S256 使用 */
export function sha256(msg) {
	const H = [];
	const K = [];
	for (let n = 2; K.length < 64; n++) {
		let p = 1;
		for (let d = 2; d * d <= n; d++) if (n % d === 0) p = 0;
		if (p) {
			if (H.length < 8) H.push(((n ** 0.5 % 1) * 2 ** 32) >>> 0);
			K.push(((n ** (1 / 3) % 1) * 2 ** 32) >>> 0);
		}
	}
	const len = (msg.length + 72) & ~63;
	const buf = new Uint8Array(len);
	buf.set(msg);
	buf[msg.length] = 128;
	const dv = new DataView(buf.buffer);
	dv.setUint32(len - 8, (msg.length / 0x20000000) | 0);
	dv.setUint32(len - 4, (msg.length * 8) >>> 0);
	const W = [];
	for (let o = 0; o < len; o += 64) {
		let [a, b, c, d, e, f, g, h] = H;
		for (let i = 0; i < 64; i++) {
			W[i] = i < 16 ? dv.getUint32(o + i * 4) : (W[i - 16] + (rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3)) + W[i - 7] + (rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10))) >>> 0;
			const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
			const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
			[h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
		}
		[a, b, c, d, e, f, g, h].forEach((v, i) => (H[i] = (H[i] + v) >>> 0));
	}
	const out = new Uint8Array(32);
	const odv = new DataView(out.buffer);
	H.forEach((v, i) => odv.setUint32(i * 4, v));
	return out;
}

export const encodeForm = params =>
	Object.entries(params)
		.filter(keepEntry)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
		.join("&");

export function parseQuery(raw) {
	const t = str(raw);
	const out = {};
	const dec = s => decodeURIComponent(s.replace(/\+/g, " "));
	for (const p of (/\?([^#]*)/.exec(t)?.[1] ?? t.replace(/^[?#]/, "")).split("&")) {
		const [k, ...v] = p.split("=");
		try {
			if (k) out[dec(k).trim()] = dec(v.join("="));
		} catch {}
	}
	return out;
}

export function parseJwtClaims(token) {
	if (typeof token !== "string") return NO_JWT;
	const parts = token.trim().split(".");
	if (parts.length !== 3 || !parts[1]) return NO_JWT;
	try {
		const c = JSON.parse(bytesToUtf8(base64ToBytes(parts[1])));
		if (!isObj(c)) return NO_JWT;
		const auth = c["https://api.openai.com/auth"] ?? {};
		const accountId = str(auth.chatgpt_account_id ?? c.chatgpt_account_id);
		const plan = str(auth.chatgpt_plan_type ?? c.chatgpt_plan_type);
		const email = str(c.email ?? c["https://api.openai.com/profile"]?.email);
		const expiresAt = Number.isFinite(c.exp) ? c.exp * 1000 : undefined;
		return { isJwt: true, ...(accountId && { accountId }), ...(email && { email }), ...(plan && { plan }), ...(expiresAt && { expiresAt }) };
	} catch {
		return NO_JWT;
	}
}

export function djb2Hex(text) {
	let h = 5381;
	for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
	return (h >>> 0).toString(16);
}

export function readCodexStore() {
	const d = Storage.getItem(STORAGE_KEY, {});
	return isObj(d) ? d : {};
}

function writeCodexStore(next) {
	const c = Object.fromEntries(Object.entries(next).filter(keepEntry));
	return (Object.keys(c).length ? Storage.setItem(STORAGE_KEY, c) : Storage.removeItem(STORAGE_KEY), c);
}

const setPending = (store, pending) => writeCodexStore({ ...store, pending });
const expirePending = store => (setPending(store, undefined), fail("已过期"));

export const clearCodexAuth = () => Storage.removeItem(STORAGE_KEY);

export const codexHeaders = accountId => ({
	"OpenAI-Beta": "responses=experimental",
	originator: "codex_cli_rs",
	...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
});

const makeAuth = (s = {}, ready = false, source = "", rt = "") => ({
	ready,
	source,
	accessToken: str(s.accessToken),
	refreshToken: str(s.refreshToken || rt),
	accountId: str(s.accountId),
	email: str(s.email),
	plan: str(s.plan),
	expiresAt: Number(s.expiresAt) || 0,
});

export function resolveCodexAuth(args = {}) {
	const s = readCodexStore();
	const key = str(args.CodexKey).replace(/^Bearer\s+/i, "");
	if (s.source !== "seed" && (s.accessToken || s.refreshToken)) return makeAuth(s, true, "oauth");
	if (!key) return makeAuth();
	if (s.source === "seed" && (s.seed === djb2Hex(key) || s.accessToken === key) && (s.accessToken || s.refreshToken)) return makeAuth(s, true, "key", key);
	const c = parseJwtClaims(key);
	return makeAuth({ ...c, ...(c.isJwt ? { accessToken: key } : { refreshToken: key }) }, true, "key");
}

export function describeCodexAuth(args = {}, now = Date.now()) {
	const a = resolveCodexAuth(args);
	const p = readCodexStore().pending;
	const pending =
		p && now - (p.t || 0) < PENDING_TTL_MS
			? p.kind === "device" && p.code
				? { kind: "device", userCode: p.code, verifyUrl: DEVICE_VERIFY_URL, interval: p.int || 5 }
				: p.kind === "pkce" && p.url
					? { kind: "pkce", authorizeUrl: p.url }
					: null
			: null;
	const id = a.accountId;
	return { connected: a.ready, source: a.source, email: a.email, plan: formatPlan(a.plan), accountHint: id ? (id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id) : "", pending };
}

function readOAuthError(status, body) {
	let d = body;
	try {
		const j = JSON.parse(body);
		d = j?.error_description ?? j?.error?.message ?? j?.error ?? j?.message ?? body;
	} catch {}
	const b = str(d).replace(/\s+/g, " ").slice(0, 140);
	return `OAuth ${status}${b ? `: ${b}` : ""}`;
}

function saveTokens(t, { existing: e = {}, source = "oauth", seed } = {}, now = Date.now()) {
	const accessToken = str(t.access_token ?? t.accessToken ?? e.accessToken);
	const refreshToken = str(t.refresh_token ?? t.refreshToken ?? e.refreshToken);
	const ic = parseJwtClaims(t.id_token ?? t.idToken);
	const ac = parseJwtClaims(accessToken);
	const s = Number(t.expires_in);
	return writeCodexStore({
		source,
		seed,
		accessToken,
		refreshToken,
		expiresAt: ac.expiresAt ?? (s > 0 ? now + s * 1000 : e.expiresAt || now + DEFAULT_TTL_MS),
		accountId: str(t.account_id ?? t.accountId ?? ac.accountId ?? ic.accountId ?? e.accountId),
		email: str(ic.email ?? ac.email ?? e.email),
		plan: str(ac.plan ?? ic.plan ?? e.plan),
	});
}

async function sendAuth(url, payload, { policy, timeout = 15 } = {}, isForm = false) {
	let res;
	try {
		res = await fetch({
			url,
			method: "POST",
			headers: { "Content-Type": isForm ? "application/x-www-form-urlencoded" : "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
			body: isForm ? encodeForm({ client_id: CODEX_CLIENT_ID, ...payload }) : JSON.stringify(payload),
			timeout,
			...(policy && { policy }),
		});
	} catch (e) {
		fail(`网络错误：${e?.message ?? e}`);
	}
	return { status: res.status, body: typeof res.body === "string" ? res.body : "" };
}

function parseJson(body) {
	try {
		return JSON.parse(body);
	} catch {
		fail("返回非 JSON");
	}
}

async function postToken(form, opts) {
	const { status, body } = await sendAuth(OAUTH_TOKEN_URL, form, opts, true);
	if (status < 200 || status >= 300) fail(readOAuthError(status, body));
	const j = parseJson(body);
	return j?.access_token ? j : fail("无 access_token");
}

const refresh = (rt, opts) => postToken({ grant_type: "refresh_token", refresh_token: rt }, opts);
const exchange = (code, uri, v, opts) => postToken({ grant_type: "authorization_code", code, redirect_uri: uri, code_verifier: v }, opts);

export async function startCodexDevice(opts = {}) {
	const { status, body } = await sendAuth(DEVICE_USERCODE_URL, { client_id: CODEX_CLIENT_ID }, opts);
	if (status < 200 || status >= 300) fail(status === 403 ? "未开启设备码，请用手动授权" : readOAuthError(status, body));
	const j = parseJson(body);
	const id = str(j?.device_auth_id);
	const code = str(j?.user_code ?? j?.usercode);
	const int = Math.max(3, Number.parseInt(str(j?.interval || "5"), 10) || 5);
	if (!id || !code) fail("未拿到设备码");
	setPending(readCodexStore(), { kind: "device", id, code, int, t: Date.now() });
	return { userCode: code, verifyUrl: DEVICE_VERIFY_URL, interval: int };
}

export async function pollCodexDevice(opts = {}) {
	const store = readCodexStore();
	const p = store.pending;
	if (p?.kind !== "device" || !p.id || !p.code) fail("请先取设备码");
	if (Date.now() - (p.t || 0) >= PENDING_TTL_MS) expirePending(store);
	const { status, body } = await sendAuth(DEVICE_TOKEN_URL, { device_auth_id: p.id, user_code: p.code }, opts);
	if (status === 403 || status === 404 || (status === 400 && /pending|slow_down/i.test(body))) return { completed: false };
	if (status < 200 || status >= 300) fail(readOAuthError(status, body));
	const j = parseJson(body);
	if (j?.access_token) return (saveTokens(j, { existing: store }), { completed: true });
	const code = str(j?.authorization_code);
	const verifier = str(j?.code_verifier);
	if (!code || !verifier) return { completed: false };
	saveTokens(await exchange(code, DEVICE_CALLBACK_URI, verifier, opts), { existing: store });
	return { completed: true };
}

export function startCodexPkce() {
	const v = randomHex(48);
	const state = randomHex(16);
	const url = `${OAUTH_AUTHORIZE_URL}?${encodeForm({
		response_type: "code",
		client_id: CODEX_CLIENT_ID,
		redirect_uri: PKCE_CALLBACK_URI,
		scope: "openid profile email offline_access",
		code_challenge: toBase64Url(sha256(utf8ToBytes(v))),
		code_challenge_method: "S256",
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true",
		state,
		originator: "codex_cli_rs",
	})}`;
	setPending(readCodexStore(), { kind: "pkce", v, state, url, t: Date.now() });
	return { authorizeUrl: url };
}

export async function importCodexAuth(rawInput, opts = {}) {
	const text = str(rawInput);
	if (!text) fail("内容为空");
	const store = readCodexStore();
	if (text.startsWith("{")) {
		const raw = parseJson(text);
		const b = isObj(raw?.tokens) ? raw.tokens : raw;
		const rt = str(b?.refresh_token ?? b?.refreshToken);
		const at = str(b?.access_token ?? b?.accessToken);
		const acc = str(b?.account_id ?? b?.accountId);
		if (!rt && !at) fail("缺少令牌");
		const c = parseJwtClaims(at);
		if (rt && !(c.isJwt && isFresh(at, c.expiresAt))) {
			const r = await refresh(rt, opts);
			saveTokens({ ...r, ...(acc && !r.account_id && { account_id: acc }) }, { existing: { accountId: acc } });
		} else saveTokens(b);
		return;
	}
	if (/^https?:\/\//i.test(text) || /(?:^|[?&])(?:code|error)=/.test(text)) {
		const q = parseQuery(text);
		if (q.error) fail(`授权失败：${q.error_description || q.error}`);
		if (!q.code) fail("缺少 code");
		const p = store.pending;
		if (p?.kind !== "pkce" || !p.v) fail("请先生成链接");
		if (Date.now() - (p.t || 0) >= PENDING_TTL_MS) expirePending(store);
		if (q.state && p.state && q.state !== p.state) fail("state 不匹配");
		saveTokens(await exchange(q.code, PKCE_CALLBACK_URI, p.v, opts), { existing: store });
		return;
	}
	const clean = text.replace(/^Bearer\s+/i, "").trim();
	if (/\s/.test(clean)) fail("令牌无效");
	const c = parseJwtClaims(clean);
	if (c.isJwt) return c.expiresAt && c.expiresAt <= Date.now() ? fail("已过期，请用 Refresh Token") : void saveTokens({ access_token: clean });
	saveTokens({ refresh_token: clean, ...(await refresh(clean, opts)) });
}

export async function ensureCodexConfig(cfg, { force = false, timeout = 15, now = Date.now() } = {}) {
	if (cfg.provider !== "codex") return cfg;
	const rawSeed = str(cfg.seedKey ?? cfg.key);
	const cur = resolveCodexAuth({ CodexKey: rawSeed });
	const isOauth = cur.source === "oauth";
	const withAuth = (token, acc) => ({ ...cfg, key: token, accountId: acc || cfg.accountId || "", headers: { ...cfg.headers, ...codexHeaders(acc || cfg.accountId) } });
	if (!force && isFresh(cur.accessToken, cur.expiresAt, now)) return withAuth(cur.accessToken, cur.accountId);
	if (!cur.refreshToken) return cur.accessToken && !force ? withAuth(cur.accessToken, cur.accountId) : fail("登录已过期");
	const r = await refresh(cur.refreshToken, { policy: cfg.policy, timeout: Math.min(timeout || 15, 15) });
	const saved = saveTokens({ refresh_token: cur.refreshToken, ...r }, { existing: cur, source: isOauth ? "oauth" : "seed", seed: !isOauth && rawSeed ? djb2Hex(rawSeed) : "" }, now);
	return withAuth(saved.accessToken, saved.accountId);
}
