import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { UpstreamError } from "../src/clients/http";
import { SOL_MINT, USDC_MINT } from "../src/config";
import { ApiError } from "../src/errors";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, type PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { TransactionRejected } from "../src/solana/inspect";
import { type Signer, loadSigner } from "../src/solana/keypair";
import { DAY_MS, type SwapRequest, executeSwap, quoteSwap, resolveMint } from "../src/trading";
import { FakeWorld, MemoryStore, TOKEN, TOKEN_B, makeDeps, testConfig } from "./fakes";
import { JUP_DISC, buildSwapTx, ix, jsonResponse, jupIx, key, randomAddress, randomKey, rawIx, routeV2, toBase64, verifyEd25519 } from "./helpers";
import { PROGRAMS } from "../src/solana/inspect";


let signer: Signer;
let world: FakeWorld;
let store: MemoryStore;
const NOW = 1_800_000_000_000;

beforeAll(async () => {
  signer = loadSigner(bs58.encode(Keypair.generate().secretKey));
});

beforeEach(() => {
  world = new FakeWorld(signer);
  store = new MemoryStore();
});

const deps = (vars: Parameters<typeof testConfig>[0] = {}) => makeDeps(world, store, testConfig(vars), () => NOW);
const buy = (over: Partial<SwapRequest> = {}): SwapRequest => ({ inputMint: "SOL", outputMint: TOKEN, uiAmount: "0.05", ...over });
const seedBuy = (usd: number, createdMs = NOW - 1000, status: "success" | "failed" | "unknown" = "success") => {
  const id = store.insert(
    { kind: "buy", inputMint: SOL_MINT, outputMint: TOKEN, inAmount: "1", expectedOutAmount: "1", usdValue: usd, priceImpactPct: null, slippageBps: 300, reason: null },
    createdMs,
  );
  store.finish(id, { status });
};

describe("resolveMint", () => {
  it("resolves aliases case-insensitively and validates addresses", () => {
    expect(resolveMint("sol", "x")).toBe(SOL_MINT);
    expect(resolveMint("WSOL", "x")).toBe(SOL_MINT);
    expect(resolveMint("usdc", "x")).toBe(USDC_MINT);
    expect(resolveMint(TOKEN, "x")).toBe(TOKEN);
    expect(() => resolveMint("", "x")).toThrow(/x is required/);
    expect(() => resolveMint(5, "x")).toThrow(/x is required/);
    expect(() => resolveMint("BONK", "x")).toThrow(/not a valid mint/);
  });
});

describe("quoteSwap", () => {
  it("allows a buy within limits and does not ask for a signed tx", async () => {
    const q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(true);
    expect(q.violations).toEqual([]);
    expect(q.kind).toBe("buy");
    expect(q.usdValue).toBeCloseTo(5);
    expect(q.quote).toMatchObject({ inputMint: SOL_MINT, outputMint: TOKEN, inAmount: "50000000", router: "metis", priceImpactPct: 0.05 });
    expect(q.quote.routePlan).toEqual([{ label: "HumidiFi", percent: 100 }]);
    expect(q.limits).toMatchObject({ maxBuyUsd: 10, dailyBuyLimitUsd: 50, dailyBuyUsedUsd: 0 });
    expect(world.orders[0]).toMatchObject({ amount: 50_000_000n, taker: null, slippageBps: 300, excludeRouters: "jupiterz,dflow,okx" });
    expect(world.executes).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("uses Jupiter's inUsdValue when present, else falls back to /price/v3", async () => {
    await quoteSwap(deps(), buy());
    expect(world.priceCalls).toBe(0);
    world.orderUsdValues = false;
    const q = await quoteSwap(deps(), buy());
    expect(world.priceCalls).toBe(1);
    expect(q.usdValue).toBeCloseTo(5);
    // input unpriced -> output side is used
    delete world.prices[SOL_MINT];
    const q2 = await quoteSwap(deps(), buy()); // out = 150_000_000 TOKEN atomic = 150 tokens * $0.01
    expect(q2.usdValue).toBeCloseTo(1.5);
  });

  it("blocks a buy over MAX_BUY_USD", async () => {
    const q = await quoteSwap(deps(), buy({ uiAmount: "0.2" }));
    expect(q.allowed).toBe(false);
    expect(q.violations.join()).toMatch(/buy size \$20\.00 exceeds per-trade max \$10/);
    expect((await quoteSwap(deps({ MAX_BUY_USD: "25" }), buy({ uiAmount: "0.2" }))).allowed).toBe(true);
  });

  it("blocks a buy that would exceed the 24h limit; every status counts, old trades do not", async () => {
    seedBuy(46);
    let q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(false);
    expect(q.violations.join()).toMatch(/24h buy volume would be \$51\.00/);
    expect(q.limits.dailyBuyUsedUsd).toBe(46);

    store = new MemoryStore();
    seedBuy(46, NOW - 1000, "failed");
    q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(false);
    expect(q.limits.dailyBuyUsedUsd).toBe(46);

    store = new MemoryStore();
    seedBuy(46, NOW - DAY_MS - 1);
    seedBuy(20, NOW - 1000, "unknown");
    seedBuy(20, NOW - 1000, "failed");
    q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(true);
    expect(q.limits.dailyBuyUsedUsd).toBe(40);
  });

  it("blocks a buy with price impact above the cap (percent field and fraction fallback)", async () => {
    world.priceImpact = -7.5;
    let q = await quoteSwap(deps(), buy());
    expect(q.violations.join()).toMatch(/price impact 7\.50% exceeds max 5%/);

    world.priceImpact = -0.05;
    world.orderOverride = (_p, def) => ({ ...def, priceImpact: undefined, priceImpactPct: "-0.07" });
    q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(false);
    expect(q.violations.join()).toMatch(/price impact 7\.00%/);
  });

  it("blocks a buy when Jupiter reports no price impact, but not an exit", async () => {
    world.orderOverride = (_p, def) => ({ ...def, priceImpact: undefined, priceImpactPct: undefined });
    const q = await quoteSwap(deps(), buy());
    expect(q.allowed).toBe(false);
    expect(q.violations).toContain("Jupiter did not report price impact for this buy; refusing to trade blind");
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ code: "policy_violation" });
    expect(world.executes).toHaveLength(0);
    const exit = await quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 10 });
    expect(exit.allowed).toBe(true);
    // non-numeric impact is treated as missing
    world.orderOverride = (_p, def) => ({ ...def, priceImpact: "n/a", priceImpactPct: "" });
    expect((await quoteSwap(deps(), buy())).allowed).toBe(false);
  });

  it("blocks slippage over the cap", async () => {
    const q = await quoteSwap(deps(), buy({ slippageBps: 2000 }));
    expect(q.violations).toContain("slippageBps 2000 exceeds max 1500");
  });

  it("blocks when paused or TRADING_ENABLED=false", async () => {
    store.paused = true;
    expect((await quoteSwap(deps(), buy())).violations).toContain("trading is paused by the operator");
    store.paused = false;
    const q = await quoteSwap(deps({ TRADING_ENABLED: "false" }), buy());
    expect(q.allowed).toBe(false);
    expect(q.violations.join()).toMatch(/TRADING_ENABLED=false/);
    // also applies to exits
    const exit = await quoteSwap(deps({ TRADING_ENABLED: "false" }), { inputMint: TOKEN, outputMint: "SOL", percent: 100 });
    expect(exit.allowed).toBe(false);
  });

  it("blocks deny-listed output mints", async () => {
    const q = await quoteSwap(deps({ DENY_MINTS: TOKEN }), buy());
    expect(q.violations).toContain("outputMint is on the operator deny list");
  });

  it("blocks a buy whose USD value cannot be determined", async () => {
    world.orderUsdValues = false;
    world.prices = {};
    const q = await quoteSwap(deps(), buy());
    expect(q.usdValue).toBeNull();
    expect(q.violations.join()).toMatch(/cannot determine USD value/);
  });

  it("treats price API failures as unpriced", async () => {
    world.orderUsdValues = false;
    const base = world.fetcher;
    world.fetcher = async (u, i) => (u.includes("/price/v3") ? new Response("down", { status: 500 }) : base(u, i));
    const q = await quoteSwap(deps(), buy());
    expect(q.violations.join()).toMatch(/cannot determine USD value/);
  });

  it("does not size-limit or impact-limit exits", async () => {
    world.priceImpact = -50;
    const q = await quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 100 });
    expect(q.kind).toBe("exit");
    expect(q.usdValue).toBeCloseTo(50);
    expect(q.allowed).toBe(true);
  });

  it("reports a balance shortfall as a violation instead of throwing", async () => {
    const q = await quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", uiAmount: "6000" });
    expect(q.allowed).toBe(false);
    expect(q.violations).toEqual(["amount exceeds spendable balance 5000"]);
    const qs = await quoteSwap(deps(), { inputMint: "SOL", outputMint: "USDC", uiAmount: "0.99" });
    expect(qs.violations).toEqual(["amount exceeds spendable balance 0.98 (after keeping 0.02 SOL reserved for fees)"]);
  });

  it("quotes a token the wallet does not hold using decimals from token search", async () => {
    const q = await quoteSwap(deps(), { inputMint: TOKEN_B, outputMint: "SOL", uiAmount: "1" });
    expect(world.orders[0]!.amount).toBe(1_000_000_000n);
    expect(q.violations).toEqual(["amount exceeds spendable balance 0"]);
    // unknown token entirely
    await expect(quoteSwap(deps(), { inputMint: randomAddress(), outputMint: "SOL", uiAmount: "1" })).rejects.toMatchObject({
      status: 422,
      code: "insufficient_balance",
    });
  });

  it("maps Jupiter 400/404 order errors to 422 no_route, other errors pass through", async () => {
    world.orderOverride = () => jsonResponse({ error: "Failed to get quotes" }, 400);
    await expect(quoteSwap(deps(), buy())).rejects.toMatchObject({ status: 422, code: "no_route" });
    world.orderOverride = () => jsonResponse({ error: "not found" }, 404);
    await expect(quoteSwap(deps(), buy())).rejects.toMatchObject({ status: 422, code: "no_route" });
    world.orderOverride = () => jsonResponse({ error: "boom" }, 500);
    await expect(quoteSwap(deps(), buy())).rejects.toBeInstanceOf(UpstreamError);
  });

  it("values a buy by the larger positive side, ignoring zeros", async () => {
    world.orderOverride = (_p, def) => ({ ...def, inUsdValue: 3, outUsdValue: 12 });
    let q = await quoteSwap(deps(), buy());
    expect(q.usdValue).toBe(12);
    expect(q.violations.join()).toMatch(/buy size \$12\.00/);
    world.orderOverride = (_p, def) => ({ ...def, inUsdValue: 0, outUsdValue: 7 });
    expect((await quoteSwap(deps(), buy())).usdValue).toBe(7);
    // both zero -> falls back to the price API (0.05 SOL * $100 vs 150 TOKEN * $0.01)
    world.orderOverride = (_p, def) => ({ ...def, inUsdValue: 0, outUsdValue: 0 });
    q = await quoteSwap(deps(), buy());
    expect(world.priceCalls).toBe(1);
    expect(q.usdValue).toBeCloseTo(5);
    // price API: output side larger than input side
    world.prices[TOKEN] = { usdPrice: 1, decimals: 6 }; // 150 tokens -> $150
    q = await quoteSwap(deps(), buy());
    expect(q.usdValue).toBeCloseTo(150);
    // negative / non-finite valuations are ignored
    world.orderOverride = (_p, def) => ({ ...def, inUsdValue: -5, outUsdValue: 4 });
    expect((await quoteSwap(deps(), buy())).usdValue).toBe(4);
  });

  it("blocks when Jupiter's effective order slippage exceeds the cap", async () => {
    world.orderOverride = (_p, def) => ({ ...def, slippageBps: 2000 });
    const q = await quoteSwap(deps(), buy({ slippageBps: 300 }));
    expect(q.violations).toContain("Jupiter order slippage 2000bps exceeds max 1500");
    world.orderOverride = (_p, def) => ({ ...def, slippageBps: 150 });
    const qb = await quoteSwap(deps(), { inputMint: "SOL", outputMint: "USDC", uiAmount: "0.1" });
    expect(qb.violations).toContain("Jupiter order slippage 150bps exceeds max 100");
  });

  describe("base <-> base swaps (SOL/USDC/USDT)", () => {
    const base = (over: Partial<SwapRequest> = {}): SwapRequest => ({ inputMint: "SOL", outputMint: "USDC", uiAmount: "0.1", ...over });

    it("default slippage is min(default, BASE_SWAP_MAX_SLIPPAGE_BPS)", async () => {
      expect((await quoteSwap(deps(), base())).allowed).toBe(true);
      expect(world.orders[0]!.slippageBps).toBe(100);
      await quoteSwap(deps({ DEFAULT_SLIPPAGE_BPS: "50" }), base());
      expect(world.orders[1]!.slippageBps).toBe(50);
      // non-base pairs keep the normal default
      await quoteSwap(deps(), buy());
      expect(world.orders[2]!.slippageBps).toBe(300);
    });

    it("caps slippage at BASE_SWAP_MAX_SLIPPAGE_BPS", async () => {
      const q = await quoteSwap(deps(), base({ slippageBps: 150 }));
      expect(q.violations).toContain("slippageBps 150 exceeds max 100 for SOL/USDC/USDT swaps");
      expect((await quoteSwap(deps({ BASE_SWAP_MAX_SLIPPAGE_BPS: "200" }), base({ slippageBps: 150 }))).allowed).toBe(true);
      // the general cap still applies when it is tighter
      expect((await quoteSwap(deps({ BASE_SWAP_MAX_SLIPPAGE_BPS: "200", MAX_SLIPPAGE_BPS: "120" }), base({ slippageBps: 150 }))).allowed).toBe(false);
      // USDC -> USDT too
      const q2 = await quoteSwap(deps(), { inputMint: "USDC", outputMint: "USDT", uiAmount: "1", slippageBps: 101 });
      expect(q2.allowed).toBe(false);
      // memecoin exits are not affected
      expect((await quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 10, slippageBps: 1000 })).allowed).toBe(true);
    });

    it("refuses when Jupiter reports no price impact", async () => {
      world.orderOverride = (_p, def) => ({ ...def, priceImpact: undefined, priceImpactPct: undefined });
      const q = await quoteSwap(deps(), base());
      expect(q.allowed).toBe(false);
      expect(q.violations).toContain("Jupiter did not report price impact for this swap; refusing to trade blind");
      await expect(executeSwap(deps(), base())).rejects.toMatchObject({ code: "policy_violation" });
      expect(world.executes).toHaveLength(0);
      // memecoin exits still do not need it
      expect((await quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 10 })).allowed).toBe(true);
    });

    it("applies the price impact cap", async () => {
      world.priceImpact = -7;
      const q = await quoteSwap(deps(), base());
      expect(q.kind).toBe("exit");
      expect(q.violations).toContain("price impact 7.00% exceeds max 5%");
      await expect(executeSwap(deps(), base())).rejects.toMatchObject({ code: "policy_violation" });
      expect(world.executes).toHaveLength(0);
    });
  });

  it("validates requests", async () => {
    const bad: [Partial<SwapRequest>, RegExp][] = [
      [{ outputMint: "SOL" }, /must differ/],
      [{ inputMint: "nope" }, /inputMint is not a valid/],
      [{ amount: "1" }, /exactly one of/],
      [{ uiAmount: undefined }, /exactly one of/],
      [{ slippageBps: 0 }, /slippageBps/],
      [{ slippageBps: 10_001 }, /slippageBps/],
      [{ slippageBps: 1.5 }, /slippageBps/],
      [{ uiAmount: undefined, amount: "1.5" }, /base units/],
      [{ uiAmount: undefined, amount: "-1" }, /base units/],
      [{ uiAmount: undefined, amount: "0" }, /greater than zero/],
      [{ uiAmount: "0.0000000001" }, /decimal places/],
      [{ uiAmount: "abc" }, /invalid decimal/],
      [{ uiAmount: undefined, percent: 0 }, /percent/],
      [{ uiAmount: undefined, percent: 101 }, /percent/],
      [{ reason: 5 as unknown as string }, /reason must be a string/],
    ];
    for (const [over, pattern] of bad) {
      const err = await quoteSwap(deps(), buy(over)).catch((e) => e);
      expect(err, JSON.stringify(over)).toBeInstanceOf(ApiError);
      expect(err.status, JSON.stringify(over)).toBe(400);
      expect(err.message, JSON.stringify(over)).toMatch(pattern);
    }
    expect(world.orders).toHaveLength(0);
  });

  it("percent with zero spendable balance is insufficient_balance", async () => {
    world.solLamports = 10_000_000n; // below the 0.02 SOL reserve
    await expect(quoteSwap(deps(), buy({ uiAmount: undefined, percent: 50 }))).rejects.toMatchObject({ status: 422, code: "insufficient_balance" });
    world.holdings = [{ mint: TOKEN, amount: 0n, decimals: 6 }];
    await expect(quoteSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 100 })).rejects.toMatchObject({
      status: 422,
      code: "insufficient_balance",
    });
  });
});

describe("executeSwap", () => {
  it("signs the order's transaction correctly, executes it and records success", async () => {
    let unsigned: Uint8Array | undefined;
    world.orderOverride = (_p, def) => {
      unsigned = Buffer.from(def.transaction as string, "base64");
      return def;
    };
    const res = await executeSwap(deps(), buy({ reason: "momentum" }));

    expect(world.orders).toHaveLength(1);
    expect(world.orders[0]).toMatchObject({ amount: 50_000_000n, taker: signer.address, excludeRouters: "jupiterz,dflow,okx", slippageBps: 300 });
    expect(world.executes).toHaveLength(1);
    expect(world.executes[0]!.requestId).toBe("req-0");

    const signedBytes = Buffer.from(world.executes[0]!.signedTransaction, "base64");
    const tx = VersionedTransaction.deserialize(signedBytes);
    const idx = tx.message.staticAccountKeys.findIndex((k) => k.equals(signer.publicKey));
    expect(idx).toBe(0);
    const message = tx.message.serialize();
    expect(await verifyEd25519(signer.publicKey.toBytes(), tx.signatures[idx]!, message)).toBe(true);
    // a tampered message does not verify
    const tampered = message.slice();
    tampered[tampered.length - 1]! ^= 1;
    expect(await verifyEd25519(signer.publicKey.toBytes(), tx.signatures[idx]!, tampered)).toBe(false);
    // only the signature slot changed
    const orig = VersionedTransaction.deserialize(unsigned!);
    expect(Buffer.from(orig.message.serialize()).equals(Buffer.from(message))).toBe(true);
    expect(signedBytes.length).toBe(unsigned!.length);
    expect(orig.signatures[0]).toEqual(new Uint8Array(64));
    expect(signedBytes.subarray(65).equals(Buffer.from(unsigned!).subarray(65))).toBe(true);

    expect(res).toMatchObject({
      tradeId: 1,
      status: "success",
      signature: "5igSig",
      explorerUrl: "https://solscan.io/tx/5igSig",
      kind: "buy",
      inputMint: SOL_MINT,
      outputMint: TOKEN,
      inAmount: "50000000",
      outAmount: "4242",
      expectedOutAmount: "150000000",
      priceImpactPct: 0.05,
      error: null,
    });
    expect(res.usdValue).toBeCloseTo(5);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      kind: "buy",
      status: "success",
      signature: "5igSig",
      outAmount: "4242",
      reason: "momentum",
      inAmount: "50000000",
      createdMs: NOW,
    });
    expect(store.buyUsdSince(0)).toBeCloseTo(5);
  });

  it("routes output to the wallet's real derived ATA (Token and Token-2022) or wSOL ATA for SOL", async () => {
    const ata = (mint: string, program: string) => getAssociatedTokenAddressSync(key(mint), signer.publicKey, false, key(program)).toBase58();
    const tokenAta = ata(TOKEN, PROGRAMS.token);
    let seenDest: string | undefined;
    world.txOptions = (_p, a) => {
      seenDest = a.out.toBase58();
      return {};
    };
    await executeSwap(deps(), buy());
    expect(seenDest).toBe(tokenAta);

    world.outputTokenProgram = PROGRAMS.token2022;
    expect((await executeSwap(deps(), buy())).status).toBe("success");
    expect(seenDest).toBe(ata(TOKEN, PROGRAMS.token2022));

    expect((await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 10 })).status).toBe("success");
    expect(seenDest).toBe(ata(SOL_MINT, PROGRAMS.token));
  });

  it("rejects route output into a non-derived account even if the tx creates it for the wallet", async () => {
    const fresh = randomKey();
    world.txOptions = (_p, a) => ({
      route: routeV2({ authority: signer.publicKey, dest: fresh, destMint: key(TOKEN), ...a.args }),
      extra: [ix.ataCreateIdempotent(signer.publicKey, fresh, signer.publicKey, key(TOKEN))],
    });
    await expect(executeSwap(deps(), buy())).rejects.toThrow(/output does not go to the wallet/);
    expect(world.executes).toHaveLength(0);
    // creating the real derived ATA in the tx is fine
    world.txOptions = (_p, a) => ({ extra: [ix.ataCreateIdempotent(signer.publicKey, a.out, signer.publicKey, key(TOKEN))] });
    expect((await executeSwap(deps(), buy())).status).toBe("success");
  });

  it("truncates the reason to 1000 characters", async () => {
    await executeSwap(deps(), buy({ reason: "x".repeat(5000) }));
    expect(store.rows[0]!.reason).toHaveLength(1000);
  });

  it("does not size-limit exits (output SOL / USDC)", async () => {
    const res = await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 100 });
    expect(res.kind).toBe("exit");
    expect(res.usdValue).toBeCloseTo(50);
    expect(world.orders[0]!.amount).toBe(5_000_000_000n);
    const res2 = await executeSwap(deps({ MAX_BUY_USD: "1", DAILY_BUY_LIMIT_USD: "1" }), { inputMint: TOKEN, outputMint: "USDC", uiAmount: "4000" });
    expect(res2.status).toBe("success");
    expect(store.buyUsdSince(0)).toBe(0);
  });

  it("supports percent and uiAmount modes", async () => {
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 50 });
    expect(world.orders[0]!.amount).toBe(2_500_000_000n);
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 33.33 });
    expect(world.orders[1]!.amount).toBe((5_000_000_000n * 3333n) / 10_000n);
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", uiAmount: "1.5" });
    expect(world.orders[2]!.amount).toBe(1_500_000n);
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", amount: "123" });
    expect(world.orders[3]!.amount).toBe(123n);
    // percent of SOL excludes the reserve: 100% of (1 - 0.02) SOL
    await executeSwap(deps(), { inputMint: "SOL", outputMint: "USDC", percent: 100 });
    expect(world.orders[4]!.amount).toBe(980_000_000n);
  });

  it("sums balances across multiple token accounts of the same mint", async () => {
    world.holdings.push({ mint: TOKEN, amount: 1_000_000n, decimals: 6 });
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 100 });
    expect(world.orders[0]!.amount).toBe(5_001_000_000n);
  });

  it("enforces the SOL reserve", async () => {
    const err = await executeSwap(deps(), { inputMint: "SOL", outputMint: "USDC", uiAmount: "0.99" }).catch((e) => e);
    expect(err).toMatchObject({ status: 422, code: "insufficient_balance" });
    expect(err.message).toMatch(/0\.98 \(after keeping 0\.02 SOL reserved/);
    expect(world.orders).toHaveLength(0);
    await expect(executeSwap(deps({ MIN_SOL_RESERVE: "0.5" }), { inputMint: "SOL", outputMint: "USDC", uiAmount: "0.6" })).rejects.toMatchObject({
      code: "insufficient_balance",
    });
    expect((await executeSwap(deps(), { inputMint: "SOL", outputMint: "USDC", uiAmount: "0.98" })).status).toBe("success");
  });

  it("rejects insufficient or missing token balances", async () => {
    await expect(executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", amount: "5000000001" })).rejects.toMatchObject({
      status: 422,
      code: "insufficient_balance",
    });
    // TOKEN_B is searchable but not held: execution must not fall back to search
    await expect(executeSwap(deps(), { inputMint: TOKEN_B, outputMint: "SOL", uiAmount: "1" })).rejects.toMatchObject({
      status: 422,
      code: "insufficient_balance",
    });
    expect(world.orders).toHaveLength(0);
    expect(world.executes).toHaveLength(0);
  });

  it("throws policy violations before signing", async () => {
    const err = await executeSwap(deps(), buy({ uiAmount: "0.2" })).catch((e) => e);
    expect(err).toMatchObject({ status: 422, code: "policy_violation" });
    expect(err.details.violations.join()).toMatch(/per-trade max/);
    store.paused = true;
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ code: "policy_violation" });
    expect(world.executes).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("rejects orders that do not match the request", async () => {
    world.orderOverride = (_p, def) => ({ ...def, outputMint: USDC_MINT });
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ status: 502, code: "order_mismatch" });
    world.orderOverride = (_p, def) => ({ ...def, inputMint: TOKEN });
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ status: 502, code: "order_mismatch" });
    world.orderOverride = (p, def) => ({ ...def, inAmount: (p.amount + 1n).toString() });
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ status: 502, code: "order_mismatch" });
    world.orderOverride = (_p, def) => ({ ...def, inAmount: "1e9" });
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ status: 502, code: "order_mismatch" });
    for (const outAmount of ["abc", "1.5", "-1", "", "1e9"]) {
      world.orderOverride = (_p, def) => ({ ...def, outAmount });
      const err = await executeSwap(deps(), buy()).catch((e) => e);
      expect(err, outAmount).toMatchObject({ status: 502, code: "order_mismatch" });
      expect(err.message).toMatch(/output amount is malformed/);
    }
    expect(world.executes).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
    // a smaller inAmount is fine (the tx encodes the order's inAmount)
    world.orderOverride = (p, def) => ({ ...def, inAmount: (p.amount - 1n).toString() });
    world.txOptions = (_p, a) => ({ routeArgs: { ...a.args, inAmount: a.args.inAmount - 1n } });
    expect((await executeSwap(deps(), buy())).inAmount).toBe("49999999");
  });

  it("maps an order without a transaction to no_route", async () => {
    world.orderOverride = (_p, def) => ({ ...def, transaction: null, errorMessage: "Insufficient funds" });
    const err = await executeSwap(deps(), buy()).catch((e) => e);
    expect(err).toMatchObject({ status: 422, code: "no_route" });
    expect(err.message).toMatch(/Insufficient funds/);
    world.orderOverride = (_p, def) => ({ ...def, transaction: null, errorCode: 3 });
    await expect(executeSwap(deps(), buy())).rejects.toThrow(/errorCode 3/);
    world.orderOverride = (_p, def) => ({ ...def, transaction: "" });
    await expect(executeSwap(deps(), buy())).rejects.toThrow(/no transaction/);
    world.orderOverride = () => jsonResponse({ error: "Failed to get quotes" }, 400);
    await expect(executeSwap(deps(), buy())).rejects.toMatchObject({ status: 422, code: "no_route" });
    expect(world.executes).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("records a Failed execute as failed and still counts it toward the daily limit", async () => {
    world.executeReply = () => ({ status: "Failed", code: -1005, error: "slippage exceeded", signature: "failSig" });
    const res = await executeSwap(deps(), buy());
    expect(res).toMatchObject({ status: "failed", signature: "failSig", error: "slippage exceeded", outAmount: null });
    expect(store.rows[0]).toMatchObject({ status: "failed", error: "slippage exceeded", outAmount: null, signature: "failSig" });
    expect(store.buyUsdSince(0)).toBeCloseTo(5);
    // failed exits never count
    await executeSwap(deps(), { inputMint: TOKEN, outputMint: "SOL", percent: 100 });
    expect(store.buyUsdSince(0)).toBeCloseTo(5);
  });

  it("treats Success with a non-zero code as failed", async () => {
    world.executeReply = () => ({ status: "Success", code: 1 });
    const res = await executeSwap(deps(), buy());
    expect(res.status).toBe("failed");
    expect(res.error).toBe("code 1");
    expect(store.rows[0]!.error).toBe("execute failed with code 1");
  });

  it("records status unknown (still counted) when execute throws", async () => {
    world.executeReply = () => new Response("gateway timeout", { status: 504 });
    await expect(executeSwap(deps(), buy())).rejects.toBeInstanceOf(UpstreamError);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]!.status).toBe("unknown");
    expect(store.rows[0]!.error).toMatch(/HTTP 504/);
    expect(store.buyUsdSince(0)).toBeCloseTo(5);
    // and it blocks a follow-up buy that would exceed the limit
    seedBuy(42);
    expect((await quoteSwap(deps(), buy())).allowed).toBe(false);
  });

  it("execute 429 is retried once; a persistent 429 is unknown", async () => {
    let n = 0;
    world.executeReply = () =>
      n++ === 0 ? new Response("slow", { status: 429, headers: { "retry-after": "0.001" } }) : { status: "Success", signature: "s2" };
    expect((await executeSwap(deps(), buy())).signature).toBe("s2");
    expect(world.executes).toHaveLength(2);
    expect(world.executes[0]!.signedTransaction).toBe(world.executes[1]!.signedTransaction);

    world.executeReply = () => new Response("slow", { status: 429, headers: { "retry-after": "0.001" } });
    const err = await executeSwap(deps(), buy()).catch((e) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err.status).toBe(429);
    expect(store.rows[1]!.status).toBe("unknown");
  });

  describe("transaction inspection failures: nothing executed, nothing recorded", () => {
    const cases: [string, FakeWorld["txOptions"], RegExp][] = [
      ["token Transfer", () => ({ extra: [ix.tokenTransfer(randomKey(), randomKey(), signer.publicKey, 1n)] }), /token instruction 3/],
      ["SOL drain beyond input + overhead", (p) => ({ wrapLamports: p.amount + 10_000_001n }), /SOL outflow/],
      ["SOL wrap sent to a non-wallet account", () => ({ wsolAccount: randomKey() }), /not owned by the wallet/],
      ["route output to an attacker account", () => ({ outputAccount: randomKey() }), /output does not go to the wallet/],
      ["route output to the wallet's input-mint (wSOL) ATA", (_p, a) => ({ outputAccount: a.wsol }), /output does not go to the wallet/],
      [
        "route with a different static output mint",
        (_p, a) => ({ route: routeV2({ authority: signer.publicKey, dest: a.out, destMint: randomKey(), ...a.args }) }),
        /output mint does not match/,
      ],
      [
        "route with someone else as authority",
        (_p, a) => ({ route: routeV2({ authority: randomKey(), dest: a.out, destMint: key(TOKEN), ...a.args }) }),
        /authority is not the wallet/,
      ],
      ["route spending more than the order's inAmount", (_p, a) => ({ routeArgs: { ...a.args, inAmount: a.args.inAmount + 1n } }), /route spends/],
      ["route spending less than the order's inAmount", (_p, a) => ({ routeArgs: { ...a.args, inAmount: a.args.inAmount - 1n } }), /route spends/],
      ["route quoting less than the order", (_p, a) => ({ routeArgs: { ...a.args, quotedOut: a.args.quotedOut - 1n } }), /below the order/],
      ["route slippage above the requested slippage", (_p, a) => ({ routeArgs: { ...a.args, slippageBps: a.args.slippageBps + 1 } }), /route slippage 301bps exceeds max 300/],
      ["two Jupiter routes", (_p, a) => ({ extra: [routeV2({ authority: signer.publicKey, dest: a.out, destMint: key(TOKEN), ...a.args })] }), /more than one Jupiter route/],
      ["exact-out v2 route", (_p, a) => ({ route: routeV2({ authority: signer.publicKey, dest: a.out, destMint: key(TOKEN), ...a.args }, JUP_DISC.exactOutRouteV2) }), /unsupported/],
      ["unknown Jupiter instruction", (_p, a) => ({ route: jupIx([1, 2, 3, 4, 5, 6, 7, 8], 10, { 0: signer.publicKey, 2: a.out }, undefined, signer.publicKey) }), /unknown or unsupported Jupiter/],
      ["ATA created for another owner", () => ({ extra: [ix.ataCreateIdempotent(signer.publicKey, randomKey(), randomKey(), key(TOKEN))] }), /for the wallet/],
      ["priority fee over cap", () => ({ cuLimit: 1_400_000, cuPriceMicroLamports: 10_000_000n }), /priority fee/],
      ["unknown program", () => ({ extra: [rawIx(randomAddress(), [signer.publicKey], [])] }), /allowlist/],
      ["CloseAccount to attacker", () => ({ extra: [ix.closeAccount(randomKey(), randomKey(), signer.publicKey)] }), /CloseAccount/],
    ];
    for (const [name, txOptions, pattern] of cases) {
      it(name, async () => {
        world.txOptions = txOptions;
        const err = await executeSwap(deps(), buy()).catch((e) => e);
        expect(err).toBeInstanceOf(TransactionRejected);
        expect(err.message).toMatch(pattern);
        expect(world.executes).toHaveLength(0);
        expect(store.rows).toHaveLength(0);
      });
    }

    it("order transaction not signed by the wallet", async () => {
      world.orderOverride = (_p, def) => ({ ...def, transaction: txFor(randomKey()) });
      await expect(executeSwap(deps(), buy())).rejects.toThrow(/not a required signer/);
      expect(world.executes).toHaveLength(0);
      expect(store.rows).toHaveLength(0);
    });

    it("garbage transaction bytes", async () => {
      world.orderOverride = (_p, def) => ({ ...def, transaction: "AAAA" });
      const err = await executeSwap(deps(), buy()).catch((e) => e);
      expect(err).toBeInstanceOf(TransactionRejected);
      expect(err.message).toMatch(/could not deserialize/);
      expect(world.executes).toHaveLength(0);
      expect(store.rows).toHaveLength(0);
    });
  });
});

function txFor(otherWallet: PublicKey): string {
  return toBase64(
    buildSwapTx(otherWallet, { wsolAccount: randomKey(), outputAccount: randomKey(), outputMint: TOKEN, routeArgs: { inAmount: 50_000_000n, quotedOut: 150_000_000n, slippageBps: 300 } }),
  );
}
