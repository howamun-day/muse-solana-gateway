import { describe, expect, it } from "vitest";
import { decodeBase58, encodeBase58, isSolanaAddress } from "../src/solana/base58";
import { SOL_MINT, USDC_MINT } from "../src/config";
import { PROGRAMS } from "../src/solana/inspect";
import { randomBytes } from "./helpers";

describe("base58", () => {
  it("encodes known vectors", () => {
    expect(encodeBase58(new Uint8Array())).toBe("");
    expect(encodeBase58(Uint8Array.from([0]))).toBe("1");
    expect(encodeBase58(new TextEncoder().encode("hello world"))).toBe("StV1DL6CwTryKyV");
    expect(encodeBase58(new Uint8Array(32))).toBe(PROGRAMS.system);
  });

  it("round-trips random byte strings of many lengths", () => {
    for (let len = 0; len <= 70; len++) {
      const bytes = randomBytes(len);
      expect(decodeBase58(encodeBase58(bytes))).toEqual(bytes);
    }
  });

  it("preserves leading zero bytes as leading '1's", () => {
    const bytes = Uint8Array.from([0, 0, 0, 1, 2, 3]);
    const enc = encodeBase58(bytes);
    expect(enc.startsWith("111")).toBe(true);
    expect(enc[3]).not.toBe("1");
    expect(decodeBase58(enc)).toEqual(bytes);
    expect(decodeBase58("111")).toEqual(new Uint8Array(3));
    expect(decodeBase58("")).toEqual(new Uint8Array());
  });

  it("rejects characters outside the alphabet", () => {
    for (const bad of ["0", "O", "I", "l", "abc+", "abc def", "é"]) {
      expect(() => decodeBase58(bad)).toThrow(/invalid base58/);
    }
  });

  it("isSolanaAddress accepts real addresses and rejects others", () => {
    expect(isSolanaAddress(SOL_MINT)).toBe(true);
    expect(isSolanaAddress(USDC_MINT)).toBe(true);
    expect(isSolanaAddress(PROGRAMS.system)).toBe(true);
    expect(isSolanaAddress("")).toBe(false);
    expect(isSolanaAddress("SOL")).toBe(false);
    // right length range but invalid characters
    expect(isSolanaAddress("0".repeat(40))).toBe(false);
    // decodes, but not to 32 bytes
    expect(isSolanaAddress(encodeBase58(randomBytes(31).fill(9)))).toBe(false);
    expect(isSolanaAddress(encodeBase58(randomBytes(33).fill(9)))).toBe(false);
    // too long
    expect(isSolanaAddress(`${SOL_MINT}1`.padEnd(45, "1"))).toBe(false);
  });
});
