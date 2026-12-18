// https://developers.openai.com/api/docs/guides/reasoning
// auto 只用于本地设置。none 是部分模型支持的显式请求值，不能与自动混用。
export const EFFORTS = /* @__PURE__ */ Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// 仅在目录完全没有档位字段时，按公开规格精确匹配，不猜测同系列或带后缀的其他型号。
// https://developers.openai.com/api/docs/guides/deployment-checklist
// https://developers.openai.com/api/docs/models/{slug}
function documentedLevels(slug) {
	if (["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra"].includes(slug)) return ["low", "medium", "high", "xhigh", "max"];
	if (["gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6"].includes(slug)) return ["none", "low", "medium", "high", "xhigh", "max"];
	if (["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.2"].includes(slug)) return ["none", "low", "medium", "high", "xhigh"];
	if (["gpt-5.5-pro", "gpt-5.4-pro", "gpt-5.2-pro"].includes(slug)) return ["medium", "high", "xhigh"];
	if (["gpt-5.3-codex", "gpt-5.2-codex"].includes(slug)) return ["low", "medium", "high", "xhigh"];
	return [];
}

// 官方目录使用 supported_reasoning_levels，兼容模型列表中的另一组字段名。
// 显式空数组或无法识别的值都只保留自动。描述、默认值和额外字段不进入面板。
export function effortLevels(row) {
	for (const name of ["supported_reasoning_levels", "supported_reasoning_efforts", "supportedReasoningEfforts"]) {
		if (!Object.hasOwn(row, name)) continue;
		if (!Array.isArray(row[name])) return [];
		const levels = new Set(row[name].map(entry => typeof entry === "string" ? entry : entry?.effort ?? entry?.reasoning_effort ?? entry?.reasoningEffort));
		return EFFORTS.filter(level => levels.has(level));
	}
	return documentedLevels(row.slug);
}

// 自动选模可能随图文、联网条件变化，面板、保存和发送都用同一份交集。
export function commonEfforts(rows) {
	return rows.length ? EFFORTS.filter(value => rows.every(row => row.levels?.includes(value))) : [];
}
