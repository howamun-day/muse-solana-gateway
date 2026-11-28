// Defense-in-depth checks on a swap transaction before the gateway signs it.
//
// The gateway only ever signs transactions it fetched from Jupiter itself, but
// it still refuses to sign anything that could move value out of the wallet if
// that response were malicious or buggy:
//  - only allowlisted programs, Jupiter limited to one known ExactIn v2 route
//  - Jupiter route: our wallet is the authority, amounts/slippage match the
//    order, and the output lands in our wallet's ATA for the output mint
//  - SOL may only go to our own token accounts (wSOL wrap), capped at the swap
//    input plus a small overhead
//  - new token accounts must be owned by our wallet
//  - no top-level token transfers/approvals/authority changes
//  - priority fee cap
//
// Instruction decoding uses @solana/web3.js and @solana/spl-token. Jupiter
// route instructions have no decoder in those libraries, so their fixed-size
// prefix is read directly (layout documented below).

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TokenInstruction,
  decodeInstruction,
} from "@solana/spl-token";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  type MessageCompiledInstruction,
  PublicKey,
  SystemInstruction,
  SystemProgram,
  TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";

export const PROGRAMS = {
  system: SystemProgram.programId.toBase58(),
  computeBudget: ComputeBudgetProgram.programId.toBase58(),
  token: TOKEN_PROGRAM_ID.toBase58(),
  token2022: TOKEN_2022_PROGRAM_ID.toBase58(),
  associatedToken: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  jupiterV6: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  memo: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  memoV1: "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
} as const;

export const DEFAULT_ALLOWED_PROGRAMS: readonly string[] = Object.values(PROGRAMS);
export const TOKEN_PROGRAMS: readonly PublicKey[] = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

/**
 * Jupiter v6 route instructions we accept (Anchor discriminator =
 * sha256("global:<name>")[0..8]), with the account positions and fixed-size
 * argument offsets we verify. Layouts from the Carbon jupiter-swap decoder and
 * checked against live Swap V2 transactions. Only ExactIn v2 routes are
 * accepted; anything else is refused (fail closed).
 *
 * route_v2 args:                 in_amount u64, quoted_out_amount u64, slippage_bps u16, ...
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
  wallet: PublicKey;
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
/** Stand-in for accounts loaded from address lookup tables (never matches a real key). */
const UNRESOLVED = new PublicKey(new Uint8Array(32).fill(0xff));

export function inspectSwapTransaction(tx: VersionedTransaction, opts: InspectOptions): InspectResult {
  const message = tx.message;
  const staticKeys = message.staticAccountKeys;
  const signers = staticKeys.slice(0, message.header.numRequiredSignatures);
  const walletIdx = signers.findIndex((k) => k.equals(opts.wallet));
  if (walletIdx < 0) throw new TransactionRejected("wallet is not a required signer of the transaction");

  /** Static key at index; lookup-table addresses resolve to UNRESOLVED. */
  const keyAt = (i: number | undefined): PublicKey | undefined =>
    i === undefined ? undefined : (staticKeys[i] ?? UNRESOLVED);
  const isStatic = (i: number | undefined): i is number => i !== undefined && i < staticKeys.length;

  const programOf = (ix: MessageCompiledInstruction): string => {
    // Program ids must be static keys (v0 forbids loading programs via lookup tables).
    if (!isStatic(ix.programIdIndex)) {
      throw new TransactionRejected("instruction program id is not a static account key");
    }
    const program = staticKeys[ix.programIdIndex]!.toBase58();
    if (!opts.allowedPrograms.has(program)) {
      throw new TransactionRejected(`program ${program} is not in the allowlist`);
    }
    return program;
  };

  /** Rebuild a TransactionInstruction so library decoders can read it. */
  const toInstruction = (ix: MessageCompiledInstruction): TransactionInstruction =>
    new TransactionInstruction({
      programId: staticKeys[ix.programIdIndex]!,
      keys: ix.accountKeyIndexes.map((i) => ({
        pubkey: keyAt(i)!,
        isSigner: i < message.header.numRequiredSignatures,
        isWritable: false,
      })),
      data: Buffer.from(ix.data),
    });

  const decodeToken = (ix: MessageCompiledInstruction, programId: PublicKey) => {
    try {
      return decodeInstruction(toInstruction(ix), programId);
    } catch {
      throw new TransactionRejected(`top-level token instruction ${ix.data[0]} is not allowed`);
    }
  };

  const instructions = message.compiledInstructions;

  // Pass 1: token accounts this transaction creates/initializes for our wallet.
  const ownedInTx = new Set<string>();
  for (const ix of instructions) {
    const program = programOf(ix);
    const d = ix.data;
    if (program === PROGRAMS.associatedToken) {
      // [funding, ata, owner, mint, system, token]; 0/empty = Create, 1 = CreateIdempotent
      if (d.length === 0 || d[0] === 0 || d[0] === 1) {
        if (ix.accountKeyIndexes[2] !== walletIdx) {
          throw new TransactionRejected("associated token account must be created for the wallet");
        }
        const ata = ix.accountKeyIndexes[1];
        if (isStatic(ata)) ownedInTx.add(staticKeys[ata]!.toBase58());
      }
    } else if (program === PROGRAMS.token || program === PROGRAMS.token2022) {
      const tag = d[0];
      if (
        tag !== TokenInstruction.InitializeAccount &&
        tag !== TokenInstruction.InitializeAccount2 &&
        tag !== TokenInstruction.InitializeAccount3
      ) {
        continue;
      }
      const decoded = decodeToken(ix, new PublicKey(program));
      const owner =
        decoded.data.instruction === TokenInstruction.InitializeAccount
          ? (decoded.keys as { owner: { pubkey: PublicKey } }).owner.pubkey
          : (decoded.data as { owner: PublicKey }).owner;
      if (!owner.equals(opts.wallet)) throw new TransactionRejected("token account must be initialized for the wallet");
      const account = ix.accountKeyIndexes[0];
      if (isStatic(account)) ownedInTx.add(staticKeys[account]!.toBase58());
    }
  }

  const isWalletAccount = (pk: PublicKey): boolean => {
    if (pk.equals(opts.wallet)) return true;
    const b58 = pk.toBase58();
    return opts.walletTokenAccounts.has(b58) || ownedInTx.has(b58);
  };

  // Pass 2: validate every instruction.
  const programs = new Set<string>();
  const routes: string[] = [];
  const createdNeedingInit = new Set<string>();
  let solOut = 0n;
  let cuLimit: bigint | undefined;
  let cuPriceMicroLamports = 0n;

  for (const ix of instructions) {
    const program = programOf(ix);
    programs.add(program);
    const d = ix.data;

    switch (program) {
      case PROGRAMS.computeBudget: {
        // SetLoadedAccountsDataSizeLimit (tag 4, u32 arg) only lowers a limit
        // and is unknown to web3.js v1's decoder, so allow it explicitly.
        if (d[0] === 4 && d.length === 5) break;
        const cbIx = toInstruction(ix);
        try {
          const type = ComputeBudgetInstruction.decodeInstructionType(cbIx);
          if (type === "SetComputeUnitLimit") {
            cuLimit = BigInt(ComputeBudgetInstruction.decodeSetComputeUnitLimit(cbIx).units);
          } else if (type === "SetComputeUnitPrice") {
            cuPriceMicroLamports = BigInt(ComputeBudgetInstruction.decodeSetComputeUnitPrice(cbIx).microLamports);
          } else if (type !== "RequestHeapFrame") {
            throw new TransactionRejected(`compute budget instruction ${type} is not allowed`);
          }
        } catch (err) {
          if (err instanceof TransactionRejected) throw err;
          throw new TransactionRejected(`compute budget instruction ${d[0]} is not allowed or malformed`);
        }
        break;
      }
      case PROGRAMS.system: {
        const sysIx = toInstruction(ix);
        let type: string;
        try {
          type = SystemInstruction.decodeInstructionType(sysIx);
        } catch {
          throw new TransactionRejected("malformed system instruction");
        }
        try {
          if (type === "Transfer") {
            const t = SystemInstruction.decodeTransfer(sysIx);
            if (t.fromPubkey.equals(opts.wallet)) {
              if (!isWalletAccount(t.toPubkey)) {
                throw new TransactionRejected("SOL transfer to an account not owned by the wallet");
              }
              solOut += BigInt(t.lamports);
            }
          } else if (type === "Create" || type === "CreateWithSeed") {
            const c = type === "Create" ? SystemInstruction.decodeCreateAccount(sysIx) : SystemInstruction.decodeCreateWithSeed(sysIx);
            if (!TOKEN_PROGRAMS.some((p) => p.equals(c.programId))) {
              throw new TransactionRejected("created account must be a token account");
            }
            if (c.newAccountPubkey.equals(UNRESOLVED)) throw new TransactionRejected("created account must be a static key");
            createdNeedingInit.add(c.newAccountPubkey.toBase58());
            if (c.fromPubkey.equals(opts.wallet)) solOut += BigInt(c.lamports);
          } else {
            throw new TransactionRejected(`system instruction ${type} is not allowed`);
          }
        } catch (err) {
          if (err instanceof TransactionRejected) throw err;
          throw new TransactionRejected("malformed system instruction");
        }
        break;
      }
      case PROGRAMS.token:
      case PROGRAMS.token2022: {
        const decoded = decodeToken(ix, new PublicKey(program));
        const tag = decoded.data.instruction;
        if (
          tag === TokenInstruction.InitializeAccount ||
          tag === TokenInstruction.InitializeAccount2 ||
          tag === TokenInstruction.InitializeAccount3 ||
          tag === TokenInstruction.SyncNative
        ) {
          break; // owner checked in pass 1
        }
        if (tag === TokenInstruction.CloseAccount) {
          const { destination } = decoded.keys as { destination: { pubkey: PublicKey } };
          if (!destination.pubkey.equals(opts.wallet)) {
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
        routes.push(checkJupiterRoute(ix, opts, walletIdx, keyAt, routes.length));
        break;
      }
      default:
        // Memo or an operator-added program (EXTRA_ALLOWED_PROGRAMS).
        break;
    }
  }

  for (const created of createdNeedingInit) {
    if (!ownedInTx.has(created)) throw new TransactionRejected("created account is not initialized for the wallet");
  }
  if (routes.length === 0) throw new TransactionRejected("transaction does not contain a Jupiter route");

  const effectiveLimit = cuLimit ?? DEFAULT_CU_LIMIT_PER_IX * BigInt(instructions.length);
  const limit = effectiveLimit > MAX_CU_LIMIT ? MAX_CU_LIMIT : effectiveLimit;
  const priorityFee = (cuPriceMicroLamports * limit + 999_999n) / 1_000_000n;
  if (priorityFee > opts.maxPriorityFeeLamports) {
    throw new TransactionRejected(`priority fee ${priorityFee} lamports exceeds cap ${opts.maxPriorityFeeLamports}`);
  }

  const maxOut = opts.swapInputLamports + opts.maxSolOverheadLamports;
  if (solOut > maxOut) {
    throw new TransactionRejected(`top-level SOL outflow ${solOut} lamports exceeds allowed ${maxOut}`);
  }

  return { programs: [...programs], topLevelSolOutLamports: solOut, priorityFeeLamports: priorityFee, routes };
}

function checkJupiterRoute(
  ix: MessageCompiledInstruction,
  opts: InspectOptions,
  walletIdx: number,
  keyAt: (i: number | undefined) => PublicKey | undefined,
  routesSoFar: number,
): string {
  const d = Buffer.from(ix.data);
  const layout = JUPITER_ROUTES.get(Array.from(d.subarray(0, 8)).join(","));
  if (!layout) throw new TransactionRejected("unknown or unsupported Jupiter instruction");
  if (routesSoFar > 0) throw new TransactionRejected("transaction contains more than one Jupiter route");
  if (d.length < layout.argsAt + 18) throw new TransactionRejected("malformed Jupiter route");

  const inAmount = d.readBigUInt64LE(layout.argsAt);
  const quotedOut = d.readBigUInt64LE(layout.argsAt + 8);
  const slippageBps = d.readUInt16LE(layout.argsAt + 16);
  if (inAmount !== opts.expectedInAmount) {
    throw new TransactionRejected(`Jupiter route spends ${inAmount}, order says ${opts.expectedInAmount}`);
  }
  if (quotedOut < opts.expectedOutAmount) {
    throw new TransactionRejected(`Jupiter route quotes ${quotedOut}, below the order's ${opts.expectedOutAmount}`);
  }
  if (slippageBps > opts.maxSlippageBps) {
    throw new TransactionRejected(`Jupiter route slippage ${slippageBps}bps exceeds max ${opts.maxSlippageBps}`);
  }

  if (ix.accountKeyIndexes[layout.authority] !== walletIdx) {
    throw new TransactionRejected("Jupiter route authority is not the wallet");
  }
  // Mints are often loaded from lookup tables; check them when static. The
  // destination check below pins the mint anyway (an ATA address encodes it).
  const destMint = keyAt(ix.accountKeyIndexes[layout.destMint]);
  if (destMint && !destMint.equals(UNRESOLVED) && destMint.toBase58() !== opts.outputMint) {
    throw new TransactionRejected("Jupiter route output mint does not match the order");
  }

  let dest: PublicKey | undefined;
  if (layout.dest !== undefined) {
    dest = keyAt(ix.accountKeyIndexes[layout.dest]);
  } else {
    const optional = keyAt(ix.accountKeyIndexes[layout.optionalDest!]);
    dest = optional?.toBase58() === PROGRAMS.jupiterV6 ? keyAt(ix.accountKeyIndexes[layout.userDest!]) : optional;
  }
  // Only the wallet's ATA for the output mint: its address pins both owner and mint.
  if (!dest || !opts.outputTokenAccounts.has(dest.toBase58())) {
    throw new TransactionRejected("Jupiter route output does not go to the wallet's token account for the output mint");
  }
  return layout.name;
}

export function parseProgramList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      try {
        return new PublicKey(s).toBase58();
      } catch {
        throw new Error(`invalid program id: ${s}`);
      }
    });
}
