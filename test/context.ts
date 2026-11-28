import { vi } from "vitest";
import { createClients } from "../src/clients";
import type { FetchLike } from "../src/clients/http";
import type { Config } from "../src/config";
import type { OpContext } from "../src/operations";
import type { SwapRequest } from "../src/trading";
import { testConfig } from "./fakes";
import { jsonResponse, randomAddress } from "./helpers";

export function fakeLedger() {
  return {
    quote: vi.fn(async (req: SwapRequest) => ({ allowed: true, echo: req })),
    swap: vi.fn(async (req: SwapRequest) => ({ status: "success", echo: req })),
    trades: vi.fn(async (limit: number) => [{ id: 1, limit }]),
    status: vi.fn(async () => ({ paused: false, dailyBuyUsedUsd: 12 })),
    setPaused: vi.fn(async (paused: boolean) => ({ paused })),
  };
}

export type FakeLedger = ReturnType<typeof fakeLedger>;

export const defaultFetcher: FetchLike = async () => jsonResponse({});

export function makeCtx(opts: { ledger?: FakeLedger; config?: Config; fetcher?: FetchLike; address?: string } = {}) {
  const ledger = opts.ledger ?? fakeLedger();
  const config = opts.config ?? testConfig();
  const address = opts.address ?? randomAddress();
  const ctx: OpContext = {
    config,
    clients: createClients(config, opts.fetcher ?? defaultFetcher),
    ledger: ledger as unknown as OpContext["ledger"],
    walletAddress: async () => address,
  };
  return { ctx, ledger, address };
}
