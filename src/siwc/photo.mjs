import { base64ToBytes, describeImage } from "../bytes.mjs";

// 只接收 Siri 已经内嵌的静态图，不解析外部 URL。检查封装头、尾和 MIME，像素解码交给模型服务。
// 只解码头尾，避免大图在 iPhone 脚本中额外复制整份二进制。
export function validPhoto(part) {
	const { type, mime, data } = part ?? {};
	if (type !== "image" || typeof data !== "string" || data.length < 32 || data.length > 4_194_304 || data.length % 4) return false;
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
	const head = base64ToBytes(data.slice(0, 48));
	const info = describeImage(head);
	if (!info.known || info.mime !== mime || !info.width || !info.height) return false;
	const tail = base64ToBytes(data.slice(-16));
	if (mime === "image/jpeg") return head[2] === 255 && tail.at(-2) === 255 && tail.at(-1) === 217;
	if (mime === "image/png") return data.startsWith("iVBORw0KGgoAAAANSUhEU") && String.fromCharCode(...tail.slice(-8, -4)) === "IEND";
	if (mime !== "image/webp" || !["VP8 ", "VP8L", "VP8X"].includes(String.fromCharCode(...head.slice(12, 16)))) return false;
	const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
	return new DataView(head.buffer).getUint32(4, true) + 8 === bytes && !(head[15] === 88 && (head[20] & 2));
}
