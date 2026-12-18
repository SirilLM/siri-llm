import { PATTERNS, SIWC_PANEL_HOST, subscriptionWebPattern } from "../constants.mjs";
import { renderModule } from "../module.mjs";
import { CALLBACK_PATTERN, LOCAL_PATTERN } from "./host.mjs";

export const VERSION = "1.7.0-siwc.2";
export const FILE = "SiriLLM.siwc.js";

export function modules(scriptBase = "") {
	const base = scriptBase.replace(/\/+$/, "");
	const script = (base ? base + "/" : "") + FILE;
	const hooks = [
		`SiriLLM.local = type=http-request, pattern=${LOCAL_PATTERN}, requires-body=1, max-size=2048, timeout=60, engine=webview, script-path=${script}`,
		`SiriLLM.callback = type=http-request, pattern=${CALLBACK_PATTERN}, timeout=45, engine=webview, script-path=${script}`,
	].join("\n");
	const login = [
		"#!name = Siri 大模型 · 本机登录测试",
		"#!desc = 用 Safari 打开 http://127.0.0.1:6152/siri-llm/ 进行 ChatGPT 登录和单次测试。无需解密。不会接管 Siri。请关闭局域网代理共享。",
		"#!version = " + VERSION, "#!category = 测试", "", "[Script]", hooks, "",
	].join("\n");
	const full = renderModule({ version: VERSION, date: new Date().toISOString().slice(0, 19).replace("T", " "), scriptBase: base })
		.replace(PATTERNS.web, subscriptionWebPattern())
		.replace("hostname = %APPEND% ", "hostname = %APPEND% " + SIWC_PANEL_HOST + ", ")
		.replace(/^#!name = .*/m, "#!name = Siri 大模型 · 本机订阅测试")
		.replace(/^#!desc = /m, "#!desc = 本机订阅支持按账号及模型设置思考强度、识图、带图追问、按需搜索、自定义账号名和可选的独立绘图桥接。先停用其他版本。登录入口 http://127.0.0.1:6152/siri-llm/ 。Siri 接管需要原项目的 HTTPS 解密。\\n")
		.replace("├ openai: ChatGPT（OpenAI）", "├ openai: ChatGPT（OpenAI API）\\n    ├ siwc: ChatGPT 订阅（在设置面板登录）")
		.replace("显示「模型名 · 余额」（默认）", "显示自定名称（本机订阅默认显示服务商）")
		.replace("目前只有 DeepSeek 能查余额。", "本机订阅可用 {account} 显示脱敏账号别名。只有 DeepSeek 能查余额。")
		.replace("Siri 对话和视觉智能先上网搜索再回答并附来源卡片", "允许 Siri 和视觉智能按需联网，有引用时显示来源。订阅权限以模型和账号为准")
		.replace(/SiriLLM\.(?:request|account|image|web|panel)\.js/g, FILE)
		.replace("[Script]\n", "[Script]\n" + hooks + "\n");
	return { login, full };
}
