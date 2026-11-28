import { UpstreamError } from "./clients/http";
import { TransactionRejected } from "./solana/inspect";

/** An error that is safe to show to the API caller. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, "bad_request", message, details);

export const policyViolation = (violations: string[]) =>
  new ApiError(422, "policy_violation", `trade blocked by gateway policy: ${violations.join("; ")}`, {
    violations,
  });

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Map any thrown value to a status + body without leaking internals. */
export function toErrorResponse(err: unknown): { status: number; body: ErrorBody } {
  if (err instanceof ApiError) {
    return { status: err.status, body: { error: { code: err.code, message: err.message, details: err.details } } };
  }
  if (err instanceof TransactionRejected) {
    return {
      status: 422,
      body: { error: { code: "transaction_rejected", message: `refused to sign: ${err.message}` } },
    };
  }
  if (err instanceof UpstreamError && err.status === 429) {
    return {
      status: 503,
      body: {
        error: {
          code: "upstream_rate_limited",
          message: `${err.service} is rate limiting the gateway; wait and retry later`,
          details: { service: err.service },
        },
      },
    };
  }
  if (err instanceof UpstreamError) {
    return {
      status: 502,
      body: { error: { code: "upstream_error", message: err.message, details: { service: err.service } } },
    };
  }
  // ApiErrors thrown inside a Durable Object arrive here as plain Errors that
  // keep their message; we tag them so they survive the RPC boundary.
  if (err instanceof Error && err.message.startsWith(REMOTE_TAG)) {
    try {
      const parsed = JSON.parse(err.message.slice(REMOTE_TAG.length)) as { status: number; body: ErrorBody };
      return parsed;
    } catch {
      /* fall through */
    }
  }
  return { status: 500, body: { error: { code: "internal_error", message: "internal error" } } };
}

const REMOTE_TAG = "__gateway_error__:";

/** Wrap an error so its API shape survives a Durable Object RPC hop. */
export function toRemoteError(err: unknown): Error {
  const { status, body } = toErrorResponse(err);
  return new Error(REMOTE_TAG + JSON.stringify({ status, body }));
}
