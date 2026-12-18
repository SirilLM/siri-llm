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
