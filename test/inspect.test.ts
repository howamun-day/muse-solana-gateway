import { describe, expect, it } from "vitest";
import { encodeBase58 } from "../src/solana/base58";
import {
  DEFAULT_ALLOWED_PROGRAMS,
  type InspectOptions,
  PROGRAMS,
  TransactionRejected,
  inspectSwapTransaction,
} from "../src/solana/inspect";
import { parseTransaction } from "../src/solana/transaction";
import {
  type Ix,
  JUP_DISC,
  type RawTx,
  type SwapTxOptions,
  buildSwapTx,
  buildTx,
  compile,
  concat,
  ix,
  jupIx,
  key,
  randomAddress,
  randomKey,
  routeV1,
  encodeRouteArgs,
  routeV2,
  serializeTx,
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
const b58 = encodeBase58;
const IN_AMOUNT = 50_000_000n;
const OUT_AMOUNT = 123_456_789n;
const ARGS = { inAmount: IN_AMOUNT, quotedOut: OUT_AMOUNT, slippageBps: 300 };

const baseOpts = (over: Partial<InspectOptions> = {}): InspectOptions => ({
  wallet,
  allowedPrograms: new Set(DEFAULT_ALLOWED_PROGRAMS),
  outputMint: OUT_MINT,
  walletTokenAccounts: new Set([b58(WSOL), b58(OUT), b58(IN_ATA)]),
  outputTokenAccounts: new Set([b58(OUT)]),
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

const swapTx = (opts: Partial<SwapTxOptions> = {}) =>
  buildSwapTx(wallet, { wsolAccount: WSOL, outputAccount: OUT, outputMint: OUT_MINT, routeArgs: ARGS, ...opts });

const inspectBytes = (bytes: Uint8Array, over: Partial<InspectOptions> = {}) =>
  inspectSwapTransaction(parseTransaction(bytes), baseOpts(over));

/** Inspect [...instructions, valid route] signed by `signers`. */
const inspectIxs = (instructions: Ix[], over: Partial<InspectOptions> = {}, signers: Uint8Array[] = [wallet]) =>
  inspectBytes(buildTx({ signers, instructions: [...instructions, route()], version: 0 }), over);

/** Inspect exactly `instructions` (no route appended). */
const inspectOnly = (instructions: Ix[], over: Partial<InspectOptions> = {}) =>
  inspectBytes(buildTx({ signers: [wallet], instructions, version: 0 }), over);

const rejects = (fn: () => unknown, pattern: RegExp) => {
  expect(fn).toThrow(TransactionRejected);
  expect(fn).toThrow(pattern);
};

describe("allowed transactions", () => {
  it("accepts a Jupiter-like SOL -> token swap (real instruction layout)", () => {
    const input = LAMPORTS / 20n;
    const res = inspectBytes(swapTx({ wrapLamports: input }), { swapInputLamports: input });
    expect(res.signerIndex).toBe(0);
    expect(res.topLevelSolOutLamports).toBe(input);
    expect(res.routes).toEqual(["route_v2"]);
    expect(res.programs).toEqual(expect.arrayContaining([PROGRAMS.computeBudget, PROGRAMS.system, PROGRAMS.token, PROGRAMS.jupiterV6]));
    // 300k CU * 1 lamport/CU
    expect(res.priorityFeeLamports).toBe(300_000n);
  });

  it("accepts token -> SOL (output to the wSOL account) and legacy transactions", () => {
    const res = inspectBytes(swapTx({ outputAccount: WSOL }), { outputTokenAccounts: new Set([b58(WSOL)]) });
    expect(res.topLevelSolOutLamports).toBe(0n);
    expect(() => inspectBytes(swapTx({ version: "legacy" }))).not.toThrow();
  });

  it("accepts route_v2 and shared_accounts_route_v2 only", () => {
    const a = { authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS };
    expect(inspectOnly([routeV2(a)]).routes).toEqual(["route_v2"]);
    expect(inspectOnly([sharedRouteV2(a)]).routes).toEqual(["shared_accounts_route_v2"]);
    expect(inspectOnly([sharedRouteV2(a, 255)]).routes).toEqual(["shared_accounts_route_v2"]);
  });

  it("rejects v1 and exact-out routes as unsupported", () => {
    const a = { authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS };
    rejects(() => inspectOnly([routeV2(a, JUP_DISC.exactOutRouteV2)]), /unknown or unsupported Jupiter instruction/);
    rejects(() => inspectOnly([routeV1(a)]), /unknown or unsupported/);
    rejects(() => inspectOnly([sharedRouteV1(a)]), /unknown or unsupported/);
    for (const disc of [
      [150, 86, 71, 116, 167, 93, 14, 104], // route_with_token_ledger
      [230, 121, 143, 80, 119, 159, 106, 170], // shared_accounts_route_with_token_ledger
      [176, 209, 105, 168, 154, 125, 69, 62], // shared_accounts_exact_out_route
      [53, 96, 229, 202, 216, 187, 250, 24], // shared_accounts_exact_out_route_v2
    ]) {
      rejects(() => inspectOnly([jupIx(disc, 12, { 0: wallet, 1: wallet, 2: OUT, 5: OUT })]), /unknown or unsupported/);
    }
  });

  it("accepts lookup-table references in non-program positions and destMint via lookup table", () => {
    const bytes = buildTx({
      signers: [wallet],
      instructions: [route({ destMint: 200 })],
      version: 0,
      lookups: [{ account: randomKey(), writable: [0, 1], readonly: [2] }],
    });
    expect(() => inspectBytes(bytes)).not.toThrow();
  });

  it("accepts memo, ATA create for the wallet, SyncNative, RequestHeapFrame and SetLoadedAccountsDataSizeLimit", () => {
    expect(() =>
      inspectIxs([
        { program: PROGRAMS.memo, data: new TextEncoder().encode("hi") },
        { program: PROGRAMS.memoV1, data: [1] },
        { program: PROGRAMS.associatedToken, accounts: [wallet, randomKey(), wallet, randomKey()], data: [] },
        { program: PROGRAMS.associatedToken, accounts: [wallet, randomKey(), wallet, randomKey()], data: [0] },
        ix.ataCreateIdempotent(wallet, randomKey(), wallet, randomKey()),
        ix.syncNative(WSOL),
        ix.syncNative(WSOL, PROGRAMS.token2022),
        { program: PROGRAMS.computeBudget, data: concat([1], u32le(256 * 1024)) },
        { program: PROGRAMS.computeBudget, data: concat([4], u32le(64 * 1024)) },
      ]),
    ).not.toThrow();
  });

  it("rejects route output into an account created for the wallet in the same tx (only derived output ATAs count)", () => {
    const fresh = randomKey();
    rejects(() => inspectOnly([ix.ataCreateIdempotent(wallet, fresh, wallet, key(OUT_MINT)), route({ dest: fresh })]), /output does not go/);
    const acct = randomKey();
    rejects(
      () => inspectOnly([ix.createAccount(wallet, acct, 2_039_280n), ix.initAccount3(acct, key(OUT_MINT), wallet), route({ dest: acct })]),
      /output does not go/,
    );
    // creating the real output ATA in the tx is fine
    expect(() => inspectOnly([ix.ataCreateIdempotent(wallet, OUT, wallet, key(OUT_MINT)), route()])).not.toThrow();
  });

  it("accepts operator-allowlisted extra programs", () => {
    const extra = randomAddress();
    const ixs = [{ program: extra, accounts: [wallet], data: [1, 2, 3] }];
    rejects(() => inspectIxs(ixs), /not in the allowlist/);
    expect(() => inspectIxs(ixs, { allowedPrograms: new Set([...DEFAULT_ALLOWED_PROGRAMS, extra]) })).not.toThrow();
  });
});

describe("signer checks", () => {
  it("rejects when the wallet is not a signer", () => {
    rejects(() => inspectBytes(buildSwapTx(randomKey(), { wsolAccount: WSOL, outputAccount: OUT, outputMint: OUT_MINT, routeArgs: ARGS })), /not a required signer/);
    const other = randomKey();
    rejects(() => inspectBytes(buildTx({ signers: [other], instructions: [route()], version: 0 })), /not a required signer/);
  });

  it("finds the wallet as a second signer", () => {
    const res = inspectBytes(buildTx({ signers: [randomKey(), wallet], instructions: [route()], version: 0 }));
    expect(res.signerIndex).toBe(1);
  });
});

describe("Jupiter route checks", () => {
  it("rejects a transaction without a Jupiter route", () => {
    rejects(() => inspectOnly([ix.cuLimit(200_000), ix.cuPrice(1n), ix.closeAccount(WSOL, wallet, wallet)]), /does not contain a Jupiter route/);
    rejects(() => inspectOnly([]), /does not contain a Jupiter route/);
  });

  it("rejects unknown Jupiter discriminators (incl. empty/short data)", () => {
    rejects(() => inspectOnly([jupIx([1, 2, 3, 4, 5, 6, 7, 8], 10, { 0: wallet, 2: OUT })]), /unknown or unsupported Jupiter instruction/);
    rejects(() => inspectOnly([{ program: PROGRAMS.jupiterV6, accounts: [wallet], data: [] }]), /unknown or unsupported Jupiter instruction/);
    rejects(() => inspectOnly([{ program: PROGRAMS.jupiterV6, accounts: [wallet], data: JUP_DISC.routeV2.slice(0, 7) }]), /unknown or unsupported Jupiter/);
    // a valid route followed by an unknown Jupiter instruction
    rejects(() => inspectOnly([route(), jupIx([9, 9, 9, 9, 9, 9, 9, 9], 4, {})]), /unknown or unsupported Jupiter instruction/);
  });

  it("rejects when the authority is not the wallet", () => {
    const other = randomKey();
    const signers = [wallet, other];
    rejects(() => inspectBytes(buildTx({ signers, instructions: [route({ authority: other })], version: 0 })), /authority is not the wallet/);
    rejects(
      () => inspectBytes(buildTx({ signers, instructions: [sharedRouteV2({ authority: other, dest: OUT, destMint: key(OUT_MINT), ...ARGS })], version: 0 })),
      /authority is not the wallet/,
    );
  });

  it("rejects output to an account that is not the wallet's output token account", () => {
    rejects(() => inspectOnly([route({ dest: randomKey() })]), /output does not go to the wallet/);
    rejects(() => inspectOnly([sharedRouteV2({ authority: wallet, dest: randomKey(), destMint: key(OUT_MINT), ...ARGS })]), /output does not go/);
    // the wallet's ATA for the INPUT mint is a wallet account, but not an output account
    rejects(() => inspectOnly([route({ dest: IN_ATA })]), /output does not go/);
    // dest via lookup table cannot be verified
    rejects(
      () =>
        inspectBytes(
          buildTx({ signers: [wallet], instructions: [route({ dest: 220 })], version: 0, lookups: [{ account: randomKey(), writable: [1], readonly: [] }] }),
        ),
      /output does not go/,
    );
    // output to the wallet address itself (not a token account)
    rejects(() => inspectOnly([route({ dest: wallet })]), /output does not go/);
  });

  it("uses the optional destination when set, and falls back to userDest when it is None", () => {
    // optional dest None (Jupiter program id) -> userDest = OUT: ok
    expect(() => inspectOnly([route({ dest: OUT })])).not.toThrow();
    // optional dest set to an attacker account overrides a good userDest
    rejects(() => inspectOnly([route({ dest: OUT, optionalDest: randomKey() })]), /output does not go/);
    // optional dest = OUT with a junk userDest: ok
    expect(() => inspectOnly([route({ dest: randomKey(), optionalDest: OUT })])).not.toThrow();
    // v1 route has the same behaviour
    // too few accounts -> no destination
    rejects(() => inspectOnly([jupIx(JUP_DISC.routeV2, 5, { 0: wallet, 2: OUT, 4: key(OUT_MINT) }, encodeRouteArgs(ARGS))]), /output does not go/);
  });

  it("rejects a static destination mint that differs from the order's output mint", () => {
    rejects(() => inspectOnly([route({ destMint: randomKey() })]), /output mint does not match/);
    rejects(() => inspectOnly([sharedRouteV2({ authority: wallet, dest: OUT, destMint: randomKey(), ...ARGS })]), /output mint does not match/);
  });

  it("allows at most one Jupiter route per transaction", () => {
    rejects(() => inspectOnly([route(), route()]), /more than one Jupiter route/);
    rejects(() => inspectOnly([route(), sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS })]), /more than one/);
  });

  it("requires the route's in_amount to equal the order's", () => {
    rejects(() => inspectOnly([route({ inAmount: IN_AMOUNT + 1n })]), /route spends 50000001, order says 50000000/);
    rejects(() => inspectOnly([route({ inAmount: IN_AMOUNT - 1n })]), /route spends/);
    rejects(() => inspectOnly([route({ inAmount: (1n << 64n) - 1n })]), /route spends/);
    rejects(
      () => inspectOnly([sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS, inAmount: IN_AMOUNT * 2n })]),
      /route spends/,
    );
  });

  it("requires the route's quoted output to be at least the order's", () => {
    rejects(() => inspectOnly([route({ quotedOut: OUT_AMOUNT - 1n })]), /quotes 123456788, below the order's 123456789/);
    rejects(() => inspectOnly([route({ quotedOut: 0n })]), /below the order/);
    expect(() => inspectOnly([route({ quotedOut: OUT_AMOUNT + 1n })])).not.toThrow();
    rejects(
      () => inspectOnly([sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS, quotedOut: 1n })]),
      /below the order/,
    );
  });

  it("requires the route's slippage to be within the cap", () => {
    expect(() => inspectOnly([route({ slippageBps: 300 })])).not.toThrow();
    expect(() => inspectOnly([route({ slippageBps: 0 })])).not.toThrow();
    rejects(() => inspectOnly([route({ slippageBps: 301 })]), /slippage 301bps exceeds max 300/);
    rejects(() => inspectOnly([route({ slippageBps: 10_000 })]), /exceeds max 300/);
    rejects(() => inspectOnly([route()], { maxSlippageBps: 299 }), /slippage 300bps exceeds max 299/);
    rejects(
      () => inspectOnly([sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS, slippageBps: 0xffff })]),
      /slippage 65535bps/,
    );
  });

  it("reads shared_accounts_route_v2 args after the id byte (not at offset 8)", () => {
    // if the parser used offset 8 for shared routes, in_amount would include the id byte and mismatch
    for (const id of [0, 1, 200]) {
      expect(() => inspectOnly([sharedRouteV2({ authority: wallet, dest: OUT, destMint: key(OUT_MINT), ...ARGS }, id)])).not.toThrow();
    }
  });

  it("rejects malformed (truncated) route args", () => {
    rejects(() => inspectOnly([jupIx(JUP_DISC.routeV2, 10, { 0: wallet, 2: OUT }, new Uint8Array(17))]), /malformed Jupiter route/);
    rejects(() => inspectOnly([jupIx(JUP_DISC.sharedAccountsRouteV2, 11, { 1: wallet, 5: OUT }, new Uint8Array(18))]), /malformed Jupiter route/);
    // exactly 18 bytes of args is enough for route_v2
    expect(() =>
      inspectOnly([jupIx(JUP_DISC.routeV2, 10, { 0: wallet, 2: OUT, 4: key(OUT_MINT), 7: key(PROGRAMS.jupiterV6) }, encodeRouteArgs(ARGS).subarray(0, 18))]),
    ).not.toThrow();
  });
});

describe("programs", () => {
  it("rejects unknown programs anywhere in the tx", () => {
    const evil = randomAddress();
    rejects(() => inspectBytes(swapTx({ extra: [{ program: evil, accounts: [wallet] }] })), new RegExp(evil));
    for (const p of ["BPFLoaderUpgradeab1e11111111111111111111111", "Stake11111111111111111111111111111111111111", "AddressLookupTab1e1111111111111111111111111"]) {
      rejects(() => inspectIxs([{ program: p, accounts: [wallet] }]), /allowlist/);
    }
  });

  it("rejects a program id index that points beyond the static keys", () => {
    const raw = compile({ signers: [wallet], instructions: [route()], version: 0 });
    const bad: RawTx = {
      ...raw,
      instructions: [...raw.instructions, { programIdIndex: raw.keys.length, accounts: [0], data: [] }],
      lookups: [{ account: randomKey(), writable: [], readonly: [0] }],
    };
    rejects(() => inspectBytes(serializeTx(bad)), /not a static account key/);
    rejects(() => inspectBytes(serializeTx({ ...bad, instructions: [{ programIdIndex: 255, accounts: [], data: [] }] })), /not a static account key/);
  });
});

describe("SPL token instructions", () => {
  for (const [name, program] of [
    ["Token", PROGRAMS.token],
    ["Token-2022", PROGRAMS.token2022],
  ] as const) {
    describe(name, () => {
      const src = randomKey();
      const dst = randomKey();
      it("rejects Transfer (3), TransferChecked (12), Approve (4), SetAuthority (6)", () => {
        rejects(() => inspectIxs([ix.tokenTransfer(src, dst, wallet, 1_000_000n, program)]), /token instruction 3/);
        rejects(() => inspectIxs([ix.tokenTransferChecked(src, randomKey(), dst, wallet, program)]), /token instruction 12/);
        rejects(() => inspectIxs([ix.tokenApprove(src, dst, wallet, program)]), /token instruction 4/);
        rejects(() => inspectIxs([ix.tokenSetAuthority(src, wallet, randomKey(), program)]), /token instruction 6/);
      });
      it("rejects Burn, ApproveChecked, Revoke, MintTo, empty data and extension prefixes", () => {
        for (const data of [[8], [13], [5], [7], [], [26, 1], [255]]) {
          rejects(() => inspectIxs([{ program, accounts: [src, wallet], data }]), /token instruction/);
        }
      });
      it("allows CloseAccount only when rent returns to the wallet", () => {
        expect(() => inspectIxs([ix.closeAccount(src, wallet, wallet, program)])).not.toThrow();
        rejects(() => inspectIxs([ix.closeAccount(src, randomKey(), wallet, program)]), /CloseAccount/);
        rejects(() => inspectIxs([{ program, accounts: [src], data: [9] }]), /CloseAccount/);
      });
      it("InitializeAccount (1) requires owner accounts[2] = wallet", () => {
        expect(() => inspectIxs([ix.initAccount(randomKey(), randomKey(), wallet, program)])).not.toThrow();
        rejects(() => inspectIxs([ix.initAccount(randomKey(), randomKey(), randomKey(), program)]), /initialized for the wallet/);
      });
      it("InitializeAccount2/3 (16/18) require data owner = wallet", () => {
        for (const tag of [16, 18] as const) {
          expect(() => inspectIxs([ix.initAccount3(randomKey(), randomKey(), wallet, tag, program)])).not.toThrow();
          rejects(() => inspectIxs([ix.initAccount3(randomKey(), randomKey(), randomKey(), tag, program)]), /initialized for the wallet/);
          rejects(() => inspectIxs([{ program, accounts: [randomKey(), randomKey()], data: concat([tag], wallet.subarray(0, 31)) }]), /initialized for the wallet/);
        }
      });
    });
  }
});

describe("associated token program", () => {
  it("rejects ATA creation for an owner other than the wallet", () => {
    rejects(() => inspectIxs([ix.ataCreateIdempotent(wallet, randomKey(), randomKey(), randomKey())]), /created for the wallet/);
    rejects(() => inspectIxs([{ program: PROGRAMS.associatedToken, accounts: [wallet, randomKey(), randomKey(), randomKey()], data: [] }]), /for the wallet/);
  });

  it("rejects RecoverNested (2) and unknown instructions", () => {
    rejects(() => inspectIxs([ix.ataRecoverNested(wallet)]), /associated token instruction 2/);
    rejects(() => inspectIxs([{ program: PROGRAMS.associatedToken, accounts: [wallet], data: [3] }]), /associated token instruction 3/);
  });
});

describe("System program", () => {
  const input = LAMPORTS / 10n;
  const overhead = 10_000_000n;

  it("allows wallet transfers to wallet token accounts up to input + overhead", () => {
    const res = inspectIxs([ix.systemTransfer(wallet, WSOL, input + overhead)], { swapInputLamports: input });
    expect(res.topLevelSolOutLamports).toBe(input + overhead);
    // to the wallet itself or an account initialized for the wallet in this tx
    const fresh = randomKey();
    expect(() => inspectIxs([ix.systemTransfer(wallet, wallet, 1n)])).not.toThrow();
    expect(() => inspectIxs([ix.systemTransfer(wallet, fresh, 1n), ix.initAccount3(fresh, key(OUT_MINT), wallet)])).not.toThrow();
  });

  it("rejects a wallet transfer to a non-wallet account even within the cap", () => {
    rejects(() => inspectIxs([ix.systemTransfer(wallet, randomKey(), 1n)], { swapInputLamports: input }), /not owned by the wallet/);
    rejects(
      () =>
        inspectBytes(
          buildTx({
            signers: [wallet],
            instructions: [ix.systemTransfer(wallet, 230, 1n), route()],
            version: 0,
            lookups: [{ account: randomKey(), writable: [1], readonly: [] }],
          }),
        ),
      /not owned by the wallet/,
    );
  });

  it("rejects wallet transfers above input + overhead, summed across instructions", () => {
    rejects(() => inspectIxs([ix.systemTransfer(wallet, WSOL, input + overhead + 1n)], { swapInputLamports: input }), /SOL outflow/);
    rejects(
      () => inspectIxs([ix.systemTransfer(wallet, WSOL, input), ix.systemTransfer(wallet, OUT, overhead + 1n)], { swapInputLamports: input }),
      /SOL outflow/,
    );
    rejects(() => inspectIxs([ix.systemTransfer(wallet, WSOL, overhead + 1n)]), /SOL outflow/);
  });

  it("does not count or restrict transfers funded by a different signer", () => {
    const other = randomKey();
    const res = inspectIxs([ix.systemTransfer(other, randomKey(), 50n * LAMPORTS)], {}, [wallet, other]);
    expect(res.topLevelSolOutLamports).toBe(0n);
  });

  it("counts CreateAccount lamports and requires a token account initialized for the wallet", () => {
    const acct = randomKey();
    const res = inspectIxs([ix.createAccount(wallet, acct, 2_039_280n), ix.initAccount3(acct, key(OUT_MINT), wallet)]);
    expect(res.topLevelSolOutLamports).toBe(2_039_280n);
    rejects(() => inspectIxs([ix.createAccount(wallet, acct, overhead + 1n), ix.initAccount(acct, key(OUT_MINT), wallet)]), /SOL outflow/);
    // not initialized at all
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1n)]), /not initialized for the wallet/);
    // initialized for someone else
    const a2 = randomKey();
    rejects(() => inspectIxs([ix.createAccount(wallet, a2, 1n), ix.initAccount3(a2, key(OUT_MINT), randomKey())]), /initialized for the wallet/);
    // owner program is not a token program
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1n, PROGRAMS.system)]), /must be a token account/);
    rejects(() => inspectIxs([ix.createAccount(wallet, randomKey(), 1n, randomAddress())]), /must be a token account/);
    // created account via lookup table
    rejects(
      () =>
        inspectBytes(
          buildTx({
            signers: [wallet],
            instructions: [ix.createAccount(wallet, 240, 1n), route()],
            version: 0,
            lookups: [{ account: randomKey(), writable: [1], readonly: [] }],
          }),
        ),
      /must be a static key/,
    );
  });

  it("counts CreateAccountWithSeed lamports and applies the same owner checks", () => {
    const acct = randomKey();
    const res = inspectIxs([
      ix.createAccountWithSeed(wallet, acct, wallet, "seed-of-some-length", 1_234_567n),
      ix.initAccount(acct, key(OUT_MINT), wallet, PROGRAMS.token2022),
    ]);
    expect(res.topLevelSolOutLamports).toBe(1_234_567n);
    const a0 = randomKey();
    expect(inspectIxs([ix.createAccountWithSeed(wallet, a0, wallet, "", 7n), ix.initAccount3(a0, key(OUT_MINT), wallet)]).topLevelSolOutLamports).toBe(7n);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, acct, wallet, "x", 5n * LAMPORTS), ix.initAccount3(acct, key(OUT_MINT), wallet)]), /SOL outflow/);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, randomKey(), wallet, "x", 1n, randomAddress())]), /must be a token account/);
    rejects(() => inspectIxs([ix.createAccountWithSeed(wallet, randomKey(), wallet, "x", 1n)]), /not initialized for the wallet/);
  });

  it("rejects malformed system instructions", () => {
    const sys = (data: Uint8Array | number[]): Ix => ({ program: PROGRAMS.system, accounts: [wallet, WSOL], data });
    rejects(() => inspectIxs([sys(u32le(2))]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(0), new Uint8Array(40)))]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(3), new Uint8Array(30)))]), /malformed/);
    rejects(() => inspectIxs([sys(concat(u32le(3), new Uint8Array(32), [0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0], new Uint8Array(60)))]), /malformed/);
    rejects(() => inspectIxs([sys([2, 0])]), /system instruction -1/);
  });

  it("rejects Assign (1) and every other system instruction", () => {
    rejects(() => inspectIxs([ix.systemAssign(wallet, randomKey())]), /system instruction 1 is not allowed/);
    for (const tag of [4, 5, 6, 7, 8, 9, 10, 11, 12]) {
      rejects(
        () => inspectIxs([{ program: PROGRAMS.system, accounts: [wallet, WSOL], data: concat(u32le(tag), new Uint8Array(48)) }]),
        new RegExp(`system instruction ${tag} is not allowed`),
      );
    }
  });
});

describe("compute budget / priority fee", () => {
  it("rejects unknown compute budget instructions (tag 0, malformed limit/price)", () => {
    rejects(() => inspectIxs([{ program: PROGRAMS.computeBudget, data: concat([0], u32le(1), u32le(1)) }]), /compute budget instruction 0/);
    rejects(() => inspectIxs([{ program: PROGRAMS.computeBudget, data: [2, 1] }]), /compute budget instruction 2/);
    rejects(() => inspectIxs([{ program: PROGRAMS.computeBudget, data: [3, 1, 2] }]), /compute budget instruction 3/);
    rejects(() => inspectIxs([{ program: PROGRAMS.computeBudget, data: [9] }]), /compute budget instruction 9/);
  });

  it("uses SetComputeUnitLimit x SetComputeUnitPrice", () => {
    // 1.4M CU * 1_428_571 micro-lamports = 1_999_999.4 -> rounds up to 2_000_000 (== cap)
    expect(inspectIxs([ix.cuLimit(1_400_000), ix.cuPrice(1_428_571n)]).priorityFeeLamports).toBe(2_000_000n);
    rejects(() => inspectIxs([ix.cuLimit(1_400_000), ix.cuPrice(1_428_572n)]), /priority fee/);
    rejects(() => inspectIxs([ix.cuLimit(10_000), ix.cuPrice(1n << 50n)]), /priority fee/);
  });

  it("clamps the CU limit to 1.4M", () => {
    expect(inspectIxs([ix.cuLimit(0xffffffff), ix.cuPrice(1_000_000n)]).priorityFeeLamports).toBe(1_400_000n);
  });

  it("defaults to 200k CU per instruction when no limit instruction is present", () => {
    // 3 instructions (price, close, route) -> 600k CU * 1 lamport
    expect(inspectIxs([ix.cuPrice(1_000_000n), ix.closeAccount(WSOL, wallet, wallet)]).priorityFeeLamports).toBe(600_000n);
    // 600k CU at 5 lamports/CU = 3M > cap, though 200k would be 1M
    rejects(() => inspectIxs([ix.cuPrice(5_000_000n), ix.closeAccount(WSOL, wallet, wallet)]), /priority fee/);
  });

  it("has no priority fee without a price instruction; respects custom caps", () => {
    expect(inspectIxs([ix.cuLimit(1_400_000)]).priorityFeeLamports).toBe(0n);
    rejects(() => inspectBytes(swapTx(), { maxPriorityFeeLamports: 299_999n }), /exceeds cap 299999/);
  });
});

describe("program constants", () => {
  it("are valid 32-byte keys", () => {
    for (const p of Object.values(PROGRAMS)) expect(encodeBase58(key(p))).toBe(p);
  });
});
