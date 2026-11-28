// Defense-in-depth checks on a swap transaction before the gateway signs it.
//
// The gateway only ever signs transactions it fetched from Jupiter itself, but
// it still refuses to sign anything that could move value out of the wallet if
// that response were malicious or buggy:
//  - only allowlisted programs, Jupiter limited to known route instructions
//  - Jupiter route: our wallet is the authority, the output mint is the one we
//    asked for, and the output lands in a token account owned by our wallet
//  - SOL may only go to our own token accounts (wSOL wrap), capped at the swap
//    input plus a small overhead
//  - new token accounts must be owned by our wallet
//  - no top-level token transfers/approvals/authority changes
//  - priority fee cap

import { decodeBase58, encodeBase58 } from "./base58";
import type { CompiledInstruction, ParsedTransaction } from "./transaction";
import { signerIndex } from "./transaction";

export const PROGRAMS = {
  system: "11111111111111111111111111111111",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  associatedToken: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  jupiterV6: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  memo: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  memoV1: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
} as const;

export const DEFAULT_ALLOWED_PROGRAMS: readonly string[] = Object.values(PROGRAMS);
export const TOKEN_PROGRAMS: readonly string[] = [PROGRAMS.token, PROGRAMS.token2022];

/**
 * Jupiter v6 route instructions we accept (Anchor discriminator =
 * sha256("global:<name>")[0..8]), with the account positions and fixed-size
 * argument offsets we verify. Layouts from the Carbon jupiter-swap decoder and
 * checked against live Swap V2 transactions. Only ExactIn v2 routes are
 * accepted; anything else is refused (fail closed).
 *
 * route_v2 args:                in_amount u64, quoted_out_amount u64, slippage_bps u16, ...
 * shared_accounts_route_v2 args: id u8, in_amount u64, quoted_out_amount u64, slippage_bps u16, ...
 * `optionalDest` is an Anchor optional account: when unused it holds the
 * Jupiter program id and output goes to `userDest`.
 */
interface RouteLayout {
  name: string;
  authority: number;
  destMint: number;
  dest?: number;
  optionalDest?: number;
  userDest?: number;
  /** Byte offset of in_amount; quoted_out_amount and slippage_bps follow. */
  argsAt: number;
}

const JUPITER_ROUTES = new Map<string, RouteLayout>(
  (
    [
      [[187, 100, 250, 204, 49, 196, 175, 20], { name: "route_v2", authority: 0, userDest: 2, optionalDest: 7, destMint: 4, argsAt: 8 }],
      [[209, 152, 83, 147, 124, 254, 216, 233], { name: "shared_accounts_route_v2", authority: 1, dest: 5, destMint: 7, argsAt: 9 }],
    ] as [number[], RouteLayout][]
  ).map(([disc, layout]) => [disc.join(","), layout]),
);

export interface InspectOptions {
  wallet: Uint8Array;
  allowedPrograms: ReadonlySet<string>;
  /** Mint the swap must output (wSOL mint when buying SOL). */
  outputMint: string;
  /** Base58 token accounts known to belong to the wallet (derived ATAs of the swap's mints). */
  walletTokenAccounts: ReadonlySet<string>;
  /** The wallet's ATAs for `outputMint` (Token and Token-2022 derivations). */
  outputTokenAccounts: ReadonlySet<string>;
  /** Input amount of the order; the route must spend exactly this. */
  expectedInAmount: bigint;
  /** Quoted output of the order; the route's quote must not be lower. */
  expectedOutAmount: bigint;
  /** Max slippage the route may encode. */
  maxSlippageBps: number;
  /** Lamports the swap itself is allowed to move (input amount when selling SOL). */
  swapInputLamports: bigint;
  /** Extra SOL the wallet may send at top level (rent for temp accounts). */
  maxSolOverheadLamports: bigint;
  /** Max priority fee (compute unit price × limit) in lamports. */
  maxPriorityFeeLamports: bigint;
}

export interface InspectResult {
  signerIndex: number;
  programs: string[];
  topLevelSolOutLamports: bigint;
  priorityFeeLamports: bigint;
  routes: string[];
}

export class TransactionRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransactionRejected";
  }
}

const DEFAULT_CU_LIMIT_PER_IX = 200_000n;
const MAX_CU_LIMIT = 1_400_000n;

export function inspectSwapTransaction(tx: ParsedTransaction, opts: InspectOptions): InspectResult {
  const walletIdx = signerIndex(tx, opts.wallet);
  if (walletIdx < 0) throw new TransactionRejected("wallet is not a required signer of the transaction");
  const walletB58 = encodeBase58(opts.wallet);

  /** Static key at index, or undefined for lookup-table addresses / out of range. */
  const keyAt = (i: number | undefined): string | undefined => {
    if (i === undefined) return undefined;
    const k = tx.staticAccountKeys[i];
    return k ? encodeBase58(k) : undefined;
  };
  const programOf = (ix: CompiledInstruction): string => {
    // Program ids must be static keys (v0 forbids loading programs via lookup tables).
    const program = keyAt(ix.programIdIndex);
    if (!program) throw new TransactionRejected("instruction program id is not a static account key");
    if (!opts.allowedPrograms.has(program)) {
      throw new TransactionRejected(`program ${program} is not in the allowlist`);
    }
    return program;
  };

  // Pass 1: token accounts this transaction creates/initializes for our wallet.
  const ownedInTx = new Set<string>();
  const createdNeedingInit = new Set<string>();
  for (const ix of tx.instructions) {
    const program = programOf(ix);
    const d = ix.data;
    if (program === PROGRAMS.associatedToken) {
      if (d.length === 0 || d[0] === 0 || d[0] === 1) {
        if (ix.accountIndexes[2] !== walletIdx) {
          throw new TransactionRejected("associated token account must be created for the wallet");
        }
        const ata = keyAt(ix.accountIndexes[1]);
        if (ata) ownedInTx.add(ata);
      }
    } else if (program === PROGRAMS.token || program === PROGRAMS.token2022) {
      const account = keyAt(ix.accountIndexes[0]);
      if (d[0] === 1 /* InitializeAccount: [account, mint, owner, rent] */) {
        if (ix.accountIndexes[2] !== walletIdx) throw new TransactionRejected("token account must be initialized for the wallet");
        if (account) ownedInTx.add(account);
      } else if (d[0] === 16 || d[0] === 18 /* InitializeAccount2/3: owner in data */) {
        if (d.length < 33 || encodeBase58(d.subarray(1, 33)) !== walletB58) {
          throw new TransactionRejected("token account must be initialized for the wallet");
        }
        if (account) ownedInTx.add(account);
      }
    }
  }

  const isWalletAccount = (i: number | undefined): boolean => {
    if (i === walletIdx) return true;
    const key = keyAt(i);
    return key !== undefined && (opts.walletTokenAccounts.has(key) || ownedInTx.has(key));
  };

  // Pass 2: validate every instruction.
  const programs = new Set<string>();
  const routes: string[] = [];
  let solOut = 0n;
  let cuLimit: bigint | undefined;
  let cuPriceMicroLamports = 0n;

  for (const ix of tx.instructions) {
    const program = programOf(ix);
    programs.add(program);
    const d = ix.data;

    switch (program) {
      case PROGRAMS.computeBudget: {
        if (d[0] === 2 && d.length >= 5) cuLimit = BigInt(readU32(d, 1));
        else if (d[0] === 3 && d.length >= 9) cuPriceMicroLamports = readU64(d, 1);
        else if (d[0] !== 1 && d[0] !== 4) throw new TransactionRejected(`compute budget instruction ${d[0]} is not allowed`);
        break;
      }
      case PROGRAMS.system: {
        const tag = d.length >= 4 ? readU32(d, 0) : -1;
        const from = ix.accountIndexes[0];
        const to = ix.accountIndexes[1];
        if (tag === 2 /* Transfer: u32 tag, u64 lamports */) {
          if (d.length < 12) throw new TransactionRejected("malformed system transfer");
          if (from === walletIdx) {
            if (!isWalletAccount(to)) throw new TransactionRejected("SOL transfer to an account not owned by the wallet");
            solOut += readU64(d, 4);
          }
        } else if (tag === 0 /* CreateAccount: tag, lamports, space, owner */) {
          if (d.length < 52) throw new TransactionRejected("malformed system create account");
          const owner = encodeBase58(d.subarray(20, 52));
          if (!TOKEN_PROGRAMS.includes(owner)) throw new TransactionRejected("created account must be a token account");
          const created = keyAt(to);
          if (!created) throw new TransactionRejected("created account must be a static key");
          createdNeedingInit.add(created);
          if (from === walletIdx) solOut += readU64(d, 4);
        } else if (tag === 3 /* CreateAccountWithSeed: tag, base, seed(u64 len + bytes), lamports, space, owner */) {
          if (d.length < 44) throw new TransactionRejected("malformed system create account with seed");
          const seedLen = Number(readU64(d, 36));
          const lamportsAt = 44 + seedLen;
          if (d.length < lamportsAt + 48) throw new TransactionRejected("malformed system create account with seed");
          const owner = encodeBase58(d.subarray(lamportsAt + 16, lamportsAt + 48));
          if (!TOKEN_PROGRAMS.includes(owner)) throw new TransactionRejected("created account must be a token account");
          const created = keyAt(to);
          if (!created) throw new TransactionRejected("created account must be a static key");
          createdNeedingInit.add(created);
          if (from === walletIdx) solOut += readU64(d, lamportsAt);
        } else {
          throw new TransactionRejected(`system instruction ${tag} is not allowed`);
        }
        break;
      }
      case PROGRAMS.token:
      case PROGRAMS.token2022: {
        const tag = d[0];
        if (tag === 1 || tag === 16 || tag === 18 || tag === 17 /* SyncNative */) break; // init checked in pass 1
        if (tag === 9 /* CloseAccount: [account, destination, owner] */) {
          if (ix.accountIndexes[1] !== walletIdx) {
            throw new TransactionRejected("token CloseAccount must return rent to the wallet");
          }
          break;
        }
        throw new TransactionRejected(`top-level token instruction ${tag} is not allowed`);
      }
      case PROGRAMS.associatedToken: {
        if (d.length === 0 || d[0] === 0 || d[0] === 1) break; // owner checked in pass 1
        throw new TransactionRejected(`associated token instruction ${d[0]} is not allowed`);
      }
      case PROGRAMS.jupiterV6: {
        const layout = JUPITER_ROUTES.get(Array.from(d.subarray(0, 8)).join(","));
        if (!layout) throw new TransactionRejected("unknown or unsupported Jupiter instruction");
        if (routes.length > 0) throw new TransactionRejected("transaction contains more than one Jupiter route");
        if (d.length < layout.argsAt + 18) throw new TransactionRejected("malformed Jupiter route");
        const inAmount = readU64(d, layout.argsAt);
        const quotedOut = readU64(d, layout.argsAt + 8);
        const slippageBps = d[layout.argsAt + 16]! | (d[layout.argsAt + 17]! << 8);
        if (inAmount !== opts.expectedInAmount) {
          throw new TransactionRejected(`Jupiter route spends ${inAmount}, order says ${opts.expectedInAmount}`);
        }
        if (quotedOut < opts.expectedOutAmount) {
          throw new TransactionRejected(`Jupiter route quotes ${quotedOut}, below the order's ${opts.expectedOutAmount}`);
        }
        if (slippageBps > opts.maxSlippageBps) {
          throw new TransactionRejected(`Jupiter route slippage ${slippageBps}bps exceeds max ${opts.maxSlippageBps}`);
        }
        if (ix.accountIndexes[layout.authority] !== walletIdx) {
          throw new TransactionRejected("Jupiter route authority is not the wallet");
        }
        // Mints are often loaded from lookup tables; check them when static.
        // The destination check below pins the mint anyway, since a token
        // account's mint is fixed.
        const destMint = keyAt(ix.accountIndexes[layout.destMint]);
        if (destMint !== undefined && destMint !== opts.outputMint) {
          throw new TransactionRejected("Jupiter route output mint does not match the order");
        }
        let dest: number | undefined;
        if (layout.dest !== undefined) {
          dest = ix.accountIndexes[layout.dest];
        } else {
          const optional = ix.accountIndexes[layout.optionalDest!];
          dest = keyAt(optional) === PROGRAMS.jupiterV6 ? ix.accountIndexes[layout.userDest!] : optional;
        }
        // Only the wallet's ATA for the output mint: its address pins both the
        // owner and the mint, even when the mint is loaded from a lookup table.
        const destKey = keyAt(dest);
        if (destKey === undefined || !opts.outputTokenAccounts.has(destKey)) {
          throw new TransactionRejected("Jupiter route output does not go to the wallet's token account for the output mint");
        }
        routes.push(layout.name);
        break;
      }
      case PROGRAMS.memo:
      case PROGRAMS.memoV1:
        break;
      default:
        // Operator-added program (EXTRA_ALLOWED_PROGRAMS): trusted by configuration.
        break;
    }
  }

  for (const created of createdNeedingInit) {
    if (!ownedInTx.has(created)) throw new TransactionRejected("created account is not initialized for the wallet");
  }
  if (programs.has(PROGRAMS.jupiterV6) === false) {
    throw new TransactionRejected("transaction does not contain a Jupiter route");
  }

  const effectiveLimit = cuLimit ?? DEFAULT_CU_LIMIT_PER_IX * BigInt(tx.instructions.length);
  const limit = effectiveLimit > MAX_CU_LIMIT ? MAX_CU_LIMIT : effectiveLimit;
  const priorityFee = (cuPriceMicroLamports * limit + 999_999n) / 1_000_000n;
  if (priorityFee > opts.maxPriorityFeeLamports) {
    throw new TransactionRejected(
      `priority fee ${priorityFee} lamports exceeds cap ${opts.maxPriorityFeeLamports}`,
    );
  }

  const maxOut = opts.swapInputLamports + opts.maxSolOverheadLamports;
  if (solOut > maxOut) {
    throw new TransactionRejected(`top-level SOL outflow ${solOut} lamports exceeds allowed ${maxOut}`);
  }

  return {
    signerIndex: walletIdx,
    programs: [...programs],
    topLevelSolOutLamports: solOut,
    priorityFeeLamports: priorityFee,
    routes,
  };
}

export function parseProgramList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (decodeBase58(s).length !== 32) throw new Error(`invalid program id: ${s}`);
      return s;
    });
}

function readU32(d: Uint8Array, at: number): number {
  return (d[at]! | (d[at + 1]! << 8) | (d[at + 2]! << 16) | (d[at + 3]! << 24)) >>> 0;
}

function readU64(d: Uint8Array, at: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i]!);
  return v;
}
