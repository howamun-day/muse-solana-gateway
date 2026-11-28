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
  /** Percentage points (e.g. 1.5 means 1.5%). May arrive as a string. */
  priceImpact?: number | string;
  priceImpactPct?: number | string;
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

/** Jupiter reports price impact in percentage points; normalise to a number. */
export function priceImpactPct(order: JupiterOrder): number | undefined {
  const raw = order.priceImpact ?? order.priceImpactPct;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? Math.abs(n) : undefined;
}
