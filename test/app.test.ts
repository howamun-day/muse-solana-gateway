import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { type Env, loadConfig } from "../src/config";
import { ApiError, policyViolation, toRemoteError } from "../src/errors";
import { operations } from "../src/operations";
import { TOKEN } from "./fakes";
import { type FakeLedger, fakeLedger, makeCtx } from "./context";

const MUSE = "m".repeat(40);
const ADMIN = "a".repeat(40);

let ledger: FakeLedger;
let factory: ReturnType<typeof vi.fn>;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  ledger = fakeLedger();
  factory = vi.fn((env: Env) => makeCtx({ ledger, config: loadConfig(env) }).ctx);
  app = createApp(factory as unknown as Parameters<typeof createApp>[0]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const baseEnv = (over: Partial<Env> = {}) => ({ MUSE_API_TOKEN: MUSE, ADMIN_API_TOKEN: ADMIN, ...over }) as unknown as Env;

function req(path: string, init: RequestInit & { token?: string | null; env?: Env } = {}) {
  const { token = MUSE, env = baseEnv(), ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  return app.request(`https://gw.example${path}`, { ...rest, headers }, env);
}

const postJson = (path: string, body: unknown, init: Parameters<typeof req>[1] = {}) =>
  req(path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json" }, ...init });

describe("public routes", () => {
  it("GET / describes the service without auth", async () => {
    const res = await req("/", { token: null });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ name: "muse-solana-gateway", openapi: "https://gw.example/openapi.json", mcp: "https://gw.example/mcp" });
    expect(body.endpoints).toHaveLength(operations.length);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(factory).not.toHaveBeenCalled();
  });

  it("GET /health and /openapi.json need no auth", async () => {
    expect(await (await req("/health", { token: null })).json()).toEqual({ ok: true });
    const res = await req("/openapi.json", { token: null });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as any;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: "https://gw.example" }]);
    for (const op of operations) expect(doc.paths[op.path][op.method.toLowerCase()].operationId).toBe(op.name);
    expect(doc.paths["/v1/swap"].post.description).toMatch(/spends funds/);
  });

  it("unknown routes are 404 JSON", async () => {
    const res = await req("/nope", { token: null });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
  });
});

describe("authentication", () => {
  const protectedRoutes: [string, string][] = [
    ["GET", "/v1/policy"],
    ["POST", "/v1/swap"],
    ["POST", "/v1/quote"],
    ["GET", "/v1/trades"],
    ["POST", "/mcp"],
  ];

  it.each(protectedRoutes)("%s %s -> 401 without or with a wrong token", async (method, path) => {
    for (const token of [null, "wrong".repeat(10), ADMIN, MUSE.slice(1)]) {
      const res = await req(path, { method, token, body: method === "POST" ? "{}" : undefined });
      expect(res.status, String(token)).toBe(401);
      expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "missing or invalid API token" } });
    }
    expect(ledger.swap).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it("accepts Bearer and X-API-Key", async () => {
    expect((await req("/v1/policy")).status).toBe(200);
    expect((await req("/v1/policy", { token: null, headers: { "x-api-key": MUSE } })).status).toBe(200);
  });

  it("fails closed when MUSE_API_TOKEN is missing or weak", async () => {
    expect((await req("/v1/policy", { token: "", env: baseEnv({ MUSE_API_TOKEN: "" }) })).status).toBe(401);
    const weak = "short-token";
    expect((await req("/v1/policy", { token: weak, env: baseEnv({ MUSE_API_TOKEN: weak }) })).status).toBe(401);
  });

  it("admin routes require ADMIN_API_TOKEN; the Muse token does not work", async () => {
    for (const [method, path] of [["POST", "/admin/pause"], ["POST", "/admin/resume"], ["GET", "/admin/status"]] as const) {
      expect((await req(path, { method, token: MUSE })).status).toBe(401);
      expect((await req(path, { method, token: null })).status).toBe(401);
    }
    expect(ledger.setPaused).not.toHaveBeenCalled();

    const pause = await req("/admin/pause", { method: "POST", token: ADMIN });
    expect(pause.status).toBe(200);
    expect(await pause.json()).toEqual({ paused: true });
    expect(ledger.setPaused).toHaveBeenLastCalledWith(true);
    expect(await (await req("/admin/resume", { method: "POST", token: ADMIN })).json()).toEqual({ paused: false });
    expect(ledger.setPaused).toHaveBeenLastCalledWith(false);
    expect(await (await req("/admin/status", { token: ADMIN })).json()).toEqual({ paused: false, dailyBuyUsedUsd: 12 });
  });

  it("admin token does not work on /v1 or /mcp", async () => {
    expect((await req("/v1/policy", { token: ADMIN })).status).toBe(401);
    expect((await postJson("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { token: ADMIN })).status).toBe(401);
  });

  it("admin routes are closed when ADMIN_API_TOKEN equals MUSE_API_TOKEN", async () => {
    const env = baseEnv({ ADMIN_API_TOKEN: MUSE });
    for (const [method, path] of [["POST", "/admin/resume"], ["POST", "/admin/pause"], ["GET", "/admin/status"]] as const) {
      expect((await req(path, { method, token: MUSE, env })).status).toBe(401);
    }
    expect(ledger.setPaused).not.toHaveBeenCalled();
    // the Muse API itself still works
    expect((await req("/v1/policy", { env })).status).toBe(200);
  });

  it("admin routes are closed when ADMIN_API_TOKEN is unset", async () => {
    const env = baseEnv({ ADMIN_API_TOKEN: undefined });
    expect((await req("/admin/pause", { method: "POST", token: MUSE, env })).status).toBe(401);
    expect((await req("/admin/pause", { method: "POST", token: "", env })).status).toBe(401);
  });
});

describe("rate limiting", () => {
  it("returns 429 when the limiter refuses, keyed by cf-connecting-ip, before auth", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const env = baseEnv({ RATE_LIMITER: { limit } as unknown as RateLimit });
    const res = await req("/v1/policy", { env, token: null, headers: { "cf-connecting-ip": "1.2.3.4" } });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: { code: "rate_limited", message: "too many requests, slow down" } });
    expect(limit).toHaveBeenCalledWith({ key: "1.2.3.4" });
    // also on admin and mcp
    expect((await req("/admin/status", { env, token: ADMIN })).status).toBe(429);
    expect((await postJson("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { env })).status).toBe(429);
    // public routes are not limited
    expect((await req("/health", { env })).status).toBe(200);
  });

  it("passes when the limiter allows", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const env = baseEnv({ RATE_LIMITER: { limit } as unknown as RateLimit });
    expect((await req("/v1/policy", { env })).status).toBe(200);
    expect(limit).toHaveBeenCalledWith({ key: "unknown" });
  });
});

describe("REST operations", () => {
  it("GET coerces query params and validates them", async () => {
    const res = await req("/v1/trades?limit=5");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ trades: [{ id: 1, limit: 5 }] });
    expect(ledger.trades).toHaveBeenCalledWith(5);
    const bad = await req("/v1/trades?limit=500");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.code).toBe("bad_request");
    expect((await req("/v1/trades?evil=1")).status).toBe(400);
  });

  it("POST requires a JSON object body", async () => {
    const args = { inputMint: "SOL", outputMint: TOKEN, uiAmount: "0.05" };
    const ok = await postJson("/v1/quote", args);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ allowed: true, echo: args });
    for (const body of ["not json", "[1,2]", "null", "5"]) {
      const res = await postJson("/v1/quote", body);
      expect(res.status, body).toBe(400);
      expect(((await res.json()) as any).error.code).toBe("bad_request");
    }
    expect((await postJson("/v1/swap", { ...args, recipient: "x" })).status).toBe(400);
    expect(ledger.swap).not.toHaveBeenCalled();
  });

  it("maps remote (Durable Object) errors to their original status", async () => {
    ledger.swap.mockRejectedValueOnce(toRemoteError(policyViolation(["buy size too big"])));
    const res = await postJson("/v1/swap", { inputMint: "SOL", outputMint: TOKEN, uiAmount: "1" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: { code: "policy_violation", message: "trade blocked by gateway policy: buy size too big", details: { violations: ["buy size too big"] } },
    });
    ledger.quote.mockRejectedValueOnce(new ApiError(503, "upstream_rate_limited", "slow"));
    expect((await postJson("/v1/quote", { inputMint: "SOL", outputMint: TOKEN, uiAmount: "1" })).status).toBe(503);
  });

  it("never leaks stack traces or internal messages", async () => {
    const err = new Error("ECONNRESET at /srv/secret/internal.ts:42 WALLET_SECRET_KEY=abc");
    ledger.swap.mockRejectedValueOnce(err);
    const res = await postJson("/v1/swap", { inputMint: "SOL", outputMint: TOKEN, uiAmount: "1" });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: { code: "internal_error", message: "internal error" } });
    expect(text).not.toMatch(/secret|stack|\.ts:|ECONNRESET|at /i);

    ledger.status.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined"));
    const r2 = await req("/v1/policy");
    expect(r2.status).toBe(500);
    expect(await r2.text()).not.toMatch(/Cannot read|stack/);
  });
});

describe("body limit", () => {
  const big = JSON.stringify({ inputMint: "SOL", outputMint: TOKEN, reason: "x".repeat(17 * 1024) });

  it("rejects bodies over 16KB with 413 (with and without content-length)", async () => {
    const withLen = await postJson("/v1/swap", big, { headers: { "content-type": "application/json", "content-length": String(big.length) } });
    expect(withLen.status).toBe(413);
    expect(await withLen.json()).toEqual({ error: { code: "payload_too_large", message: "request body too large" } });
    const noLen = await postJson("/v1/swap", big);
    expect(noLen.status).toBe(413);
    const mcp = await postJson("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(17 * 1024) } }));
    expect(mcp.status).toBe(413);
    expect(ledger.swap).not.toHaveBeenCalled();
  });

  it("allows bodies just under the limit", async () => {
    // string params are capped at 2000 chars, so pad with JSON whitespace
    const body = `${JSON.stringify({ inputMint: "SOL", outputMint: TOKEN, uiAmount: "1", reason: "x".repeat(1500) })}${" ".repeat(14 * 1024)}`;
    expect(body.length).toBeLessThan(16 * 1024);
    expect((await postJson("/v1/quote", body)).status).toBe(200);
  });

  it("checks auth before reading the body", async () => {
    expect((await postJson("/v1/swap", big, { token: null })).status).toBe(401);
  });
});

describe("MCP endpoint", () => {
  it("POST /mcp handles JSON-RPC requests", async () => {
    const res = await postJson("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.serverInfo.version).toBe("0.1.0");

    const call = await postJson("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_trades", arguments: { limit: 3 } } });
    expect(((await call.json()) as any).result.structuredContent).toEqual({ trades: [{ id: 1, limit: 3 }] });
  });

  it("notifications and client responses get 202 with an empty body; notifications never run tools", async () => {
    const res = await postJson("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    const call = await postJson("/mcp", {
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "execute_swap", arguments: { inputMint: "SOL", outputMint: TOKEN, percent: 100 } },
    });
    expect(call.status).toBe(202);
    expect(ledger.swap).not.toHaveBeenCalled();
    expect((await postJson("/mcp", { jsonrpc: "2.0", id: 5, result: {} })).status).toBe(202);
  });

  it("parse errors and batches are 400", async () => {
    const parse = await postJson("/mcp", "{oops");
    expect(parse.status).toBe(400);
    expect(((await parse.json()) as any).error.code).toBe(-32700);
    const batch = await postJson("/mcp", [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as any).error.code).toBe(-32600);
  });

  it("GET and DELETE /mcp -> 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await req("/mcp", { method });
      expect(res.status).toBe(405);
      expect(await res.json()).toEqual({ error: { code: "method_not_allowed", message: "use POST" } });
    }
  });
});
