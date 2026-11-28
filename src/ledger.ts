// Single Durable Object instance that owns all state-changing trade logic:
// it serializes swaps (so daily limits cannot be raced), keeps the trade log
// in SQLite, and holds the operator pause switch.

import { DurableObject } from "cloudflare:workers";
import { createClients } from "./clients";
import { type Env, loadConfig } from "./config";
import { toRemoteError } from "./errors";
import { getSigner } from "./signer";
import {
  DAY_MS,
  type NewTrade,
  type SwapRequest,
  type TradeRecord,
  type TradeStatus,
  type TradeStore,
  type TradingDeps,
  executeSwap,
  quoteSwap,
} from "./trading";

export const LEDGER_NAME = "main";

export class Ledger extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly store: TradeStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      input_mint TEXT NOT NULL,
      output_mint TEXT NOT NULL,
      in_amount TEXT NOT NULL,
      expected_out_amount TEXT NOT NULL,
      out_amount TEXT,
      usd_value REAL,
      price_impact_pct REAL,
      slippage_bps INTEGER NOT NULL,
      signature TEXT,
      error TEXT,
      reason TEXT
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS trades_created_at ON trades(created_at)");
    sql.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.store = sqlTradeStore(sql);
  }

  /** Run `fn` with no other swap in flight (outbound fetches do not block DO input). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async deps(): Promise<TradingDeps> {
    const config = loadConfig(this.env);
    const { jupiter, rpc } = createClients(config);
    return { config, jupiter, rpc, signer: await getSigner(this.env), store: this.store, now: Date.now };
  }

  async swap(req: SwapRequest) {
    try {
      return await this.exclusive(async () => {
        const result = await executeSwap(await this.deps(), req);
        console.log(JSON.stringify({ event: "swap", tradeId: result.tradeId, status: result.status, kind: result.kind, signature: result.signature }));
        return result;
      });
    } catch (err) {
      console.log(JSON.stringify({ event: "swap_error", message: err instanceof Error ? err.message.slice(0, 300) : "unknown" }));
      throw toRemoteError(err);
    }
  }

  async quote(req: SwapRequest) {
    try {
      return await quoteSwap(await this.deps(), req);
    } catch (err) {
      throw toRemoteError(err);
    }
  }

  trades(limit: number): TradeRecord[] {
    return this.store.list(limit);
  }

  status(): { paused: boolean; dailyBuyUsedUsd: number } {
    return { paused: this.store.isPaused(), dailyBuyUsedUsd: this.store.buyUsdSince(Date.now() - DAY_MS) };
  }

  setPaused(paused: boolean): { paused: boolean } {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      paused ? "1" : "0",
    );
    console.log(JSON.stringify({ event: paused ? "paused" : "resumed" }));
    return { paused };
  }
}

type Row = Record<string, SqlStorageValue>;

export function sqlTradeStore(sql: SqlStorage): TradeStore {
  return {
    isPaused() {
      const rows = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'paused'").toArray();
      return rows[0]?.value === "1";
    },
    buyUsdSince(sinceMs) {
      const row = sql
        .exec<{ total: number | null }>(
          // Failed buys still count: a reported failure can be ambiguous and the tx
          // may land later, so the budget errs on the side of caution.
          "SELECT SUM(usd_value) AS total FROM trades WHERE kind = 'buy' AND created_at >= ?",
          sinceMs,
        )
        .one();
      return row.total ?? 0;
    },
    insert(t: NewTrade, nowMs: number) {
      const row = sql
        .exec<{ id: number }>(
          `INSERT INTO trades (created_at, kind, status, input_mint, output_mint, in_amount, expected_out_amount, usd_value, price_impact_pct, slippage_bps, reason)
           VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          nowMs,
          t.kind,
          t.inputMint,
          t.outputMint,
          t.inAmount,
          t.expectedOutAmount,
          t.usdValue,
          t.priceImpactPct,
          t.slippageBps,
          t.reason,
        )
        .one();
      return row.id;
    },
    finish(id, patch: { status: TradeStatus; outAmount?: string | null; signature?: string | null; error?: string | null }) {
      sql.exec(
        "UPDATE trades SET status = ?, out_amount = ?, signature = ?, error = ? WHERE id = ?",
        patch.status,
        patch.outAmount ?? null,
        patch.signature ?? null,
        patch.error ?? null,
        id,
      );
    },
    list(limit) {
      return sql
        .exec<Row>("SELECT * FROM trades ORDER BY id DESC LIMIT ?", limit)
        .toArray()
        .map((r) => ({
          id: r.id as number,
          createdAt: new Date(r.created_at as number).toISOString(),
          kind: r.kind as TradeRecord["kind"],
          status: r.status as TradeStatus,
          inputMint: r.input_mint as string,
          outputMint: r.output_mint as string,
          inAmount: r.in_amount as string,
          expectedOutAmount: r.expected_out_amount as string,
          outAmount: (r.out_amount as string | null) ?? null,
          usdValue: (r.usd_value as number | null) ?? null,
          priceImpactPct: (r.price_impact_pct as number | null) ?? null,
          slippageBps: r.slippage_bps as number,
          signature: (r.signature as string | null) ?? null,
          error: (r.error as string | null) ?? null,
          reason: (r.reason as string | null) ?? null,
        }));
    },
  };
}
