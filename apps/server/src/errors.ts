import type { ApiErrorCode } from '@disbox/shared';

const STATUS: Record<ApiErrorCode, number> = {
  UNAUTHENTICATED: 401,
  BAD_CREDENTIALS: 401,
  RATE_LIMITED: 429,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION: 400,
  NAME_TAKEN: 409,
  NOT_EMPTY: 409,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UPSTREAM: 502,
  INTERNAL: 500,
};

/** Erreur renvoyée telle quelle au client : le message doit être en français et sans détail interne. */
export class HttpError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;

  constructor(code: ApiErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpError';
    this.code = code;
    this.status = STATUS[code];
  }
}

export function validationError(message: string): HttpError {
  return new HttpError('VALIDATION', message);
}
