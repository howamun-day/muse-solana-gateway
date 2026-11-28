import { type FetchLike, fetchJson } from "./http";

const BASE = "https://api.jup.ag";

export interface JupiterOrder {
  transaction: string | null;
  requestId: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold?: string;
  slippageBps?: number;
  /** Percent (e.g. 1.5 means 1.5%). */
  priceImpact?: number | string;
  /** Fraction (e.g. 0.015 means 1.5%), usually a string. */
  priceImpactPct?: number | string;
  inUsdValue?: number;
  outUsdValue?: number;
  router?: string;
  mode?: string;
  feeBps?: number;
  gasless?: boolean;
  routePlan?: unknown[];
  errorCode?: number;
  errorMessage?: string;
  error?: string;
  [key: string]: unknown;
}

export interface JupiterExecuteResult {
  status: "Success" | "Failed";
  signature?: string;
  code?: number;
  error?: string;
  totalInputAmount?: string;
  totalOutputAmount?: string;
  inputAmountResult?: string;
  outputAmountResult?: string;
  [key: string]: unknown;
}

export interface JupiterToken {
  id: string;
  name?: string;
  symbol?: string;
  decimals: number;
  tokenProgram?: string;
  usdPrice?: number;
  liquidity?: number;
  mcap?: number;
  fdv?: number;
  holderCount?: number;
  organicScore?: number;
  organicScoreLabel?: string;
  isVerified?: boolean;
  tags?: string[];
  audit?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface JupiterPrice {
  usdPrice: number;
  decimals?: number;
  priceChange24h?: number;
  blockId?: number;
}

export interface OrderParams {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  taker?: string;
  slippageBps: number;
  excludeRouters?: string;
}

export class JupiterClient {
  constructor(
    private readonly fetcher: FetchLike,
    private readonly apiKey: string | undefined,
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json", ...extra };
    if (this.apiKey) h["x-api-key"] = this.apiKey;
    return h;
  }

  private get<T>(path: string, params: Record<string, string | undefined>): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, v);
    const q = qs.toString();
    return fetchJson<T>(this.fetcher, "jupiter", `${BASE}${path}${q ? `?${q}` : ""}`, {
      headers: this.headers(),
    });
  }

  order(p: OrderParams): Promise<JupiterOrder> {
    return this.get<JupiterOrder>("/swap/v2/order", {
      inputMint: p.inputMint,
      outputMint: p.outputMint,
      amount: p.amount.toString(),
      taker: p.taker,
      slippageBps: String(p.slippageBps),
      excludeRouters: p.excludeRouters,
    });
  }

  execute(signedTransaction: string, requestId: string): Promise<JupiterExecuteResult> {
    return fetchJson<JupiterExecuteResult>(this.fetcher, "jupiter", `${BASE}/swap/v2/execute`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ signedTransaction, requestId }),
      timeoutMs: 60_000,
    });
  }

  /** Search by symbol, name or comma-separated mints (max 100). */
  searchTokens(query: string): Promise<JupiterToken[]> {
    return this.get<JupiterToken[]>("/tokens/v2/search", { query });
  }

  /** category: toptrending | toptraded | toporganicscore ; interval: 5m | 1h | 6h | 24h */
  topTokens(category: string, interval: string, limit: number): Promise<JupiterToken[]> {
    return this.get<JupiterToken[]>(`/tokens/v2/${category}/${interval}`, { limit: String(limit) });
  }

  recentTokens(): Promise<JupiterToken[]> {
    return this.get<JupiterToken[]>("/tokens/v2/recent", {});
  }

  /** Up to 50 mints. Tokens without recent trades may be missing from the result. */
  prices(mints: string[]): Promise<Record<string, JupiterPrice | null>> {
    return this.get<Record<string, JupiterPrice | null>>("/price/v3", { ids: mints.join(",") });
  }
}

/**
 * Price impact in percent (1.5 means 1.5%), as a non-negative number.
 * Swap V2 returns `priceImpact` in percent and `priceImpactPct` as a fraction
 * (e.g. priceImpact -0.0386 alongside priceImpactPct "-0.000386"); both
 * observed with a negative sign meaning a loss. The magnitude is used so the
 * cap is conservative regardless of sign convention.
 */
export function priceImpactPct(order: JupiterOrder): number | undefined {
  const toNum = (v: unknown) => {
    if (v === undefined || v === null || v === "") return undefined;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const pct = toNum(order.priceImpact);
  if (pct !== undefined) return Math.abs(pct);
  const fraction = toNum(order.priceImpactPct);
  return fraction !== undefined ? Math.abs(fraction * 100) : undefined;
}
