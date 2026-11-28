// Regression test against live Jupiter Swap V2 orders: the inspector must
// accept real transactions and still reject them when an expectation is off.

import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import rawFixtures from "./fixtures/jupiter-v2-orders.json";
import { SOL_MINT } from "../src/config";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  type InspectOptions,
  PROGRAMS,
  TOKEN_PROGRAMS,
  TransactionRejected,
  inspectSwapTransaction,
} from "../src/solana/inspect";
import { randomKey } from "./helpers";

interface Fixture {
  name: string;
  taker: string;
  inputMint: string;
  outputMint: string;
  order: { inAmount: string; outAmount: string; slippageBps: number; transaction: string };
}

const fixtures = rawFixtures as Fixture[];

/** ATAs under both token programs. allowOwnerOffCurve: one fixture taker is an off-curve (PDA) address. */
function atas(owner: string, mints: string[]): Set<string> {
  const out = new Set<string>();
  for (const mint of new Set(mints)) {
    for (const program of TOKEN_PROGRAMS) {
      out.add(getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, program).toBase58());
    }
  }
  return out;
}

function setup(f: Fixture): { tx: VersionedTransaction; opts: InspectOptions } {
  const tx = VersionedTransaction.deserialize(Buffer.from(f.order.transaction, "base64"));
  const opts: InspectOptions = {
    wallet: new PublicKey(f.taker),
    allowedPrograms: new Set(DEFAULT_ALLOWED_PROGRAMS),
    outputMint: f.outputMint,
    walletTokenAccounts: atas(f.taker, [f.inputMint, f.outputMint, SOL_MINT]),
    outputTokenAccounts: atas(f.taker, [f.outputMint]),
    expectedInAmount: BigInt(f.order.inAmount),
    expectedOutAmount: BigInt(f.order.outAmount),
    maxSlippageBps: 300,
    swapInputLamports: f.inputMint === SOL_MINT ? BigInt(f.order.inAmount) : 0n,
    maxSolOverheadLamports: 10_000_000n,
    maxPriorityFeeLamports: 2_000_000n,
  };
  return { tx, opts };
}

const expectRejected = (tx: VersionedTransaction, opts: InspectOptions, pattern: RegExp) => {
  expect(() => inspectSwapTransaction(tx, opts)).toThrow(TransactionRejected);
  expect(() => inspectSwapTransaction(tx, opts)).toThrow(pattern);
};

describe("real Jupiter Swap V2 orders", () => {
  it("has fixtures, including an off-curve taker", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(4);
    expect(fixtures.some((f) => !PublicKey.isOnCurve(new PublicKey(f.taker).toBytes()))).toBe(true);
  });

  for (const f of fixtures) {
    describe(f.name, () => {
      it("deserializes as an unsigned v0 transaction with the taker as fee payer", () => {
        const { tx, opts } = setup(f);
        expect(tx.version).toBe(0);
        expect(tx.message.staticAccountKeys[0]!.equals(opts.wallet)).toBe(true);
        expect(tx.signatures[0]).toEqual(new Uint8Array(64));
      });

      it("passes inspection", () => {
        const { tx, opts } = setup(f);
        const res = inspectSwapTransaction(tx, opts);
        expect(res.routes).toHaveLength(1);
        expect(["route_v2", "shared_accounts_route_v2"]).toContain(res.routes[0]);
        expect(res.programs).toContain(PROGRAMS.jupiterV6);
        expect(res.topLevelSolOutLamports).toBeLessThanOrEqual(opts.swapInputLamports + opts.maxSolOverheadLamports);
        expect(res.priorityFeeLamports).toBeLessThanOrEqual(opts.maxPriorityFeeLamports);
        if (f.inputMint === SOL_MINT) expect(res.topLevelSolOutLamports).toBeGreaterThanOrEqual(BigInt(f.order.inAmount));
      });

      it("is rejected for a different taker", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, wallet: randomKey() }, /not a required signer/);
        const other = fixtures.find((x) => x.taker !== f.taker)!;
        expectRejected(tx, { ...opts, wallet: new PublicKey(other.taker) }, /not a required signer/);
      });

      it("is rejected when no output token account is known", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, outputTokenAccounts: new Set() }, /output does not go to the wallet/);
        expectRejected(tx, { ...opts, outputTokenAccounts: atas(f.taker, [f.inputMint]) }, /output does not go to the wallet/);
      });

      it("is rejected when the expected in_amount is off by one", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, expectedInAmount: opts.expectedInAmount + 1n }, /route spends/);
        expectRejected(tx, { ...opts, expectedInAmount: opts.expectedInAmount - 1n }, /route spends/);
      });

      it("is rejected when the expected quote is higher than the route's", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, expectedOutAmount: opts.expectedOutAmount + 1n }, /below the order/);
      });

      it("is rejected with maxSlippageBps 299", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, maxSlippageBps: 299 }, /slippage 300bps exceeds max 299/);
      });

      it("is rejected with a tighter priority fee cap or SOL allowance", () => {
        const { tx, opts } = setup(f);
        const res = inspectSwapTransaction(tx, opts);
        if (res.priorityFeeLamports > 0n) expectRejected(tx, { ...opts, maxPriorityFeeLamports: res.priorityFeeLamports - 1n }, /priority fee/);
        if (res.topLevelSolOutLamports > 0n) expectRejected(tx, { ...opts, swapInputLamports: 0n, maxSolOverheadLamports: 0n }, /SOL outflow/);
      });

      it("is rejected when the Jupiter program is not allowlisted", () => {
        const { tx, opts } = setup(f);
        expectRejected(tx, { ...opts, allowedPrograms: new Set(DEFAULT_ALLOWED_PROGRAMS.filter((p) => p !== PROGRAMS.jupiterV6)) }, /not in the allowlist/);
      });

      it("still passes after the gateway's signing round trip", () => {
        const { tx, opts } = setup(f);
        const back = VersionedTransaction.deserialize(tx.serialize());
        expect(() => inspectSwapTransaction(back, opts)).not.toThrow();
      });
    });
  }
});
