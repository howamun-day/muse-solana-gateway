// Every capability the gateway exposes is defined once here and served as
// both a REST endpoint and an MCP tool. The OpenAPI document is generated from
// the same definitions, so docs cannot drift from behaviour.

import type { Clients } from "./clients";
import type { DexPair } from "./clients/dexscreener";
import type { JupiterToken } from "./clients/jupiter";
import { type Config, SOL_MINT, atomicToDecimal, describeLimits, lamportsToSol } from "./config";
import { badRequest } from "./errors";
import type { Ledger } from "./ledger";
import { type SwapRequest, resolveMint } from "./trading";

export interface OpContext {
  config: Config;
  clients: Clients;
  ledger: DurableObjectStub<Ledger>;
  walletAddress: () => Promise<string>;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, PropSchema>;
  required?: string[];
  additionalProperties?: false;
}

export interface PropSchema {
  type: "string" | "number" | "integer" | "boolean";
  description: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
}

export interface Operation {
  name: string;
  title: string;
  description: string;
  method: "GET" | "POST";
  path: string;
  /** True when the call can spend funds. */
  destructive?: boolean;
  input: JsonSchema;
  run(ctx: OpContext, args: Record<string, unknown>): Promise<unknown>;
}

const noArgs: JsonSchema = { type: "object", properties: {}, additionalProperties: false };

const swapInput: JsonSchema = {
  type: "object",
  properties: {
    inputMint: { type: "string", description: "Mint to sell. Aliases: SOL, USDC, USDT." },
    outputMint: { type: "string", description: "Mint to buy. Aliases: SOL, USDC, USDT." },
    amount: { type: "string", description: "Input amount in base units (integer string). Use exactly one of amount / uiAmount / percent." },
    uiAmount: { type: "string", description: 'Input amount as a decimal string in whole tokens, e.g. "0.05" SOL.' },
    percent: { type: "number", description: "Percent of the spendable input balance to sell (0-100]. For SOL the fee reserve is excluded.", minimum: 0, maximum: 100 },
    slippageBps: { type: "integer", description: "Max slippage in basis points. Defaults to the gateway default; capped by policy.", minimum: 1, maximum: 10000 },
    reason: { type: "string", description: "Your rationale for this trade (stored in the trade log, max 1000 chars)." },
  },
  required: ["inputMint", "outputMint"],
  additionalProperties: false,
};

export const operations: Operation[] = [
  {
    name: "get_wallet",
    title: "Wallet balances",
    description: "SOL and token balances of the trading wallet with USD values, read live from chain.",
    method: "GET",
    path: "/v1/wallet",
    input: {
      type: "object",
      properties: { includeZero: { type: "boolean", description: "Include empty token accounts.", default: false } },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const address = await ctx.walletAddress();
      const [lamports, tokens] = await Promise.all([
        ctx.clients.rpc.getBalance(address),
        ctx.clients.rpc.getTokenBalances(address),
      ]);
      const held = tokens.filter((t) => args.includeZero === true || t.amount > 0n);
      const byMint = new Map<string, { amount: bigint; decimals: number }>();
      for (const t of held) {
        const prev = byMint.get(t.mint);
        byMint.set(t.mint, { amount: (prev?.amount ?? 0n) + t.amount, decimals: t.decimals });
      }
      const mints = [...byMint.keys()];
      const [info, solPrice] = await Promise.all([
        mints.length ? ctx.clients.jupiter.searchTokens(mints.slice(0, 100).join(",")).catch(() => []) : Promise.resolve([]),
        ctx.clients.jupiter.prices([SOL_MINT]).then((p) => p[SOL_MINT]?.usdPrice ?? null).catch(() => null),
      ]);
      const infoByMint = new Map(info.map((t) => [t.id, t]));
      const sol = Number(lamportsToSol(lamports));
      const solUsd = solPrice !== null ? sol * solPrice : null;
      let total = solUsd ?? 0;
      const rows = mints.map((mint) => {
        const { amount, decimals } = byMint.get(mint)!;
        const t = infoByMint.get(mint);
        const uiAmount = atomicToDecimal(amount, decimals);
        const usdValue = typeof t?.usdPrice === "number" ? Number(uiAmount) * t.usdPrice : null;
        if (usdValue !== null) total += usdValue;
        return {
          mint,
          symbol: t?.symbol ?? null,
          name: t?.name ?? null,
          amount: amount.toString(),
          uiAmount,
          decimals,
          usdPrice: t?.usdPrice ?? null,
          usdValue,
        };
      });
      rows.sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0));
      return {
        address,
        explorerUrl: `https://solscan.io/account/${address}`,
        sol: {
          lamports: lamports.toString(),
          sol: lamportsToSol(lamports),
          usdPrice: solPrice,
          usdValue: solUsd,
          spendable: lamportsToSol(lamports > ctx.config.minSolReserveLamports ? lamports - ctx.config.minSolReserveLamports : 0n),
        },
        tokens: rows,
        totalUsd: total,
      };
    },
  },
  {
    name: "get_policy",
    title: "Gateway limits",
    description: "Operator-set trading limits, whether trading is paused, and how much of the 24h buy budget is used.",
    method: "GET",
    path: "/v1/policy",
    input: noArgs,
    async run(ctx) {
      const status = await ctx.ledger.status();
      const limits = describeLimits(ctx.config);
      return {
        ...limits,
        paused: status.paused,
        canTrade: limits.tradingEnabled && !status.paused,
        dailyBuyUsedUsd: status.dailyBuyUsedUsd,
        dailyBuyRemainingUsd: Math.max(0, limits.dailyBuyLimitUsd - status.dailyBuyUsedUsd),
        notes: [
          "Buys = swaps whose output is not SOL/USDC/USDT. Per-trade max and the 24h budget apply to buys only; failed buys also count toward the budget. The price-impact cap applies to buys and to SOL/USDC/USDT swaps.",
          "Exits (swaps into SOL/USDC/USDT) are not size-limited so you can always de-risk — except while trading is paused/disabled, which blocks every swap.",
          "The gateway cannot transfer or withdraw funds; it can only swap within this wallet.",
        ],
      };
    },
  },
  {
    name: "search_tokens",
    title: "Search tokens",
    description: "Search Solana tokens by symbol, name or mint (comma-separate up to 100 mints). Includes price, liquidity, market cap, holders, organic score, verification and audit flags.",
    method: "GET",
    path: "/v1/tokens/search",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol, name, or mint address(es)." },
        limit: { type: "integer", description: "Max results.", minimum: 1, maximum: 50, default: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tokens = await ctx.clients.jupiter.searchTokens(String(args.query));
      return { tokens: tokens.slice(0, num(args.limit, 20)).map(condenseToken) };
    },
  },
  {
    name: "get_token",
    title: "Token details",
    description: "Detailed view of one token: Jupiter metadata/audit/organic score plus its most liquid DEX pairs from DexScreener (price change, volume, buys/sells, liquidity, pair age).",
    method: "GET",
    path: "/v1/tokens/info",
    input: {
      type: "object",
      properties: { mint: { type: "string", description: "Token mint address." } },
      required: ["mint"],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const mint = resolveMint(args.mint, "mint");
      const [tokens, pairs] = await Promise.all([
        ctx.clients.jupiter.searchTokens(mint).catch(() => [] as JupiterToken[]),
        ctx.clients.dex.tokenPairs(mint).catch(() => [] as DexPair[]),
      ]);
      const token = tokens.find((t) => t.id === mint);
      return {
        mint,
        token: token ? condenseToken(token) : null,
        pairs: pairs.slice(0, 5).map(condensePair),
        links: { dexscreener: `https://dexscreener.com/solana/${mint}`, solscan: `https://solscan.io/token/${mint}` },
      };
    },
  },
  {
    name: "get_trending",
    title: "Trending tokens",
    description: "Jupiter token rankings: toptrending, toptraded or toporganicscore over 5m/1h/6h/24h.",
    method: "GET",
    path: "/v1/market/trending",
    input: {
      type: "object",
      properties: {
        category: { type: "string", description: "Ranking type.", enum: ["toptrending", "toptraded", "toporganicscore"], default: "toptrending" },
        interval: { type: "string", description: "Window.", enum: ["5m", "1h", "6h", "24h"], default: "1h" },
        limit: { type: "integer", description: "Max results.", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const category = str(args.category, "toptrending");
      const interval = str(args.interval, "1h");
      const limit = num(args.limit, 20);
      const tokens = await ctx.clients.jupiter.topTokens(category, interval, limit);
      return { category, interval, tokens: tokens.slice(0, limit).map(condenseToken) };
    },
  },
  {
    name: "get_new_tokens",
    title: "Newly listed tokens",
    description: "Tokens that most recently got their first pool (Jupiter recent). Very high risk; check audit and liquidity.",
    method: "GET",
    path: "/v1/market/new",
    input: {
      type: "object",
      properties: { limit: { type: "integer", description: "Max results.", minimum: 1, maximum: 100, default: 20 } },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tokens = await ctx.clients.jupiter.recentTokens();
      return { tokens: tokens.slice(0, num(args.limit, 20)).map(condenseToken) };
    },
  },
  {
    name: "get_boosted",
    title: "DexScreener boosted tokens",
    description: "Solana tokens with paid DexScreener boosts (latest or top), enriched with Jupiter market data. Boosts are paid promotion, not quality signals.",
    method: "GET",
    path: "/v1/market/boosted",
    input: {
      type: "object",
      properties: {
        kind: { type: "string", description: "latest = newest boosts, top = most boosted.", enum: ["latest", "top"], default: "top" },
        limit: { type: "integer", description: "Max results.", minimum: 1, maximum: 30, default: 15 },
      },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const kind = str(args.kind, "top") as "latest" | "top";
      const boosts = await ctx.clients.dex.boosts(kind);
      const seen = new Set<string>();
      const unique = boosts.filter((b) => !seen.has(b.tokenAddress) && seen.add(b.tokenAddress)).slice(0, num(args.limit, 15));
      const info = unique.length
        ? await ctx.clients.jupiter.searchTokens(unique.map((b) => b.tokenAddress).join(",")).catch(() => [] as JupiterToken[])
        : [];
      const byMint = new Map(info.map((t) => [t.id, t]));
      return {
        kind,
        tokens: unique.map((b) => {
          const t = byMint.get(b.tokenAddress);
          return {
            mint: b.tokenAddress,
            boostAmount: b.amount ?? null,
            boostTotal: b.totalAmount ?? null,
            description: typeof b.description === "string" ? b.description.slice(0, 280) : null,
            market: t ? condenseToken(t) : null,
          };
        }),
      };
    },
  },
  {
    name: "get_prices",
    title: "Token prices",
    description: "USD prices and 24h change for up to 50 mints (Jupiter Price API). Tokens with no recent trades may be missing.",
    method: "GET",
    path: "/v1/prices",
    input: {
      type: "object",
      properties: { mints: { type: "string", description: "Comma-separated mint addresses or aliases (SOL, USDC, USDT)." } },
      required: ["mints"],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const mints = String(args.mints).split(",").map((m) => m.trim()).filter(Boolean).map((m) => resolveMint(m, "mints"));
      if (mints.length === 0 || mints.length > 50) throw badRequest("mints must contain 1-50 entries");
      return { prices: await ctx.clients.jupiter.prices(mints) };
    },
  },
  {
    name: "quote_swap",
    title: "Quote a swap",
    description: "Get a Jupiter quote for a swap from the trading wallet and check it against gateway policy. Does not sign or send anything.",
    method: "POST",
    path: "/v1/quote",
    input: swapInput,
    async run(ctx, args) {
      return ctx.ledger.quote(args as unknown as SwapRequest);
    },
  },
  {
    name: "execute_swap",
    title: "Execute a swap",
    description: "Swap tokens in the trading wallet via Jupiter. Fetches a fresh order, enforces gateway policy, verifies the transaction, signs and lands it. Spends real funds.",
    method: "POST",
    path: "/v1/swap",
    destructive: true,
    input: swapInput,
    async run(ctx, args) {
      return ctx.ledger.swap(args as unknown as SwapRequest);
    },
  },
  {
    name: "get_trades",
    title: "Trade history",
    description: "Trades executed through the gateway (newest first), including your recorded reasons, status and signatures.",
    method: "GET",
    path: "/v1/trades",
    input: {
      type: "object",
      properties: { limit: { type: "integer", description: "Max rows.", minimum: 1, maximum: 200, default: 50 } },
      additionalProperties: false,
    },
    async run(ctx, args) {
      return { trades: await ctx.ledger.trades(num(args.limit, 50)) };
    },
  },
];

export const operationsByName = new Map(operations.map((o) => [o.name, o]));

/**
 * Validate and coerce raw arguments against an operation's schema. Query
 * strings arrive as strings, so numbers/booleans are coerced when `fromQuery`.
 */
export function validateArgs(schema: JsonSchema, raw: Record<string, unknown>, fromQuery: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(schema.properties, key)) throw badRequest(`unknown parameter: ${key}`);
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    let v = raw[key];
    if (v === undefined || v === null || v === "") {
      if (schema.required?.includes(key)) throw badRequest(`${key} is required`);
      if (prop.default !== undefined) out[key] = prop.default;
      continue;
    }
    if (fromQuery && typeof v === "string") {
      if (prop.type === "number" || prop.type === "integer") v = Number(v);
      else if (prop.type === "boolean") v = v === "true" ? true : v === "false" ? false : v;
    }
    switch (prop.type) {
      case "string":
        if (typeof v !== "string") throw badRequest(`${key} must be a string`);
        if (v.length > 2000) throw badRequest(`${key} is too long`);
        if (prop.enum && !prop.enum.includes(v)) throw badRequest(`${key} must be one of ${prop.enum.join(", ")}`);
        break;
      case "number":
      case "integer":
        if (typeof v !== "number" || !Number.isFinite(v)) throw badRequest(`${key} must be a number`);
        if (prop.type === "integer" && !Number.isInteger(v)) throw badRequest(`${key} must be an integer`);
        if (prop.minimum !== undefined && v < prop.minimum) throw badRequest(`${key} must be >= ${prop.minimum}`);
        if (prop.maximum !== undefined && v > prop.maximum) throw badRequest(`${key} must be <= ${prop.maximum}`);
        break;
      case "boolean":
        if (typeof v !== "boolean") throw badRequest(`${key} must be a boolean`);
        break;
    }
    out[key] = v;
  }
  return out;
}

function num(v: unknown, def: number): number {
  return typeof v === "number" ? v : def;
}

function str(v: unknown, def: string): string {
  return typeof v === "string" && v ? v : def;
}

function pickStats(s: unknown) {
  if (!s || typeof s !== "object") return null;
  const o = s as Record<string, unknown>;
  const keys = ["priceChange", "volumeChange", "liquidityChange", "buyVolume", "sellVolume", "numBuys", "numSells", "numTraders", "numNetBuyers"];
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

export function condenseToken(t: JupiterToken) {
  return {
    mint: t.id,
    symbol: t.symbol ?? null,
    name: t.name ?? null,
    decimals: t.decimals,
    usdPrice: t.usdPrice ?? null,
    mcap: t.mcap ?? null,
    fdv: t.fdv ?? null,
    liquidity: t.liquidity ?? null,
    holderCount: t.holderCount ?? null,
    organicScore: t.organicScore ?? null,
    organicScoreLabel: t.organicScoreLabel ?? null,
    isVerified: t.isVerified ?? null,
    tags: t.tags ?? [],
    audit: t.audit ?? null,
    createdAt: (t.createdAt as string | undefined) ?? null,
    launchpad: (t.launchpad as string | undefined) ?? null,
    stats5m: pickStats(t.stats5m),
    stats1h: pickStats(t.stats1h),
    stats24h: pickStats(t.stats24h),
  };
}

export function condensePair(p: DexPair) {
  return {
    dexId: p.dexId,
    pairAddress: p.pairAddress,
    url: p.url ?? null,
    quoteSymbol: p.quoteToken?.symbol ?? null,
    priceUsd: p.priceUsd ?? null,
    priceChange: p.priceChange ?? null,
    volume: p.volume ?? null,
    txns: p.txns ?? null,
    liquidityUsd: p.liquidity?.usd ?? null,
    fdv: p.fdv ?? null,
    marketCap: p.marketCap ?? null,
    pairCreatedAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
  };
}
