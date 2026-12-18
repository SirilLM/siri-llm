import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createAuth } from "../src/siwc/auth.mjs";

const redirectUri = "http://127.0.0.1:6152/auth/callback";
const issuer = "https://auth.openai.com";
const tokenEndpoint = issuer + "/api/accounts/oauth/token";
const scope = "openid email profile offline_access resource.invoke chatgpt.tokens.use.direct";
const sha256 = text => createHash("sha256").update(text).digest("base64url");
const random = n => randomBytes(n).toString("base64url");
const response = (data, status = 200) => ({ status, body: JSON.stringify(data) });
const tokens = (suffix = "1") => ({
	id_token: "private-id-" + suffix, access_token: "private-access-" + suffix, refresh_token: "private-refresh-" + suffix,
	scope, expires_in: 3600, token_type: "Bearer",
});

function fixture() {
	let data = null;
	let clock = Date.now();
	const requests = [];
	const checks = [];
	const mock = {
		requests, checks, tick(ms) { clock += ms; }, data: () => structuredClone(data),
		replies: () => response(tokens()),
		verify: () => ({ sub: "private-user", email: "private-user@example.com" }),
	};
	const deps = {
		read: () => data,
		write(value) { data = structuredClone(value); },
		now: () => clock, random, sha256,
		request(options) {
			requests.push(options);
			return mock.replies(options);
		},
		verify(...args) {
			checks.push(args);
			return mock.verify(...args);
		},
		sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
	};
	const auth = createAuth(deps);
	async function begin(accountId, client = "oaiapp_demo", other = {}) {
		const url = new URL(await auth.begin({ redirectUri, accountId, ...other }));
		const params = new URLSearchParams({ state: url.searchParams.get("state"), code: "private-code" });
		if (client) params.set("client_id", client);
		return { callback: redirectUri + "?" + params, url };
	}
	async function login(...args) {
		const { callback } = await begin(...args);
		return auth.complete(callback);
	}
	return Object.assign(mock, { deps, auth, login, begin });
}

test("手机独立注册绑定主机、PKCE、nonce，账号视图不含凭据，重新登录复用客户端", async () => {
	const f = fixture();
	const { callback, url } = await f.begin();
	const p = url.searchParams;
	assert.equal(url.origin + url.pathname, issuer + "/api/accounts/authorize");
	assert.equal(p.get("client_id"), "dynamic_agent_client");
	assert.ok(p.get("agent_name_hint"));
	assert.match(p.get("ext_agent_host_id"), /^urn:uuid:[a-f0-9-]{36}$/);
	assert.equal(p.get("redirect_uri"), redirectUri);
	assert.equal(p.get("resource"), "https://api.openai.com/v1");
	assert.equal(p.get("code_challenge_method"), "S256");
	assert.equal(p.get("scope").split(" ").sort().join(" "), scope.split(" ").sort().join(" "));
	assert.equal(f.auth.status().pending, true);
	const state = await f.auth.complete(callback + "&iss=" + encodeURIComponent(issuer));
	assert.equal(state.pending, false);
	assert.ok(state.accounts[0].enabled);
	assert.doesNotMatch(JSON.stringify(state), /private-|oaiapp_|example\.com|urn:uuid/);
	assert.equal(await f.auth.access(), "private-access-1");
	assert.deepEqual(f.checks, [["private-id-1", { clientId: "oaiapp_demo", nonce: p.get("nonce") }]]);
	const [post] = f.requests;
	assert.equal(post.url, tokenEndpoint);
	assert.equal(post.method, "POST");
	assert.equal(post["auto-redirect"], false);
	const grant = Object.fromEntries(new URLSearchParams(post.body));
	assert.equal(grant.grant_type, "authorization_code");
	assert.equal(grant.client_id, "oaiapp_demo");
	assert.equal(grant.redirect_uri, redirectUri);
	assert.equal(grant.resource, p.get("resource"));
	assert.equal(sha256(grant.code_verifier), p.get("code_challenge"));
	await assert.rejects(f.auth.complete(callback), { code: "AUTH_INVALID" });
	const second = await f.begin(state.activeId, null);
	const q = second.url.searchParams;
	assert.equal(q.get("client_id"), grant.client_id);
	assert.equal(q.get("ext_agent_host_id"), p.get("ext_agent_host_id"));
	assert.equal(q.has("agent_name_hint"), false);
	assert.equal(q.has("prompt"), false);
	for (const key of ["code_challenge", "state", "nonce"]) assert.notEqual(p.get(key), q.get(key));
	assert.equal((await f.auth.complete(second.callback)).activeId, state.activeId);
});

test("不接受错误目标、重复参数、伪造或过期 state；取消不换码", async () => {
	const f = fixture();
	for (const bad of ["https://other.com", "http://localhost:1455/auth/callback", "http://127.0.0.1:80000/auth/callback", redirectUri + "?test=1", redirectUri + "/x"]) {
		await assert.rejects(f.auth.begin({ redirectUri: bad }), { code: "AUTH_INVALID" });
	}
	const { callback } = await f.begin();
	for (const url of [
		callback.replace("6152", "6153"), callback.replace("127.0.0.1", "127.0.0.1@other.test"), callback.replace("state=", "state=wrong-"),
		callback + "&state=fake", callback + "&iss=https://other.test", callback + "&code=second", callback + "#x", callback.replace("oaiapp_demo", "dynamic_agent_client"),
		callback.replace("&client_id=oaiapp_demo", ""), callback + "&client_id=second",
	]) await assert.rejects(f.auth.complete(url), { code: "AUTH_INVALID" });
	await assert.rejects(f.auth.complete(callback + "&error=access_denied&error_description=private"), { code: "AUTH_DENIED" });
	assert.equal(f.auth.status().pending, false);
	const next = await f.begin();
	f.tick(610_000);
	await assert.rejects(f.auth.complete(next.callback), { code: "AUTH_INVALID" });
	assert.equal(f.requests.length, 0);
});

test("拒绝切换注册和账号替换，拒绝并发复用回调，换码或验签错误不回显", async () => {
	const f = fixture();
	const { activeId } = await f.login();
	const wrongClient = await f.begin(activeId, "oaiapp_another");
	await assert.rejects(f.auth.complete(wrongClient.callback), { code: "AUTH_INVALID" });
	assert.equal(f.requests.length, 1);
	const { callback } = await f.begin(activeId);
	f.verify = () => ({ sub: "other" });
	const first = f.auth.complete(callback);
	await assert.rejects(f.auth.complete(callback), { code: "AUTH_INVALID" });
	await assert.rejects(first, { code: "AUTH_INVALID" });
	assert.equal(f.requests.length, 2);
	f.verify = () => { throw new Error("private-id-token"); };
	await assert.rejects(f.login(activeId), err => err.code === "AUTH_INVALID" && !err.message.includes("private"));
	f.replies = () => { throw new Error("private-exchange"); };
	await assert.rejects(f.login(activeId), err => err.code === "AUTH_NETWORK" && !err.message.includes("private"));
	assert.equal(await f.auth.access(), "private-access-1");
});

test("回调的 scope 不代表订阅授权，拒绝权限后保留身份并允许主动重新同意", async () => {
	const f = fixture();
	const { callback } = await f.begin();
	f.replies = () => response({ id_token: "private-identity", scope: "openid email profile" });
	const state = await f.auth.complete(callback + "&scope=" + encodeURIComponent(scope));
	assert.equal(state.accounts[0].signedIn, true);
	assert.equal(state.accounts[0].enabled, false);
	await assert.rejects(f.auth.access(), { code: "PLAN_DISABLED" });
	assert.equal((await f.begin(state.activeId)).url.searchParams.get("prompt"), "consent");
});

test("多账号相同邮箱互不覆盖，切换账号不能复用上一账号的请求", async () => {
	const f = fixture();
	const first = await f.login();
	f.replies = () => response(tokens("2"));
	const second = await f.login(null, "oaiapp_other");
	assert.notEqual(first.activeId, second.activeId);
	assert.notEqual(second.accounts[0].label, second.accounts[1].label);
	assert.equal(await f.auth.access(), "private-access-2");
	await assert.rejects(f.auth.access({ accountId: first.activeId, previousToken: "private-access-1", force: true }), { code: "ACCOUNT_CHANGED" });
	f.auth.select(first.activeId);
	assert.equal(await f.auth.access(), "private-access-1");
});

test("跨脚本临近过期只续期一次，替换整套凭据，迟到的 401 不重复续期", async () => {
	const f = fixture();
	const { activeId } = await f.login();
	const other = createAuth(f.deps);
	f.tick(3_550_000);
	f.replies = () => response(tokens("2"));
	assert.deepEqual(await Promise.all([f.auth.access(), other.access()]), ["private-access-2", "private-access-2"]);
	assert.equal(f.requests.length, 2);
	assert.deepEqual(Object.fromEntries(new URLSearchParams(f.requests[1].body)), {
		grant_type: "refresh_token", client_id: "oaiapp_demo", refresh_token: "private-refresh-1", resource: "https://api.openai.com/v1",
	});
	assert.doesNotMatch(JSON.stringify(f.data()), /private-(?:refresh|access|id)-1/);
	assert.equal(await f.auth.access({ force: true, previousToken: "private-access-1", accountId: activeId }), "private-access-2");
	assert.equal(f.requests.length, 2);
	f.replies = () => response({ access_token: "private-access-3", refresh_token: "private-refresh-3", expires_in: 3600 });
	assert.equal(await f.auth.access({ force: true, previousToken: "private-access-2", accountId: activeId }), "private-access-3");
	assert.equal(new URLSearchParams(f.requests[2].body).get("refresh_token"), "private-refresh-2");
});

test("过早刷新受限；临时失败和无效响应不清空现有凭据，终止错误只清除对应的会话", async () => {
	const f = fixture();
	f.replies = () => response({ ...tokens(), earliest_refresh_at: Math.floor(f.deps.now() / 1000) + 3570 });
	const { activeId } = await f.login();
	f.tick(3_550_000);
	assert.equal(await f.auth.access(), "private-access-1");
	assert.equal(f.requests.length, 1);
	f.tick(51_000);
	const before = f.data();
	for (const reply of [response({ error: "invalid_grant" }, 500), response({ ...tokens("2"), refresh_token: "" }), response({ error: "unknown", error_description: "private" }, 400)]) {
		f.replies = () => reply;
		await assert.rejects(f.auth.access(), err => !err.message.includes("private"));
		assert.deepEqual(f.data(), before);
	}
	f.replies = () => response({ error: { code: "refresh_token_reused" } }, 400);
	await assert.rejects(f.auth.access(), { code: "SIGN_IN_REQUIRED" });
	assert.doesNotMatch(JSON.stringify(f.data()), /private-(?:access|refresh|id)-1/);
	assert.equal((await f.begin(activeId, null)).url.searchParams.get("client_id"), "oaiapp_demo");
});

test("退出撤销只请求固定主机，网络失败重试后本机仍擦除，保留注册信息", async () => {
	for (const mode of ["ok", "down", "redirect"]) {
		const f = fixture();
		const { activeId } = await f.login();
		f.replies = ({ method }) => {
			if (mode === "down") throw new Error("private-issue");
			if (method === "GET") return response({ issuer, revocation_endpoint: mode === "redirect" ? issuer + "@elsewhere.test/revoke" : issuer + "/oauth/revoke" });
			return { status: 200, body: "" };
		};
		const state = await f.auth.logout(activeId);
		assert.equal(state.revoked, mode === "ok");
		assert.equal(state.accounts[0].signedIn, false);
		await assert.rejects(f.auth.access(), { code: "SIGN_IN_REQUIRED" });
		assert.doesNotMatch(JSON.stringify(f.data()), /private-(?:access|refresh|id)-1/);
		assert.equal(f.requests.length, mode === "redirect" ? 2 : 3);
		if (mode === "ok") {
			assert.equal(f.requests[2].url, issuer + "/oauth/revoke");
			assert.deepEqual(Object.fromEntries(new URLSearchParams(f.requests[2].body)), { token: "private-refresh-1", token_type_hint: "refresh_token", client_id: "oaiapp_demo" });
		}
		assert.equal((await f.begin(activeId, null)).url.searchParams.get("client_id"), "oaiapp_demo");
	}
});

test("退出时正在续期或验证的请求不能重新覆盖已撤销账号", async () => {
	for (const mode of ["refresh", "login"]) {
		const f = fixture();
		const { activeId } = await f.login();
		let release, started;
		const untilStarted = new Promise(resolve => { started = resolve; });
		f.replies = ({ url }) => {
			if (url !== tokenEndpoint) return response({}, 403);
			started();
			return new Promise(resolve => { release = resolve; });
		};
		f.tick(3_601_000);
		const pending = mode === "refresh" ? f.auth.access() : f.login(activeId);
		await untilStarted;
		await f.auth.logout();
		release(response(tokens("2")));
		await assert.rejects(pending, { code: "ACCOUNT_CHANGED" });
		assert.doesNotMatch(JSON.stringify(f.data()), /private-(?:access|refresh|id)-[12]/);
	}
});

test("首次换码的 invalid_grant 只保留颁发的客户端，重新发起授权并更换 PKCE", async () => {
	const f = fixture();
	const old = await f.begin();
	f.replies = () => response({ error: "invalid_grant", error_description: "private" }, 400);
	await assert.rejects(f.auth.complete(old.callback), { code: "SIGN_IN_REQUIRED" });
	assert.equal(f.auth.status().activeId, null);
	assert.equal(f.auth.status().pending, false);
	const next = await f.begin(null, null);
	assert.equal(next.url.searchParams.get("client_id"), "oaiapp_demo");
	assert.notEqual(next.url.searchParams.get("code_challenge"), old.url.searchParams.get("code_challenge"));
	await assert.rejects(f.auth.complete(old.callback), { code: "AUTH_INVALID" });
	f.replies = () => response(tokens());
	assert.ok((await f.auth.complete(next.callback)).accounts[0].enabled);
});

test("续期后权限缩小，不能继续使用已撤销的订阅授权", async () => {
	const f = fixture();
	await f.login();
	f.tick(3_600_001);
	f.replies = () => response({ ...tokens("2"), scope: "openid profile offline_access" });
	await assert.rejects(f.auth.access(), { code: "PLAN_DISABLED" });
	assert.equal(f.auth.status().accounts[0].enabled, false);
	assert.equal(f.auth.status().accounts[0].signedIn, true);
	assert.doesNotMatch(JSON.stringify(f.data()), /private-access/);
});

test("无法保存授权时终止登录，存储异常不泄露账号数据", async () => {
	const f = fixture();
	for (const override of [{ read: () => { throw new Error("private"); } }, { write: () => false }, { write: () => { throw new Error("private"); } }]) {
		const auth = createAuth({ ...f.deps, ...override });
		await assert.rejects(auth.begin({ redirectUri }), err => err.code === "AUTH_STORAGE" && !err.message.includes("private"));
		assert.equal(f.requests.length, 0);
	}
});

test("跨过一小时后冷启动不主动联网，首次提问自动续期，后续请求使用轮换后的授权", async () => {
	const f = fixture();
	const { activeId } = await f.login();
	const grant = new URLSearchParams(f.requests[0].body);
	f.tick(65 * 60 * 1000);
	const cold = createAuth(f.deps);
	assert.equal(cold.status().activeId, activeId);
	assert.equal(f.requests.length, 1);
	f.replies = () => response(tokens("rotated"));
	assert.equal(await cold.access(), "private-access-rotated");
	assert.equal(await createAuth(f.deps).access(), "private-access-rotated");
	assert.equal(f.requests.length, 2);
	const renewal = new URLSearchParams(f.requests[1].body);
	assert.equal(renewal.get("client_id"), grant.get("client_id"));
	assert.equal(renewal.get("grant_type"), "refresh_token");
	assert.equal(renewal.get("refresh_token"), "private-refresh-1");
	assert.equal(renewal.has("scope"), false);
	assert.equal(renewal.get("resource"), grant.get("resource"));
	assert.doesNotMatch(JSON.stringify(f.data()), /private-(?:refresh|access|id)-1/);
});
