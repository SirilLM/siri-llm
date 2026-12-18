import { ARGUMENT_DEFAULTS } from "./argument-defaults.mjs";
import { PROVIDERS } from "./providers.mjs";

/** 开关类参数的取值：1 开 0 关（Stash 的覆写参数里做成开关） */
export const ON_OFF = ["1", "0"];

const OFFICIAL_DESC = Object.fromEntries(
	["grok", "claude", "openai", "gemini", "deepseek"].flatMap(id => {
		const { arg, label } = PROVIDERS[id];
		return [
			[`${arg}Key`, { desc: [`[${label}] 密钥`, "在官方开发者平台创建，网页版的订阅登录不能用。"] }],
			[`${arg}Model`, { desc: [`[${label}] 模型名称`, "改成你的账号能用的模型。"] }],
		];
	}),
);

const META = {
	Provider: {
		options: Object.keys(PROVIDERS),
		desc: [
			"[对话] 现在用哪一家",
			"    ├ grok: Grok（xAI）",
			"    ├ claude: Claude（Anthropic）",
			"    ├ openai: ChatGPT（OpenAI）",
			"    ├ codex: ChatGPT 订阅（Plus / Pro / Team，免密钥登录）",
			"    ├ gemini: Gemini（Google）",
			"    ├ deepseek: DeepSeek",
			"    └ relay: 普通中转（OpenAI 兼容）",
			"想换一家，只改这一项。",
		],
	},
	...OFFICIAL_DESC,
	CodexKey: { desc: ["[ChatGPT 订阅] Refresh Token", "推荐在设置面板里直接点「设备码登录」，这里留空即可。", "也可以直接填 Codex 的 Refresh Token。"] },
	CodexModel: { desc: ["[ChatGPT 订阅] 模型名称", "改成你的订阅支持的模型。"] },
	RelayURL: { desc: ["[中转] 地址", "写到 /v1 为止，例如 https://example.com/v1。", "只写域名时会自动补上 /v1。"] },
	RelayKey: { desc: ["[中转] 密钥", "自己搭的中转不需要密钥时可以留空。"] },
	RelayModel: { desc: ["[中转] 模型名称", "按中转给的名称填写，必填。"] },
	RelayFormat: {
		options: ["openai", "responses", "anthropic"],
		desc: ["[中转] 接口格式", "    ├ openai: OpenAI Chat 格式（/chat/completions）", "    ├ responses: OpenAI Responses 格式（/responses，支持 GPT 联网）", "    └ anthropic: Claude 格式（/messages，支持 Claude/Gemini 联网）", "不确定就保持 openai。"],
	},
	ThinkingLevel: { desc: ["[对话] 思考强度", "留空按内置自动策略；支持模型对应的档位（如 minimal / low / medium / high / xhigh / max / none / off）或自定义值。"] },
	WebSearch: {
		options: ON_OFF,
		desc: ["[联网] 联网搜索", "    ├ 1: Siri 对话和视觉智能先上网搜索再回答并附来源卡片", "    └ 0: 不联网（默认）", "支持内置 Grok / Claude / ChatGPT / ChatGPT 订阅 / Gemini / DeepSeek（deepseek-flash），以及 Responses / Claude 格式的中转与自定义服务商。"],
	},
	ImageProvider: {
		desc: ["[画图] 用哪一家画图", "    ├ grok", "    ├ openai", "    ├ gemini", "    └ relay: 用上面中转的地址和密钥", "留空表示不画图。", "密钥用上面对应那一家的。", "对话模型需要支持工具调用。"],
	},
	ImageModel: { desc: ["[画图] 模型名称", "留空用默认。用 relay 画图时必填。"] },
	ImageThinkingLevel: { desc: ["[画图] 思考强度", "留空按内置自动策略（Nano Banana 默认 minimal）；支持模型对应档位或自定义值。"] },
	SystemPrompt: { desc: ["[通用] 系统提示词", "留空用内置的。", "里面不要出现英文双引号。"] },
	ComposePrompt: { desc: ["[创作] 系统提示词", "写作工具里的「撰写」用。留空用内置的。", "里面不要出现英文双引号。", "输出格式的要求（正文加三条修改建议）会自动附在后面，不用写。"] },
	VisionPrompt: { desc: ["[视觉智能] 系统提示词", "相机识图用。留空用内置的。", "里面不要出现英文双引号。"] },
	MaxTokens: { desc: ["[通用] 回答最多多少 token", "留空由服务商决定（Claude 默认 16000）。"] },
	Timeout: { desc: ["[通用] 最多等多少秒", "要等模型写完才会显示，画图更慢。", "范围 10 到 110，默认 60。"] },
	Policy: { desc: ["[通用] 请求模型时走哪个策略", "留空按你的规则自动选。", "连不上时，填你的代理策略组名称。"] },
	AccountText: {
		desc: ["[设置页] 账号名处显示的文字", "可以用：{provider} 服务商、{model} 模型名、{balance} 余额。", "用「 · 」隔开成几段，哪一段的内容是空的，这一段就不显示。", "DeepSeek 能查余额，ChatGPT 订阅能查套餐和剩余额度。"],
	},
	ShowModel: { options: ON_OFF, desc: ["[通用] 回答末尾显示模型名", "    ├ 1: 在 Siri 回答末尾附上本次实际响应的具体模型名", "    └ 0: 不附注（默认）"] },
	EnableChat: { options: ON_OFF, desc: ["[接管] Siri 对话", "    ├ 1: 用你的模型回答（默认）", "    └ 0: 原样交给千问"] },
	EnableCompose: { options: ON_OFF, desc: ["[接管] 写作工具里的「撰写」", "    ├ 1: 用你的模型来写（默认）", "    └ 0: 原样交给千问"] },
	EnableVision: { options: ON_OFF, desc: ["[接管] 视觉智能（相机识图）", "    ├ 1: 用你的模型识图（默认），模型必须能识图", "    └ 0: 原样交给千问"] },
	EnableAccount: { options: ON_OFF, desc: ["[接管] 设置页里的账号名", "    ├ 1: 显示「模型名 · 余额」（默认）", "    └ 0: 显示千问原来的账号"] },
	LogLevel: {
		options: ["OFF", "ERROR", "WARN", "INFO", "DEBUG", "ALL"],
		desc: ["[调试] 日志等级", "    ├ OFF: 关闭", "    ├ ERROR: 只记录错误", "    ├ WARN: 警告及以上（默认）", "    ├ INFO: 信息及以上", "    ├ DEBUG: 调试", "    └ ALL: 全部"],
	},
};

/**
 * 模块参数表：名称、默认值、说明（desc 数组的每一项占一行）。
 * Surge 的 #!arguments、#!arguments-desc，Loon 的 [Argument]，Stash 的 arguments，还有各脚本的 argument 都由它生成，不会和代码对不上。
 * options 是只能从几个值里选的参数（Loon 里做成下拉，Stash 里做成单选列表或开关）。
 */
export const ARGUMENTS = ARGUMENT_DEFAULTS.map(item => ({ ...item, ...META[item.name] }));
