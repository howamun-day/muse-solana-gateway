// Defense-in-depth checks on a swap transaction before the gateway signs it.
//
// The gateway only ever signs transactions it fetched from Jupiter itself, but
// it still refuses to sign anything that could move value out of the wallet
// other than through the swap program: no top-level token transfers or
// approvals, no SOL transfers beyond the swap input plus a small overhead, no
// unknown programs, and a cap on priority fees.

import { decodeBase58, encodeBase58 } from "./base58";
import type { ParsedTransaction } from "./transaction";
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

export interface InspectOptions {
  wallet: Uint8Array;
  allowedPrograms: ReadonlySet<string>;
  /** Lamports the swap itself is allowed to move (input amount when selling SOL). */
  swapInputLamports: bigint;
  /** Extra SOL the wallet may send at top level (rent for temp accounts, tips). */
  maxSolOverheadLamports: bigint;
  /** Max priority fee (compute unit price × limit) in lamports. */
  maxPriorityFeeLamports: bigint;
}

export interface InspectResult {
  signerIndex: number;
  programs: string[];
  topLevelSolOutLamports: bigint;
  priorityFeeLamports: bigint;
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
  const idx = signerIndex(tx, opts.wallet);
  if (idx < 0) throw new TransactionRejected("wallet is not a required signer of the transaction");
  const walletIdx = idx;

  const keyAt = (i: number): string | undefined => {
    const k = tx.staticAccountKeys[i];
    return k ? encodeBase58(k) : undefined;
  };

  const programs = new Set<string>();
  let solOut = 0n;
  let cuLimit: bigint | undefined;
  let cuPriceMicroLamports = 0n;

  for (const ix of tx.instructions) {
    // Program ids must be static keys (v0 forbids loading programs via lookup tables).
    const program = keyAt(ix.programIdIndex);
    if (!program) throw new TransactionRejected("instruction program id is not a static account key");
    if (!opts.allowedPrograms.has(program)) {
      throw new TransactionRejected(`program ${program} is not in the allowlist`);
    }
    programs.add(program);
    const d = ix.data;

    switch (program) {
      case PROGRAMS.computeBudget: {
        if (d[0] === 2 && d.length >= 5) cuLimit = BigInt(readU32(d, 1));
        else if (d[0] === 3 && d.length >= 9) cuPriceMicroLamports = readU64(d, 1);
        break;
      }
      case PROGRAMS.system: {
        const tag = d.length >= 4 ? readU32(d, 0) : -1;
        const from = ix.accountIndexes[0];
        if (tag === 2 /* Transfer */ || tag === 0 /* CreateAccount */) {
          if (d.length < 12) throw new TransactionRejected("malformed system instruction");
          if (from === walletIdx) solOut += readU64(d, 4);
        } else if (tag === 3 /* CreateAccountWithSeed */) {
          // base(32) + seed(len u64 + bytes) + lamports(u64) ...
          if (d.length < 44) throw new TransactionRejected("malformed system instruction");
          const seedLen = Number(readU64(d, 36));
          const lamportsAt = 44 + seedLen;
          if (d.length < lamportsAt + 8) throw new TransactionRejected("malformed system instruction");
          if (from === walletIdx) solOut += readU64(d, lamportsAt);
        } else {
          throw new TransactionRejected(`system instruction ${tag} is not allowed`);
        }
        break;
      }
      case PROGRAMS.token:
      case PROGRAMS.token2022: {
        const tag = d[0];
        if (tag === 1 || tag === 16 || tag === 18 /* InitializeAccount{,2,3} */ || tag === 17 /* SyncNative */) {
          break;
        }
        if (tag === 9 /* CloseAccount */) {
          const dest = ix.accountIndexes[1];
          if (dest !== walletIdx) {
            throw new TransactionRejected("token CloseAccount must return rent to the wallet");
          }
          break;
        }
        throw new TransactionRejected(`top-level token instruction ${tag} is not allowed`);
      }
      case PROGRAMS.associatedToken: {
        // 0/empty = Create, 1 = CreateIdempotent. RecoverNested (2) is refused.
        if (d.length === 0 || d[0] === 0 || d[0] === 1) break;
        throw new TransactionRejected(`associated token instruction ${d[0]} is not allowed`);
      }
      default:
        // Allowlisted program (Jupiter aggregator, memo, operator additions).
        break;
    }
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
