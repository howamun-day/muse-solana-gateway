// Shared test helpers: a tiny Solana wire-format transaction builder, key
// generation via WebCrypto, and instruction data encoders.

import { decodeBase58, encodeBase58 } from "../src/solana/base58";
import { PROGRAMS } from "../src/solana/inspect";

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

/** Solana compact-u16 (shortvec) encoding. */
export function shortVec(n: number): Uint8Array {
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return Uint8Array.from(out);
    }
    out.push(b | 0x80);
  }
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

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

/** A random 32-byte key that does not start with zero (keeps base58 lengths normal). */
export function randomKey(): Uint8Array {
  const k = randomBytes(32);
  k[0] = (k[0]! % 255) + 1;
  return k;
}

export function randomAddress(): string {
  return encodeBase58(randomKey());
}

export const key = (address: string): Uint8Array => decodeBase58(address);

export interface RawInstruction {
  programIdIndex: number;
  accounts: number[];
  data: Uint8Array | number[];
}

export interface RawLookup {
  account: Uint8Array;
  writable: number[];
  readonly: number[];
}

export interface RawTx {
  version: "legacy" | 0;
  header: [number, number, number];
  keys: Uint8Array[];
  blockhash?: Uint8Array;
  instructions: RawInstruction[];
  lookups?: RawLookup[];
  /** Defaults to header[0] zero-filled signatures. */
  signatures?: Uint8Array[];
}

export function serializeMessage(tx: RawTx): Uint8Array {
  const parts: (Uint8Array | number[])[] = [];
  if (tx.version === 0) parts.push([0x80]);
  parts.push(tx.header);
  parts.push(shortVec(tx.keys.length), ...tx.keys);
  parts.push(tx.blockhash ?? new Uint8Array(32).fill(7));
  parts.push(shortVec(tx.instructions.length));
  for (const ix of tx.instructions) {
    const data = ix.data instanceof Uint8Array ? ix.data : Uint8Array.from(ix.data);
    parts.push([ix.programIdIndex], shortVec(ix.accounts.length), ix.accounts, shortVec(data.length), data);
  }
  if (tx.version === 0) {
    const lookups = tx.lookups ?? [];
    parts.push(shortVec(lookups.length));
    for (const l of lookups) {
      parts.push(l.account, shortVec(l.writable.length), l.writable, shortVec(l.readonly.length), l.readonly);
    }
  }
  return concat(...parts);
}

export function serializeTx(tx: RawTx): Uint8Array {
  const sigs = tx.signatures ?? Array.from({ length: tx.header[0] }, () => new Uint8Array(64));
  return concat(shortVec(sigs.length), ...sigs, serializeMessage(tx));
}

// ---- higher-level builder ------------------------------------------------

/** An account reference: a 32-byte key (compiled into static keys) or a raw index (e.g. into a lookup table). */
export type AccountRef = Uint8Array | number;

export interface Ix {
  program: string | Uint8Array;
  accounts?: AccountRef[];
  data?: Uint8Array | number[];
}

export interface CompileOptions {
  signers: Uint8Array[];
  instructions: Ix[];
  version?: "legacy" | 0;
  lookups?: RawLookup[];
}

/**
 * Compile instructions into a RawTx: signers first (all writable), then other
 * accounts (writable), then program ids (readonly unsigned).
 */
export function compile(opts: CompileOptions): RawTx {
  const keys: Uint8Array[] = [];
  const indexOf = (k: Uint8Array): number => {
    const i = keys.findIndex((x) => x.length === k.length && x.every((b, j) => b === k[j]));
    if (i >= 0) return i;
    keys.push(k);
    return keys.length - 1;
  };
  for (const s of opts.signers) indexOf(s);
  const asKey = (p: string | Uint8Array) => (typeof p === "string" ? key(p) : p);
  // Accounts first, then programs, so programs land at the end.
  for (const ix of opts.instructions) for (const a of ix.accounts ?? []) if (typeof a !== "number") indexOf(a);
  const programKeys = opts.instructions.map((ix) => asKey(ix.program));
  const before = keys.length;
  for (const p of programKeys) indexOf(p);
  const readonlyUnsigned = keys.length - before;
  const instructions: RawInstruction[] = opts.instructions.map((ix, i) => ({
    programIdIndex: indexOf(programKeys[i]!),
    accounts: (ix.accounts ?? []).map((a) => (typeof a === "number" ? a : indexOf(a))),
    data: ix.data ?? [],
  }));
  return {
    version: opts.version ?? "legacy",
    header: [opts.signers.length, 0, readonlyUnsigned],
    keys,
    instructions,
    lookups: opts.lookups,
  };
}

export function buildTx(opts: CompileOptions): Uint8Array {
  return serializeTx(compile(opts));
}

// ---- instruction encoders ------------------------------------------------

export const ix = {
  cuLimit: (units: number): Ix => ({ program: PROGRAMS.computeBudget, data: concat([2], u32le(units)) }),
  cuPrice: (microLamports: bigint | number): Ix => ({
    program: PROGRAMS.computeBudget,
    data: concat([3], u64le(microLamports)),
  }),
  systemTransfer: (from: AccountRef, to: AccountRef, lamports: bigint | number): Ix => ({
    program: PROGRAMS.system,
    accounts: [from, to],
    data: concat(u32le(2), u64le(lamports)),
  }),
  createAccount: (from: AccountRef, to: AccountRef, lamports: bigint | number, owner: string = PROGRAMS.token): Ix => ({
    program: PROGRAMS.system,
    accounts: [from, to],
    data: concat(u32le(0), u64le(lamports), u64le(165), key(owner)),
  }),
  createAccountWithSeed: (
    from: AccountRef,
    to: AccountRef,
    base: Uint8Array,
    seed: string,
    lamports: bigint | number,
    owner: string = PROGRAMS.token,
  ): Ix => {
    const seedBytes = new TextEncoder().encode(seed);
    return {
      program: PROGRAMS.system,
      accounts: [from, to, base],
      data: concat(u32le(3), base, u64le(seedBytes.length), seedBytes, u64le(lamports), u64le(165), key(owner)),
    };
  },
  systemAssign: (account: AccountRef, owner: Uint8Array): Ix => ({
    program: PROGRAMS.system,
    accounts: [account],
    data: concat(u32le(1), owner),
  }),
  syncNative: (account: AccountRef, program: string = PROGRAMS.token): Ix => ({ program, accounts: [account], data: [17] }),
  closeAccount: (account: AccountRef, dest: AccountRef, owner: AccountRef, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [account, dest, owner],
    data: [9],
  }),
  tokenTransfer: (src: AccountRef, dst: AccountRef, owner: AccountRef, amount: bigint | number, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [src, dst, owner],
    data: concat([3], u64le(amount)),
  }),
  tokenTransferChecked: (src: AccountRef, mint: AccountRef, dst: AccountRef, owner: AccountRef, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [src, mint, dst, owner],
    data: concat([12], u64le(1), [6]),
  }),
  tokenApprove: (src: AccountRef, delegate: AccountRef, owner: AccountRef, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [src, delegate, owner],
    data: concat([4], u64le(1n << 60n)),
  }),
  tokenSetAuthority: (account: AccountRef, owner: AccountRef, newAuth: Uint8Array, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [account, owner],
    data: concat([6, 2, 1], newAuth),
  }),
  ataCreateIdempotent: (funder: AccountRef, ata: AccountRef, owner: AccountRef, mint: AccountRef): Ix => ({
    program: PROGRAMS.associatedToken,
    accounts: [funder, ata, owner, mint, key(PROGRAMS.system), key(PROGRAMS.token)],
    data: [1],
  }),
  ataRecoverNested: (wallet: AccountRef): Ix => ({
    program: PROGRAMS.associatedToken,
    accounts: [randomKey(), randomKey(), randomKey(), randomKey(), randomKey(), wallet, key(PROGRAMS.token)],
    data: [2],
  }),
  initAccount: (account: AccountRef, mint: AccountRef, owner: AccountRef, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [account, mint, owner, randomKey()],
    data: [1],
  }),
  initAccount3: (account: AccountRef, mint: AccountRef, owner: Uint8Array, tag: 16 | 18 = 18, program: string = PROGRAMS.token): Ix => ({
    program,
    accounts: [account, mint],
    data: concat([tag], owner),
  }),
};

export const JUP_DISC = {
  route: [229, 23, 203, 151, 122, 227, 173, 42],
  sharedAccountsRoute: [193, 32, 155, 51, 65, 214, 156, 129],
  routeV2: [187, 100, 250, 204, 49, 196, 175, 20],
  exactOutRouteV2: [157, 138, 184, 82, 21, 244, 243, 36],
  sharedAccountsRouteV2: [209, 152, 83, 147, 124, 254, 216, 233],
} as const;

/** A Jupiter instruction with `len` accounts; `at` pins positions (others random). `args` follow the discriminator. */
export function jupIx(disc: readonly number[], len: number, at: Record<number, AccountRef>, args: Uint8Array = randomBytes(24)): Ix {
  const accounts: AccountRef[] = Array.from({ length: len }, (_, i) => at[i] ?? randomKey());
  return { program: PROGRAMS.jupiterV6, accounts, data: concat(disc as number[], args) };
}

export interface RouteArgs {
  inAmount: bigint;
  quotedOut: bigint;
  slippageBps: number;
}

export function u16le(n: number): Uint8Array {
  return Uint8Array.from([n & 0xff, (n >> 8) & 0xff]);
}

/** in_amount u64, quoted_out_amount u64, slippage_bps u16, then trailing args (platform fee, route plan...). */
export const encodeRouteArgs = (a: RouteArgs): Uint8Array =>
  concat(u64le(a.inAmount), u64le(a.quotedOut), u16le(a.slippageBps), [0, 0], [1, 0, 0, 0], randomBytes(6));

export interface RouteAccounts extends RouteArgs {
  authority: AccountRef;
  dest: AccountRef;
  destMint: AccountRef;
  /** route_v2 only: optional destination (default None = Jupiter program id). */
  optionalDest?: AccountRef;
}

/** route_v2: [0]=authority [2]=userDest [4]=destMint [7]=optional destination; args at 8. */
export const routeV2 = (a: RouteAccounts, disc: readonly number[] = JUP_DISC.routeV2): Ix =>
  jupIx(disc, 10, { 0: a.authority, 2: a.dest, 4: a.destMint, 7: a.optionalDest ?? key(PROGRAMS.jupiterV6) }, encodeRouteArgs(a));

/** shared_accounts_route_v2: [1]=authority [5]=dest [7]=destMint; args: id u8 then in_amount at 9. */
export const sharedRouteV2 = (a: RouteAccounts, id = 3): Ix =>
  jupIx(JUP_DISC.sharedAccountsRouteV2, 11, { 1: a.authority, 5: a.dest, 7: a.destMint }, concat([id], encodeRouteArgs(a)));

/** route (v1, no longer accepted): [1]=authority [3]=userDest [4]=optional dest [5]=destMint. */
export const routeV1 = (a: RouteAccounts): Ix =>
  jupIx(JUP_DISC.route, 9, { 1: a.authority, 3: a.dest, 4: a.optionalDest ?? key(PROGRAMS.jupiterV6), 5: a.destMint }, encodeRouteArgs(a));

/** shared_accounts_route (v1, no longer accepted): [2]=authority [6]=dest [8]=destMint. */
export const sharedRouteV1 = (a: RouteAccounts): Ix =>
  jupIx(JUP_DISC.sharedAccountsRoute, 12, { 2: a.authority, 6: a.dest, 8: a.destMint }, concat([3], encodeRouteArgs(a)));

export interface SwapTxOptions {
  /** Wallet's wSOL token account (System Transfer target + CloseAccount). */
  wsolAccount: Uint8Array;
  /** Where the Jupiter route sends the output. */
  outputAccount: AccountRef;
  outputMint: string;
  /** Amounts and slippage encoded in the route instruction. */
  routeArgs: RouteArgs;
  /** Lamports wrapped into wSOL (System Transfer wallet -> wSOL account). 0 = no wrap. */
  wrapLamports?: bigint;
  cuLimit?: number;
  cuPriceMicroLamports?: bigint;
  /** Replace the default route_v2 instruction. */
  route?: Ix;
  /** Extra instructions appended after the route (for adversarial cases). */
  extra?: Ix[];
  version?: "legacy" | 0;
  lookups?: RawLookup[];
}

/**
 * Jupiter-like swap tx, mirroring the real layout: CU limit, CU price,
 * System Transfer (wallet -> wSOL ATA), SyncNative, JUP6 route_v2, CloseAccount.
 */
export function swapInstructions(wallet: Uint8Array, opts: SwapTxOptions): Ix[] {
  const out: Ix[] = [ix.cuLimit(opts.cuLimit ?? 300_000), ix.cuPrice(opts.cuPriceMicroLamports ?? 1_000_000n)];
  if (opts.wrapLamports && opts.wrapLamports > 0n) {
    out.push(ix.systemTransfer(wallet, opts.wsolAccount, opts.wrapLamports), ix.syncNative(opts.wsolAccount));
  }
  out.push(opts.route ?? routeV2({ authority: wallet, dest: opts.outputAccount, destMint: key(opts.outputMint), ...opts.routeArgs }));
  out.push(ix.closeAccount(opts.wsolAccount, wallet, wallet));
  out.push(...(opts.extra ?? []));
  return out;
}

export function buildSwapTx(wallet: Uint8Array, opts: SwapTxOptions): Uint8Array {
  return buildTx({ signers: [wallet], instructions: swapInstructions(wallet, opts), version: opts.version ?? 0, lookups: opts.lookups });
}

// ---- keys ------------------------------------------------------------------

export function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export interface TestKeypair {
  secret: Uint8Array;
  publicKey: Uint8Array;
  address: string;
}

/** Generate an Ed25519 keypair with WebCrypto and build the 64-byte Solana secret (seed || pub). */
export async function generateKeypair(): Promise<TestKeypair> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const seed = base64UrlToBytes(jwk.d!);
  return { secret: concat(seed, pub), publicKey: pub, address: encodeBase58(pub) };
}

export async function verifyEd25519(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  const k = await crypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, k, signature, message);
}

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
