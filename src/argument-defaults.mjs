import { DEFAULT_ACCOUNT_TEXT } from "./config.mjs";
import { DEFAULT_PROVIDER, PROVIDERS } from "./providers.mjs";

/**
 * 模块参数的名称与默认值（运行时和构建时共用）。
 * 说明文字（desc）只在生成配置文件（src/module.mjs）时使用，拆开后不会被打进运行时脚本里占用体积。
 */
export const ARGUMENT_DEFAULTS = [
	`Provider=${DEFAULT_PROVIDER}`,
	...["grok", "claude", "openai", "codex", "gemini", "deepseek"].flatMap(id => [`${PROVIDERS[id].arg}Key`, `${PROVIDERS[id].arg}Model=${PROVIDERS[id].model}`]),
	..."RelayURL,RelayKey,RelayModel,RelayFormat=openai,ThinkingLevel,WebSearch=0,ImageProvider,ImageModel,ImageThinkingLevel,SystemPrompt,ComposePrompt,VisionPrompt,MaxTokens,Timeout=60,Policy".split(","),
	`AccountText=${DEFAULT_ACCOUNT_TEXT}`,
	..."ShowModel=0,EnableChat=1,EnableCompose=1,EnableVision=1,EnableAccount=1,LogLevel=WARN".split(","),
].map(entry => {
	const cut = entry.indexOf("=");
	return cut < 0 ? { name: entry, value: "" } : { name: entry.slice(0, cut), value: entry.slice(cut + 1) };
});
