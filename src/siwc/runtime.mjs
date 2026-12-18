import { PROVIDERS } from "../providers.mjs";

// 只有独立的 Surge 模块会注入宿主。其他平台与原版模块不显示此服务商。
export let phonePlan;
export function registerPhonePlan(plan) {
	phonePlan = plan;
	PROVIDERS.siwc = { label: "ChatGPT 订阅", arg: "Siwc", format: "siwc", model: "auto", vision: true, site: "https://chatgpt.com" };
}

export const isSubscription = name => name === "siwc";

// 只用设备上随机生成的账号编号隔离面板选择，不保存邮箱、访问令牌或服务端账号标识。
export const phoneModelKey = (id = "") => "SiwcModel@" + id;

// 面板只交换当前账号的型号与档位。落盘时另加本机账号编号，避免与 API 版 ThinkingLevel 共用。
export const effortField = "SiwcEffort:";
export const phoneEffortKey = (id = "", model = "") => "SiwcEffort@" + (id ? id + "@" + model : "");

// 桥接地址固定为 HTTPS 源站。路径由脚本指定，避免把配对凭据带到重定向或任意接口。
export function normalizeImageOrigin(raw = "") {
	const origin = raw.trim().toLowerCase();
	const match = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?::([1-9]\d{0,4}))?\/?$/.exec(origin);
	if (!match || match[1].length > 253 || Number(match[2]) > 65535) return "";
	return "https://" + match[1] + (match[2] && match[2] !== "443" ? ":" + match[2] : "");
}
export const validImageKey = key => /^(?!sk-)[\w-]{43}$/.test(key);

export function bridgeConfig(args) {
	if (args.ImageBridgeEnabled !== "1") return null;
	const baseURL = normalizeImageOrigin(args.ImageBridgeURL);
	if (!baseURL || !validImageKey(args.ImageBridgeKey)) return { ok: false, error: "请在「模型 → 绘图桥接」填写 HTTPS 地址和配对密钥。" };
	return { ok: true, provider: "image-bridge", label: "绘图桥接", model: "Codex", baseURL, key: args.ImageBridgeKey };
}
