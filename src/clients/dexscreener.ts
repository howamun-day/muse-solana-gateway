import { type FetchLike, fetchJson } from "./http";

const BASE = "https://api.dexscreener.com";

export interface DexPair {
  chainId: string;
  dexId: string;
  url?: string;
  pairAddress: string;
  baseToken: { address: string; name?: string; symbol?: string };
  quoteToken: { address: string; name?: string; symbol?: string };
  priceNative?: string;
  priceUsd?: string;
  txns?: Record<string, { buys: number; sells: number }>;
  volume?: Record<string, number>;
  priceChange?: Record<string, number>;
  liquidity?: { usd?: number; base?: number; quote?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  boosts?: { active?: number };
  [key: string]: unknown;
}

export interface DexBoost {
  url?: string;
  chainId: string;
  tokenAddress: string;
  amount?: number;
  totalAmount?: number;
  description?: string;
  links?: unknown[];
  [key: string]: unknown;
}

export class DexScreenerClient {
  constructor(private readonly fetcher: FetchLike) {}

  private get<T>(path: string): Promise<T> {
    return fetchJson<T>(this.fetcher, "dexscreener", `${BASE}${path}`, {
      headers: { accept: "application/json" },
    });
  }

  /** All Solana pairs for a token, most liquid first. */
  async tokenPairs(mint: string): Promise<DexPair[]> {
    const pairs = await this.get<DexPair[]>(`/token-pairs/v1/solana/${encodeURIComponent(mint)}`);
    return (Array.isArray(pairs) ? pairs : []).sort(
      (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0),
    );
  }

  async search(q: string): Promise<DexPair[]> {
    const res = await this.get<{ pairs?: DexPair[] }>(`/latest/dex/search?q=${encodeURIComponent(q)}`);
    return (res.pairs ?? []).filter((p) => p.chainId === "solana");
  }

  /** kind: "latest" | "top" */
  async boosts(kind: "latest" | "top"): Promise<DexBoost[]> {
    const res = await this.get<DexBoost[]>(`/token-boosts/${kind}/v1`);
    return (Array.isArray(res) ? res : []).filter((b) => b.chainId === "solana");
  }

  async latestProfiles(): Promise<DexBoost[]> {
    const res = await this.get<DexBoost[]>("/token-profiles/latest/v1");
    return (Array.isArray(res) ? res : []).filter((b) => b.chainId === "solana");
  }
}
