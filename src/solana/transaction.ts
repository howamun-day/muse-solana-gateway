// Parse / sign Solana wire-format transactions (legacy and v0) without a
// full SDK. Only what the gateway needs: locate the signer slot, read the
// top-level instructions for policy checks, and write our signature in.

export interface CompiledInstruction {
  programIdIndex: number;
  accountIndexes: number[];
  data: Uint8Array;
}

export interface ParsedTransaction {
  version: "legacy" | 0;
  signatures: Uint8Array[];
  /** Raw message bytes (what gets signed). */
  message: Uint8Array;
  header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  /** Static account keys only (lookup-table addresses are not resolved). */
  staticAccountKeys: Uint8Array[];
  recentBlockhash: Uint8Array;
  instructions: CompiledInstruction[];
  /** Byte offset of the signatures array inside the serialized tx. */
  signaturesOffset: number;
}

class Reader {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}

  u8(): number {
    if (this.offset >= this.bytes.length) throw new Error("transaction truncated");
    return this.bytes[this.offset++]!;
  }

  take(n: number): Uint8Array {
    if (this.offset + n > this.bytes.length) throw new Error("transaction truncated");
    const out = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** Solana "compact-u16" (shortvec) length prefix; canonical encodings only. */
  shortVec(): number {
    let value = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.u8();
      if (i > 0 && b === 0) throw new Error("non-canonical compact-u16");
      value |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (value > 0xffff) throw new Error("compact-u16 overflow");
        return value;
      }
    }
    throw new Error("invalid compact-u16");
  }
}

export function parseTransaction(bytes: Uint8Array): ParsedTransaction {
  const r = new Reader(bytes);
  const numSignatures = r.shortVec();
  const signaturesOffset = r.offset;
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < numSignatures; i++) signatures.push(r.take(64));

  const messageStart = r.offset;
  let version: "legacy" | 0 = "legacy";
  const first = bytes[r.offset];
  if (first !== undefined && (first & 0x80) !== 0) {
    const v = r.u8() & 0x7f;
    if (v !== 0) throw new Error(`unsupported transaction version ${v}`);
    version = 0;
  }

  const header = {
    numRequiredSignatures: r.u8(),
    numReadonlySignedAccounts: r.u8(),
    numReadonlyUnsignedAccounts: r.u8(),
  };

  const numKeys = r.shortVec();
  const staticAccountKeys: Uint8Array[] = [];
  for (let i = 0; i < numKeys; i++) staticAccountKeys.push(r.take(32));
  const recentBlockhash = r.take(32);

  const numInstructions = r.shortVec();
  const instructions: CompiledInstruction[] = [];
  for (let i = 0; i < numInstructions; i++) {
    const programIdIndex = r.u8();
    const nAccounts = r.shortVec();
    const accountIndexes: number[] = [];
    for (let j = 0; j < nAccounts; j++) accountIndexes.push(r.u8());
    const dataLen = r.shortVec();
    instructions.push({ programIdIndex, accountIndexes, data: r.take(dataLen) });
  }

  if (version === 0) {
    const numLookups = r.shortVec();
    for (let i = 0; i < numLookups; i++) {
      r.take(32);
      r.take(r.shortVec());
      r.take(r.shortVec());
    }
  }

  if (r.offset !== bytes.length) throw new Error("trailing bytes after transaction message");
  if (numSignatures !== header.numRequiredSignatures) {
    throw new Error("signature count does not match message header");
  }
  if (header.numRequiredSignatures > staticAccountKeys.length) {
    throw new Error("more signers than account keys");
  }

  return {
    version,
    signatures,
    message: bytes.subarray(messageStart),
    header,
    staticAccountKeys,
    recentBlockhash,
    instructions,
    signaturesOffset,
  };
}

/** Index of `publicKey` among the required signers, or -1. */
export function signerIndex(tx: ParsedTransaction, publicKey: Uint8Array): number {
  for (let i = 0; i < tx.header.numRequiredSignatures; i++) {
    const key = tx.staticAccountKeys[i]!;
    if (key.length === publicKey.length && key.every((b, j) => b === publicKey[j])) return i;
  }
  return -1;
}

/** Returns a copy of the serialized tx with `signature` written at `index`. */
export function withSignature(
  serialized: Uint8Array,
  tx: ParsedTransaction,
  index: number,
  signature: Uint8Array,
): Uint8Array {
  if (signature.length !== 64) throw new Error("signature must be 64 bytes");
  const out = serialized.slice();
  out.set(signature, tx.signaturesOffset + index * 64);
  return out;
}
