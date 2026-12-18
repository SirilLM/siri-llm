# 独立绘图桥接

绘图桥接默认关闭，仅供本人设备使用。在 iPhone 的 Surge 订阅模块中选择「ChatGPT 订阅」后，可以单独开启绘图桥接。桥接机必须在线并已通过官方 Codex CLI 登录 ChatGPT。生图和改图使用该账号的 [Codex 额度](https://learn.chatgpt.com/docs/pricing)，它可能与手机账号不同。服务不接受 API 密钥登录，不会接管普通问答或搜索。

## 部署

需要 macOS 或 Linux、Node.js 20.19 以上及带内置绘图的官方 Codex CLI。使用独立、低权限的运行环境。已验证的环境为 macOS arm64 和 Codex 0.179.0。桥接依赖 CLI 的 JSON 事件与生成文件布局。其他版本和 Linux 环境需自行验证。升级后先测试登录、出图和取图。

在桥接机上，以运行服务的账户进入仓库根目录。将下方示例路径换为原生 Codex 可执行文件的绝对路径。子进程固定使用该账户的 `$HOME/.codex`，只保留系统命令搜索路径。若安装的入口是依赖其他目录中 Node.js 的启动脚本，请改为指向实际的原生可执行文件。

~~~sh
export IMAGE_BRIDGE_CODEX="$HOME/.local/bin/codex"
export CODEX_HOME="$HOME/.codex"
"$IMAGE_BRIDGE_CODEX" login status
umask 077
mkdir -p "$HOME/.config/siri-image"
export IMAGE_BRIDGE_KEY_FILE="$HOME/.config/siri-image/pairing.key"
node -e 'const crypto=require("node:crypto"); let key; do { key=crypto.randomBytes(32).toString("base64url") } while (key.startsWith("sk-")); require("node:fs").writeFileSync(process.env.IMAGE_BRIDGE_KEY_FILE,key+"\n",{mode:0o600,flag:"wx"})'
node bridge/image/server.mjs
~~~

请先确认登录状态显示 ChatGPT。配对文件只需首次生成一次。重启时，可通过系统服务管理器配置 `IMAGE_BRIDGE_CODEX` 和 `IMAGE_BRIDGE_KEY_FILE` 这两个路径，直接执行最后一行。服务只使用 Node.js 内置模块，默认监听 127.0.0.1 的 18765 端口，可用 IMAGE_BRIDGE_PORT 修改。切勿把 Codex CLI、管理接口或回环 HTTP 端口直接对外开放。

只在受信任 HTTPS 站点里代理以下三个精确路径。例如在 Caddy 站点内、现有兜底处理之前加入以下配置。先备份并校验候选配置，再平滑加载。

~~~caddyfile
@drawing path /siri-image/v1/check /siri-image/v1/jobs /siri-image/v1/result
handle @drawing {
    request_body {
        max_size 6MB
    }
    reverse_proxy 127.0.0.1:18765
}
~~~

若多个域名共用一个站点块，在匹配器内另加 host 限定。只转发到绘图进程，禁用请求体、响应体及认证头记录，不要给该域名启用 HTTPS 解密。通过受信任渠道将配对文件中的 43 位密钥传至自己的设备。服务一次只接受一把密钥。持有密钥的人可以提交绘图请求并消耗桥接机账号的额度。泄露时更换文件，重启绘图进程，并为使用旧密钥的设备重新配对。

## 手机操作与数据范围

- 安装或更新[完整订阅模块](SURGE-LOGIN.md)，选择「ChatGPT 订阅」。在「模型 → 绘图桥接」打开开关，填入 HTTPS 源站（如 `https://images.example.org:8443`，不带路径）和独立的配对密钥。点「测试桥接」并保存。测试只检查配对和登录状态。首次使用时发起一次实际绘图，确认能取回结果。更换域名或端口时必须重新配对。密钥保存在 Surge 本地的面板设置中，不写入共享模块。
- 「画一张海上的小帆船」只发本次描述。「改图，把船帆换成红色」附上本轮的一张参考图，未附图时取回该账号和配对下最近一张生成图。不会把全部对话、之前识别的照片或手机登录凭据交给桥接。手机和桥接机都应由本人控制，参考图可能含有敏感元数据。
- 生成和修改都消耗额度。Siri 等待上限取面板超时设置与 90 秒中的较小值，面板试画最多等 45 秒。等待结束后说「查看刚才的图」或点「查看最近一张」。取图只查原任务，不重新生成。面板和 Siri 共用最近一次任务。
- 只接收 JPEG、PNG 或静态 WebP。Siri 原有的 4 MiB 请求上限包括 Base64 编码与文字，桥接参考图上限为 4 MiB，输出上限为 5 MiB。每次处理一个任务，15 分钟最多接受 6 个新任务，单次 Codex 绘图命令最多运行 240 秒。
- 服务在内存中保留完成结果 15 分钟，任务号与摘要保留 24 小时用于去重。服务重启后任务失效。只读取本次 CLI 线程新生成的单个常规文件，在成功取图后删除该文件。异常退出时 Codex 的生成目录可能留有文件。iPhone 仍使用原有的本地图片缓存，保留时间和服务端不同。
- 停用时先关闭手机绘图开关，移除专用路径并验证原站点，再停掉绘图进程。手机上的订阅问答、识图、联网搜索和 API 模式不依赖此服务。
