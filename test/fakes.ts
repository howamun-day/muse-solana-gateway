// In-memory fakes for trading: TradeStore, Jupiter (order/execute/price/search)
// and balance provider, all behind one injectable fetcher.

import type { FetchLike } from "../src/clients/http";
import { JupiterClient } from "../src/clients/jupiter";
import { JupiterHoldings } from "../src/clients/rpc";
import { type Config, type Env, SOL_MINT, USDC_MINT, loadConfig } from "../src/config";
import { PROGRAMS } from "../src/solana/inspect";
import type { Signer } from "../src/solana/keypair";
import { bytesToBase64 } from "../src/solana/bytes";
import type { NewTrade, TradeRecord, TradeStatus, TradeStore, TradingDeps } from "../src/trading";
import { associatedTokenAddress } from "../src/solana/pda";
import { type RouteArgs, type SwapTxOptions, buildSwapTx, jsonResponse, key, randomAddress } from "./helpers";

export class MemoryStore implements TradeStore {
  paused = false;
  rows: (TradeRecord & { createdMs: number })[] = [];

  isPaused() {
    return this.paused;
  }
  buyUsdSince(sinceMs: number) {
    return this.rows
      // mirrors sqlTradeStore: every attempted buy counts, whatever its status
      .filter((r) => r.kind === "buy" && r.createdMs >= sinceMs)
      .reduce((s, r) => s + (r.usdValue ?? 0), 0);
  }
  insert(t: NewTrade, nowMs: number) {
    const id = this.rows.length + 1;
    this.rows.push({
      ...t,
      id,
      createdMs: nowMs,
      createdAt: new Date(nowMs).toISOString(),
      status: "pending",
      outAmount: null,
      signature: null,
      error: null,
    });
    return id;
  }
  finish(id: number, patch: { status: TradeStatus; outAmount?: string | null; signature?: string | null; error?: string | null }) {
    const row = this.rows.find((r) => r.id === id);
    if (!row) throw new Error(`no trade ${id}`);
    Object.assign(row, {
      status: patch.status,
      outAmount: patch.outAmount ?? null,
      signature: patch.signature ?? null,
      error: patch.error ?? null,
    });
  }
  list(limit: number) {
    return [...this.rows].reverse().slice(0, limit);
  }
}

export const TOKEN = randomAddress(); // a memecoin, 6 decimals
export const TOKEN_B = randomAddress(); // another memecoin, 9 decimals, unpriced by default

export interface Holding {
  mint: string;
  amount: bigint;
  decimals: number;
  programId?: string;
}

export interface OrderParams {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  taker: string | null;
  slippageBps: number;
  excludeRouters: string | null;
}

export type Reply = Record<string, unknown> | Response;

export interface WalletAccounts {
  wsol: Uint8Array;
  out: Uint8Array;
  input: Uint8Array;
  /** Route args matching the order (in_amount, quoted_out, slippage). */
  args: RouteArgs;
}

export class FakeWorld {
  solLamports = 1_000_000_000n; // 1 SOL
  holdings: Holding[] = [
    { mint: TOKEN, amount: 5_000_000_000n, decimals: 6 }, // 5000 tokens
    { mint: USDC_MINT, amount: 20_000_000n, decimals: 6 },
  ];
  prices: Record<string, { usdPrice: number; decimals: number }> = {
    [SOL_MINT]: { usdPrice: 100, decimals: 9 },
    [USDC_MINT]: { usdPrice: 1, decimals: 6 },
    [TOKEN]: { usdPrice: 0.01, decimals: 6 },
  };
  /** Token metadata for /tokens/v2/search. */
  tokenInfo: Record<string, { decimals: number }> = { [TOKEN_B]: { decimals: 9 } };
  /** Include Jupiter's own inUsdValue/outUsdValue in orders (real V2 behaviour). */
  orderUsdValues = true;
  priceImpact = -0.05; // percent
  /** Token program the wallet's output ATA is derived under. */
  outputTokenProgram: string = PROGRAMS.token;
  /**
   * Overrides for the tx inside the order. Defaults: wrap the SOL input into
   * the wallet's real wSOL ATA, route output to the wallet's real ATA for the
   * output mint (wSOL ATA when buying SOL).
   */
  txOptions: (p: OrderParams, accts: WalletAccounts) => Partial<SwapTxOptions> = () => ({});
  /** Override the whole order response. */
  orderOverride?: (p: OrderParams, def: Record<string, unknown>) => Reply;
  executeReply: (body: { signedTransaction: string; requestId: string }) => Reply = () => ({
    status: "Success",
    code: 0,
    signature: "5igSig",
    inputAmountResult: undefined,
    outputAmountResult: "4242",
  });

  orders: OrderParams[] = [];
  executes: { signedTransaction: string; requestId: string }[] = [];
  priceCalls = 0;

  constructor(readonly wallet: Signer) {}

  private usd(mint: string, amount: bigint): number | undefined {
    const p = this.prices[mint];
    return p ? (Number(amount) / 10 ** p.decimals) * p.usdPrice : undefined;
  }

  async walletAccounts(p: OrderParams, outAmount: string): Promise<WalletAccounts> {
    const owner = this.wallet.address;
    const [wsol, out, input] = await Promise.all([
      associatedTokenAddress(owner, SOL_MINT, PROGRAMS.token),
      associatedTokenAddress(owner, p.outputMint, p.outputMint === SOL_MINT ? PROGRAMS.token : this.outputTokenProgram),
      associatedTokenAddress(owner, p.inputMint, PROGRAMS.token),
    ]);
    return { wsol: key(wsol), out: key(out), input: key(input), args: { inAmount: p.amount, quotedOut: BigInt(outAmount), slippageBps: p.slippageBps } };
  }

  async defaultOrder(p: OrderParams): Promise<Record<string, unknown>> {
    const inUsd = this.usd(p.inputMint, p.amount);
    const outAmount = (p.amount * 3n).toString();
    const order: Record<string, unknown> = {
      inputMint: p.inputMint,
      outputMint: p.outputMint,
      inAmount: p.amount.toString(),
      outAmount,
      otherAmountThreshold: outAmount,
      slippageBps: p.slippageBps,
      priceImpactPct: String(this.priceImpact / 100),
      priceImpact: this.priceImpact,
      router: "metis",
      mode: "manual",
      gasless: false,
      requestId: `req-${this.orders.length}`,
      routePlan: [{ percent: 100, swapInfo: { label: "HumidiFi" } }],
      transaction: null,
    };
    if (p.taker) {
      const accts = await this.walletAccounts(p, outAmount);
      const opts: SwapTxOptions = {
        wsolAccount: accts.wsol,
        outputAccount: accts.out,
        outputMint: p.outputMint,
        routeArgs: accts.args,
        wrapLamports: p.inputMint === SOL_MINT ? p.amount : 0n,
        ...this.txOptions(p, accts),
      };
      order.transaction = bytesToBase64(buildSwapTx(this.wallet.publicKey, opts));
    }
    if (this.orderUsdValues && inUsd !== undefined) {
      order.inUsdValue = inUsd;
      order.outUsdValue = inUsd * 0.999;
    }
    return order;
  }

  fetcher: FetchLike = async (input, init) => {
    const url = new URL(input);
    if (url.host === "api.jup.ag" && url.pathname === "/swap/v2/order") {
      const q = url.searchParams;
      const p: OrderParams = {
        inputMint: q.get("inputMint")!,
        outputMint: q.get("outputMint")!,
        amount: BigInt(q.get("amount")!),
        taker: q.get("taker"),
        slippageBps: Number(q.get("slippageBps")),
        excludeRouters: q.get("excludeRouters"),
      };
      const def = await this.defaultOrder(p);
      this.orders.push(p);
      return toResponse(this.orderOverride ? this.orderOverride(p, def) : def);
    }
    if (url.host === "api.jup.ag" && url.pathname === "/swap/v2/execute") {
      const body = JSON.parse(init!.body as string);
      this.executes.push(body);
      return toResponse(this.executeReply(body));
    }
    if (url.host === "api.jup.ag" && url.pathname === "/price/v3") {
      this.priceCalls++;
      const ids = url.searchParams.get("ids")!.split(",");
      return jsonResponse(Object.fromEntries(ids.filter((m) => this.prices[m]).map((m) => [m, this.prices[m]])));
    }
    if (url.host === "api.jup.ag" && url.pathname === "/tokens/v2/search") {
      const query = url.searchParams.get("query")!;
      const info = this.tokenInfo[query];
      return jsonResponse(info ? [{ id: query, ...info }] : []);
    }
    if (url.host === "api.jup.ag" && url.pathname.startsWith("/ultra/v1/holdings/")) {
      const tokens: Record<string, unknown[]> = {};
      for (const h of this.holdings) {
        (tokens[h.mint] ??= []).push({
          account: randomAddress(),
          amount: h.amount.toString(),
          decimals: h.decimals,
          programId: h.programId ?? PROGRAMS.token,
        });
      }
      return jsonResponse({ amount: this.solLamports.toString(), tokens });
    }
    return new Response("not found", { status: 404 });
  };
}

function toResponse(r: Reply): Response {
  return r instanceof Response ? r : jsonResponse(r);
}

export function testConfig(vars: Partial<Record<keyof Env, string>> = {}): Config {
  return loadConfig(vars as unknown as Env);
}

export function makeDeps(world: FakeWorld, store: MemoryStore, config: Config = testConfig(), now = () => 1_800_000_000_000): TradingDeps {
  return {
    config,
    jupiter: new JupiterClient(world.fetcher, undefined),
    rpc: new JupiterHoldings(world.fetcher, undefined),
    signer: world.wallet,
    store,
    now,
  };
}
