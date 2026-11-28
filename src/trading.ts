// Swap preparation, policy evaluation and execution. All decisions about
// *what* to trade come from the caller (Muse); this module only enforces the
// operator's hard limits and makes sure the signed transaction is safe.

import type { JupiterClient, JupiterOrder } from "./clients/jupiter";
import { priceImpactPct } from "./clients/jupiter";
import type { BalanceProvider } from "./clients/rpc";
import {
  BASE_MINTS,
  type Config,
  MINT_ALIASES,
  SOL_MINT,
  atomicToDecimal,
  decimalToAtomic,
  describeLimits,
} from "./config";
import { UpstreamError } from "./clients/http";
import { ApiError, badRequest, policyViolation } from "./errors";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAMS, TransactionRejected, inspectSwapTransaction } from "./solana/inspect";
import { type Signer, isSolanaAddress } from "./solana/keypair";

export interface SwapRequest {
  inputMint: string;
  outputMint: string;
  /** Exactly one of amount (base units), uiAmount (decimal) or percent (of balance). */
  amount?: string;
  uiAmount?: string;
  percent?: number;
  slippageBps?: number;
  /** Free-text rationale from the agent, stored with the trade. */
  reason?: string;
}

export type TradeKind = "buy" | "exit";
export type TradeStatus = "pending" | "success" | "failed" | "unknown";

export interface TradeRecord {
  id: number;
  createdAt: string;
  kind: TradeKind;
  status: TradeStatus;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  expectedOutAmount: string;
  outAmount: string | null;
  usdValue: number | null;
  priceImpactPct: number | null;
  slippageBps: number;
  signature: string | null;
  error: string | null;
  reason: string | null;
}

export interface NewTrade {
  kind: TradeKind;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  expectedOutAmount: string;
  usdValue: number | null;
  priceImpactPct: number | null;
  slippageBps: number;
  reason: string | null;
}

export interface TradeStore {
  isPaused(): boolean;
  /** USD value of all attempted buys (any status) created at or after `sinceMs`. */
  buyUsdSince(sinceMs: number): number;
  insert(trade: NewTrade, nowMs: number): number;
  finish(id: number, patch: { status: TradeStatus; outAmount?: string | null; signature?: string | null; error?: string | null }): void;
  list(limit: number): TradeRecord[];
}

export interface TradingDeps {
  config: Config;
  jupiter: JupiterClient;
  rpc: BalanceProvider;
  signer: Signer;
  store: TradeStore;
  now: () => number;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REASON_LENGTH = 1000;

interface ResolvedRequest {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  inputDecimals: number;
  balance: bigint;
  slippageBps: number;
  kind: TradeKind;
  reason: string | null;
  balanceShortfall: string | null;
}

export interface Evaluation {
  kind: TradeKind;
  usdValue: number | null;
  priceImpactPct: number | null;
  slippageBps: number;
  violations: string[];
  dailyBuyUsedUsd: number;
}

export function resolveMint(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "") throw badRequest(`${field} is required`);
  const alias = MINT_ALIASES[value.toUpperCase()];
  if (alias) return alias;
  if (!isSolanaAddress(value)) throw badRequest(`${field} is not a valid mint address or alias`);
  return value;
}

/**
 * Validate a swap request and resolve the input amount against the live
 * wallet balance. With `strictBalance` (execution) a shortfall throws; for
 * quotes it is reported in `balanceShortfall` so the agent can research
 * trades before funding the wallet.
 */
async function resolveRequest(deps: TradingDeps, req: SwapRequest, strictBalance: boolean): Promise<ResolvedRequest> {
  const { config } = deps;
  const inputMint = resolveMint(req.inputMint, "inputMint");
  const outputMint = resolveMint(req.outputMint, "outputMint");
  if (inputMint === outputMint) throw badRequest("inputMint and outputMint must differ");

  const given = [req.amount, req.uiAmount, req.percent].filter((v) => v !== undefined && v !== null);
  if (given.length !== 1) throw badRequest("provide exactly one of amount, uiAmount or percent");

  const baseToBase = BASE_MINTS.has(inputMint) && BASE_MINTS.has(outputMint);
  const slippageBps =
    req.slippageBps ?? (baseToBase ? Math.min(config.defaultSlippageBps, config.baseSwapMaxSlippageBps) : config.defaultSlippageBps);
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 10_000) {
    throw badRequest("slippageBps must be an integer between 1 and 10000");
  }

  let reason: string | null = null;
  if (req.reason !== undefined && req.reason !== null) {
    if (typeof req.reason !== "string") throw badRequest("reason must be a string");
    reason = req.reason.slice(0, MAX_REASON_LENGTH);
  }

  // Balance and decimals of the input token, straight from chain.
  let balance: bigint;
  let inputDecimals: number;
  if (inputMint === SOL_MINT) {
    const lamports = await deps.rpc.getBalance(deps.signer.address);
    balance = lamports > config.minSolReserveLamports ? lamports - config.minSolReserveLamports : 0n;
    inputDecimals = 9;
  } else {
    const accounts = (await deps.rpc.getTokenBalances(deps.signer.address)).filter((t) => t.mint === inputMint);
    balance = accounts.reduce((sum, t) => sum + t.amount, 0n);
    inputDecimals = accounts[0]?.decimals ?? -1;
    if (inputDecimals < 0 && !strictBalance) {
      const info = await deps.jupiter.searchTokens(inputMint).catch(() => []);
      inputDecimals = info.find((t) => t.id === inputMint)?.decimals ?? -1;
    }
    if (inputDecimals < 0) {
      throw new ApiError(422, "insufficient_balance", "wallet holds none of the input token");
    }
  }

  let amount: bigint;
  if (req.amount !== undefined) {
    if (typeof req.amount !== "string" || !/^\d+$/.test(req.amount)) {
      throw badRequest("amount must be a string of base units (integer)");
    }
    amount = BigInt(req.amount);
  } else if (req.uiAmount !== undefined) {
    if (typeof req.uiAmount !== "string") throw badRequest("uiAmount must be a decimal string");
    try {
      amount = decimalToAtomic(req.uiAmount, inputDecimals);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
  } else {
    const pct = req.percent;
    if (typeof pct !== "number" || !(pct > 0 && pct <= 100)) throw badRequest("percent must be in (0, 100]");
    // percent is applied in basis points to stay in integer math.
    amount = (balance * BigInt(Math.round(pct * 100))) / 10_000n;
  }

  if (amount <= 0n) {
    if (req.percent !== undefined) throw new ApiError(422, "insufficient_balance", "spendable balance of the input token is zero");
    throw badRequest("amount must be greater than zero");
  }
  let balanceShortfall: string | null = null;
  if (amount > balance) {
    const spendable = atomicToDecimal(balance, inputDecimals);
    const note = inputMint === SOL_MINT ? ` (after keeping ${atomicToDecimal(config.minSolReserveLamports, 9)} SOL reserved for fees)` : "";
    balanceShortfall = `amount exceeds spendable balance ${spendable}${note}`;
    if (strictBalance) throw new ApiError(422, "insufficient_balance", balanceShortfall);
  }

  const kind: TradeKind = BASE_MINTS.has(outputMint) ? "exit" : "buy";
  return { inputMint, outputMint, amount, inputDecimals, balance, slippageBps, kind, reason, balanceShortfall };
}

/** Jupiter answers 400 when it cannot route a pair (e.g. "Failed to get quotes"). */
async function getOrder(deps: TradingDeps, params: Parameters<JupiterClient["order"]>[0]): Promise<JupiterOrder> {
  try {
    return await deps.jupiter.order(params);
  } catch (err) {
    if (err instanceof UpstreamError && (err.status === 400 || err.status === 404)) {
      throw new ApiError(422, "no_route", `Jupiter could not route this swap: ${err.message}`);
    }
    throw err;
  }
}

/**
 * USD size of an order: the larger of the input and output valuations, so an
 * unpriced or mispriced side cannot make a buy look smaller than it is.
 * Prefers Jupiter's own valuation, falls back to the Price API.
 */
async function valueInUsd(deps: TradingDeps, order: JupiterOrder): Promise<number | null> {
  const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  const fromOrder = [order.inUsdValue, order.outUsdValue].filter(positive);
  if (fromOrder.length > 0) return Math.max(...fromOrder);
  try {
    const prices = await deps.jupiter.prices([order.inputMint, order.outputMint]);
    const side = (mint: string, amount: string): number | null => {
      const p = prices[mint];
      if (!p || typeof p.usdPrice !== "number" || typeof p.decimals !== "number") return null;
      const v = (Number(amount) / 10 ** p.decimals) * p.usdPrice;
      return positive(v) ? v : null;
    };
    const values = [side(order.inputMint, order.inAmount), side(order.outputMint, order.outAmount)].filter(
      (v): v is number => v !== null,
    );
    return values.length > 0 ? Math.max(...values) : null;
  } catch {
    return null;
  }
}

function evaluate(deps: TradingDeps, r: ResolvedRequest, order: JupiterOrder, usdValue: number | null): Evaluation {
  const { config, store } = deps;
  const violations: string[] = [];
  const impact = priceImpactPct(order) ?? null;
  const dailyBuyUsedUsd = store.buyUsdSince(deps.now() - DAY_MS);

  if (!config.tradingEnabled) violations.push("trading is disabled by the operator (TRADING_ENABLED=false)");
  if (store.isPaused()) violations.push("trading is paused by the operator");
  const baseToBase = BASE_MINTS.has(r.inputMint) && BASE_MINTS.has(r.outputMint);
  const slippageCap = baseToBase ? Math.min(config.maxSlippageBps, config.baseSwapMaxSlippageBps) : config.maxSlippageBps;
  if (r.slippageBps > slippageCap) {
    violations.push(`slippageBps ${r.slippageBps} exceeds max ${slippageCap}${baseToBase ? " for SOL/USDC/USDT swaps" : ""}`);
  }
  // Jupiter may pick its own slippage; the effective value must respect the cap too.
  if (typeof order.slippageBps === "number" && order.slippageBps > slippageCap) {
    violations.push(`Jupiter order slippage ${order.slippageBps}bps exceeds max ${slippageCap}`);
  }
  if (baseToBase) {
    if (impact === null) violations.push("Jupiter did not report price impact for this swap; refusing to trade blind");
    else if (impact > config.maxPriceImpactPct) {
      violations.push(`price impact ${impact.toFixed(2)}% exceeds max ${config.maxPriceImpactPct}%`);
    }
  }
  if (config.denyMints.has(r.outputMint)) violations.push("outputMint is on the operator deny list");

  if (r.kind === "buy") {
    if (usdValue === null) {
      violations.push("cannot determine USD value of this buy (no price for either side)");
    } else {
      if (usdValue > config.maxBuyUsd) {
        violations.push(`buy size $${usdValue.toFixed(2)} exceeds per-trade max $${config.maxBuyUsd}`);
      }
      if (dailyBuyUsedUsd + usdValue > config.dailyBuyLimitUsd) {
        violations.push(
          `24h buy volume would be $${(dailyBuyUsedUsd + usdValue).toFixed(2)}, over the limit $${config.dailyBuyLimitUsd}`,
        );
      }
    }
    if (impact === null) {
      violations.push("Jupiter did not report price impact for this buy; refusing to trade blind");
    } else if (impact > config.maxPriceImpactPct) {
      violations.push(`price impact ${impact.toFixed(2)}% exceeds max ${config.maxPriceImpactPct}%`);
    }
  }

  return { kind: r.kind, usdValue, priceImpactPct: impact, slippageBps: r.slippageBps, violations, dailyBuyUsedUsd };
}

function orderFailure(order: JupiterOrder): string | undefined {
  if (order.transaction) return undefined;
  return order.errorMessage ?? order.error ?? (order.errorCode !== undefined ? `Jupiter errorCode ${order.errorCode}` : "Jupiter returned no transaction");
}

function summarizeOrder(order: JupiterOrder) {
  return {
    inputMint: order.inputMint,
    outputMint: order.outputMint,
    inAmount: order.inAmount,
    outAmount: order.outAmount,
    minOutAmount: order.otherAmountThreshold ?? null,
    slippageBps: order.slippageBps ?? null,
    priceImpactPct: priceImpactPct(order) ?? null,
    router: order.router ?? null,
    feeBps: order.feeBps ?? null,
    routePlan: Array.isArray(order.routePlan)
      ? order.routePlan.map((s) => {
          const info = (s as { swapInfo?: { label?: string } }).swapInfo;
          return { label: info?.label ?? null, percent: (s as { percent?: number }).percent ?? null };
        })
      : [],
  };
}

/** Quote a swap and report whether the gateway policy would allow it. Never signs. */
export async function quoteSwap(deps: TradingDeps, req: SwapRequest) {
  const r = await resolveRequest(deps, req, false);
  const order = await getOrder(deps, {
    inputMint: r.inputMint,
    outputMint: r.outputMint,
    amount: r.amount,
    slippageBps: r.slippageBps,
    excludeRouters: deps.config.jupiterExcludeRouters,
  });
  const usdValue = await valueInUsd(deps, order);
  const ev = evaluate(deps, r, order, usdValue);
  if (r.balanceShortfall) ev.violations.push(r.balanceShortfall);
  return {
    allowed: ev.violations.length === 0,
    violations: ev.violations,
    kind: ev.kind,
    usdValue: ev.usdValue,
    quote: summarizeOrder(order),
    limits: { ...describeLimits(deps.config), dailyBuyUsedUsd: ev.dailyBuyUsedUsd },
  };
}

/** Fetch a fresh order for our wallet, enforce policy, inspect, sign and execute. */
export async function executeSwap(deps: TradingDeps, req: SwapRequest) {
  const { config, store, signer, jupiter } = deps;
  const r = await resolveRequest(deps, req, true);

  const order = await getOrder(deps, {
    inputMint: r.inputMint,
    outputMint: r.outputMint,
    amount: r.amount,
    taker: signer.address,
    slippageBps: r.slippageBps,
    excludeRouters: config.jupiterExcludeRouters,
  });
  const failure = orderFailure(order);
  if (failure) throw new ApiError(422, "no_route", `could not build swap: ${failure}`);

  // The order must be exactly what we asked for.
  if (order.inputMint !== r.inputMint || order.outputMint !== r.outputMint) {
    throw new ApiError(502, "order_mismatch", "Jupiter order mints do not match the request");
  }
  if (!/^\d+$/.test(order.inAmount) || BigInt(order.inAmount) > r.amount) {
    throw new ApiError(502, "order_mismatch", "Jupiter order input amount exceeds the request");
  }
  if (!/^\d+$/.test(order.outAmount)) {
    throw new ApiError(502, "order_mismatch", "Jupiter order output amount is malformed");
  }

  const usdValue = await valueInUsd(deps, order);
  const ev = evaluate(deps, r, order, usdValue);
  if (ev.violations.length > 0) throw policyViolation(ev.violations);

  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(order.transaction!, "base64"));
  } catch {
    throw new TransactionRejected("could not deserialize the Jupiter transaction");
  }
  const walletTokenAccounts = walletAtas(signer.publicKey, [r.inputMint, r.outputMint, SOL_MINT]);
  const outputTokenAccounts = walletAtas(signer.publicKey, [r.outputMint]);
  inspectSwapTransaction(tx, {
    wallet: signer.publicKey,
    outputMint: r.outputMint,
    walletTokenAccounts,
    outputTokenAccounts,
    expectedInAmount: BigInt(order.inAmount),
    expectedOutAmount: BigInt(order.outAmount),
    maxSlippageBps: r.slippageBps,
    allowedPrograms: config.allowedPrograms,
    swapInputLamports: r.inputMint === SOL_MINT ? BigInt(order.inAmount) : 0n,
    maxSolOverheadLamports: config.maxSolOverheadLamports,
    maxPriorityFeeLamports: config.maxPriorityFeeLamports,
  });
  // Partial signing: other signature slots (e.g. a market maker) stay as they are.
  signer.signTransaction(tx);
  const signed = Buffer.from(tx.serialize()).toString("base64");

  const id = store.insert(
    {
      kind: r.kind,
      inputMint: r.inputMint,
      outputMint: r.outputMint,
      inAmount: order.inAmount,
      expectedOutAmount: order.outAmount,
      usdValue,
      priceImpactPct: ev.priceImpactPct,
      slippageBps: r.slippageBps,
      reason: r.reason,
    },
    deps.now(),
  );

  let result;
  try {
    result = await jupiter.execute(signed, order.requestId);
  } catch (err) {
    // Outcome unknown: keep it counted against the daily limit.
    store.finish(id, { status: "unknown", error: err instanceof Error ? err.message.slice(0, 300) : "execute failed" });
    throw err;
  }

  const ok = result.status === "Success" && (result.code === undefined || result.code === 0);
  const outAmount = result.outputAmountResult ?? result.totalOutputAmount ?? null;
  store.finish(id, {
    status: ok ? "success" : "failed",
    signature: result.signature ?? null,
    outAmount: ok ? outAmount : null,
    error: ok ? null : (result.error ?? `execute failed with code ${result.code}`).slice(0, 300),
  });

  return {
    tradeId: id,
    status: ok ? "success" : "failed",
    signature: result.signature ?? null,
    explorerUrl: result.signature ? `https://solscan.io/tx/${result.signature}` : null,
    kind: r.kind,
    inputMint: r.inputMint,
    outputMint: r.outputMint,
    inAmount: result.inputAmountResult ?? order.inAmount,
    outAmount,
    expectedOutAmount: order.outAmount,
    usdValue,
    priceImpactPct: ev.priceImpactPct,
    error: ok ? null : (result.error ?? `code ${result.code}`),
  };
}

/** The wallet's associated token accounts for `mints` under both token programs. */
function walletAtas(owner: PublicKey, mints: string[]): Set<string> {
  const out = new Set<string>();
  for (const mint of new Set(mints)) {
    for (const program of TOKEN_PROGRAMS) {
      out.add(getAssociatedTokenAddressSync(new PublicKey(mint), owner, false, program).toBase58());
    }
  }
  return out;
}
