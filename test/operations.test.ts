import { describe, expect, it } from "vitest";
import { SOL_MINT, USDC_MINT } from "../src/config";
import { ApiError } from "../src/errors";
import { type JsonSchema, operations, operationsByName, validateArgs } from "../src/operations";
import { TOKEN } from "./fakes";
import { makeCtx } from "./context";
import { jsonResponse } from "./helpers";
import type { FetchLike } from "../src/clients/http";

const schema = (name: string): JsonSchema => operationsByName.get(name)!.input;

const expectBad = (fn: () => unknown, pattern: RegExp) => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(400);
  expect((err as ApiError).code).toBe("bad_request");
  expect((err as ApiError).message).toMatch(pattern);
};

describe("operations registry", () => {
  it("has unique names and paths, and only execute_swap is destructive", () => {
    expect(new Set(operations.map((o) => o.name)).size).toBe(operations.length);
    expect(new Set(operations.map((o) => `${o.method} ${o.path}`)).size).toBe(operations.length);
    expect(operations.filter((o) => o.destructive).map((o) => o.name)).toEqual(["execute_swap"]);
    for (const o of operations) {
      expect(o.path.startsWith("/v1/")).toBe(true);
      expect(o.input.additionalProperties).toBe(false);
    }
  });
});

describe("validateArgs", () => {
  it("rejects unknown parameters", () => {
    expectBad(() => validateArgs(schema("get_policy"), { foo: 1 }, false), /unknown parameter: foo/);
    expectBad(() => validateArgs(schema("execute_swap"), { inputMint: "SOL", outputMint: TOKEN, to: "attacker" }, false), /unknown parameter: to/);
    for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expectBad(() => validateArgs(schema("get_trades"), JSON.parse(`{"${k}": 1}`), false), new RegExp(`unknown parameter: ${k}`));
    }
  });

  it("enforces required parameters (empty string and null count as missing)", () => {
    expectBad(() => validateArgs(schema("search_tokens"), {}, false), /query is required/);
    expectBad(() => validateArgs(schema("search_tokens"), { query: "" }, true), /query is required/);
    expectBad(() => validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: null }, false), /outputMint is required/);
  });

  it("applies defaults and drops absent optional params", () => {
    expect(validateArgs(schema("get_trending"), {}, true)).toEqual({ category: "toptrending", interval: "1h", limit: 20 });
    expect(validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, uiAmount: "1" }, false)).toEqual({
      inputMint: "SOL",
      outputMint: TOKEN,
      uiAmount: "1",
    });
  });

  it("coerces numbers and booleans from query strings only", () => {
    expect(validateArgs(schema("get_trades"), { limit: "10" }, true)).toEqual({ limit: 10 });
    expect(validateArgs(schema("get_wallet"), { includeZero: "true" }, true)).toEqual({ includeZero: true });
    expect(validateArgs(schema("get_wallet"), { includeZero: "false" }, true)).toEqual({ includeZero: false });
    expectBad(() => validateArgs(schema("get_wallet"), { includeZero: "yes" }, true), /includeZero must be a boolean/);
    expectBad(() => validateArgs(schema("get_trades"), { limit: "10" }, false), /limit must be a number/);
    expectBad(() => validateArgs(schema("get_wallet"), { includeZero: "true" }, false), /must be a boolean/);
    expectBad(() => validateArgs(schema("get_trades"), { limit: "abc" }, true), /limit must be a number/);
    expectBad(() => validateArgs(schema("get_trades"), { limit: "Infinity" }, true), /limit must be a number/);
  });

  it("checks types", () => {
    expectBad(() => validateArgs(schema("search_tokens"), { query: 5 }, false), /query must be a string/);
    expectBad(() => validateArgs(schema("search_tokens"), { query: "x".repeat(2001) }, false), /too long/);
    expectBad(() => validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, percent: "50" }, false), /percent must be a number/);
    expectBad(() => validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, amount: 5 }, false), /amount must be a string/);
  });

  it("enforces enums", () => {
    expect(validateArgs(schema("get_trending"), { category: "toptraded", interval: "5m" }, true)).toMatchObject({ category: "toptraded", interval: "5m" });
    expectBad(() => validateArgs(schema("get_trending"), { category: "hot" }, true), /category must be one of toptrending, toptraded, toporganicscore/);
    expectBad(() => validateArgs(schema("get_boosted"), { kind: "../etc" }, true), /kind must be one of/);
  });

  it("enforces integer, minimum and maximum", () => {
    expectBad(() => validateArgs(schema("get_trades"), { limit: "1.5" }, true), /limit must be an integer/);
    expectBad(() => validateArgs(schema("get_trades"), { limit: 0 }, false), /limit must be >= 1/);
    expectBad(() => validateArgs(schema("get_trades"), { limit: 201 }, false), /limit must be <= 200/);
    expect(validateArgs(schema("get_trades"), { limit: 200 }, false)).toEqual({ limit: 200 });
    expectBad(() => validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, slippageBps: 10_001 }, false), /<= 10000/);
    expectBad(() => validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, percent: -1 }, false), />= 0/);
    expect(validateArgs(schema("quote_swap"), { inputMint: "SOL", outputMint: TOKEN, percent: 12.5 }, false)).toMatchObject({ percent: 12.5 });
  });
});

describe("operation handlers", () => {
  it("get_policy combines limits with ledger status", async () => {
    const { ctx } = makeCtx();
    const res = (await operationsByName.get("get_policy")!.run(ctx, {})) as Record<string, unknown>;
    expect(res).toMatchObject({ paused: false, canTrade: true, dailyBuyUsedUsd: 12, dailyBuyRemainingUsd: 38, maxBuyUsd: 10 });
  });

  it("quote_swap / execute_swap / get_trades delegate to the ledger", async () => {
    const { ctx, ledger } = makeCtx();
    const args = { inputMint: "SOL", outputMint: TOKEN, uiAmount: "0.05" };
    await operationsByName.get("quote_swap")!.run(ctx, args);
    await operationsByName.get("execute_swap")!.run(ctx, args);
    await operationsByName.get("get_trades")!.run(ctx, {});
    expect(ledger.quote).toHaveBeenCalledWith(args);
    expect(ledger.swap).toHaveBeenCalledWith(args);
    expect(ledger.trades).toHaveBeenCalledWith(50);
  });

  it("get_prices resolves aliases and bounds the mint count", async () => {
    let seen = "";
    const fetcher: FetchLike = async (u) => {
      seen = new URL(u).searchParams.get("ids") ?? "";
      return jsonResponse({});
    };
    const { ctx } = makeCtx({ fetcher });
    await operationsByName.get("get_prices")!.run(ctx, { mints: "SOL, usdc ," });
    expect(seen).toBe(`${SOL_MINT},${USDC_MINT}`);
    await expect(operationsByName.get("get_prices")!.run(ctx, { mints: Array(51).fill("SOL").join(",") })).rejects.toThrow(/1-50/);
    await expect(operationsByName.get("get_prices")!.run(ctx, { mints: " , " })).rejects.toThrow(/1-50/);
    await expect(operationsByName.get("get_prices")!.run(ctx, { mints: "bogus" })).rejects.toThrow(/not a valid mint/);
  });

  it("get_wallet reports balances, spendable SOL and USD totals", async () => {
    const fetcher: FetchLike = async (u) => {
      const url = new URL(u);
      if (url.pathname.startsWith("/ultra/v1/holdings/")) {
        return jsonResponse({
          amount: "1500000000",
          tokens: {
            [USDC_MINT]: [{ account: "a", amount: "2500000", decimals: 6, programId: "x" }],
            [TOKEN]: [{ account: "b", amount: "0", decimals: 6, programId: "x" }],
          },
        });
      }
      if (url.pathname === "/price/v3") return jsonResponse({ [SOL_MINT]: { usdPrice: 100 } });
      if (url.pathname === "/tokens/v2/search") return jsonResponse([{ id: USDC_MINT, symbol: "USDC", decimals: 6, usdPrice: 1 }]);
      return new Response("", { status: 404 });
    };
    const { ctx, address } = makeCtx({ fetcher });
    const res = (await operationsByName.get("get_wallet")!.run(ctx, { includeZero: false })) as any;
    expect(res.address).toBe(address);
    expect(res.sol).toMatchObject({ lamports: "1500000000", sol: "1.5", usdPrice: 100, usdValue: 150, spendable: "1.48" });
    expect(res.tokens).toEqual([expect.objectContaining({ mint: USDC_MINT, symbol: "USDC", uiAmount: "2.5", usdValue: 2.5 })]);
    expect(res.totalUsd).toBeCloseTo(152.5);
    const withZero = (await operationsByName.get("get_wallet")!.run(ctx, { includeZero: true })) as any;
    expect(withZero.tokens).toHaveLength(2);
  });
});
