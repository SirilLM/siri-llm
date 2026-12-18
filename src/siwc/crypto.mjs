import { sha256 as digest } from "@noble/hashes/sha2.js";
import { PKCS1_SHA256 } from "micro-rsa-dsa-dh/rsa.js";
import { OS2IP } from "micro-rsa-dsa-dh/utils.js";
import { base64ToBytes, bytesToBase64 } from "../bytes.mjs";

// 仅信任 OpenAI 的固定签发方和公钥集，绝不读取令牌自行指定的密钥或下载地址。
// https://auth.openai.com/.well-known/openid-configuration
const ISSUER = "https://auth.openai.com";
const JWKS = ISSUER + "/.well-known/jwks.json";
const base64url = bytes => bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const utf8 = value => new TextEncoder().encode(value);

/** state、nonce 与 PKCE 都需要密码学随机数。没有安全随机源时停止登录。 */
export function random(n) {
	if (!Number.isSafeInteger(n) || n < 1 || n > 65536 || typeof globalThis.crypto?.getRandomValues !== "function") throw new Error("无法生成安全随机数，请检查 Surge 脚本引擎。");
	const bytes = new Uint8Array(n);
	globalThis.crypto.getRandomValues(bytes);
	return base64url(bytes);
}

/** Surge 的 WebView 可能没有 crypto.subtle，使用纯 JS 标准实现计算 PKCE S256。 */
export function sha256(text) {
	return base64url(digest(utf8(text)));
}

function check(condition) {
	if (!condition) throw new Error("invalid");
}

// bytes.mjs 还支持宽松的图片 Base64。对 JWT/JWK，拒绝非规范编码和多余填充。
function decode(value) {
	check(typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value));
	const bytes = base64ToBytes(value);
	check(base64url(bytes) === value);
	return bytes;
}

function decodeObject(value) {
	const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(value)));
	check(data && typeof data === "object" && !Array.isArray(data));
	return data;
}

async function verificationKey(request, kid) {
	const response = await request({
		method: "GET", url: JWKS, headers: { Accept: "application/json" }, timeout: 8,
		redirection: false, "auto-redirect": false, "auto-cookie": false,
	});
	check(response.status === 200 && typeof response.body === "string" && response.body.length <= 262144);
	const { keys } = JSON.parse(response.body);
	check(Array.isArray(keys));
	const matches = keys.filter(key => key?.kid === kid);
	check(matches.length === 1);
	const { kty, use, alg, key_ops, n, e } = matches[0];
	check(kty === "RSA" && (use === undefined || use === "sig") && (alg === undefined || alg === "RS256"));
	check(key_ops === undefined || (Array.isArray(key_ops) && key_ops.includes("verify")));
	check(typeof n === "string" && n.length <= 1366 && typeof e === "string" && e.length <= 6);
	const modulus = decode(n);
	const exponent = decode(e);
	check(modulus.length >= 256 && modulus[0] > 0 && (modulus.length > 256 || modulus[0] >= 128));
	check(exponent[0] > 0);
	return { n: OS2IP(modulus), e: OS2IP(exponent) };
}

function validateClaims(claims, clientId, nonce) {
	const now = Math.floor(Date.now() / 1000);
	const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	check(claims.iss === ISSUER && typeof claims.sub === "string" && claims.sub.trim() && claims.sub.length <= 255);
	check(typeof clientId === "string" && clientId && aud.every(id => typeof id === "string" && id) && aud.includes(clientId));
	if (aud.length > 1 || claims.azp !== undefined) check(claims.azp === clientId);
	check(Number.isSafeInteger(claims.exp) && claims.exp > now);
	check(Number.isSafeInteger(claims.iat) && claims.iat <= now + 60 && claims.iat < claims.exp);
	if (claims.nbf !== undefined) check(Number.isSafeInteger(claims.nbf) && claims.nbf <= now);
	// 初次登录必须由调用方传入待校验的 nonce。续期的 ID token 可以省略 nonce。
	if (nonce !== undefined) check(typeof nonce === "string" && nonce && claims.nonce === nonce);
}

/** 校验成功才返回账号信息。避免把网络错误体、JWT 或具体个人信息带到面板与日志。 */
export function createVerifier({ request }) {
	return async (idToken, params) => {
		try {
			check(typeof idToken === "string" && idToken.length <= 32768);
			const parts = idToken.split(".");
			check(parts.length === 3 && parts[0].length <= 4096);
			const [header, payload, signature] = parts;
			const meta = decodeObject(header);
			check(meta.alg === "RS256" && typeof meta.kid === "string" && meta.kid.length > 0 && meta.kid.length <= 256);
			for (const name of ["jku", "jwk", "x5u", "x5c", "crit", "b64"]) check(!Object.hasOwn(meta, name));
			const bytes = decode(signature);
			check(bytes.length >= 256 && bytes.length <= 1024);
			const key = await verificationKey(request, meta.kid);
			check(PKCS1_SHA256.verify(key, utf8(header + "." + payload), bytes));
			const claims = decodeObject(payload);
			validateClaims(claims, params.clientId, params.nonce);
			return claims;
		} catch {
			throw new Error("ChatGPT 身份凭证验证失败，请检查网络和设备时间后重新登录。");
		}
	};
}
