import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { describeAccount, run } from "../src/account.mjs";
import { saveSettings } from "../src/settings.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { argString } from "./helpers.mjs";

const label = "ChatGPT 订阅";
const accountLabel = "A*** 01";
const account = { id: "opaque-local-id", label: accountLabel, signedIn: true, enabled: true };
registerPhonePlan({ status: () => ({ activeId: account.id, accounts: [account] }) });

test("本机订阅默认显示服务商，模板仅使用脱敏别名，不显示余额或继承属性", () => {
	const name = accountText => describeAccount({ ok: true, provider: "siwc", label, accountLabel, model: "auto", accountText }, "¥99");
	assert.equal(name(""), label);
	assert.equal(name("{model} · {balance}"), label);
	assert.equal(name("{provider} · {account} · {model} · {balance}"), label + " · A*** 01 · auto");
	assert.equal(name("{constructor} · {__proto__} · {account}"), accountLabel);
	assert.equal(name("私人助手"), "私人助手");
});

test("真实账号名脚本读面板开关和模板，不发网络请求、不打印名称或账号", async t => {
	surge.reset();
	const logs = [];
	t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
	const ask = async set => {
		saveSettings({ set });
		setInput({
			url: "https://oauth2-open.qianwen.com/gateway/oauth2/me",
			argument: argString({ Provider: "siwc", LogLevel: "ALL", AccountText: "{model} · {balance}" }),
		});
		await run();
		const result = surge.done.pop();
		return result.response ? JSON.parse(result.response.body).name : result;
	};
	assert.equal(await ask({}), label);
	assert.equal(await ask({ AccountText: "{account} · {balance}" }), accountLabel);
	assert.equal(await ask({ AccountText: "自定名称" }), "自定名称");
	assert.deepEqual(await ask({ EnableAccount: "0" }), {});
	assert.equal(surge.calls.length, 0);
	assert.doesNotMatch(logs.join(" "), /自定名称|A\*\*\* 01|opaque-local-id/);
});
