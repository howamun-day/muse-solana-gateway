import { beforeAll, describe, expect, it } from "vitest";
import { loadSigner, type Signer } from "../src/solana/keypair";
import { parseTransaction, signerIndex, withSignature } from "../src/solana/transaction";
import { encodeBase58 } from "../src/solana/base58";
import { PROGRAMS } from "../src/solana/inspect";
import {
  type RawTx,
  concat,
  generateKeypair,
  key,
  randomBytes,
  randomKey,
  serializeMessage,
  serializeTx,
  shortVec,
  verifyEd25519,
} from "./helpers";

function legacyTx(over: Partial<RawTx> = {}): RawTx {
  const payer = randomKey();
  return {
    version: "legacy",
    header: [1, 0, 1],
    keys: [payer, randomKey(), key(PROGRAMS.system)],
    instructions: [{ programIdIndex: 2, accounts: [0, 1], data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] }],
    ...over,
  };
}

describe("shortVec helper (sanity)", () => {
  it("encodes compact-u16 like Solana", () => {
    expect([...shortVec(0)]).toEqual([0]);
    expect([...shortVec(127)]).toEqual([0x7f]);
    expect([...shortVec(128)]).toEqual([0x80, 0x01]);
    expect([...shortVec(300)]).toEqual([0xac, 0x02]);
    expect([...shortVec(16384)]).toEqual([0x80, 0x80, 0x01]);
  });
});

describe("parseTransaction", () => {
  it("parses a legacy transaction", () => {
    const raw = legacyTx();
    const bytes = serializeTx(raw);
    const tx = parseTransaction(bytes);
    expect(tx.version).toBe("legacy");
    expect(tx.signatures).toHaveLength(1);
    expect(tx.signaturesOffset).toBe(1);
    expect(tx.header).toEqual({ numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 });
    expect(tx.staticAccountKeys).toEqual(raw.keys);
    expect(tx.recentBlockhash).toEqual(new Uint8Array(32).fill(7));
    expect(tx.instructions).toEqual([
      { programIdIndex: 2, accounts: undefined, accountIndexes: [0, 1], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) },
    ].map(({ accounts: _, ...rest }) => rest));
    expect(tx.message).toEqual(serializeMessage(raw));
  });

  it("parses a v0 transaction with address lookup tables", () => {
    const alt1 = randomKey();
    const alt2 = randomKey();
    const raw = legacyTx({
      version: 0,
      instructions: [{ programIdIndex: 2, accounts: [0, 1, 3, 4, 5], data: [9, 9, 9] }],
      lookups: [
        { account: alt1, writable: [1, 2], readonly: [7] },
        { account: alt2, writable: [], readonly: [0, 200] },
      ],
    });
    const bytes = serializeTx(raw);
    const tx = parseTransaction(bytes);
    expect(tx.version).toBe(0);
    expect(tx.message[0]).toBe(0x80);
    expect(tx.message).toEqual(serializeMessage(raw));
    expect(tx.staticAccountKeys).toHaveLength(3);
    expect(tx.instructions[0]!.accountIndexes).toEqual([0, 1, 3, 4, 5]);
  });

  it("handles compact-u16 lengths above 127 (keys, accounts, data, lookup indexes)", () => {
    const keys = Array.from({ length: 130 }, () => randomKey());
    const data = randomBytes(300);
    const accounts = Array.from({ length: 150 }, (_, i) => i % 130);
    const lookupIdx = Array.from({ length: 140 }, (_, i) => i % 256);
    const raw: RawTx = {
      version: 0,
      header: [1, 0, 1],
      keys,
      instructions: [{ programIdIndex: 129, accounts, data }],
      lookups: [{ account: randomKey(), writable: lookupIdx, readonly: lookupIdx }],
    };
    const bytes = serializeTx(raw);
    const tx = parseTransaction(bytes);
    expect(tx.staticAccountKeys).toHaveLength(130);
    expect(tx.staticAccountKeys[129]).toEqual(keys[129]);
    expect(tx.instructions[0]!.accountIndexes).toEqual(accounts);
    expect(tx.instructions[0]!.data).toEqual(data);
  });

  it("handles multiple signatures", () => {
    const raw = legacyTx({ header: [2, 0, 1] });
    const sigs = [randomBytes(64), randomBytes(64)];
    const tx = parseTransaction(serializeTx({ ...raw, signatures: sigs }));
    expect(tx.signatures).toEqual(sigs);
  });

  it("rejects truncated input at every length", () => {
    const bytes = serializeTx(legacyTx({ version: 0, lookups: [{ account: randomKey(), writable: [1], readonly: [2] }] }));
    for (let len = 0; len < bytes.length; len++) {
      expect(() => parseTransaction(bytes.subarray(0, len)), `len ${len}`).toThrow();
    }
  });

  it("rejects trailing bytes", () => {
    const bytes = serializeTx(legacyTx());
    expect(() => parseTransaction(concat(bytes, [0]))).toThrow(/trailing bytes/);
    const v0 = serializeTx(legacyTx({ version: 0 }));
    expect(() => parseTransaction(concat(v0, [1, 2, 3]))).toThrow(/trailing bytes/);
  });

  it("rejects signature count that does not match the header", () => {
    const raw = legacyTx({ header: [2, 0, 1] });
    expect(() => parseTransaction(serializeTx({ ...raw, signatures: [new Uint8Array(64)] }))).toThrow(/signature count/);
    const raw1 = legacyTx();
    expect(() => parseTransaction(serializeTx({ ...raw1, signatures: [new Uint8Array(64), new Uint8Array(64)] }))).toThrow(
      /signature count/,
    );
  });

  it("rejects more signers than account keys", () => {
    const raw: RawTx = { version: "legacy", header: [2, 0, 0], keys: [randomKey()], instructions: [] };
    expect(() => parseTransaction(serializeTx(raw))).toThrow(/more signers/);
  });

  it("rejects unsupported versions", () => {
    const bytes = serializeTx(legacyTx({ version: 0 }));
    const tx = parseTransaction(bytes);
    const bad = bytes.slice();
    bad[tx.signaturesOffset + 64] = 0x81; // version 1
    expect(() => parseTransaction(bad)).toThrow(/unsupported transaction version 1/);
  });

  it("rejects an over-long compact-u16", () => {
    expect(() => parseTransaction(Uint8Array.from([0x80, 0x80, 0x80, 0x01]))).toThrow(/compact-u16/);
  });

  it("rejects non-canonical and overflowing compact-u16 values", () => {
    expect(() => parseTransaction(Uint8Array.from([0x81, 0x00]))).toThrow(/non-canonical/);
    expect(() => parseTransaction(Uint8Array.from([0x80, 0x80, 0x00]))).toThrow(/non-canonical/);
    expect(() => parseTransaction(Uint8Array.from([0x80, 0x80, 0x04]))).toThrow(/overflow/); // 65536
    expect(() => parseTransaction(Uint8Array.from([0xff, 0xff, 0x7f]))).toThrow(/overflow/);
    // 65535 is valid (then truncated)
    expect(() => parseTransaction(Uint8Array.from([0xff, 0xff, 0x03]))).toThrow(/truncated/);
    // non-canonical key count inside an otherwise valid tx
    const bytes = serializeTx(legacyTx());
    const at = 1 + 64 + 3;
    const nonCanon = concat(bytes.subarray(0, at), [bytes[at]! | 0x80, 0x00], bytes.subarray(at + 1));
    expect(() => parseTransaction(nonCanon)).toThrow(/non-canonical/);
  });

  it("rejects garbage", () => {
    expect(() => parseTransaction(new Uint8Array())).toThrow();
    expect(() => parseTransaction(randomBytes(10))).toThrow();
  });
});

describe("signerIndex / withSignature / signing", () => {
  let signer: Signer;
  beforeAll(async () => {
    const kp = await generateKeypair();
    signer = await loadSigner(encodeBase58(kp.secret));
  });

  it("finds the signer slot only among required signers", () => {
    const other = randomKey();
    const raw: RawTx = {
      version: "legacy",
      header: [2, 0, 1],
      keys: [other, signer.publicKey, key(PROGRAMS.system)],
      instructions: [],
    };
    const tx = parseTransaction(serializeTx(raw));
    expect(signerIndex(tx, signer.publicKey)).toBe(1);
    expect(signerIndex(tx, other)).toBe(0);
    expect(signerIndex(tx, randomKey())).toBe(-1);
    // present as a key but not a signer
    const nonSigner: RawTx = { ...raw, header: [1, 0, 1] };
    const tx2 = parseTransaction(serializeTx(nonSigner));
    expect(signerIndex(tx2, signer.publicKey)).toBe(-1);
  });

  it("writes the signature into the right slot and leaves other bytes intact", async () => {
    const other = randomKey();
    const raw: RawTx = {
      version: 0,
      header: [2, 0, 1],
      keys: [other, signer.publicKey, key(PROGRAMS.system)],
      instructions: [{ programIdIndex: 2, accounts: [1, 0], data: [2, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0] }],
      lookups: [{ account: randomKey(), writable: [3], readonly: [] }],
    };
    const otherSig = randomBytes(64);
    const serialized = serializeTx({ ...raw, signatures: [otherSig, new Uint8Array(64)] });
    const tx = parseTransaction(serialized);
    const idx = signerIndex(tx, signer.publicKey);
    const sig = await signer.sign(tx.message);
    const signed = withSignature(serialized, tx, idx, sig);

    expect(serialized.every((b, i) => i < 65 || i >= 129 ? true : b === 0)).toBe(true); // original untouched
    const reparsed = parseTransaction(signed);
    expect(reparsed.signatures[0]).toEqual(otherSig);
    expect(reparsed.signatures[1]).toEqual(sig);
    expect(reparsed.message).toEqual(tx.message);
    expect(await verifyEd25519(signer.publicKey, reparsed.signatures[1]!, reparsed.message)).toBe(true);
    // a tampered message does not verify
    const tampered = reparsed.message.slice();
    tampered[tampered.length - 1]! ^= 1;
    expect(await verifyEd25519(signer.publicKey, sig, tampered)).toBe(false);
  });

  it("rejects signatures that are not 64 bytes", () => {
    const serialized = serializeTx(legacyTx());
    const tx = parseTransaction(serialized);
    expect(() => withSignature(serialized, tx, 0, new Uint8Array(63))).toThrow(/64 bytes/);
  });
});
