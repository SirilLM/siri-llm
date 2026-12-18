import { headerOf } from "../headers.mjs";
import { readSettings } from "../settings.mjs";
import { random } from "./crypto.mjs";
import { CALLBACK_PATTERN, ORIGIN, PANEL } from "./host.mjs";
import { phoneEffortKey, phoneModelKey } from "./runtime.mjs";

// 这里只提供账号操作及一次固定的用户主动测试。仅使用当前账号的模型选择，不接受自定义提示词或切换 Siri 服务商。
const common = {
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"X-Content-Type-Options": "nosniff",
	"Cross-Origin-Resource-Policy": "same-origin",
};
const response = (status, body, headers = {}) => ({ response: { status, headers: { ...common, ...headers }, body } });
const redirect = Location => response(303, "", { Location });
const json = (status, data) => response(status, JSON.stringify(data), { "Content-Type": "application/json; charset=utf-8" });
const deny = () => response(403, "请用本机 Safari 重新打开登录页。", { "Content-Type": "text/plain; charset=utf-8" });
const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// 该函数独立序列化进页面，不能闭包引用脚本里的任何凭据。
function browser(ticket) {
	const message = document.querySelector("#message");
	const controls = document.querySelectorAll("button");
	const errors = {
		cancel: "已取消授权，原有账号未改变。",
		network: "无法完成授权请求，请检查网络或稍后重试。",
		storage: "无法保存授权，请检查 Surge 脚本存储。",
		busy: "正在处理另一次授权，请稍后重试。",
		client: "应用注册无效，请重新登录。",
		invalid: "回调或身份验证未通过，请检查设备时间并重新登录。",
	};
	const reason = location.hash.slice(1);
	if (Object.hasOwn(errors, reason)) {
		message.textContent = errors[reason];
		history.replaceState(null, "", location.pathname);
	}
	document.addEventListener("click", async event => {
		const button = event.target.closest("button");
		if (!button || button.disabled) return;
		const { kind, accountId } = button.dataset;
		if (kind === "logout" && !confirm("退出这个账号、清除其本机临时对话和照片，并尝试撤销授权？")) return;
		controls.forEach(item => item.disabled = true);
		message.textContent = kind === "smoke" ? "正在请求一次简短回复…" : "正在处理…";
		try {
			const res = await fetch("./action", {
				method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "same-origin", redirect: "error",
				headers: { "Content-Type": "application/json", "X-Siri-Local": ticket },
				body: JSON.stringify({ kind, accountId }),
			});
			if (res.status === 403) {
				message.textContent = "无法验证本机页面，请刷新后再试。";
				return;
			}
			const data = await res.json();
			if (!data.ok) {
				message.textContent = data.error || "操作失败，请刷新页面。";
				return;
			}
			if (kind === "login") {
				if (!/^http:\/\/127\.0\.0\.1:6152\/auth\/callback\?check=siri_llm_[\w-]+$/.test(data.url)) throw new Error();
				location.assign(data.url);
				return;
			}
			if (kind === "smoke") {
				message.textContent = (data.passed ? "测试通过，收到 OK" : "收到回复，但内容不符合预期") + " · " + data.model;
				return;
			}
			if (kind === "logout" && !data.status.historyCleared) alert("已退出，清除本机临时对话失败，请检查 Surge 存储。");
			if (kind === "logout" && !data.status.revoked) alert("已在本机退出，未确认远端撤销。请在 ChatGPT 设置中断开本应用。");
			location.reload();
		} catch {
			message.textContent = "操作未完成，请刷新本页检查状态。";
		} finally {
			controls.forEach(item => item.disabled = false);
		}
	});
}

function page(host) {
	const nonce = random(18);
	const { activeId, accounts, unavailable } = host.status();
	if (unavailable) return deny();
	const active = accounts.find(a => a.id === activeId);
	const button = (kind, title, id = "") => `<button data-kind="${kind}"${id ? ' data-account-id="' + escape(id) + '"' : ""}>${title}</button>`;
	const rows = accounts.map(a => {
		const selected = a.id === activeId;
		const state = !a.signedIn ? "已退出" : a.enabled ? "已授权订阅" : "未授权订阅";
		return `<article><strong>${escape(a.label)}${selected ? " · 当前使用" : ""}</strong><p>${state}</p><div>${
			a.signedIn && !selected ? button("select", "使用此账号", a.id) : ""
		}${!a.signedIn || !a.enabled ? button("login", a.signedIn ? "允许使用订阅" : "重新登录", a.id) : ""}${
			a.signedIn ? button("logout", "退出", a.id) : ""
		}</div></article>`;
	}).join("");
	const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Siri 大模型 · 本机登录</title><style nonce="${nonce}">
:root{color-scheme:light dark;--paper:#f3f5f7;--card:#fff;--ink:#152b30;--dim:#4f6265;--accent:#076552;--tint:#d8f1e9}
@media(prefers-color-scheme:dark){:root{--paper:#101918;--card:#1e2b29;--ink:#eff5f2;--dim:#b2c4bf;--accent:#91e5cd;--tint:#213f39}}
body{margin:0 auto;padding:max(30px,env(safe-area-inset-top)) 20px 36px;max-width:31rem;font:16px/1.55 system-ui;color:var(--ink);background:var(--paper)}
header{font-size:14px;font-weight:600;color:var(--accent)}h1{font-size:29px;line-height:1.2;margin:10px 0 16px}
p{font-size:15px;color:var(--dim);margin:8px 0 14px}article{background:var(--card);border-radius:18px;margin:14px 0;padding:18px}
button{font:600 16px system-ui;color:var(--accent);background:var(--tint);border:0;border-radius:12px;min-height:46px;padding:10px 16px}
div{display:flex;flex-wrap:wrap;gap:10px}main>button{width:100%;margin-top:8px}button[data-kind=smoke],main>button:first-of-type{background:var(--ink);color:var(--card)}
button:disabled{opacity:.55}#message{font-weight:600;color:var(--accent);overflow-wrap:anywhere}small{display:block;margin-top:20px;font-size:13px;color:var(--dim)}
</style></head><body><header>Siri 大模型 · 本机设置</header><main><h1>ChatGPT 订阅</h1>
<p>使用自己的 ChatGPT 额度进行对话、识图和可选的联网搜索。登录会前往 OpenAI 官方网页。授权保存在本机 Surge 脚本存储中，使用时按需续期。</p>
${rows}
${active?.enabled ? button("smoke", "测试一次问答", active.id) : ""}
${button("login", accounts.length ? "添加其他 ChatGPT 账号" : "Continue with ChatGPT")}
<p id="message" role="status" aria-live="polite"></p>
<small>${active?.enabled ? "测试只发送「请只回复 OK」，会使用少量订阅额度。登录不会自动更改 Siri 的服务商。" : "需要符合条件的 ChatGPT 账号。请只在官方页面输入登录信息，并允许本应用使用订阅额度。"}</small>
<small>请保持局域网代理共享关闭，避免分享抓包记录或授权链接。此页无需 HTTPS 解密。</small>
</main><script nonce="${nonce}">(${browser.toString()})("${host.pageTicket()}")</script></body></html>`;
	return response(200, body, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	});
}

async function action(request, host) {
	const header = key => headerOf(request.headers, key);
	const site = header("Sec-Fetch-Site");
	if (request.method !== "POST" || header("Origin") !== ORIGIN || (site && site !== "same-origin") ||
		!/^application\/json(?:;|$)/i.test(header("Content-Type")) || !host.pageTicket(header("X-Siri-Local"))) return deny();
	if (typeof request.body !== "string" || request.body.length > 512) return deny();
	const { kind, accountId } = JSON.parse(request.body);
	if (accountId !== undefined && (typeof accountId !== "string" || !/^[\w-]+$/.test(accountId))) return deny();
	if (kind === "smoke") {
		if (!accountId || accountId !== host.status().activeId) return deny();
		const settings = readSettings();
		const selected = settings[phoneModelKey(accountId)] || "auto";
		const effort = settings[phoneEffortKey(accountId, selected)] || "auto";
		try {
			const { model, text } = await host.ask({ model: selected, effort, timeout: 38, messages: [{ role: "user", parts: [{ type: "text", text: "请只回复 OK" }] }] });
			return json(200, { ok: true, passed: text.trim() === "OK", model });
		} catch (error) {
			return json(200, { ok: false, error: error.message });
		}
	}
	return json(200, await host.action({ kind, accountId }));
}

export async function local(request, host) {
	try {
		const { url, method } = request;
		const authority = headerOf(request.headers, "Host");
		if (authority && authority !== "127.0.0.1:6152") return deny();
		if (url === PANEL + "action") return await action(request, host);
		if (method !== "GET") return deny();
		if (url === PANEL) return page(host);
		if (!new RegExp(CALLBACK_PATTERN).test(url)) return deny();
		try {
			const result = await host.callback(url);
			return redirect(result.authorize ?? PANEL);
		} catch (err) {
			// 错误页也要离开含授权码的地址。仅返回固定的提示标识。
			const code = ({ AUTH_DENIED: "cancel", AUTH_NETWORK: "network", AUTH_STORAGE: "storage", AUTH_BUSY: "busy", INVALID_CLIENT: "client" })[err?.code] ?? "invalid";
			return redirect(PANEL + "#" + code);
		}
	} catch {
		return deny();
	}
}
