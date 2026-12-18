/** 识屏提取日历场次，已走 Responses 的中转继续使用同一接口。 */
export function screenConfig(cfg) {
	const protocol = cfg.searchConfig ? { ...cfg, ...cfg.searchConfig } : cfg;
	const { serverTools, body = {}, ...base } = protocol;
	const { tools, tool_choice, web_search_options, enable_search, ...params } = body;
	return { ...base, body: params };
}
