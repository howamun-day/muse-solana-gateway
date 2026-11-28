import type { Config } from "../config";
import { DexScreenerClient } from "./dexscreener";
import type { FetchLike } from "./http";
import { JupiterClient } from "./jupiter";
import { type BalanceProvider, JupiterHoldings, SolanaRpc } from "./rpc";

export function createClients(config: Config, fetcher: FetchLike = (u, i) => fetch(u, i)) {
  return {
    jupiter: new JupiterClient(fetcher, config.jupiterApiKey),
    dex: new DexScreenerClient(fetcher),
    rpc: (config.rpcUrl
      ? new SolanaRpc(fetcher, config.rpcUrl)
      : new JupiterHoldings(fetcher, config.jupiterApiKey)) as BalanceProvider,
  };
}

export type Clients = ReturnType<typeof createClients>;
