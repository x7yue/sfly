// 测试里独立地验能力端口的票据（#504）：按 RFC 7515 拆开，用公布的公钥（Welcome、PeerKeys）验 Ed25519 签名，不经被测的代码。
import { createPublicKey, verify } from "node:crypto";

export interface DecodedTicket {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
	/** 用公布的公钥验签是否通过。 */
	valid: boolean;
}

export function decodePeerTicket(
	ticket: string,
	keys: readonly { kid: string; publicKey: Uint8Array }[],
): DecodedTicket {
	const [h = "", p = "", s = ""] = ticket.split(".");
	const json = (part: string) =>
		JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
	const header = json(h);
	const key = keys.find((k) => k.kid === header.kid);
	const valid =
		key !== undefined &&
		verify(
			null,
			Buffer.from(`${h}.${p}`),
			createPublicKey({
				key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key.publicKey).toString("base64url") },
				format: "jwk",
			}),
			Buffer.from(s, "base64url"),
		);
	return { header, payload: json(p), valid };
}
