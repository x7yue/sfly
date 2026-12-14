/** 飞书请求体的大小上限：紧凑 JSON 按 UTF-8 编码的字节数（官方说明「不能超过 20 KB」）。控制面的消息组装、说明文字都从这里取。 */
export const FEISHU_BODY_LIMIT_BYTES = 20 * 1024;

/** {@link FEISHU_BODY_LIMIT_BYTES} 在说明文字里的写法：`20 KB`。 */
export const FEISHU_BODY_LIMIT_LABEL = `${FEISHU_BODY_LIMIT_BYTES / 1024} KB`;

/**
 * 飞书签名（#478，ADR 0037）在请求体顶层多出的两个字段占的字节数：
 * `,"timestamp":"<10 位秒级时间戳>"` = 1（逗号）+ 12（`"timestamp":`）+ 12（引号内 10 位）= 25，
 * `,"sign":"<44 位 base64>"` = 1（逗号）+ 7（`"sign":`）+ 46（引号内 44 位，SHA-256 的 base64 恒为 44 个字符）= 54，
 * 合计 79 字节。这是上界：用户自己写的 `timestamp`/`sign` 以平台算的为准、会先被覆盖，写空串时增量只有 56。
 */
export const FEISHU_SIGNATURE_BYTES = 79;

/**
 * 组装消息时能用的字节数：{@link FEISHU_BODY_LIMIT_BYTES} 减掉签名的 {@link FEISHU_SIGNATURE_BYTES}。
 * 消息在入队前组装、签名在投递时才叠加，组装这一侧看不到机器人有没有登记密钥，所以统一按这个预算留出余量；
 * {@link FEISHU_BODY_LIMIT_BYTES} 仍是线上上限、说明文字里给人看的数（#478 的取舍见 ADR 0037）。
 */
export const FEISHU_BODY_BUDGET_BYTES = FEISHU_BODY_LIMIT_BYTES - FEISHU_SIGNATURE_BYTES;

/** 原始消息（`ctx.notify(message=...)`）的 `msg_type` 必须是飞书自定义机器人接受的这几种之一。 */
export const FEISHU_MSG_TYPES = ["text", "post", "image", "share_chat", "interactive"] as const;
