// Shared test helpers: build real Solana transactions with @solana/web3.js and
// @solana/spl-token, plus hand-encoded Jupiter route instructions (no library
// encoder exists for them).

import {
  AuthorityType,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccount2Instruction,
  createInitializeAccount3Instruction,
  createInitializeAccountInstruction,
  createSetAuthorityInstruction,
  createSyncNativeInstruction,
  createTransferCheckedInstruction,
  createTransferInstruction,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { PROGRAMS } from "../src/solana/inspect";

export const randomKey = (): PublicKey => Keypair.generate().publicKey;
export const randomAddress = (): string => randomKey().toBase58();
export const key = (address: string): PublicKey => new PublicKey(address);
export const JUP = key(PROGRAMS.jupiterV6);

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

export function u16le(n: number): Uint8Array {
  return Uint8Array.from([n & 0xff, (n >> 8) & 0xff]);
}
export function u32le(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, true);
  return out;
}
export function u64le(n: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n), true);
  return out;
}

/** Raw instruction with every account writable and only `signers` signing. */
export function rawIx(programId: PublicKey | string, accounts: PublicKey[], data: Uint8Array | number[], signers: PublicKey[] = []): TransactionInstruction {
  return new TransactionInstruction({
    programId: typeof programId === "string" ? key(programId) : programId,
    keys: accounts.map((pubkey) => ({ pubkey, isSigner: signers.some((s) => s.equals(pubkey)), isWritable: true })),
    data: Buffer.from(data instanceof Uint8Array ? data : Uint8Array.from(data)),
  });
}

/** An address lookup table holding `addresses` (compileToV0Message loads matching non-signer accounts from it). */
export function lookupTable(addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({
    key: randomKey(),
    state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses },
  });
}

export interface BuildOptions {
  payer: PublicKey;
  instructions: TransactionInstruction[];
  legacy?: boolean;
  lookupTables?: AddressLookupTableAccount[];
}

export function buildTx(opts: BuildOptions): VersionedTransaction {
  const msg = new TransactionMessage({ payerKey: opts.payer, recentBlockhash: randomAddress(), instructions: opts.instructions });
  return new VersionedTransaction(opts.legacy ? msg.compileToLegacyMessage() : msg.compileToV0Message(opts.lookupTables));
}

export const toBase64 = (tx: VersionedTransaction): string => Buffer.from(tx.serialize()).toString("base64");

// ---- Jupiter route instructions -------------------------------------------

export const JUP_DISC = {
  route: [229, 23, 203, 151, 122, 227, 173, 42],
  sharedAccountsRoute: [193, 32, 155, 51, 65, 214, 156, 129],
  routeV2: [187, 100, 250, 204, 49, 196, 175, 20],
  exactOutRouteV2: [157, 138, 184, 82, 21, 244, 243, 36],
  sharedAccountsRouteV2: [209, 152, 83, 147, 124, 254, 216, 233],
} as const;

export interface RouteArgs {
  inAmount: bigint;
  quotedOut: bigint;
  slippageBps: number;
}

/** in_amount u64, quoted_out_amount u64, slippage_bps u16, then 4 more bytes (fee bps etc.). */
export const encodeRouteArgs = (a: RouteArgs): Uint8Array => concat(u64le(a.inAmount), u64le(a.quotedOut), u16le(a.slippageBps), [0, 0, 1, 0]);

/** Jupiter instruction with `len` accounts; `at` pins positions (others random); `signer` signs. */
export function jupIx(disc: readonly number[], len: number, at: Record<number, PublicKey>, args: Uint8Array = randomBytes(24), signer?: PublicKey): TransactionInstruction {
  const accounts = Array.from({ length: len }, (_, i) => at[i] ?? randomKey());
  return rawIx(JUP, accounts, concat(disc as number[], args), signer ? [signer] : []);
}

export interface RouteAccounts extends RouteArgs {
  authority: PublicKey;
  dest: PublicKey;
  destMint: PublicKey;
  /** route_v2 only: optional destination (default None = Jupiter program id). */
  optionalDest?: PublicKey;
}

/** route_v2: [0]=authority [2]=userDest [4]=destMint [7]=optional destination; args at 8. */
export const routeV2 = (a: RouteAccounts, disc: readonly number[] = JUP_DISC.routeV2) =>
  jupIx(disc, 10, { 0: a.authority, 2: a.dest, 4: a.destMint, 7: a.optionalDest ?? JUP }, encodeRouteArgs(a), a.authority);

/** shared_accounts_route_v2: [1]=authority [5]=dest [7]=destMint; args: id u8, then in_amount at 9. */
export const sharedRouteV2 = (a: RouteAccounts, id = 3) =>
  jupIx(JUP_DISC.sharedAccountsRouteV2, 11, { 1: a.authority, 5: a.dest, 7: a.destMint }, concat([id], encodeRouteArgs(a)), a.authority);

/** route (v1, unsupported): [1]=authority [3]=userDest [4]=optional dest [5]=destMint. */
export const routeV1 = (a: RouteAccounts) =>
  jupIx(JUP_DISC.route, 9, { 1: a.authority, 3: a.dest, 4: a.optionalDest ?? JUP, 5: a.destMint }, encodeRouteArgs(a), a.authority);

/** shared_accounts_route (v1, unsupported): [2]=authority [6]=dest [8]=destMint. */
export const sharedRouteV1 = (a: RouteAccounts) =>
  jupIx(JUP_DISC.sharedAccountsRoute, 12, { 2: a.authority, 6: a.dest, 8: a.destMint }, concat([3], encodeRouteArgs(a)), a.authority);

// ---- other instructions (library encoders) ---------------------------------

const tokenProgram = (p?: string) => (p ? key(p) : TOKEN_PROGRAM_ID);

export const ix = {
  cuLimit: (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units }),
  cuPrice: (microLamports: bigint | number) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
  heapFrame: (bytes: number) => ComputeBudgetProgram.requestHeapFrame({ bytes }),
  systemTransfer: (from: PublicKey, to: PublicKey, lamports: bigint | number) =>
    SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports }),
  createAccount: (from: PublicKey, to: PublicKey, lamports: number, owner: string = PROGRAMS.token) =>
    SystemProgram.createAccount({ fromPubkey: from, newAccountPubkey: to, lamports, space: 165, programId: key(owner) }),
  createAccountWithSeed: (from: PublicKey, to: PublicKey, base: PublicKey, seed: string, lamports: number, owner: string = PROGRAMS.token) =>
    SystemProgram.createAccountWithSeed({ fromPubkey: from, newAccountPubkey: to, basePubkey: base, seed, lamports, space: 165, programId: key(owner) }),
  systemAssign: (account: PublicKey, owner: PublicKey) => SystemProgram.assign({ accountPubkey: account, programId: owner }),
  syncNative: (account: PublicKey, program?: string) => createSyncNativeInstruction(account, tokenProgram(program)),
  closeAccount: (account: PublicKey, dest: PublicKey, owner: PublicKey, program?: string) =>
    createCloseAccountInstruction(account, dest, owner, [], tokenProgram(program)),
  tokenTransfer: (src: PublicKey, dst: PublicKey, owner: PublicKey, amount: bigint | number, program?: string) =>
    createTransferInstruction(src, dst, owner, amount, [], tokenProgram(program)),
  tokenTransferChecked: (src: PublicKey, mint: PublicKey, dst: PublicKey, owner: PublicKey, program?: string) =>
    createTransferCheckedInstruction(src, mint, dst, owner, 1n, 6, [], tokenProgram(program)),
  tokenApprove: (src: PublicKey, delegate: PublicKey, owner: PublicKey, program?: string) =>
    createApproveInstruction(src, delegate, owner, 1n << 60n, [], tokenProgram(program)),
  tokenSetAuthority: (account: PublicKey, owner: PublicKey, newAuth: PublicKey, program?: string) =>
    createSetAuthorityInstruction(account, owner, AuthorityType.AccountOwner, newAuth, [], tokenProgram(program)),
  initAccount: (account: PublicKey, mint: PublicKey, owner: PublicKey, program?: string) =>
    createInitializeAccountInstruction(account, mint, owner, tokenProgram(program)),
  initAccount2: (account: PublicKey, mint: PublicKey, owner: PublicKey, program?: string) =>
    createInitializeAccount2Instruction(account, mint, owner, tokenProgram(program)),
  initAccount3: (account: PublicKey, mint: PublicKey, owner: PublicKey, program?: string) =>
    createInitializeAccount3Instruction(account, mint, owner, tokenProgram(program)),
  ataCreateIdempotent: (funder: PublicKey, ata: PublicKey, owner: PublicKey, mint: PublicKey, program?: string) =>
    createAssociatedTokenAccountIdempotentInstruction(funder, ata, owner, mint, tokenProgram(program)),
};

// ---- Jupiter-like swap transaction ----------------------------------------

export interface SwapTxOptions {
  /** Wallet's wSOL token account (System Transfer target + CloseAccount). */
  wsolAccount: PublicKey;
  /** Where the Jupiter route sends the output. */
  outputAccount: PublicKey;
  outputMint: string;
  /** Amounts and slippage encoded in the route instruction. */
  routeArgs: RouteArgs;
  /** Lamports wrapped into wSOL (System Transfer wallet -> wSOL account). 0 = no wrap. */
  wrapLamports?: bigint;
  cuLimit?: number;
  cuPriceMicroLamports?: bigint;
  /** Replace the default route_v2 instruction. */
  route?: TransactionInstruction;
  /** Extra instructions appended after the route (for adversarial cases). */
  extra?: TransactionInstruction[];
  legacy?: boolean;
  lookupTables?: AddressLookupTableAccount[];
}

/** Real Jupiter layout: CU limit, CU price, System Transfer (wallet -> wSOL ATA), SyncNative, route_v2, CloseAccount. */
export function swapInstructions(wallet: PublicKey, opts: SwapTxOptions): TransactionInstruction[] {
  const out = [ix.cuLimit(opts.cuLimit ?? 300_000), ix.cuPrice(opts.cuPriceMicroLamports ?? 1_000_000n)];
  if (opts.wrapLamports && opts.wrapLamports > 0n) {
    out.push(ix.systemTransfer(wallet, opts.wsolAccount, opts.wrapLamports), ix.syncNative(opts.wsolAccount));
  }
  out.push(opts.route ?? routeV2({ authority: wallet, dest: opts.outputAccount, destMint: key(opts.outputMint), ...opts.routeArgs }));
  out.push(ix.closeAccount(opts.wsolAccount, wallet, wallet));
  out.push(...(opts.extra ?? []));
  return out;
}

export function buildSwapTx(wallet: PublicKey, opts: SwapTxOptions): VersionedTransaction {
  return buildTx({ payer: wallet, instructions: swapInstructions(wallet, opts), legacy: opts.legacy, lookupTables: opts.lookupTables });
}

// ---- signatures -------------------------------------------------------------

export async function verifyEd25519(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  const k = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, k, signature, message);
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
