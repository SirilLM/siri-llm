import { base64ToBytes } from "../bytes.mjs";

// 官方开源应用流程。授权、续期与撤销请求只发往 issuer，永远不给浏览器返回令牌。
const ISSUER = "https://auth.openai.com";
const TOKEN = ISSUER + "/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const DYNAMIC = "dynamic_agent_client";
const DIRECT = "chatgpt.tokens.use.direct";
const SCOPES = "openid profile email offline_access resource.invoke " + DIRECT;
const TERMINAL = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
const TTL = 600_000; // 新登录尝试仅在十分钟内有效。
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const present = value => typeof value === "string" && value.length > 0 && !/\s/.test(value);
const error = (code, message) => Object.assign(new Error(message), { code });
const loginRequired = () => error("SIGN_IN_REQUIRED", "请重新登录 ChatGPT。");
const invalid = () => error("AUTH_INVALID", "授权验证失败，请重新发起登录。");
const changed = () => error("ACCOUNT_CHANGED", "账号或登录状态已变化，请重试。");
const temporary = () => error("AUTH_NETWORK", "暂时无法完成 ChatGPT 授权，请稍后再试。");
const busy = () => error("AUTH_BUSY", "正在更新 ChatGPT 授权，请稍后再试。");
const storageError = () => error("AUTH_STORAGE", "无法读写设备上的 ChatGPT 授权。");
const find = (data, id) => data.accounts.find(a => a.id === id);
const allowed = session => Boolean(session?.scopes.includes(DIRECT) && session.scopes.includes("resource.invoke") && session.access);
const validTime = (attempt, now) => !!attempt && now >= attempt.created && now - attempt.created < TTL;

function hostId(random) {
	const bytes = base64ToBytes(random(16));
	if (bytes.length !== 16) throw invalid();
	bytes[6] = (bytes[6] & 15) | 64;
	bytes[8] = (bytes[8] & 63) | 128;
	const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
	return "urn:uuid:" + hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

function parse(body) {
	try {
		return JSON.parse(body);
	} catch {
		return null;
	}
}

function form(url, params) {
	return {
		url, method: "POST", timeout: 12,
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: new URLSearchParams(params).toString(), "auto-redirect": false, "auto-cookie": false, redirection: false,
	};
}

function sessionOf(reply, now, previous) {
	const scopes = typeof reply.scope === "string" ? reply.scope.split(/\s+/).filter(Boolean) : previous?.scopes;
	if (!scopes || (reply.token_type && !/^bearer$/i.test(reply.token_type))) throw invalid();
	const direct = scopes.includes(DIRECT) && scopes.includes("resource.invoke");
	const expires = Number(reply.expires_in);
	if (direct && (!present(reply.access_token) || !Number.isSafeInteger(expires) || expires < 1)) throw invalid();
	if ((previous?.refresh || scopes.includes("offline_access")) && !present(reply.refresh_token)) throw invalid();
	const earliest = Number(reply.earliest_refresh_at) || (typeof reply.earliest_refresh_at === "string" ? Date.parse(reply.earliest_refresh_at) : 0) || 0;
	return {
		scopes,
		access: direct ? reply.access_token : null,
		refresh: present(reply.refresh_token) ? reply.refresh_token : null,
		idToken: reply.id_token ?? previous?.idToken,
		expiresAt: direct ? now + expires * 1000 : 0,
		earliest: earliest < 1e12 ? earliest * 1000 : earliest,
	};
}

/**
 * read / write 由宿主注入，同步读写单个本机私有对象。所有网络返回值和底层错误均视作敏感数据。
 * verify 负责签名、issuer、audience、过期时间与 nonce 的核验。now 以毫秒为单位。
 */
export function createAuth({ read, write, request, random, sha256, verify, now = Date.now, sleep = wait, appName = "Siri 大模型" }) {
	function load() {
		try {
			const data = read();
			if (data == null) return { accounts: [], activeId: null };
			if (!Array.isArray(data.accounts)) throw storageError();
			return JSON.parse(JSON.stringify(data));
		} catch {
			throw storageError();
		}
	}
	function save(data) {
		try {
			if (write(data) === false) throw storageError();
		} catch {
			throw storageError();
		}
	}
	async function exchange(params) {
		let result;
		try {
			result = await request(form(TOKEN, { ...params, resource: RESOURCE }));
		} catch {
			throw temporary();
		}
		const reply = parse(result?.body);
		if (!reply || result?.status >= 500 || result?.status === 429) throw temporary();
		const code = reply.error?.code ?? reply.error;
		if (result.status !== 200 || code) {
			if (TERMINAL.has(code)) throw loginRequired();
			if (code === "invalid_client") throw error("INVALID_CLIENT", "ChatGPT 客户端注册无效，请检查设置。");
			throw temporary();
		}
		return reply;
	}
	async function identity(token, clientId, nonce) {
		try {
			if (!present(token)) throw invalid();
			const claims = await verify(token, { clientId, nonce });
			if (!present(claims.sub)) throw invalid();
			return claims;
		} catch {
			throw invalid();
		}
	}
	function status() {
		const data = load();
		return {
			activeId: data.activeId,
			pending: validTime(data.pending, now()),
			accounts: data.accounts.map(({ id, label, session }) => ({
				id, label, signedIn: !!session, enabled: allowed(session), expiresAt: session?.expiresAt ?? 0,
			})),
		};
	}
	async function begin({ redirectUri, accountId, consent = false }) {
		const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/auth\/callback$/.exec(redirectUri);
		if (typeof redirectUri !== "string" || !match || Number(match[1]) > 65535) throw invalid();
		const verifier = random(32);
		const challenge = await sha256(verifier);
		const data = load();
		const account = find(data, accountId);
		if (accountId && !account) throw changed();
		if (data.pending?.exchanging && validTime(data.pending, now())) throw busy();
		data.hostId ||= hostId(random);
		const retry = !account && validTime(data.retry, now()) ? data.retry.client : null;
		const client = account?.client || retry || DYNAMIC;
		const p = { redirectUri, client, accountId: account?.id, verifier, state: "siri_llm_" + random(32), nonce: random(32), created: now() };
		const params = new URLSearchParams({
			client_id: client, ext_agent_host_id: data.hostId, response_type: "code",
			redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE, state: p.state,
			nonce: p.nonce, code_challenge_method: "S256", code_challenge: challenge,
		});
		if (client === DYNAMIC) params.set("agent_name_hint", appName);
		else if (consent || (account?.session && !allowed(account.session))) params.set("prompt", "consent");
		data.pending = p;
		delete data.retry;
		save(data);
		return ISSUER + "/api/accounts/authorize?" + params;
	}

	async function complete(url) {
		const data = load();
		const p = data.pending;
		if (!validTime(p, now()) || p.exchanging || typeof url !== "string" || !url.startsWith(p.redirectUri + "?") || url.includes("#") || url.length > 16384) throw invalid();
		const query = new URLSearchParams(url.slice(p.redirectUri.length + 1));
		if (["state", "code", "client_id", "error", "iss"].some(k => query.getAll(k).length > 1) || query.get("state") !== p.state) throw invalid();
		if (query.has("iss") && query.get("iss") !== ISSUER) throw invalid();
		if (query.has("error")) {
			delete data.pending;
			save(data);
			throw error("AUTH_DENIED", "未完成授权，原有账号未改变。");
		}
		const code = query.get("code");
		const client = query.get("client_id") ?? p.client;
		if (!present(code) || !/^[A-Za-z0-9_-]{1,256}$/.test(client) || client === DYNAMIC || (p.client !== DYNAMIC && client !== p.client)) throw invalid();
		// 在异步换码前先消费 state，不允许重新提交。退出或切换账号会取消尚未完成的登录。
		p.exchanging = random(16);
		save(data);
		const current = () => {
			const latest = load();
			if (latest.pending?.exchanging !== p.exchanging || !validTime(latest.pending, now())) throw changed();
			return latest;
		};
		try {
			await sleep(20);
			current();
			const reply = await exchange({ grant_type: "authorization_code", client_id: client, code, code_verifier: p.verifier, redirect_uri: p.redirectUri });
			const claims = await identity(reply.id_token, client, p.nonce);
			const session = sessionOf(reply, now());
			const latest = current();
			let account = latest.accounts.find(a => a.client === client);
			if (p.accountId && account?.id !== p.accountId) throw changed();
			if (account && account.subject !== claims.sub) throw invalid();
			if (!account) {
				const initial = typeof claims.email === "string" && /^[\w.-]+@/.test(claims.email) ? claims.email[0] + "… · " : "";
				account = { id: random(16), label: initial + "账号 " + (latest.accounts.length + 1), client, subject: claims.sub };
				latest.accounts.push(account);
			}
			account.session = session;
			delete account.lease;
			latest.activeId = account.id;
			delete latest.pending;
			save(latest);
			return status();
		} catch (cause) {
			const latest = current();
			delete latest.pending;
			if (cause.code === "SIGN_IN_REQUIRED" && !p.accountId) latest.retry = { client, created: now() };
			save(latest);
			throw cause;
		}
	}

	function select(id) {
		const data = load();
		if (!find(data, id)?.session) throw loginRequired();
		data.activeId = id;
		delete data.check;
		delete data.pending;
		save(data);
		return status();
	}

	// 存储没有原子比较并交换。用短租约保护轮换，换取令牌之前和之后均核对持有人。
	async function refresh(data, account) {
		const previous = account.session;
		const owner = random(16);
		account.lease = { owner, until: now() + 30_000 };
		save(data);
		const snapshot = () => {
			const latest = load();
			const current = find(latest, account.id);
			if (current?.lease?.owner !== owner || current.session?.refresh !== previous.refresh) throw changed();
			return { latest, current };
		};
		try {
			await sleep(20);
			snapshot();
			const reply = await exchange({ grant_type: "refresh_token", client_id: account.client, refresh_token: previous.refresh });
			if (reply.id_token && reply.id_token !== previous.idToken) {
				const claims = await identity(reply.id_token, account.client);
				if (claims.sub !== account.subject) throw invalid();
			}
			const session = sessionOf(reply, now(), previous);
			const { latest, current } = snapshot();
			current.session = session;
			delete current.lease;
			save(latest);
			return session;
		} catch (cause) {
			const { latest, current } = snapshot();
			if (cause.code === "SIGN_IN_REQUIRED") {
				delete current.session;
				if (latest.activeId === current.id) latest.activeId = null;
			}
			delete current.lease;
			save(latest);
			throw cause;
		}
	}

	async function access({ force = false, previousToken, accountId = load().activeId } = {}) {
		const requireGrant = session => {
			if (!session) throw loginRequired();
			if (!allowed(session)) throw error("PLAN_DISABLED", "请在登录时允许使用 ChatGPT 订阅。");
		};
		for (let count = 0; count < 100; count++) {
			const data = load();
			if (data.activeId !== accountId) throw changed();
			const account = find(data, accountId);
			const session = account?.session;
			requireGrant(session);
			if (account.lease?.until > now()) {
				await sleep(125);
				continue;
			}
			const needsRefresh = force && (!previousToken || previousToken === session.access);
			const early = now() < session.earliest;
			if (!needsRefresh && session.expiresAt > now() && (early || session.expiresAt > now() + 60_000)) return session.access;
			if (early) throw busy();
			if (!session.refresh) throw loginRequired();
			const next = await refresh(data, account);
			if (load().activeId !== accountId) throw changed();
			requireGrant(next);
			return next.access;
		}
		throw busy();
	}

	async function revoke(client, token) {
		// Discovery 只能把刷新令牌带回 OpenAI，不接受其他主机、重定向、查询串或 URL 用户信息。
		const discovery = ISSUER + "/.well-known/openid-configuration";
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const result = await request({ url: discovery, method: "GET", headers: { Accept: "application/json" }, timeout: 5, "auto-redirect": false, "auto-cookie": false, redirection: false });
				const metadata = parse(result?.body);
				const url = metadata?.revocation_endpoint;
				if (result?.status === 200) {
					if (metadata?.issuer !== ISSUER || typeof url !== "string" || !/^https:\/\/auth\.openai\.com\/[\w/-]+$/.test(url)) return false;
					const response = await request(form(url, { token, token_type_hint: "refresh_token", client_id: client }));
					if (response.status === 200) return true;
					if (response.status < 500) return false;
				} else if (result?.status < 500) return false;
			} catch {
				// 网络错误也要退出本机。仅报告未确认撤销，不返回底层异常。
			}
			if (!attempt) await sleep(300);
		}
		return false;
	}

	async function logout(id = load().activeId) {
		const data = load();
		const account = find(data, id);
		if (!account) throw changed();
		const token = account.session?.refresh;
		const rotating = !!account.lease;
		const confirmation = token ? revoke(account.client, token) : Promise.resolve(!account.session);
		// 开始撤销后马上在设备上停止使用；即使脚本中途被系统终止也不会恢复已退出会话。
		delete account.session;
		delete account.lease;
		delete data.check;
		delete data.pending;
		if (data.activeId === id) data.activeId = null;
		save(data);
		const revoked = (await confirmation) && !rotating;
		return { ...status(), revoked };
	}

	return { begin, complete, status, access, select, logout };
}
