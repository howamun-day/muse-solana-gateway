import { describe, expect, it } from "vitest";
import { decodeBase58, encodeBase58 } from "../src/solana/base58";
import { PROGRAMS } from "../src/solana/inspect";
import { associatedTokenAddress, findProgramAddress, isOnCurve } from "../src/solana/pda";
import { generateKeypair, randomBytes } from "./helpers";

const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const MINT = "CHWqgrCM9BsRM6Mhd75sHbUsSNFNW8azTyjjqNLfK3Ue";
const MINT_2022 = "FJW95bhsDM9wS1cyzHCENSPyKZEXDSFstktsoN3VAfNt";
const ATA = "15ayAdh4NbuUd2esBCHNuM8XUrTZBKkxY3YzRFRjKat";
const ATA_2022 = "13jZmJ2j8TZ6G3Myp6PTDe2pHcibK8dFY1WMPtshryzk";

describe("associatedTokenAddress", () => {
  it("matches known vectors for Token and Token-2022", async () => {
    expect(await associatedTokenAddress(OWNER, MINT, PROGRAMS.token)).toBe(ATA);
    expect(await associatedTokenAddress(OWNER, MINT_2022, PROGRAMS.token2022)).toBe(ATA_2022);
  });

  it("depends on the token program, mint and owner", async () => {
    const a = await associatedTokenAddress(OWNER, MINT, PROGRAMS.token);
    expect(await associatedTokenAddress(OWNER, MINT, PROGRAMS.token2022)).not.toBe(a);
    expect(await associatedTokenAddress(OWNER, MINT_2022, PROGRAMS.token)).not.toBe(a);
    expect(await associatedTokenAddress(MINT, OWNER, PROGRAMS.token)).not.toBe(a);
  });

  it("is deterministic", async () => {
    expect(await associatedTokenAddress(OWNER, MINT, PROGRAMS.token)).toBe(await associatedTokenAddress(OWNER, MINT, PROGRAMS.token));
  });
});

describe("isOnCurve", () => {
  it("wallet public keys are on the curve; ATAs are not", async () => {
    expect(isOnCurve(decodeBase58(OWNER))).toBe(true);
    for (let i = 0; i < 5; i++) expect(isOnCurve((await generateKeypair()).publicKey)).toBe(true);
    expect(isOnCurve(decodeBase58(ATA))).toBe(false);
    expect(isOnCurve(decodeBase58(ATA_2022))).toBe(false);
  });

  it("rejects wrong lengths", () => {
    expect(isOnCurve(new Uint8Array(31))).toBe(false);
    expect(isOnCurve(new Uint8Array(33))).toBe(false);
  });

  it("ignores the sign bit (like curve25519-dalek decompress)", async () => {
    const pub = (await generateKeypair()).publicKey;
    const flipped = pub.slice();
    flipped[31]! ^= 0x80;
    expect(isOnCurve(flipped)).toBe(true);
  });

  it("classifies random bytes roughly half on / half off", () => {
    let on = 0;
    for (let i = 0; i < 200; i++) if (isOnCurve(randomBytes(32))) on++;
    expect(on).toBeGreaterThan(50);
    expect(on).toBeLessThan(150);
  });
});

describe("findProgramAddress", () => {
  it("returns an off-curve 32-byte address consistent with associatedTokenAddress", async () => {
    const pda = await findProgramAddress(
      [decodeBase58(OWNER), decodeBase58(PROGRAMS.token), decodeBase58(MINT)],
      decodeBase58(PROGRAMS.associatedToken),
    );
    expect(pda).toHaveLength(32);
    expect(isOnCurve(pda)).toBe(false);
    expect(encodeBase58(pda)).toBe(ATA);
  });

  it("works with arbitrary seeds and different programs", async () => {
    const seeds = [new TextEncoder().encode("vault"), randomBytes(32)];
    const a = await findProgramAddress(seeds, decodeBase58(PROGRAMS.jupiterV6));
    const b = await findProgramAddress(seeds, decodeBase58(PROGRAMS.token));
    expect(isOnCurve(a)).toBe(false);
    expect(encodeBase58(a)).not.toBe(encodeBase58(b));
  });
});
