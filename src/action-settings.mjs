export const ACTION_PROMPTS = {
	CalendarPrompt: { title: "日历提示词", builtin: "用活动名称作标题，日期、时间和地点分别填写。只有日期时按全天处理。" },
	ScreenCalendarPrompt: {
		title: "日历识屏提示词",
		builtin: "保留原文标题，location 保留完整场馆原文，填写城市或地区。" +
			"日文等境外场馆如有可靠英文名，mapLocation 只填一个标准名称，保留展馆编号，省略括号、别名和地址。不确定就省略，禁止自行翻译。" +
			"按开演或比赛开始时间换算为手机本地时间，未知时间留空。",
	},
	ReminderPrompt: { title: "提醒事项提示词", builtin: "用简短的待办内容作标题。用户指定了提醒日期或时间时，单独填写对应字段。" },
	NotePrompt: { title: "备忘录提示词", builtin: "用简短标题概括内容。正文保留原文和换行。" },
};

// Siri 会把标题后的地点并入标题。默认把时间和场馆放在引用前。
export const ACTION_TEMPLATES = {
	CalendarTemplate: { title: "日历指令", builtin: "在日历中添加{时间}[在{地点}]的[reference]", variables: ["时间", "地点"] },
	ReminderTemplate: { title: "提醒事项指令", builtin: "创建提醒事项，[时间为{时间}，]标题是[reference]", variables: ["时间"] },
	NoteTemplate: { title: "备忘录指令", builtin: "新建笔记 [reference]", variables: [] },
};

/** 同时内嵌到面板里。只扫描模板，字段内容和 [reference] 交给 Siri 分别处理。 */
export function renderTemplate(def, raw, fields = {}) {
	const template = raw.trim() || def.builtin;
	if (/[\x00-\x1f\x7f\u2028\u2029]/.test(template)) return { error: "请将指令写在一行内。" };
	const seen = new Set();
	let error;
	// 匹配引用、带前后缀的可选段、普通变量，单独留下的括号按语法错误处理。
	const tokens = /\[reference\]|\[([^\[\]{}]*)\{([^\[\]{}]+)\}([^\[\]{}]*)\]|\{([^\[\]{}]+)\}|[\[\]{}]/g;
	const value = template.replace(tokens, (token, before, optional, after, plain) => {
		const key = optional || plain;
		if (token !== "[reference]" && !def.variables.includes(key)) {
			error = "请检查变量名和括号，可选段内只放一个变量。";
			return "";
		}
		if (seen.has(key || token)) error = "每个变量和 [reference] 只能使用一次。";
		seen.add(key || token);
		if (!key) return token;
		const field = fields[key];
		return field ? (before || "") + field + (after || "") : "";
	}).trim();
	if (error) return { error };
	if (!seen.has("[reference]")) return { error: "请保留 [reference]。" };
	if (def.variables.includes("时间") && !seen.has("时间")) return { error: "请保留 {时间}。" };
	return { value };
}
