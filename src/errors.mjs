// 业务校验失败统一用 DomainError，HTTP 层据此映射状态码。
export class DomainError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code, message, details) => new DomainError(400, code, message, details);
export const notFound = (code, message, details) => new DomainError(404, code, message, details);
export const conflict = (code, message, details) => new DomainError(409, code, message, details);
export const unprocessable = (code, message, details) => new DomainError(422, code, message, details);
export const forbidden = (code, message, details) => new DomainError(403, code, message, details);
