import { describe, expect, it, vi } from "vitest";
import { createClients } from "../src/clients";
import { DexScreenerClient } from "../src/clients/dexscreener";
import { type FetchLike, UpstreamError, fetchJson, redact } from "../src/clients/http";
import { JupiterClient, type JupiterOrder, priceImpactPct } from "../src/clients/jupiter";
import { JupiterHoldings, SolanaRpc } from "../src/clients/rpc";
import { type Env, USDC_MINT, loadConfig } from "../src/config";
import { PROGRAMS } from "../src/solana/inspect";
import { jsonResponse } from "./helpers";

const noSleep = async () => {};

describe("fetchJson", () => {
  it("returns parsed JSON and passes an abort signal", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ a: 1 }));
    expect(await fetchJson(fetcher, "svc", "https://x/y")).toEqual({ a: 1 });
    expect(fetcher.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("wraps network errors, HTTP errors and invalid JSON as UpstreamError (body truncated)", async () => {
    await expect(fetchJson(async () => { throw new Error("boom"); }, "svc", "u")).rejects.toMatchObject({ service: "svc", status: 0 });
    const err = await fetchJson(async () => new Response("x".repeat(1000), { status: 500 }), "svc", "u").catch((e: UpstreamError) => e) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.status).toBe(500);
    expect(err.message.length).toBeLessThan(400);
    await expect(fetchJson(async () => new Response("not json"), "svc", "u")).rejects.toThrow(/invalid JSON/);
  });

  it("retries once on 429 and honours retry-after (capped at 2.5s)", async () => {
    const sleep = vi.fn(noSleep);
    const responses = [new Response("slow", { status: 429, headers: { "retry-after": "1" } }), jsonResponse({ ok: true })];
    const fetcher = vi.fn<FetchLike>(async () => responses.shift()!);
    expect(await fetchJson(fetcher, "svc", "u", { sleep })).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000);

    const sleep2 = vi.fn(noSleep);
    const r2 = [new Response("", { status: 429, headers: { "retry-after": "60" } }), jsonResponse({})];
    await fetchJson(async () => r2.shift()!, "svc", "u", { sleep: sleep2 });
    expect(sleep2).toHaveBeenCalledWith(2500);
  });

  it("uses x-ratelimit-reset, or the cap when no hint is given", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const reset = Math.floor(Date.now() / 1000) + 1;
    const r = [new Response("", { status: 429, headers: { "x-ratelimit-reset": String(reset) } }), jsonResponse({})];
    await fetchJson(async () => r.shift()!, "svc", "u", { sleep });
    const waited = sleep.mock.calls[0]![0];
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(2500);

    const sleep2 = vi.fn(noSleep);
    const r2 = [new Response("", { status: 429 }), jsonResponse({})];
    await fetchJson(async () => r2.shift()!, "svc", "u", { sleep: sleep2 });
    expect(sleep2).toHaveBeenCalledWith(2500);
  });

  it("gives up after a second 429 and does not retry other errors", async () => {
    const fetcher = vi.fn<FetchLike>(async () => new Response("no", { status: 429 }));
    await expect(fetchJson(fetcher, "svc", "u", { sleep: noSleep })).rejects.toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const f500 = vi.fn<FetchLike>(async () => new Response("no", { status: 500 }));
    await expect(fetchJson(f500, "svc", "u", { sleep: noSleep })).rejects.toMatchObject({ status: 500 });
    expect(f500).toHaveBeenCalledTimes(1);
  });
});

describe("fetchJson error hygiene", () => {
  const SECRET_URL = "https://rpc.example.com/v2/SECRETKEY123?api-key=hunter2";

  it("reports fetch exceptions as 'network error' without the URL", async () => {
    const err = (await fetchJson(async () => { throw new TypeError(`fetch failed: ${SECRET_URL}`); }, "solana-rpc", SECRET_URL).catch((e: unknown) => e)) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.message).toBe("solana-rpc: network error");
    expect(err.status).toBe(0);
  });

  it("reports timeouts as 'request timed out'", async () => {
    for (const name of ["TimeoutError", "AbortError"]) {
      const e = new Error(`aborted ${SECRET_URL}`);
      e.name = name;
      await expect(fetchJson(async () => { throw e; }, "svc", SECRET_URL)).rejects.toThrow(/^svc: request timed out$/);
    }
    // a real timeout through the abort signal
    const hang: FetchLike = (_u, init) =>
      new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    await expect(fetchJson(hang, "svc", SECRET_URL, { timeoutMs: 5 })).rejects.toThrow(/^svc: request timed out$/);
  });

  it("redacts the URL, path, query and credentials from upstream error bodies", async () => {
    const body = `upstream error for ${SECRET_URL}; path /v2/SECRETKEY123 query ?api-key=hunter2 token=abc secret=xyz apikey=1`;
    const err = (await fetchJson(async () => new Response(body, { status: 500 }), "solana-rpc", SECRET_URL).catch((e: unknown) => e)) as UpstreamError;
    expect(err.status).toBe(500);
    expect(err.message).not.toMatch(/SECRETKEY123|hunter2|abc|xyz/);
    expect(err.message).toContain("[redacted]");
    expect(err.message).toMatch(/^solana-rpc: HTTP 500: /);
  });

  it("redact()", () => {
    expect(redact(`x ${SECRET_URL} y`, SECRET_URL)).toBe("x [redacted] y");
    expect(redact("see /v2/SECRETKEY123 now", SECRET_URL)).toBe("see [redacted] now");
    expect(redact("API_KEY=foo&Token=bar secret=baz", "not a url")).toBe("API_KEY=[redacted]&Token=[redacted] secret=[redacted]");
    // a root path is not redacted (it would match every '/')
    expect(redact("a/b", "https://api.jup.ag/")).toBe("a/b");
    expect(redact("plain text", SECRET_URL)).toBe("plain text");
  });
});

describe("priceImpactPct", () => {
  const o = (p: Partial<JupiterOrder>) => ({ inputMint: "", outputMint: "", inAmount: "", outAmount: "", transaction: null, requestId: "", ...p }) as JupiterOrder;
  it("prefers priceImpact (percent), falls back to priceImpactPct (fraction)", () => {
    expect(priceImpactPct(o({ priceImpact: -0.0386, priceImpactPct: "-0.000386" }))).toBeCloseTo(0.0386);
    expect(priceImpactPct(o({ priceImpactPct: "-0.07" }))).toBeCloseTo(7);
    expect(priceImpactPct(o({ priceImpact: "2.5" }))).toBe(2.5);
    expect(priceImpactPct(o({ priceImpact: "", priceImpactPct: 0.01 }))).toBeCloseTo(1);
    expect(priceImpactPct(o({}))).toBeUndefined();
    expect(priceImpactPct(o({ priceImpact: "abc" }))).toBeUndefined();
  });
});

describe("JupiterClient", () => {
  it("builds order URLs and sends the API key", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({}));
    const j = new JupiterClient(fetcher, "KEY");
    await j.order({ inputMint: "A", outputMint: "B", amount: 5n, slippageBps: 300, excludeRouters: "" });
    const [url, init] = fetcher.mock.calls[0]!;
    const u = new URL(url);
    expect(u.pathname).toBe("/swap/v2/order");
    expect(Object.fromEntries(u.searchParams)).toEqual({ inputMint: "A", outputMint: "B", amount: "5", slippageBps: "300" });
    expect((init!.headers as Record<string, string>)["x-api-key"]).toBe("KEY");
  });

  it("posts execute bodies", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ status: "Success" }));
    await new JupiterClient(fetcher, undefined).execute("SIGNED", "req-1");
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.jup.ag/swap/v2/execute");
    expect(init!.method).toBe("POST");
    expect(JSON.parse(init!.body as string)).toEqual({ signedTransaction: "SIGNED", requestId: "req-1" });
    expect((init!.headers as Record<string, string>)["x-api-key"]).toBeUndefined();
  });
});

describe("SolanaRpc", () => {
  it("reads SOL and token balances for both token programs", async () => {
    const fetcher = vi.fn<FetchLike>(async (_url, init) => {
      const body = JSON.parse(init!.body as string);
      if (body.method === "getBalance") return jsonResponse({ result: { value: 123 } });
      const programId = body.params[1].programId;
      return jsonResponse({
        result: {
          value: [
            {
              pubkey: `acct-${programId.slice(0, 5)}`,
              account: { data: { parsed: { info: { mint: USDC_MINT, tokenAmount: { amount: "1500000", decimals: 6, uiAmountString: "1.5" } } } } },
            },
          ],
        },
      });
    });
    const rpc = new SolanaRpc(fetcher, "https://rpc.example");
    expect(await rpc.getBalance("W")).toBe(123n);
    const tokens = await rpc.getTokenBalances("W");
    expect(tokens.map((t) => t.programId).sort()).toEqual([PROGRAMS.token, PROGRAMS.token2022].sort());
    expect(tokens[0]).toMatchObject({ mint: USDC_MINT, amount: 1_500_000n, decimals: 6, uiAmount: "1.5" });
  });

  it("surfaces JSON-RPC errors as UpstreamError", async () => {
    const rpc = new SolanaRpc(async () => jsonResponse({ error: { code: -32000, message: "bad" } }), "https://rpc");
    await expect(rpc.getBalance("W")).rejects.toThrow(/solana-rpc: bad/);
  });
});

describe("JupiterHoldings", () => {
  const holdings = {
    amount: "250000000",
    tokens: {
      [USDC_MINT]: [
        { account: "a1", amount: "1500000", uiAmountString: "1.5", decimals: 6, programId: PROGRAMS.token },
        { account: "a2", amount: "500000", decimals: 6, programId: PROGRAMS.token },
      ],
      Mint2022: [{ account: "b1", amount: "7", uiAmountString: "0.0007", decimals: 4, programId: PROGRAMS.token2022 }],
    },
  };

  it("parses SOL lamports and token accounts", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse(holdings));
    const h = new JupiterHoldings(fetcher, "KEY");
    expect(await h.getBalance("Wallet/1")).toBe(250_000_000n);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.jup.ag/ultra/v1/holdings/Wallet%2F1");
    expect((init!.headers as Record<string, string>)["x-api-key"]).toBe("KEY");
    const tokens = await h.getTokenBalances("W");
    expect(tokens).toEqual([
      { mint: USDC_MINT, account: "a1", amount: 1_500_000n, decimals: 6, uiAmount: "1.5", programId: PROGRAMS.token },
      { mint: USDC_MINT, account: "a2", amount: 500_000n, decimals: 6, uiAmount: "500000", programId: PROGRAMS.token },
      { mint: "Mint2022", account: "b1", amount: 7n, decimals: 4, uiAmount: "0.0007", programId: PROGRAMS.token2022 },
    ]);
  });

  it("fetches holdings once per address for getBalance + getTokenBalances", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse(holdings));
    const h = new JupiterHoldings(fetcher, undefined);
    const [sol, tokens] = await Promise.all([h.getBalance("W"), h.getTokenBalances("W")]);
    expect(sol).toBe(250_000_000n);
    expect(tokens).toHaveLength(3);
    await h.getBalance("W");
    expect(fetcher).toHaveBeenCalledTimes(1);
    await h.getBalance("OTHER");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("evicts a failed holdings fetch so the next call retries", async () => {
    const replies = [new Response("down", { status: 500 }), jsonResponse(holdings)];
    const fetcher = vi.fn<FetchLike>(async () => replies.shift()!);
    const h = new JupiterHoldings(fetcher, undefined);
    await expect(h.getBalance("W")).rejects.toBeInstanceOf(UpstreamError);
    expect(await h.getBalance("W")).toBe(250_000_000n);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("handles a wallet with no tokens", async () => {
    const h = new JupiterHoldings(async () => jsonResponse({ amount: "0" }), undefined);
    expect(await h.getBalance("W")).toBe(0n);
    expect(await h.getTokenBalances("W")).toEqual([]);
  });
});

describe("createClients", () => {
  const fetcher: FetchLike = async () => jsonResponse({});
  it("uses SolanaRpc when SOLANA_RPC_URL is set", () => {
    const c = createClients(loadConfig({ SOLANA_RPC_URL: "https://rpc.example" } as unknown as Env), fetcher);
    expect(c.rpc).toBeInstanceOf(SolanaRpc);
  });
  it("falls back to JupiterHoldings when no RPC URL is configured", () => {
    const c = createClients(loadConfig({} as unknown as Env), fetcher);
    expect(c.rpc).toBeInstanceOf(JupiterHoldings);
    expect(c.jupiter).toBeInstanceOf(JupiterClient);
    expect(c.dex).toBeInstanceOf(DexScreenerClient);
  });
});

describe("DexScreenerClient", () => {
  it("sorts pairs by liquidity and filters non-Solana results", async () => {
    const fetcher: FetchLike = async (url) => {
      if (url.includes("/token-pairs/")) {
        return jsonResponse([{ pairAddress: "low", liquidity: { usd: 1 } }, { pairAddress: "high", liquidity: { usd: 100 } }, { pairAddress: "none" }]);
      }
      if (url.includes("/search")) return jsonResponse({ pairs: [{ chainId: "solana", pairAddress: "s" }, { chainId: "base", pairAddress: "b" }] });
      return jsonResponse([{ chainId: "solana", tokenAddress: "t" }, { chainId: "ethereum", tokenAddress: "e" }]);
    };
    const d = new DexScreenerClient(fetcher);
    expect((await d.tokenPairs("m")).map((p) => p.pairAddress)).toEqual(["high", "low", "none"]);
    expect((await d.search("q")).map((p) => p.pairAddress)).toEqual(["s"]);
    expect((await d.boosts("top")).map((b) => b.tokenAddress)).toEqual(["t"]);
    expect((await d.latestProfiles()).map((b) => b.tokenAddress)).toEqual(["t"]);
  });
});
