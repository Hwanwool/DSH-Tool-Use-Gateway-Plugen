export class GatewayError extends Error {
  constructor(code, message, details = undefined, extra = {}) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.details = details;
    this.extra = extra;
    this.isError = true;
  }
  envelope() {
    return {
      schema: "external-tool-gateway/result-v1",
      ok: false,
      final: true,
      code: this.code,
      message: this.message,
      instruction: "这不是可重试的参数错误。请停止当前尝试，不得换命令、换工具或通过其他运行时绕过；把结果上报主对话，由主对话向用户说明并取得明确决定。",
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...this.extra,
    };
  }
  toJSON() { return this.envelope(); }
}
export const isGatewayError = (e) => e instanceof GatewayError || (e && e.name === "GatewayError" && typeof e.code === "string");
