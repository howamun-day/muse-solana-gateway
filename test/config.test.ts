import { describe, expect, it } from "vitest";
import {
  type Env,
  atomicToDecimal,
  decimalToAtomic,
  describeLimits,
  lamportsToSol,
  loadConfig,
  solToLamports,
} from "../src/config";
import { DEFAULT_ALLOWED_PROGRAMS, PROGRAMS, parseProgramList } from "../src/solana/inspect";
import { randomAddress } from "./helpers";

const env = (vars: Partial<Record<keyof Env, string>> = {}) => vars as unknown as Env;

describe("decimalToAtomic", () => {
  it("converts decimals without floating point", () => {
    expect(decimalToAtomic("0", 9)).toBe(0n);
    expect(decimalToAtomic("1", 9)).toBe(1_000_000_000n);
    expect(decimalToAtomic("0.05", 9)).toBe(50_000_000n);
    expect(decimalToAtomic("0.000000001", 9)).toBe(1n);
    expect(decimalToAtomic(" 1.5 ", 6)).toBe(1_500_000n);
    expect(decimalToAtomic("123456789012345678901234567890", 0)).toBe(123456789012345678901234567890n);
    expect(decimalToAtomic("0.1", 1)).toBe(1n);
    expect(decimalToAtomic("007.10", 2)).toBe(710n);
  });

  it("rejects too many decimal places and malformed input", () => {
    expect(() => decimalToAtomic("0.0000000001", 9)).toThrow(/decimal places/);
    expect(() => decimalToAtomic("1.0", 0)).toThrow(/decimal places/);
    for (const bad of ["", "-1", "1e5", "1.", ".5", "1,5", "0x10", "NaN", "Infinity", "1 2", "+1"]) {
      expect(() => decimalToAtomic(bad, 9), bad).toThrow(/invalid decimal/);
    }
  });
});

describe("atomicToDecimal", () => {
  it("formats base units", () => {
    expect(atomicToDecimal(0n, 9)).toBe("0");
    expect(atomicToDecimal(0n, 0)).toBe("0");
    expect(atomicToDecimal(1n, 9)).toBe("0.000000001");
    expect(atomicToDecimal(1_500_000n, 6)).toBe("1.5");
    expect(atomicToDecimal(1_000_000n, 6)).toBe("1");
    expect(atomicToDecimal(42n, 0)).toBe("42");
    expect(atomicToDecimal(-1_500_000n, 6)).toBe("-1.5");
    expect(atomicToDecimal(123456789012345678901234567890n, 9)).toBe("123456789012345678901.23456789");
  });

  it("round-trips with decimalToAtomic", () => {
    for (const [s, d] of [["0.000001", 6], ["12.345", 9], ["99999999", 2], ["1", 0]] as const) {
      expect(atomicToDecimal(decimalToAtomic(s, d), d)).toBe(s);
    }
    expect(lamportsToSol(solToLamports("0.02"))).toBe("0.02");
  });
});

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(env());
    expect(c.tradingEnabled).toBe(true);
    expect(c.maxBuyUsd).toBe(10);
    expect(c.dailyBuyLimitUsd).toBe(50);
    expect(c.maxSlippageBps).toBe(1500);
    expect(c.baseSwapMaxSlippageBps).toBe(100);
    expect(describeLimits(c).baseSwapMaxSlippageBps).toBe(100);
    expect(c.defaultSlippageBps).toBe(300);
    expect(c.maxPriceImpactPct).toBe(5);
    expect(c.minSolReserveLamports).toBe(20_000_000n);
    expect(c.maxSolOverheadLamports).toBe(10_000_000n);
    expect(c.maxPriorityFeeLamports).toBe(2_000_000n);
    expect(c.jupiterExcludeRouters).toBe("jupiterz,dflow,okx");
    expect([...c.allowedPrograms].sort()).toEqual([...DEFAULT_ALLOWED_PROGRAMS].sort());
    expect(c.denyMints.size).toBe(0);
    expect(c.rpcUrl).toBeUndefined();
    expect(c.jupiterApiKey).toBeUndefined();
  });

  it("empty strings fall back to defaults", () => {
    const c = loadConfig(env({ MAX_BUY_USD: "", SOLANA_RPC_URL: "", JUPITER_API_KEY: "", EXTRA_ALLOWED_PROGRAMS: "", DENY_MINTS: "" }));
    expect(c.maxBuyUsd).toBe(10);
    expect(c.rpcUrl).toBeUndefined();
    expect(c.jupiterApiKey).toBeUndefined();
  });

  it("parses overrides", () => {
    const c = loadConfig(
      env({
        TRADING_ENABLED: "TRUE",
        MAX_BUY_USD: "2.5",
        DAILY_BUY_LIMIT_USD: "0",
        MAX_SLIPPAGE_BPS: "500",
        MIN_SOL_RESERVE: "0.1",
        MAX_PRIORITY_FEE_SOL: "0.0001",
        SOLANA_RPC_URL: "https://rpc.example",
        JUPITER_API_KEY: "k",
      }),
    );
    expect(c.tradingEnabled).toBe(true);
    expect(c.maxBuyUsd).toBe(2.5);
    expect(c.dailyBuyLimitUsd).toBe(0);
    expect(c.maxSlippageBps).toBe(500);
    expect(c.minSolReserveLamports).toBe(100_000_000n);
    expect(c.maxPriorityFeeLamports).toBe(100_000n);
    expect(c.rpcUrl).toBe("https://rpc.example");
    expect(c.jupiterApiKey).toBe("k");
  });

  it("only the string 'true' enables trading", () => {
    for (const v of ["false", "0", "1", "yes", "on", " true"]) {
      expect(loadConfig(env({ TRADING_ENABLED: v })).tradingEnabled, v).toBe(false);
    }
  });

  it("rejects invalid numeric values", () => {
    expect(() => loadConfig(env({ MAX_BUY_USD: "abc" }))).toThrow(/MAX_BUY_USD/);
    expect(() => loadConfig(env({ MAX_BUY_USD: "-1" }))).toThrow(/MAX_BUY_USD/);
    expect(() => loadConfig(env({ DAILY_BUY_LIMIT_USD: "Infinity" }))).toThrow(/DAILY_BUY_LIMIT_USD/);
    expect(() => loadConfig(env({ MAX_SLIPPAGE_BPS: "10.5" }))).toThrow(/MAX_SLIPPAGE_BPS/);
    expect(() => loadConfig(env({ DEFAULT_SLIPPAGE_BPS: "x" }))).toThrow(/DEFAULT_SLIPPAGE_BPS/);
    expect(() => loadConfig(env({ BASE_SWAP_MAX_SLIPPAGE_BPS: "1.5" }))).toThrow(/BASE_SWAP_MAX_SLIPPAGE_BPS/);
    expect(loadConfig(env({ BASE_SWAP_MAX_SLIPPAGE_BPS: "50" })).baseSwapMaxSlippageBps).toBe(50);
    expect(() => loadConfig(env({ MAX_PRICE_IMPACT_PCT: "NaN" }))).toThrow(/MAX_PRICE_IMPACT_PCT/);
    expect(() => loadConfig(env({ MIN_SOL_RESERVE: "-0.1" }))).toThrow();
    expect(() => loadConfig(env({ MAX_SOL_OVERHEAD: "0.0000000001" }))).toThrow();
    expect(() => loadConfig(env({ MAX_PRIORITY_FEE_SOL: "lots" }))).toThrow();
  });

  it("parses EXTRA_ALLOWED_PROGRAMS and DENY_MINTS", () => {
    const a = randomAddress();
    const b = randomAddress();
    const c = loadConfig(env({ EXTRA_ALLOWED_PROGRAMS: ` ${a}, ,${b} ,`, DENY_MINTS: b }));
    expect(c.allowedPrograms.has(a)).toBe(true);
    expect(c.allowedPrograms.has(b)).toBe(true);
    expect(c.allowedPrograms.has(PROGRAMS.jupiterV6)).toBe(true);
    expect(c.allowedPrograms.size).toBe(DEFAULT_ALLOWED_PROGRAMS.length + 2);
    expect([...c.denyMints]).toEqual([b]);
    expect(describeLimits(c).deniedMints).toEqual([b]);
    expect(describeLimits(c).minSolReserve).toBe("0.02");
  });

  it("rejects invalid program ids", () => {
    expect(() => loadConfig(env({ EXTRA_ALLOWED_PROGRAMS: "notbase58!" }))).toThrow();
    expect(() => loadConfig(env({ EXTRA_ALLOWED_PROGRAMS: "abc" }))).toThrow(/invalid program id/);
    expect(() => loadConfig(env({ DENY_MINTS: `${randomAddress()},xyz` }))).toThrow(/invalid program id/);
    expect(parseProgramList(undefined)).toEqual([]);
  });
});
