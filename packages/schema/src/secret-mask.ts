/**
 * secret 参数的值被打码之后换成的掩码（docs/SEMANTICS.md §2.1）：日志、运行视图里 secret 参数的值，
 * 所有读取接口返回的都是它。读取方靠它认出「这里有值，但读不到」。
 */
export const SECRET_MASK = "******";
