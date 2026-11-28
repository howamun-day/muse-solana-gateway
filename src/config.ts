import { DEFAULT_ALLOWED_PROGRAMS, parseProgramList } from "./solana/inspect";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY3Ns5ATyBLB3Bu1";
export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Swaps into these mints reduce risk ("exits"); swaps into anything else are "buys". */
export const BASE_MINTS: ReadonlySet<string> = new Set([SOL_MINT, USDC_MINT, USDT_MINT]);

export const MINT_ALIASES: Readonly<Record<string, string>> = {
  SOL: SOL_MINT,
  WSOL: SOL_MINT,
  USDC: USDC_MINT,
  USDT: USDT_MINT,
};

export interface Env {
  LEDGER: DurableObjectNamespace<import("./ledger").Ledger>;
  RATE_LIMITER?: RateLimit;

  // Secrets (wrangler secret put ...)
  WALLET_SECRET_KEY: string;
  MUSE_API_TOKEN: string;
  ADMIN_API_TOKEN?: string;
  JUPITER_API_KEY?: string;
  SOLANA_RPC_URL?: string;

  // Vars (wrangler.jsonc "vars")
  TRADING_ENABLED?: string;
  MAX_BUY_USD?: string;
  DAILY_BUY_LIMIT_USD?: string;
  MAX_SLIPPAGE_BPS?: string;
  BASE_SWAP_MAX_SLIPPAGE_BPS?: string;
  DEFAULT_SLIPPAGE_BPS?: string;
  MAX_PRICE_IMPACT_PCT?: string;
  MIN_SOL_RESERVE?: string;
  MAX_SOL_OVERHEAD?: string;
  MAX_PRIORITY_FEE_SOL?: string;
  JUPITER_EXCLUDE_ROUTERS?: string;
  EXTRA_ALLOWED_PROGRAMS?: string;
  DENY_MINTS?: string;
  REPO_URL?: string;
}

export interface Config {
  tradingEnabled: boolean;
  maxBuyUsd: number;
  dailyBuyLimitUsd: number;
  maxSlippageBps: number;
  /** Tighter slippage cap for swaps between SOL/USDC/USDT. */
  baseSwapMaxSlippageBps: number;
  defaultSlippageBps: number;
  maxPriceImpactPct: number;
  minSolReserveLamports: bigint;
  maxSolOverheadLamports: bigint;
  maxPriorityFeeLamports: bigint;
  jupiterExcludeRouters: string;
  allowedPrograms: ReadonlySet<string>;
  denyMints: ReadonlySet<string>;
  /** Empty when unset: balances then come from Jupiter holdings. */
  rpcUrl: string | undefined;
  jupiterApiKey: string | undefined;
  repoUrl: string;
}

export function loadConfig(env: Env): Config {
  return {
    tradingEnabled: (env.TRADING_ENABLED ?? "true").toLowerCase() === "true",
    maxBuyUsd: num(env.MAX_BUY_USD, 10, "MAX_BUY_USD"),
    dailyBuyLimitUsd: num(env.DAILY_BUY_LIMIT_USD, 50, "DAILY_BUY_LIMIT_USD"),
    maxSlippageBps: int(env.MAX_SLIPPAGE_BPS, 1500, "MAX_SLIPPAGE_BPS"),
    baseSwapMaxSlippageBps: int(env.BASE_SWAP_MAX_SLIPPAGE_BPS, 100, "BASE_SWAP_MAX_SLIPPAGE_BPS"),
    defaultSlippageBps: int(env.DEFAULT_SLIPPAGE_BPS, 300, "DEFAULT_SLIPPAGE_BPS"),
    maxPriceImpactPct: num(env.MAX_PRICE_IMPACT_PCT, 5, "MAX_PRICE_IMPACT_PCT"),
    minSolReserveLamports: solToLamports(env.MIN_SOL_RESERVE ?? "0.02"),
    maxSolOverheadLamports: solToLamports(env.MAX_SOL_OVERHEAD ?? "0.01"),
    maxPriorityFeeLamports: solToLamports(env.MAX_PRIORITY_FEE_SOL ?? "0.002"),
    // Default to Jupiter's own Metis router: its on-chain program is known and
    // allowlisted, so every signed transaction can be inspected.
    jupiterExcludeRouters: env.JUPITER_EXCLUDE_ROUTERS ?? "jupiterz,dflow,okx",
    allowedPrograms: new Set([...DEFAULT_ALLOWED_PROGRAMS, ...parseProgramList(env.EXTRA_ALLOWED_PROGRAMS)]),
    denyMints: new Set(parseProgramList(env.DENY_MINTS)),
    rpcUrl: env.SOLANA_RPC_URL || undefined,
    jupiterApiKey: env.JUPITER_API_KEY || undefined,
    repoUrl: env.REPO_URL ?? "https://github.com/howamun-day/muse-solana-gateway",
  };
}

/** Public view of the limits (safe to show to the agent). */
export function describeLimits(c: Config) {
  return {
    tradingEnabled: c.tradingEnabled,
    maxBuyUsd: c.maxBuyUsd,
    dailyBuyLimitUsd: c.dailyBuyLimitUsd,
    maxSlippageBps: c.maxSlippageBps,
    baseSwapMaxSlippageBps: c.baseSwapMaxSlippageBps,
    defaultSlippageBps: c.defaultSlippageBps,
    maxPriceImpactPct: c.maxPriceImpactPct,
    minSolReserve: lamportsToSol(c.minSolReserveLamports),
    deniedMints: [...c.denyMints],
  };
}

function num(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`invalid ${name}`);
  return n;
}

function int(v: string | undefined, def: number, name: string): number {
  const n = num(v, def, name);
  if (!Number.isInteger(n)) throw new Error(`invalid ${name}`);
  return n;
}

/** Parse a decimal string into integer base units without floating point. */
export function decimalToAtomic(value: string, decimals: number): bigint {
  const s = value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid decimal amount: ${value}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`amount has more than ${decimals} decimal places`);
  return BigInt(whole! + frac.padEnd(decimals, "0"));
}

export function atomicToDecimal(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const s = (neg ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = decimals > 0 ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return (neg ? "-" : "") + whole + (frac ? `.${frac}` : "");
}

export function solToLamports(sol: string): bigint {
  return decimalToAtomic(sol, 9);
}

export function lamportsToSol(lamports: bigint): string {
  return atomicToDecimal(lamports, 9);
}
