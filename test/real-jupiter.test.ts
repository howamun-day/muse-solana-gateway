// Regression test against live Jupiter Swap V2 orders: the inspector must
// accept real transactions and still reject them when an expectation is off.

import { describe, expect, it } from "vitest";
import rawFixtures from "./fixtures/jupiter-v2-orders.json";
import { SOL_MINT } from "../src/config";
import { decodeBase58 } from "../src/solana/base58";
import { base64ToBytes } from "../src/solana/bytes";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  type InspectOptions,
  PROGRAMS,
  TOKEN_PROGRAMS,
  TransactionRejected,
  inspectSwapTransaction,
} from "../src/solana/inspect";
import { associatedTokenAddress } from "../src/solana/pda";
import { type ParsedTransaction, parseTransaction, signerIndex } from "../src/solana/transaction";
import { randomKey } from "./helpers";

interface Fixture {
  name: string;
  taker: string;
  inputMint: string;
  outputMint: string;
  order: { inAmount: string; outAmount: string; slippageBps: number; transaction: string };
}

const fixtures = rawFixtures as Fixture[];

async function atas(owner: string, mints: string[]): Promise<Set<string>> {
  const unique = [...new Set(mints)];
  return new Set(await Promise.all(unique.flatMap((m) => TOKEN_PROGRAMS.map((p) => associatedTokenAddress(owner, m, p)))));
}

async function setup(f: Fixture): Promise<{ tx: ParsedTransaction; opts: InspectOptions }> {
  const tx = parseTransaction(base64ToBytes(f.order.transaction));
  const opts: InspectOptions = {
    wallet: decodeBase58(f.taker),
    allowedPrograms: new Set(DEFAULT_ALLOWED_PROGRAMS),
    outputMint: f.outputMint,
    walletTokenAccounts: await atas(f.taker, [f.inputMint, f.outputMint, SOL_MINT]),
    outputTokenAccounts: await atas(f.taker, [f.outputMint]),
    expectedInAmount: BigInt(f.order.inAmount),
    expectedOutAmount: BigInt(f.order.outAmount),
    maxSlippageBps: 300,
    swapInputLamports: f.inputMint === SOL_MINT ? BigInt(f.order.inAmount) : 0n,
    maxSolOverheadLamports: 10_000_000n,
    maxPriorityFeeLamports: 2_000_000n,
  };
  return { tx, opts };
}

const expectRejected = (tx: ParsedTransaction, opts: InspectOptions, pattern: RegExp) => {
  expect(() => inspectSwapTransaction(tx, opts)).toThrow(TransactionRejected);
  expect(() => inspectSwapTransaction(tx, opts)).toThrow(pattern);
};

describe("real Jupiter Swap V2 orders", () => {
  it("has fixtures", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
  });

  for (const f of fixtures) {
    describe(f.name, () => {
      it("parses as an unsigned v0 transaction with the taker as fee payer", async () => {
        const { tx, opts } = await setup(f);
        expect(tx.version).toBe(0);
        expect(signerIndex(tx, opts.wallet)).toBe(0);
        expect(tx.signatures[0]).toEqual(new Uint8Array(64));
      });

      it("passes inspection", async () => {
        const { tx, opts } = await setup(f);
        const res = inspectSwapTransaction(tx, opts);
        expect(res.signerIndex).toBe(0);
        expect(res.routes).toHaveLength(1);
        expect(["route_v2", "shared_accounts_route_v2"]).toContain(res.routes[0]);
        expect(res.programs).toContain(PROGRAMS.jupiterV6);
        expect(res.topLevelSolOutLamports).toBeLessThanOrEqual(opts.swapInputLamports + opts.maxSolOverheadLamports);
        expect(res.priorityFeeLamports).toBeLessThanOrEqual(opts.maxPriorityFeeLamports);
        if (f.inputMint === SOL_MINT) expect(res.topLevelSolOutLamports).toBeGreaterThanOrEqual(BigInt(f.order.inAmount));
      });

      it("is rejected for a different taker", async () => {
        const { tx, opts } = await setup(f);
        expectRejected(tx, { ...opts, wallet: randomKey() }, /not a required signer/);
        // the other real taker is not a signer either
        const other = fixtures.find((x) => x.taker !== f.taker)!;
        expectRejected(tx, { ...opts, wallet: decodeBase58(other.taker) }, /not a required signer/);
      });

      it("is rejected when no output token account is known", async () => {
        const { tx, opts } = await setup(f);
        expectRejected(tx, { ...opts, outputTokenAccounts: new Set() }, /output does not go to the wallet/);
        // the input mint's ATAs are not acceptable outputs
        expectRejected(tx, { ...opts, outputTokenAccounts: await atas(f.taker, [f.inputMint]) }, /output does not go to the wallet/);
      });

      it("is rejected when the expected in_amount is off by one", async () => {
        const { tx, opts } = await setup(f);
        expectRejected(tx, { ...opts, expectedInAmount: opts.expectedInAmount + 1n }, /route spends/);
        expectRejected(tx, { ...opts, expectedInAmount: opts.expectedInAmount - 1n }, /route spends/);
      });

      it("is rejected when the expected quote is higher than the route's", async () => {
        const { tx, opts } = await setup(f);
        expectRejected(tx, { ...opts, expectedOutAmount: opts.expectedOutAmount + 1n }, /below the order/);
      });

      it("is rejected with maxSlippageBps 299", async () => {
        const { tx, opts } = await setup(f);
        expectRejected(tx, { ...opts, maxSlippageBps: 299 }, /slippage 300bps exceeds max 299/);
      });

      it("is rejected with a tighter priority fee cap or SOL overhead", async () => {
        const { tx, opts } = await setup(f);
        const res = inspectSwapTransaction(tx, opts);
        if (res.priorityFeeLamports > 0n) {
          expectRejected(tx, { ...opts, maxPriorityFeeLamports: res.priorityFeeLamports - 1n }, /priority fee/);
        }
        if (res.topLevelSolOutLamports > 0n) {
          expectRejected(tx, { ...opts, swapInputLamports: 0n, maxSolOverheadLamports: 0n }, /SOL outflow/);
        }
      });

      it("is rejected when the Jupiter program is not allowlisted", async () => {
        const { tx, opts } = await setup(f);
        const allowed = new Set(DEFAULT_ALLOWED_PROGRAMS.filter((p) => p !== PROGRAMS.jupiterV6));
        expectRejected(tx, { ...opts, allowedPrograms: allowed }, /not in the allowlist/);
      });
    });
  }
});
