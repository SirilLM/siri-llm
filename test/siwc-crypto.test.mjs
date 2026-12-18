import assert from "node:assert/strict";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { createVerifier, random, sha256 } from "../src/siwc/crypto.mjs";

// 临时签名在本进程内生成，完全离线，不读取任何登录数据。
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const header = { kid: "test-key", alg: "RS256" };
const key = { ...publicKey.export({ format: "jwk" }), ...header, use: "sig" };
const expected = { clientId: "oaiapp_test", nonce: "test-nonce" };
const now = Math.floor(Date.now() / 1000);
const valid = { iss: "https://auth.openai.com", sub: "test-user", aud: expected.clientId, exp: now + 600, iat: now, nonce: expected.nonce };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function token(claims = {}, meta = {}) {
	const data = encode({ ...header, ...meta }) + "." + encode({ ...valid, ...claims });
	return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}
const response = (keys = [key]) => ({ status: 200, body: JSON.stringify({ keys }) });
const verify = createVerifier({ request: async () => response() });
const invalid = /身份凭证验证失败/;
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

test("SIWC 随机数和 PKCE 符合 base64url 与 RFC 7636 附录 B", async () => {
	const value = random(32);
	assert.match(value, /^[a-zA-Z0-9_-]{43}$/);
	assert.notEqual(value, random(32));
	assert.equal(await sha256(verifier), challenge);
	for (const bad of [0, -1, 0.5, 65537, NaN]) assert.throws(() => random(bad));
});

test("SIWC 只向 OpenAI 固定 JWKS 请求公开密钥，校验多受众与续期的无 nonce 凭证", async () => {
	const check = createVerifier({ request: async req => {
		assert.equal(req.url, "https://auth.openai.com/.well-known/jwks.json");
		assert.equal(req.method, "GET");
		assert.equal(req["auto-redirect"], false);
		assert.equal(req["auto-cookie"], false);
		assert.deepEqual(req.headers, { Accept: "application/json" });
		return response([{ ...key, kid: "other" }, key]);
	} });
	assert.deepEqual(await check(token(), expected), valid);
	assert.equal((await check(token({ aud: ["other", expected.clientId], azp: expected.clientId }), expected)).sub, valid.sub);
	assert.equal((await check(token({ nonce: undefined }), { clientId: valid.aud })).sub, valid.sub);
});

test("SIWC 未签名、被篡改、未知算法、非法编码和远程密钥输入一律拒绝", async () => {
	const [h, p, sig] = token().split(".");
	for (const bad of [
		"", null, "broken", h + "." + p + ".", h + "." + p + "." + sig + "=",
		h + "." + encode({ ...valid, sub: "replaced" }) + "." + sig,
		h + "." + p + "." + (sig.startsWith("A") ? "B" : "A") + sig.slice(1),
		token({}, { kid: undefined }), token({}, { kid: "other" }),
		token({}, { alg: "none" }), token({}, { alg: "HS256" }), token({}, { alg: "PS256" }),
		token({}, { jku: "https://untrusted.invalid" }), token({}, { jwk: key }), token({}, { crit: ["untrusted"] }),
	]) await assert.rejects(verify(bad, expected), invalid);
});

test("SIWC 拒绝签名有效但签发方、受众、授权方、主体、有效期或 nonce 不匹配的凭证", async () => {
	for (const change of [
		{ iss: valid.iss + ".invalid" }, { sub: " " }, { sub: undefined }, { aud: "other" }, { aud: [] },
		{ aud: [valid.aud, "other"] }, { azp: "other" }, { exp: now - 5 }, { exp: "private" }, { exp: undefined },
		{ nbf: now + 300 }, { iat: now + 3600 }, { nonce: "wrong" }, { nonce: undefined },
	]) await assert.rejects(verify(token(change), expected), invalid);
});

test("SIWC 拒绝重复或不适用公钥，错误信息不回显凭证、地址和响应内容", async () => {
	for (const keys of [[], [key, key], [{ ...key, kty: "oct" }], [{ ...key, alg: "HS256" }], [{ ...key, use: "enc" }], [{ ...key, key_ops: ["encrypt"] }], [{ ...key, n: "AB" }]]) {
		const check = createVerifier({ request: async () => response(keys) });
		await assert.rejects(check(token(), expected), invalid);
	}
	for (const request of [async () => ({ status: 401, body: "sensitive" }), async () => { throw new Error("sensitive"); }]) {
		await assert.rejects(createVerifier({ request })(token(), expected), err => invalid.test(err.message) && !err.message.includes("sensitive"));
	}
});

test("SIWC 在无 crypto.subtle、Buffer 和 Node 模块的 WebView 沙盒中通过验签，无安全随机源时停止", async () => {
	const bundle = await build({
		entryPoints: [fileURLToPath(new URL("../src/siwc/crypto.mjs", import.meta.url))],
		platform: "browser", target: "es2022", bundle: true, write: false, minify: true, format: "iife", globalName: "siwcCrypto",
	});
	const context = { TextEncoder, TextDecoder, crypto: { getRandomValues: bytes => webcrypto.getRandomValues(bytes) } };
	const api = runInNewContext(bundle.outputFiles[0].text + "\nsiwcCrypto", context);
	assert.equal(await api.sha256(verifier), challenge);
	assert.equal(api.random(32).length, 43);
	const claims = await api.createVerifier({ request: async () => response() })(token(), expected);
	assert.equal(claims.sub, valid.sub);
	delete context.crypto;
	assert.throws(() => api.random(32), /安全随机数/);
});
