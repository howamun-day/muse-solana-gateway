import { describe, expect, it } from "vitest";
import { policyViolation, toRemoteError } from "../src/errors";
import { MCP_INSTRUCTIONS, handleMcpMessage } from "../src/mcp";
import { operations } from "../src/operations";
import { TOKEN } from "./fakes";
import { makeCtx } from "./context";

const call = async (msg: unknown, ctx = makeCtx().ctx) => (await handleMcpMessage(ctx, msg, "9.9.9")) as any;

describe("handleMcpMessage", () => {
  it("initialize negotiates the protocol version", async () => {
    const res = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(res).toMatchObject({ jsonrpc: "2.0", id: 1 });
    expect(res.result).toEqual({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "muse-solana-gateway", version: "9.9.9" },
      instructions: MCP_INSTRUCTIONS,
    });
    for (const v of ["2025-03-26", "2025-11-25"]) {
      expect((await call({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: v } })).result.protocolVersion).toBe(v);
    }
    for (const params of [{ protocolVersion: "1999-01-01" }, {}, undefined, { protocolVersion: 5 }]) {
      expect((await call({ jsonrpc: "2.0", id: "x", method: "initialize", params })).result.protocolVersion).toBe("2025-11-25");
    }
  });

  it("ping", async () => {
    expect(await call({ jsonrpc: "2.0", id: 7, method: "ping" })).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });

  it("tools/list includes all operations, destructiveHint only on execute_swap", async () => {
    const res = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = res.result.tools as any[];
    expect(tools.map((t) => t.name).sort()).toEqual(operations.map((o) => o.name).sort());
    for (const t of tools) {
      const destructive = t.name === "execute_swap";
      expect(t.annotations).toEqual({ readOnlyHint: !destructive, destructiveHint: destructive, openWorldHint: true });
      expect(t.inputSchema.type).toBe("object");
      expect(typeof t.description).toBe("string");
    }
  });

  it("tools/call returns text + structuredContent on success", async () => {
    const { ctx, ledger } = makeCtx();
    const args = { inputMint: "SOL", outputMint: TOKEN, uiAmount: "0.05" };
    const res = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "quote_swap", arguments: args } }, ctx);
    expect(ledger.quote).toHaveBeenCalledWith(args);
    expect(res.result.isError).toBeUndefined();
    expect(res.result.structuredContent).toEqual({ allowed: true, echo: args });
    expect(JSON.parse(res.result.content[0].text)).toEqual({ allowed: true, echo: args });
  });

  it("tools/call defaults missing arguments to {}", async () => {
    const res = await call({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_policy" } });
    expect(res.result.structuredContent).toMatchObject({ canTrade: true });
  });

  it("tools/call reports failures in-band with isError", async () => {
    const { ctx, ledger } = makeCtx();
    ledger.swap.mockRejectedValueOnce(toRemoteError(policyViolation(["too big"])));
    const res = await call(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "execute_swap", arguments: { inputMint: "SOL", outputMint: TOKEN, uiAmount: "1" } } },
      ctx,
    );
    expect(res.error).toBeUndefined();
    expect(res.result.isError).toBe(true);
    expect(JSON.parse(res.result.content[0].text)).toEqual({
      error: { code: "policy_violation", message: "trade blocked by gateway policy: too big", details: { violations: ["too big"] } },
    });

    // validation errors
    const bad = await call({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_trades", arguments: { limit: "10" } } }, ctx);
    expect(bad.result.isError).toBe(true);
    expect(JSON.parse(bad.result.content[0].text).error.code).toBe("bad_request");

    // unexpected errors stay generic
    ledger.trades.mockRejectedValueOnce(new Error("sqlite: secret path /var/x"));
    const boom = await call({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_trades", arguments: {} } }, ctx);
    expect(boom.result.isError).toBe(true);
    expect(boom.result.content[0].text).not.toContain("secret");

    // non-object arguments
    for (const a of [[1], "x", 5]) {
      const r = await call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "get_trades", arguments: a } }, ctx);
      expect(r.result.isError).toBe(true);
      expect(JSON.parse(r.result.content[0].text)).toEqual({ error: { code: "bad_request", message: "arguments must be an object" } });
    }
    expect(ledger.trades).toHaveBeenCalledTimes(1);
  });

  it("unknown tool -> -32602", async () => {
    expect(await call({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "withdraw" } })).toEqual({
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32602, message: "Unknown tool: withdraw" },
    });
    expect((await call({ jsonrpc: "2.0", id: 9, method: "tools/call" })).error.code).toBe(-32602);
  });

  it("unknown method -> -32601", async () => {
    expect((await call({ jsonrpc: "2.0", id: 10, method: "resources/list" })).error).toEqual({ code: -32601, message: "Method not found: resources/list" });
  });

  it("any message without an id is a notification: null, and tools are never executed", async () => {
    const { ctx, ledger } = makeCtx();
    expect(await call({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "ping" }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: "2025-06-18" } }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "tools/list" }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "unknown/method" }, ctx)).toBeNull();
    const swapArgs = { inputMint: "SOL", outputMint: TOKEN, percent: 100 };
    expect(await call({ jsonrpc: "2.0", method: "tools/call", params: { name: "execute_swap", arguments: swapArgs } }, ctx)).toBeNull();
    expect(await call({ jsonrpc: "2.0", method: "tools/call", params: { name: "quote_swap", arguments: swapArgs } }, ctx)).toBeNull();
    expect(ledger.swap).not.toHaveBeenCalled();
    expect(ledger.quote).not.toHaveBeenCalled();
    // id: null is a request (not a notification)
    expect(await call({ jsonrpc: "2.0", id: null, method: "ping" }, ctx)).toEqual({ jsonrpc: "2.0", id: null, result: {} });
  });

  it("client JSON-RPC responses are acknowledged with null", async () => {
    expect(await call({ jsonrpc: "2.0", id: 1, result: {} })).toBeNull();
    expect(await call({ jsonrpc: "2.0", id: 1, result: null })).toBeNull();
    expect(await call({ jsonrpc: "2.0", id: 2, error: { code: -1, message: "nope" } })).toBeNull();
    // but a response-shaped object with a method is still treated as a request
    expect((await call({ jsonrpc: "2.0", id: 3, method: "ping", result: {} })).result).toEqual({});
  });

  it("invalid requests -> -32600", async () => {
    for (const msg of [null, 5, "x", {}, { jsonrpc: "1.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 1 }, { jsonrpc: "2.0", id: 1, method: 5 }, { jsonrpc: "1.0", id: 1, result: {} }]) {
      expect(await call(msg)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    }
  });
});
