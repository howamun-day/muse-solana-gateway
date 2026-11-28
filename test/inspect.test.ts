import {
  createAssociatedTokenAccountInstruction,
  createBurnInstruction,
  createRecoverNestedInstruction,
  createRevokeInstruction,
} from "@solana/spl-token";
import { type PublicKey, type TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  type InspectOptions,
  PROGRAMS,
  TransactionRejected,
  inspectSwapTransaction,
} from "../src/solana/inspect";
import {
  JUP,
  JUP_DISC,
  type SwapTxOptions,
  buildSwapTx,
  buildTx,
  concat,
  encodeRouteArgs,
  ix,
  jupIx,
  key,
  lookupTable,
  randomAddress,
  randomKey,
  rawIx,
  routeV1,
  routeV2,
  sharedRouteV1,
  sharedRouteV2,
  u32le,
} from "./helpers";

const LAMPORTS = 1_000_000_000n;
const wallet = randomKey();
const WSOL = randomKey(); // wallet's wSOL ATA
const OUT = randomKey(); // wallet's ATA for the output mint
const IN_ATA = randomKey(); // wallet's ATA for the input mint
const OUT_MINT = randomAddress();
const IN_AMOUNT = 50_000_000n;
const OUT_AMOUNT = 123_456_789n;
const ARGS = { inAmount: IN_AMOUNT, quotedOut: OUT_AMOUNT, slippageBps: 300 };

const baseOpts = (over: Partial<InspectOptions> = {}): InspectOptions => ({
  wallet,
  allowedPrograms: new Set(DEFAULT_ALLOWED_PROGRAMS),
  outputMint: OUT_MINT,
  walletTokenAccounts: new Set([WSOL.toBase58(), OUT.toBase58(), IN_ATA.toBase58()]),
  outputTokenAccounts: new Set([OUT.toBase58()]),
  expectedInAmount: IN_AMOUNT,
  expectedOutAmount: OUT_AMOUNT,
  maxSlippageBps: 300,
  swapInputLamports: 0n,
  maxSolOverheadLamports: 10_000_000n, // 0.01 SOL
  maxPriorityFeeLamports: 2_000_000n, // 0.002 SOL
  ...over,
});

const route = (over: Partial<Parameters<typeof routeV2>[0]> = {}) =>
  routeV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS, ...over });
const shared = (over: Partial<Parameters<typeof sharedRouteV2>[0]> = {}, id?: number) =>
  sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS, ...over }, id);

const swapTx = (opts: Partial<SwapTxOptions> = {}) =>
  buildSwapTx(wallet, { wsolAccount: WSOL, outputAccount: OUT, outputMint: OUT_MINT, routeArgs: ARGS, ...opts });

const inspect = (tx: VersionedTransaction, over: Partial<InspectOptions> = {}) => inspectSwapTransaction(tx, baseOpts(over));

/** Inspect [...instructions, valid route], wallet as fee payer. */
const inspectIxs = (instructions: TransactionInstruction[], over: Partial<InspectOptions> = {}) =>
  inspect(buildTx({ payer: wallet, instructions: [...instructions, route()] }), over);

/** Inspect exactly `instructions` (no route appended). */
const inspectOnly = (instructions: TransactionInstruction[], over: Partial<InspectOptions> = {}, lookups: PublicKey[] = []) =>
  inspect(buildTx({ payer: wallet, instructions, lookupTables: lookups.length ? [lookupTable(lookups)] : undefined }), over);

const rejects = (fn: () => unknown, pattern: RegExp) => {
  expect(fn).toThrow(TransactionRejected);
  expect(fn).toThrow(pattern);
};

describe("allowed transactions", () => {
  it("accepts a Jupiter-like SOL -> token swap (real instruction layout)", () => {
    const input = LAMPORTS / 20n;
    const res = inspect(swapTx({ wrapLamports: input }), { swapInputLamports: input });
    expect(res.topLevelSolOutLamports).toBe(input);
    expect(res.routes).toEqual(["route_v2"]);
    expect(res.programs).toEqual(expect.arrayContaining([PROGRAMS.computeBudget, PROGRAMS.system, PROGRAMS.token, PROGRAMS.jupiterV6]));
    expect(res.priorityFeeLamports).toBe(300_000n); // 300k CU * 1 lamport/CU
  });

  it("accepts token -> SOL (output to the wSOL account) and legacy transactions", () => {
    expect(inspect(swapTx({ outputAccount: WSOL }), { outputTokenAccounts: new Set([WSOL.toBase58()]) }).topLevelSolOutLamports).toBe(0n);
    expect(() => inspect(swapTx({ legacy: true }))).not.toThrow();
  });

  it("survives a serialize/deserialize round trip", () => {
    const tx = VersionedTransaction.deserialize(swapTx({ wrapLamports: 1n }).serialize());
    expect(() => inspect(tx, { swapInputLamports: 1n })).not.toThrow();
  });

  it("accepts route_v2 and shared_accounts_route_v2 only", () => {
    expect(inspectOnly([route()]).routes).toEqual(["route_v2"]);
    expect(inspectOnly([shared()]).routes).toEqual(["shared_accounts_route_v2"]);
    for (const id of [0, 1, 255]) expect(inspectOnly([shared({}, id)]).routes).toEqual(["shared_accounts_route_v2"]);
  });

  it("accepts accounts and the destination mint loaded from a lookup table", () => {
    expect(() => inspectOnly([route()], {}, [key(OUT_MINT), randomKey()])).not.toThrow();
  });

  it("accepts memo, ATA create for the wallet, SyncNative and RequestHeapFrame", () => {
    expect(() =>
      inspectIxs([
        rawIx(PROGRAMS.memo, [], new TextEncoder().encode("hi")),
        rawIx(PROGRAMS.memoV1, [], [1]),
        createAssociatedTokenAccountInstruction(wallet, randomKey(), wallet, randomKey()),
        ix.ataCreateIdempotent(wallet, randomKey(), wallet, randomKey()),
        ix.syncNative(WSOL),
        ix.syncNative(WSOL, PROGRAMS.token2022),
        ix.heapFrame(256 * 1024),
      ]),
    ).not.toThrow();
  });

  it("accepts operator-allowlisted extra programs", () => {
    const extra = randomAddress();
    const ixs = [rawIx(extra, [wallet], [1, 2, 3])];
    rejects(() => inspectIxs(ixs), /not in the allowlist/);
    expect(() => inspectIxs(ixs, { allowedPrograms: new Set([...DEFAULT_ALLOWED_PROGRAMS, extra]) })).not.toThrow();
  });
});

describe("signer checks", () => {
  it("rejects when the wallet is not a signer", () => {
    const other = randomKey();
    rejects(() => inspect(buildSwapTx(other, { wsolAccount: WSOL, outputAccount: OUT, outputMint: OUT_MINT, routeArgs: ARGS })), /not a required signer/);
    // wallet present only as a non-signer account
    rejects(() => inspect(buildTx({ payer: other, instructions: [rawIx(PROGRAMS.memo, [wallet], [1]), route({ authority: other })] })), /not a required signer/);
  });

  it("accepts the wallet as a second signer", () => {
    const res = inspect(buildTx({ payer: randomKey(), instructions: [route()] }));
    expect(res.routes).toEqual(["route_v2"]);
  });
});

describe("Jupiter route checks", () => {
  it("rejects a transaction without a Jupiter route", () => {
    rejects(() => inspectOnly([ix.cuLimit(200_000), ix.cuPrice(1n), ix.closeAccount(WSOL, wallet, wallet)]), /does not contain a Jupiter route/);
    rejects(() => inspectOnly([rawIx(PROGRAMS.memo, [], [1])]), /does not contain a Jupiter route/);
  });

  it("rejects unknown, v1 and exact-out discriminators", () => {
    const a = { authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS };
    rejects(() => inspectOnly([routeV2(a, JUP_DISC.exactOutRouteV2)]), /unknown or unsupported Jupiter instruction/);
    rejects(() => inspectOnly([routeV1(a)]), /unknown or unsupported/);
    rejects(() => inspectOnly([sharedRouteV1(a)]), /unknown or unsupported/);
    for (const disc of [
      [150, 86, 71, 116, 167, 93, 14, 104], // route_with_token_ledger
      [230, 121, 143, 80, 119, 159, 106, 170], // shared_accounts_route_with_token_ledger
      [176, 209, 105, 168, 154, 125, 69, 62], // shared_accounts_exact_out_route
      [53, 96, 229, 202, 216, 187, 250, 24], // shared_accounts_exact_out_route_v2
      [1, 2, 3, 4, 5, 6, 7, 8],
    ]) {
      rejects(() => inspectOnly([jupIx(disc, 12, { 0: wallet, 1: wallet, 2: OUT, 5: OUT }, encodeRouteArgs(ARGS), wallet)]), /unknown or unsupported/);
    }
    rejects(() => inspectOnly([rawIx(JUP, [wallet], [])]), /unknown or unsupported/);
    rejects(() => inspectOnly([rawIx(JUP, [wallet], JUP_DISC.routeV2.slice(0, 7))]), /unknown or unsupported/);
    rejects(() => inspectOnly([route(), jupIx([9, 9, 9, 9, 9, 9, 9, 9], 4, {})]), /unknown or unsupported/);
  });

  it("allows at most one Jupiter route per transaction", () => {
    rejects(() => inspectOnly([route(), route()]), /more than one Jupiter route/);
    rejects(() => inspectOnly([route(), shared()]), /more than one/);
  });

  it("rejects when the authority is not the wallet", () => {
    const other = randomKey();
    rejects(() => inspectOnly([route({ authority: other })]), /authority is not the wallet/);
    rejects(() => inspectOnly([shared({ authority: other })]), /authority is not the wallet/);
  });

  it("requires the route's in_amount to equal the order's", () => {
    rejects(() => inspectOnly([route({ inAmount: IN_AMOUNT + 1n })]), /route spends 50000001, order says 50000000/);
    rejects(() => inspectOnly([route({ inAmount: IN_AMOUNT - 1n })]), /route spends/);
    rejects(() => inspectOnly([route({ inAmount: 2n ** 64n - 1n })]), /route spends/);
    rejects(() => inspectOnly([shared({ inAmount: IN_AMOUNT * 2n })]), /route spends/);
  });

  it("requires the route's quoted output to be at least the order's", () => {
    rejects(() => inspectOnly([route({ quotedOut: OUT_AMOUNT - 1n })]), /quotes 123456788, below the order's 123456789/);
    rejects(() => inspectOnly([route({ quotedOut: 0n })]), /below the order/);
    expect(() => inspectOnly([route({ quotedOut: OUT_AMOUNT + 1n })])).not.toThrow();
    rejects(() => inspectOnly([shared({ quotedOut: 1n })]), /below the order/);
  });

  it("requires the route's slippage to be within the cap", () => {
    expect(() => inspectOnly([route({ slippageBps: 0 })])).not.toThrow();
    rejects(() => inspectOnly([route({ slippageBps: 301 })]), /slippage 301bps exceeds max 300/);
    rejects(() => inspectOnly([route({ slippageBps: 10_000 })]), /exceeds max 300/);
    rejects(() => inspectOnly([route()], { maxSlippageBps: 299 }), /slippage 300bps exceeds max 299/);
    rejects(() => inspectOnly([shared({ slippageBps: 0xffff })]), /slippage 65535bps/);
  });

  it("rejects malformed (truncated) route args", () => {
    rejects(() => inspectOnly([jupIx(JUP_DISC.routeV2, 10, { 0: wallet, 2: OUT }, new Uint8Array(17), wallet)]), /malformed Jupiter route/);
    rejects(() => inspectOnly([jupIx(JUP_DISC.sharedAccountsRouteV2, 11, { 1: wallet, 5: OUT }, new Uint8Array(18), wallet)]), /malformed Jupiter route/);
    expect(() =>
      inspectOnly([jupIx(JUP_DISC.routeV2, 10, { 0: wallet, 2: OUT, 4: key(OUT_MINT), 7: JUP }, encodeRouteArgs(ARGS).subarray(0, 18), wallet)]),
    ).not.toThrow();
  });

  it("rejects output to anything but the wallet's output ATA", () => {
    rejects(() => inspectOnly([route({ dest: randomKey() })]), /output does not go to the wallet/);
    rejects(() => inspectOnly([shared({ dest: randomKey() })]), /output does not go/);
    rejects(() => inspectOnly([route({ dest: IN_ATA })]), /output does not go/); // input-mint ATA
    rejects(() => inspectOnly([route({ dest: wallet })]), /output does not go/); // the wallet itself
    rejects(() => inspectOnly([route()], {}, [OUT]), /output does not go/); // dest loaded from a lookup table
  });

  it("rejects output into an account the tx creates for the wallet (only derived output ATAs count)", () => {
    const fresh = randomKey();
    rejects(() => inspectOnly([ix.ataCreateIdempotent(wallet, fresh, wallet, key(OUT_MINT)), route({ dest: fresh })]), /output does not go/);
    const acct = randomKey();
    rejects(() => inspectOnly([ix.createAccount(wallet, acct, 2_039_280), ix.initAccount3(acct, key(OUT_MINT), wallet), route({ dest: acct })]), /output does not go/);
    expect(() => inspectOnly([ix.ataCreateIdempotent(wallet, OUT, wallet, key(OUT_MINT)), route()])).not.toThrow();
  });

  it("uses the optional destination when set, and falls back to userDest when it is None", () => {
    expect(() => inspectOnly([route({ dest: OUT })])).not.toThrow();
    rejects(() => inspectOnly([route({ dest: OUT, optionalDest: randomKey() })]), /output does not go/);
    expect(() => inspectOnly([route({ dest: randomKey(), optionalDest: OUT })])).not.toThrow();
    // too few accounts -> no destination
    rejects(() => inspectOnly([jupIx(JUP_DISC.routeV2, 5, { 0: wallet, 2: OUT, 4: key(OUT_MINT) }, encodeRouteArgs(ARGS), wallet)]), /output does not go/);
  });

  it("rejects a static destination mint that differs from the order's", () => {
    rejects(() => inspectOnly([route({ destMint: randomKey() })]), /output mint does not match/);
    rejects(() => inspectOnly([shared({ destMint: randomKey() })]), /output mint does not match/);
  });
});

describe("programs", () => {
  it("rejects unknown programs anywhere in the tx", () => {
    const evil = randomAddress();
    rejects(() => inspect(swapTx({ extra: [rawIx(evil, [wallet], [])] })), new RegExp(evil));
    for (const p of ["BPFLoaderUpgradeab1e11111111111111111111111", "Stake11111111111111111111111111111111111111", "AddressLookupTab1e1111111111111111111111111"]) {
      rejects(() => inspectIxs([rawIx(p, [wallet], [])]), /allowlist/);
    }
  });

  it("rejects a program id index that points into a lookup table", () => {
    const tx = buildTx({ payer: wallet, instructions: [rawIx(PROGRAMS.memo, [randomKey()], [1]), route()], lookupTables: [lookupTable([randomKey()])] });
    const msg = tx.message;
    msg.compiledInstructions[0]!.programIdIndex = msg.staticAccountKeys.length;
    rejects(() => inspect(tx), /not a static account key/);
  });
});

describe("SPL token instructions", () => {
  for (const [name, program] of [
    ["Token", PROGRAMS.token],
    ["Token-2022", PROGRAMS.token2022],
  ] as const) {
    describe(name, () => {
      const pid = key(program);
      const src = randomKey();
      const dst = randomKey();
      it("rejects Transfer (3), TransferChecked (12), Approve (4), SetAuthority (6)", () => {
        rejects(() => inspectIxs([ix.tokenTransfer(src, dst, wallet, 1_000_000n, program)]), /token instruction 3 is not allowed/);
        rejects(() => inspectIxs([ix.tokenTransferChecked(src, randomKey(), dst, wallet, program)]), /token instruction 12/);
        rejects(() => inspectIxs([ix.tokenApprove(src, dst, wallet, program)]), /token instruction 4/);
        rejects(() => inspectIxs([ix.tokenSetAuthority(src, wallet, randomKey(), program)]), /token instruction 6/);
      });
      it("rejects Burn, Revoke, empty data, unknown tags and extension instructions", () => {
        rejects(() => inspectIxs([createBurnInstruction(src, randomKey(), wallet, 1n, [], pid)]), /token instruction 8/);
        rejects(() => inspectIxs([createRevokeInstruction(src, wallet, [], pid)]), /token instruction 5/);
        for (const data of [[], [26, 1], [255], [3]]) {
          rejects(() => inspectIxs([rawIx(pid, [src, dst, wallet], data, [wallet])]), /token instruction/);
        }
      });
      it("allows CloseAccount only when rent returns to the wallet", () => {
        expect(() => inspectIxs([ix.closeAccount(src, wallet, wallet, program)])).not.toThrow();
        rejects(() => inspectIxs([ix.closeAccount(src, randomKey(), wallet, program)]), /CloseAccount must return rent/);
        rejects(() => inspectIxs([rawIx(pid, [src], [9])]), /token instruction 9/); // missing destination
        rejects(() => inspectOnly([ix.closeAccount(src, WSOL, wallet, program), route()], {}, [WSOL]), /CloseAccount must return rent/);
      });
      it("InitializeAccount (1) requires owner = wallet", () => {
        expect(() => inspectIxs([ix.initAccount(randomKey(), randomKey(), wallet, program)])).not.toThrow();
        rejects(() => inspectIxs([ix.initAccount(randomKey(), randomKey(), randomKey(), program)]), /initialized for the wallet/);
      });
      it("InitializeAccount2/3 (16/18) require data owner = wallet", () => {
        for (const make of [ix.initAccount2, ix.initAccount3]) {
          expect(() => inspectIxs([make(randomKey(), randomKey(), wallet, program)])).not.toThrow();
          rejects(() => inspectIxs([make(randomKey(), randomKey(), randomKey(), program)]), /initialized for the wallet/);
        }
        // truncated owner in data
        rejects(() => inspectIxs([rawIx(pid, [randomKey(), randomKey()], concat([18], wallet.toBytes().subarray(0, 31)))]), /token instruction 18/);
      });
    });
  }
});

describe("associated token program", () => {
  it("rejects ATA creation for an owner other than the wallet", () => {
    rejects(() => inspectIxs([ix.ataCreateIdempotent(wallet, randomKey(), randomKey(), randomKey())]), /created for the wallet/);
    rejects(() => inspectIxs([createAssociatedTokenAccountInstruction(wallet, randomKey(), randomKey(), randomKey())]), /for the wallet/);
  });

  it("rejects RecoverNested (2) and unknown instructions", () => {
    const recover = createRecoverNestedInstruction(randomKey(), randomKey(), randomKey(), randomKey(), randomKey(), wallet);
    rejects(() => inspectIxs([recover]), /associated token instruction 2/);
    rejects(() => inspectIxs([rawIx(PROGRAMS.associatedToken, [wallet], [3])]), /associated token instruction 3/);
  });
});

describe("System program", () => {
  const input = LAMPORTS / 10n;
  const overhead = 10_000_000n;

  it("allows wallet transfers to wallet accounts up to input + overhead", () => {
    expect(inspectIxs([ix.systemTransfer(wallet, WSOL, input + overhead)], { swapInputLamports: input }).topLevelSolOutLamports).toBe(input + overhead);
    expect(() => inspectIxs([ix.systemTransfer(wallet, wallet, 1n)])).not.toThrow();
    const fresh = randomKey();
    expect(() => inspectIxs([ix.systemTransfer(wallet, fresh, 1n), ix.initAccount3(fresh, key(OUT_MINT), wallet)])).not.toThrow();
  });

  it("rejects a wallet transfer to a non-wallet account even within the cap", () => {
    rejects(() => inspectIxs([ix.systemTransfer(wallet, randomKey(), 1n)], { swapInputLamports: input }), /not owned by the wallet/);
    // a wallet account loaded from a lookup table cannot be verified
    rejects(() => inspectOnly([ix.systemTransfer(wallet, WSOL, 1n), route()], {}, [WSOL]), /not owned by the wallet/);
  });

  it("rejects wallet transfers above input + overhead, summed across instructions", () => {
    rejects(() => inspectIxs([ix.systemTransfer(wallet, WSOL, input + overhead + 1n)], { swapInputLamports: input }), /SOL outflow/);
    rejects(() => inspectIxs([ix.systemTransfer(wallet, WSOL, input), ix.systemTransfer(wallet, OUT, overhead + 1n)], { swapInputLamports: input }), /SOL outflow/);
    rejects(() => inspectIxs([ix.systemTransfer(wallet, WSOL, overhead + 1n)]), /SOL outflow/);
  });

  it("does not count or restrict transfers funded by a different signer", () => {
    expect(inspectIxs([ix.systemTransfer(randomKey(), randomKey(), 50n * LAMPORTS)]).topLevelSolOutLamports).toBe(0n);
  });

  it("counts CreateAccount lamports and requires a token account initialized for the wallet", () => {
    const acct = randomKey();
    expect(inspectIxs([ix.createAccount(wallet, acct, 2_039_280), ix.initAccount3(acct, key(OUT_MINT), wallet)]).topLevelSolOutLamports).toBe(2_039_280n);
    rejects(() => inspectIxs([ix.createAccount(wallet, acct, Number(overhead) + 1), ix.initAccount(acct, key(OUT_MINT), wallet)]), /SOL outflow/);
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1)]), /not initialized for the wallet/);
    const a2 = randomKey();
    rejects(() => inspectIxs([ix.createAccount(wallet, a2, 1), ix.initAccount3(a2, key(OUT_MINT), randomKey())]), /initialized for the wallet/);
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1, PROGRAMS.system)]), /must be a token account/);
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1, randomAddress())]), /must be a token account/);
    // created account loaded from a lookup table
    const viaAlt = randomKey();
    const create = ix.createAccount(wallet, viaAlt, 1);
    create.keys[1]!.isSigner = false;
    rejects(() => inspectOnly([create, route()], {}, [viaAlt]), /must be a static key/);
  });

  it("counts CreateAccountWithSeed lamports and applies the same owner checks", () => {
    const acct = randomKey();
    const res = inspectIxs([ix.createAccountWithSeed(wallet, acct, wallet, "seed-of-some-length", 1_234_567), ix.initAccount(acct, key(OUT_MINT), wallet, PROGRAMS.token2022)]);
    expect(res.topLevelSolOutLamports).toBe(1_234_567n);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, acct, wallet, "x", 5e9), ix.initAccount3(acct, key(OUT_MINT), wallet)]), /SOL outflow/);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, randomKey(), wallet, "x", 1, randomAddress())]), /must be a token account/);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, randomKey(), wallet, "x", 1)]), /not initialized for the wallet/);
  });

  it("rejects malformed system instructions", () => {
    const sys = (data: Uint8Array | number[], accounts = [wallet, WSOL]) => rawIx(PROGRAMS.system, accounts, data, [wallet]);
    rejects(() => inspectIxs([sys(u32le(2))]), /malformed system instruction/); // transfer without lamports
    rejects(() => inspectIxs([sys(concat(u32le(0), new Uint8Array(10)))]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(3), new Uint8Array(30)))]), /malformed/);
    rejects(() => inspectIxs([sys([2, 0])]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(99), new Uint8Array(12)))]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(2), new Uint8Array(8)), [wallet])]), /malformed/); // missing recipient
  });

  it("rejects Assign and every other system instruction", () => {
    rejects(() => inspectIxs([ix.systemAssign(wallet, randomKey())]), /system instruction Assign is not allowed/);
    for (const tag of [4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      rejects(() => inspectIxs([rawIx(PROGRAMS.system, [wallet, WSOL, randomKey(), randomKey()], concat(u32le(tag), new Uint8Array(80)), [wallet])]), /system instruction \w+ is not allowed/);
    }
  });
});

describe("compute budget / priority fee", () => {
  it("rejects RequestUnits (0), malformed tag 4 and unknown tags", () => {
    rejects(() => inspectIxs([rawIx(PROGRAMS.computeBudget, [], concat([0], u32le(1), u32le(1)))]), /compute budget instruction RequestUnits is not allowed/);
    rejects(() => inspectIxs([rawIx(PROGRAMS.computeBudget, [], [4, 1])]), /compute budget instruction 4/);
    rejects(() => inspectIxs([rawIx(PROGRAMS.computeBudget, [], [9])]), /compute budget instruction 9/);
  });

  it("allows SetLoadedAccountsDataSizeLimit (4) without affecting the fee", () => {
    const r = inspectIxs([rawIx(PROGRAMS.computeBudget, [], concat([4], u32le(64 * 1024)))]);
    expect(r.programs).toContain(PROGRAMS.computeBudget);
  });

  it("rejects truncated limit/price instructions as TransactionRejected", () => {
    rejects(() => inspectIxs([rawIx(PROGRAMS.computeBudget, [], [2, 1])]), /compute budget instruction 2 is not allowed or malformed/);
    rejects(() => inspectIxs([rawIx(PROGRAMS.computeBudget, [], [3, 1, 2])]), /compute budget instruction 3 is not allowed or malformed/);
  });

  it("uses SetComputeUnitLimit x SetComputeUnitPrice", () => {
    expect(inspectIxs([ix.cuLimit(1_400_000), ix.cuPrice(1_428_571n)]).priorityFeeLamports).toBe(2_000_000n);
    rejects(() => inspectIxs([ix.cuLimit(1_400_000), ix.cuPrice(1_428_572n)]), /priority fee/);
    rejects(() => inspectIxs([ix.cuLimit(10_000), ix.cuPrice(1n << 50n)]), /priority fee/);
  });

  it("clamps the CU limit to 1.4M", () => {
    expect(inspectIxs([ix.cuLimit(0xffffffff), ix.cuPrice(1_000_000n)]).priorityFeeLamports).toBe(1_400_000n);
  });

  it("defaults to 200k CU per instruction when no limit instruction is present", () => {
    expect(inspectIxs([ix.cuPrice(1_000_000n), ix.closeAccount(WSOL, wallet, wallet)]).priorityFeeLamports).toBe(600_000n);
    rejects(() => inspectIxs([ix.cuPrice(5_000_000n), ix.closeAccount(WSOL, wallet, wallet)]), /priority fee/);
  });

  it("has no priority fee without a price instruction; respects custom caps", () => {
    expect(inspectIxs([ix.cuLimit(1_400_000)]).priorityFeeLamports).toBe(0n);
    rejects(() => inspect(swapTx(), { maxPriorityFeeLamports: 299_999n }), /exceeds cap 299999/);
  });
});
