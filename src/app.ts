import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { extractToken, tokenMatches } from "./auth";
import type { Env } from "./config";
import { ApiError, toErrorResponse } from "./errors";
import { MCP_INSTRUCTIONS, handleMcpMessage } from "./mcp";
import { buildOpenApi } from "./openapi";
import { type OpContext, operations, validateArgs } from "./operations";

export const VERSION = "0.1.0";

export type ContextFactory = (env: Env) => OpContext;

type AppEnv = { Bindings: Env; Variables: { ctx: OpContext } };

export function createApp(makeContext: ContextFactory) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    const { status, body } = toErrorResponse(err);
    if (status >= 500 && body.error.code === "internal_error") {
      console.error(JSON.stringify({ event: "unhandled_error", message: err.message.slice(0, 300) }));
    }
    return c.json(body, status as 400);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: "not found" } }, 404));

  app.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
  });

  // ---- public ----------------------------------------------------------
  app.get("/", (c) => {
    const base = new URL(c.req.url).origin;
    const repo = c.env.REPO_URL ?? "https://github.com/howamun-day/muse-solana-gateway";
    return c.json({
      name: "muse-solana-gateway",
      version: VERSION,
      description: MCP_INSTRUCTIONS,
      auth: "Authorization: Bearer <MUSE_API_TOKEN>",
      openapi: `${base}/openapi.json`,
      mcp: `${base}/mcp`,
      agentGuide: `${repo}/blob/main/skills/solana-memecoin-trader/SKILL.md`,
      endpoints: operations.map((o) => `${o.method} ${o.path} — ${o.title}`),
    });
  });
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/openapi.json", (c) =>
    c.json(buildOpenApi(new URL(c.req.url).origin, VERSION, c.env.REPO_URL ?? "https://github.com/howamun-day/muse-solana-gateway")),
  );

  // ---- rate limit + auth ---------------------------------------------
  const guard = (tokenOf: (env: Env) => string | undefined) =>
    async (c: import("hono").Context<AppEnv>, next: () => Promise<void>) => {
      const ip = c.req.header("cf-connecting-ip") ?? "unknown";
      if (c.env.RATE_LIMITER) {
        const { success } = await c.env.RATE_LIMITER.limit({ key: ip });
        if (!success) throw new ApiError(429, "rate_limited", "too many requests, slow down");
      }
      if (!(await tokenMatches(extractToken(c.req.raw.headers), tokenOf(c.env)))) {
        throw new ApiError(401, "unauthorized", "missing or invalid API token");
      }
      c.set("ctx", makeContext(c.env));
      await next();
    };

  app.use("/v1/*", guard((env) => env.MUSE_API_TOKEN));
  app.use("/mcp", guard((env) => env.MUSE_API_TOKEN));
  // The admin token must differ from Muse's, otherwise Muse could un-pause itself.
  app.use("/admin/*", guard((env) => (env.ADMIN_API_TOKEN && env.ADMIN_API_TOKEN !== env.MUSE_API_TOKEN ? env.ADMIN_API_TOKEN : undefined)));
  app.use("*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: { code: "payload_too_large", message: "request body too large" } }, 413) }));

  // ---- REST: one route per operation ------------------------------------
  for (const op of operations) {
    const handler = async (c: import("hono").Context<AppEnv>) => {
      let raw: Record<string, unknown>;
      if (op.method === "GET") {
        raw = c.req.query();
      } else {
        const body = await c.req.json().catch(() => {
          throw new ApiError(400, "bad_request", "body must be JSON");
        });
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw new ApiError(400, "bad_request", "body must be a JSON object");
        }
        raw = body as Record<string, unknown>;
      }
      const args = validateArgs(op.input, raw, op.method === "GET");
      return c.json((await op.run(c.get("ctx"), args)) as object);
    };
    if (op.method === "GET") app.get(op.path, handler);
    else app.post(op.path, handler);
  }

  // ---- MCP (Streamable HTTP, stateless, JSON responses) ------------------
  app.post("/mcp", async (c) => {
    const msg = await c.req.json().catch(() => undefined);
    if (msg === undefined) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    if (Array.isArray(msg)) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch requests are not supported" } }, 400);
    }
    const res = await handleMcpMessage(c.get("ctx"), msg, VERSION);
    if (res === null) return c.body(null, 202);
    return c.json(res);
  });
  app.on(["GET", "DELETE"], "/mcp", (c) => c.json({ error: { code: "method_not_allowed", message: "use POST" } }, 405));

  // ---- operator kill switch -------------------------------------------
  app.post("/admin/pause", async (c) => c.json(await c.get("ctx").ledger.setPaused(true)));
  app.post("/admin/resume", async (c) => c.json(await c.get("ctx").ledger.setPaused(false)));
  app.get("/admin/status", async (c) => c.json(await c.get("ctx").ledger.status()));

  return app;
}
