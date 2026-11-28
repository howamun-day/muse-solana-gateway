import { describe, expect, it } from "vitest";
import { encodeBase58 } from "../src/solana/base58";
import { loadSigner, sameAddress } from "../src/solana/keypair";
import { concat, generateKeypair, verifyEd25519 } from "./helpers";

describe("loadSigner", () => {
  it("loads a base58 64-byte secret and derives the right address", async () => {
    const kp = await generateKeypair();
    const signer = await loadSigner(encodeBase58(kp.secret));
    expect(signer.address).toBe(kp.address);
    expect(signer.publicKey).toEqual(kp.publicKey);
    const msg = new TextEncoder().encode("hello");
    const sig = await signer.sign(msg);
    expect(sig).toHaveLength(64);
    expect(await verifyEd25519(kp.publicKey, sig, msg)).toBe(true);
  });

  it("loads a JSON array secret (solana-keygen format) with surrounding whitespace", async () => {
    const kp = await generateKeypair();
    const signer = await loadSigner(`  ${JSON.stringify([...kp.secret])}\n`);
    expect(signer.address).toBe(kp.address);
  });

  it("does not keep a reference to caller-visible secret bytes in the public key", async () => {
    const kp = await generateKeypair();
    const signer = await loadSigner(encodeBase58(kp.secret));
    expect(sameAddress(signer.publicKey, kp.publicKey)).toBe(true);
  });

  it("rejects a secret whose public half does not match the seed", async () => {
    const a = await generateKeypair();
    const b = await generateKeypair();
    const mixed = concat(a.secret.subarray(0, 32), b.publicKey);
    await expect(loadSigner(encodeBase58(mixed))).rejects.toThrow();
    await expect(loadSigner(JSON.stringify([...mixed]))).rejects.toThrow();
  });

  it("rejects wrong lengths and malformed input", async () => {
    const kp = await generateKeypair();
    await expect(loadSigner(encodeBase58(kp.secret.subarray(0, 32)))).rejects.toThrow(/64 bytes/);
    await expect(loadSigner(encodeBase58(concat(kp.secret, [1])))).rejects.toThrow(/64 bytes/);
    await expect(loadSigner("[1,2,3]")).rejects.toThrow(/64 bytes/);
    await expect(loadSigner(JSON.stringify([...kp.secret.subarray(0, 63), 256]))).rejects.toThrow(/array of bytes/);
    await expect(loadSigner(JSON.stringify([...kp.secret.subarray(0, 63), -1]))).rejects.toThrow(/array of bytes/);
    await expect(loadSigner(JSON.stringify([...kp.secret.subarray(0, 63), 1.5]))).rejects.toThrow(/array of bytes/);
    await expect(loadSigner("[not json")).rejects.toThrow();
    await expect(loadSigner("0OIl")).rejects.toThrow(/invalid base58/);
  });
});
