import { PROGRAMS } from "../solana/inspect";
import { type FetchLike, UpstreamError, fetchJson } from "./http";

export interface TokenBalance {
  mint: string;
  account: string;
  amount: bigint;
  decimals: number;
  uiAmount: string;
  programId: string;
}

interface RpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

interface ParsedTokenAccount {
  pubkey: string;
  account: {
    data: {
      parsed: {
        info: {
          mint: string;
          tokenAmount: { amount: string; decimals: number; uiAmountString: string };
        };
      };
    };
  };
}

export class SolanaRpc implements BalanceProvider {
  constructor(
    private readonly fetcher: FetchLike,
    private readonly url: string,
  ) {}

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetchJson<RpcResponse<T>>(this.fetcher, "solana-rpc", this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (res.error) throw new UpstreamError("solana-rpc", 200, res.error.message);
    return res.result as T;
  }

  async getBalance(address: string): Promise<bigint> {
    const r = await this.call<{ value: number }>("getBalance", [address, { commitment: "confirmed" }]);
    return BigInt(r.value);
  }

  /** SPL Token + Token-2022 balances held by `owner` (zero balances included). */
  async getTokenBalances(owner: string): Promise<TokenBalance[]> {
    const programs = [PROGRAMS.token, PROGRAMS.token2022];
    const results = await Promise.all(
      programs.map((programId) =>
        this.call<{ value: ParsedTokenAccount[] }>("getTokenAccountsByOwner", [
          owner,
          { programId },
          { encoding: "jsonParsed", commitment: "confirmed" },
        ]).then((r) => ({ programId, accounts: r.value })),
      ),
    );
    const out: TokenBalance[] = [];
    for (const { programId, accounts } of results) {
      for (const a of accounts) {
        const info = a.account.data.parsed.info;
        out.push({
          mint: info.mint,
          account: a.pubkey,
          amount: BigInt(info.tokenAmount.amount),
          decimals: info.tokenAmount.decimals,
          uiAmount: info.tokenAmount.uiAmountString,
          programId,
        });
      }
    }
    return out;
  }
}

/** What trading and wallet views need: native and SPL balances of an owner. */
export interface BalanceProvider {
  getBalance(address: string): Promise<bigint>;
  getTokenBalances(owner: string): Promise<TokenBalance[]>;
}

interface UltraHoldings {
  amount: string;
  tokens?: Record<
    string,
    { account: string; amount: string; uiAmountString?: string; decimals: number; programId: string }[]
  >;
}

/**
 * Fallback when no SOLANA_RPC_URL is configured: Jupiter's holdings endpoint.
 * It is deprecated upstream (Ultra API), so a real RPC is recommended.
 */
export class JupiterHoldings implements BalanceProvider {
  constructor(
    private readonly fetcher: FetchLike,
    private readonly apiKey: string | undefined,
  ) {}

  // Clients are created per request, so this only dedupes the SOL + token
  // lookups that one request makes for the same address.
  private readonly cache = new Map<string, Promise<UltraHoldings>>();

  private fetchHoldings(address: string): Promise<UltraHoldings> {
    let p = this.cache.get(address);
    if (!p) {
      p = this.load(address);
      this.cache.set(address, p);
      p.catch(() => this.cache.delete(address));
    }
    return p;
  }

  private load(address: string): Promise<UltraHoldings> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    return fetchJson<UltraHoldings>(
      this.fetcher,
      "jupiter-holdings",
      `https://api.jup.ag/ultra/v1/holdings/${encodeURIComponent(address)}`,
      { headers },
    );
  }

  async getBalance(address: string): Promise<bigint> {
    const h = await this.fetchHoldings(address);
    return BigInt(h.amount ?? "0");
  }

  async getTokenBalances(owner: string): Promise<TokenBalance[]> {
    const h = await this.fetchHoldings(owner);
    const out: TokenBalance[] = [];
    for (const [mint, accounts] of Object.entries(h.tokens ?? {})) {
      for (const a of accounts) {
        out.push({
          mint,
          account: a.account,
          amount: BigInt(a.amount),
          decimals: a.decimals,
          uiAmount: a.uiAmountString ?? a.amount,
          programId: a.programId,
        });
      }
    }
    return out;
  }
}
