// 加密存放（#505、#503，ADR 0029「密钥」）：AES-256-GCM，钥匙是数据目录里的钥匙文件（`vault-key.ts`）。格式是 iv | tag | 正文；
// 附加数据（`aad`）写明这份密文属于哪一行（运行的加密副本是运行 ID，项目密钥是密钥 ID）：挪到别的行上解不开。
// 运行的加密副本、项目密钥都用这一处，不另写一套。
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** 解不开：钥匙不对，或者密文被改过、截断过、挪到了别的行上。 */
export class SealError extends Error {
	override readonly name = "SealError";
}

export function seal(key: Buffer, aad: string, plain: Buffer): Buffer {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(aad));
	const body = Buffer.concat([cipher.update(plain), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** 解开 {@link seal} 的密文；解不开时抛出 {@link SealError}，`what` 写进说明（哪一份解不开）。 */
export function open(key: Buffer, aad: string, sealed: Buffer, what: string): Buffer {
	const broken = () =>
		new SealError(`${what}解不开：钥匙不对，或者密文被改过、截断过、挪到了别的行上`);
	if (sealed.length < IV_BYTES + TAG_BYTES) throw broken();
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV_BYTES));
		decipher.setAAD(Buffer.from(aad));
		decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
		return Buffer.concat([
			decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw broken();
	}
}
