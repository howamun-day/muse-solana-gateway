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

export class SolanaRpc {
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
