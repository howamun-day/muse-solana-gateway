import { Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { getSigner } from "../src/signer";
import type { Env } from "../src/config";
import { ApiError } from "../src/errors";
import { PROGRAMS } from "../src/solana/inspect";
import { isSolanaAddress, loadSigner } from "../src/solana/keypair";
import { buildTx, randomKey, rawIx, verifyEd25519 } from "./helpers";

describe("loadSigner", () => {
  it("loads a base58 64-byte secret", () => {
    const kp = Keypair.generate();
    const signer = loadSigner(bs58.encode(kp.secretKey));
    expect(signer.address).toBe(kp.publicKey.toBase58());
    expect(signer.publicKey.equals(kp.publicKey)).toBe(true);
  });

  it("loads a JSON array secret (solana-keygen format) with surrounding whitespace", () => {
    const kp = Keypair.generate();
    expect(loadSigner(`  ${JSON.stringify([...kp.secretKey])}\n`).address).toBe(kp.publicKey.toBase58());
  });

  it("signs a versioned transaction in the right slot and leaves other signatures alone", async () => {
    const kp = Keypair.generate();
    const signer = loadSigner(bs58.encode(kp.secretKey));
    const payer = randomKey();
    const tx = buildTx({ payer, instructions: [rawIx(PROGRAMS.memo, [signer.publicKey], [1], [signer.publicKey])] });
    signer.signTransaction(tx);
    const idx = tx.message.staticAccountKeys.findIndex((k) => k.equals(signer.publicKey));
    expect(idx).toBe(1);
    expect(tx.signatures[0]).toEqual(new Uint8Array(64)); // payer slot untouched
    expect(await verifyEd25519(signer.publicKey.toBytes(), tx.signatures[idx]!, tx.message.serialize())).toBe(true);
    // round trip keeps the signature
    const back = VersionedTransaction.deserialize(tx.serialize());
    expect(await verifyEd25519(signer.publicKey.toBytes(), back.signatures[idx]!, back.message.serialize())).toBe(true);
  });

  it("refuses to sign a transaction it is not a signer of", () => {
    const signer = loadSigner(bs58.encode(Keypair.generate().secretKey));
    const tx = buildTx({ payer: randomKey(), instructions: [rawIx(PROGRAMS.memo, [], [1])] });
    expect(() => signer.signTransaction(tx)).toThrow();
  });

  it("rejects a corrupted secret whose public half does not match the seed", () => {
    const a = Keypair.generate();
    const b = Keypair.generate();
    const mixed = new Uint8Array([...a.secretKey.subarray(0, 32), ...b.publicKey.toBytes()]);
    expect(() => loadSigner(bs58.encode(mixed))).toThrow();
    expect(() => loadSigner(JSON.stringify([...mixed]))).toThrow();
    const flipped = a.secretKey.slice();
    flipped[40]! ^= 1;
    expect(() => loadSigner(bs58.encode(flipped))).toThrow();
  });

  it("rejects wrong lengths and malformed input", () => {
    const kp = Keypair.generate();
    expect(() => loadSigner(bs58.encode(kp.secretKey.subarray(0, 32)))).toThrow();
    expect(() => loadSigner(bs58.encode(new Uint8Array([...kp.secretKey, 1])))).toThrow();
    expect(() => loadSigner("[1,2,3]")).toThrow();
    expect(() => loadSigner(JSON.stringify([...kp.secretKey.subarray(0, 63), 256]))).toThrow(/array of bytes/);
    expect(() => loadSigner(JSON.stringify([...kp.secretKey.subarray(0, 63), -1]))).toThrow(/array of bytes/);
    expect(() => loadSigner(JSON.stringify([...kp.secretKey.subarray(0, 63), 1.5]))).toThrow(/array of bytes/);
    expect(() => loadSigner("[not json")).toThrow();
    expect(() => loadSigner("0OIl")).toThrow();
    expect(() => loadSigner("")).toThrow();
  });
});

describe("getSigner", () => {
  const env = (secret: string) => ({ WALLET_SECRET_KEY: secret }) as unknown as Env;

  it("caches per secret and picks up a rotated secret", async () => {
    const s1 = bs58.encode(Keypair.generate().secretKey);
    const s2 = bs58.encode(Keypair.generate().secretKey);
    const a = await getSigner(env(s1));
    expect(await getSigner(env(s1))).toBe(a);
    const b = await getSigner(env(s2));
    expect(b).not.toBe(a);
    expect(b.address).not.toBe(a.address);
  });

  it("fails with a generic misconfigured error that never echoes the secret", async () => {
    const secret = "notavalidsecretkeyatall";
    const err = (await getSigner(env(secret)).catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(500);
    expect(err.code).toBe("misconfigured");
    expect(err.message).not.toContain(secret);
    await expect(getSigner(env(""))).rejects.toMatchObject({ code: "misconfigured" });
  });
});

describe("isSolanaAddress", () => {
  it("accepts real addresses and rejects others", () => {
    for (const a of [PROGRAMS.system, PROGRAMS.token, PROGRAMS.jupiterV6, "So11111111111111111111111111111111111111112", randomKey().toBase58()]) {
      expect(isSolanaAddress(a), a).toBe(true);
    }
    expect(isSolanaAddress("")).toBe(false);
    expect(isSolanaAddress("SOL")).toBe(false);
    expect(isSolanaAddress("0".repeat(40))).toBe(false); // invalid base58 chars
    expect(isSolanaAddress(bs58.encode(new Uint8Array(31).fill(9)))).toBe(false);
    expect(isSolanaAddress(bs58.encode(new Uint8Array(33).fill(9)))).toBe(false);
    expect(isSolanaAddress(`${PROGRAMS.token}1`.padEnd(45, "1"))).toBe(false);
  });
});
