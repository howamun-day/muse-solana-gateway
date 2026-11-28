import { describe, expect, it } from "vitest";
import { UpstreamError } from "../src/clients/http";
import { ApiError, badRequest, policyViolation, toErrorResponse, toRemoteError } from "../src/errors";
import { TransactionRejected } from "../src/solana/inspect";

describe("toErrorResponse", () => {
  it("maps ApiError, TransactionRejected and UpstreamError", () => {
    expect(toErrorResponse(badRequest("nope", { f: 1 }))).toEqual({
      status: 400,
      body: { error: { code: "bad_request", message: "nope", details: { f: 1 } } },
    });
    const pv = toErrorResponse(policyViolation(["a", "b"]));
    expect(pv.status).toBe(422);
    expect(pv.body.error.code).toBe("policy_violation");
    expect(pv.body.error.details).toEqual({ violations: ["a", "b"] });
    expect(toErrorResponse(new TransactionRejected("bad ix"))).toEqual({
      status: 422,
      body: { error: { code: "transaction_rejected", message: "refused to sign: bad ix" } },
    });
    expect(toErrorResponse(new UpstreamError("jupiter", 503, "HTTP 503"))).toEqual({
      status: 502,
      body: { error: { code: "upstream_error", message: "jupiter: HTTP 503", details: { service: "jupiter" } } },
    });
  });

  it("maps an upstream 429 to 503 upstream_rate_limited", () => {
    expect(toErrorResponse(new UpstreamError("jupiter", 429, "HTTP 429: slow down"))).toEqual({
      status: 503,
      body: {
        error: {
          code: "upstream_rate_limited",
          message: "jupiter is rate limiting the gateway; wait and retry later",
          details: { service: "jupiter" },
        },
      },
    });
  });

  it("hides unknown errors behind a generic 500", () => {
    for (const err of [new Error("db password is hunter2"), new TypeError("x is undefined"), "string", 42, null, undefined, { status: 400 }]) {
      expect(toErrorResponse(err)).toEqual({ status: 500, body: { error: { code: "internal_error", message: "internal error" } } });
    }
  });

  it("does not trust a malformed remote tag", () => {
    expect(toErrorResponse(new Error("__gateway_error__:{not json")).status).toBe(500);
  });
});

describe("toRemoteError round trip", () => {
  it("preserves status, code, message and details across a plain Error", () => {
    for (const err of [
      new ApiError(429, "rate_limited", "slow"),
      policyViolation(["too big"]),
      new TransactionRejected("x"),
      new UpstreamError("solana-rpc", 0, "timeout"),
      new UpstreamError("jupiter", 429, "HTTP 429"),
    ]) {
      const remote = toRemoteError(err);
      expect(remote).toBeInstanceOf(Error);
      expect(remote).not.toBeInstanceOf(ApiError);
      // simulate the RPC hop: only the message survives
      const hopped = new Error(remote.message);
      expect(toErrorResponse(hopped)).toEqual(toErrorResponse(err));
    }
  });

  it("unknown errors stay generic after the hop", () => {
    const hopped = new Error(toRemoteError(new Error("secret stack")).message);
    expect(toErrorResponse(hopped)).toEqual({ status: 500, body: { error: { code: "internal_error", message: "internal error" } } });
    expect(hopped.message).not.toContain("secret");
  });
});
