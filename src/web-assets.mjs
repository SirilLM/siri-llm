import { inflateSync, strFromU8 } from "fflate";
import { base64ToBytes } from "./bytes.mjs";
import { client } from "./web-client.mjs";
import { STYLE } from "./web-style.mjs";

// 代理脚本内嵌构建时压缩的文本。Node 本地预览和测试直接使用源码。
const unpack = text => strFromU8(inflateSync(base64ToBytes(text)));
export const clientSource = () => typeof __SIRI_CLIENT__ === "undefined" ? client.toString() : unpack(__SIRI_CLIENT__);
export const styleSource = () => typeof __SIRI_STYLE__ === "undefined" ? STYLE : unpack(__SIRI_STYLE__);
export const workerSource = async () => typeof __SIRI_WORKER__ === "undefined" ? (await import("../worker/build.mjs")).workerCode : unpack(__SIRI_WORKER__);
