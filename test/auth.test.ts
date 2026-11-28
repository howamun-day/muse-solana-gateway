import { describe, expect, it } from "vitest";
import { extractToken, tokenMatches } from "../src/auth";

const h = (init: Record<string, string>) => new Headers(init);
const TOKEN = "t".repeat(32);

describe("extractToken", () => {
  it("reads Authorization: Bearer (case-insensitive scheme, trimmed)", () => {
    expect(extractToken(h({ authorization: `Bearer ${TOKEN}` }))).toBe(TOKEN);
    expect(extractToken(h({ authorization: `bearer   ${TOKEN}  ` }))).toBe(TOKEN);
    expect(extractToken(h({ Authorization: `BEARER ${TOKEN}` }))).toBe(TOKEN);
  });

  it("reads X-API-Key when there is no Authorization header", () => {
    expect(extractToken(h({ "x-api-key": ` ${TOKEN} ` }))).toBe(TOKEN);
    expect(extractToken(h({ "X-API-Key": TOKEN }))).toBe(TOKEN);
  });

  it("returns null for missing/blank/non-bearer credentials", () => {
    expect(extractToken(h({}))).toBeNull();
    expect(extractToken(h({ "x-api-key": "   " }))).toBeNull();
    expect(extractToken(h({ authorization: `Basic ${TOKEN}` }))).toBeNull();
    expect(extractToken(h({ authorization: "Bearer" }))).toBeNull();
    // a non-bearer Authorization header does not fall back to X-API-Key
    expect(extractToken(h({ authorization: "Basic abc", "x-api-key": TOKEN }))).toBeNull();
  });
});

describe("tokenMatches", () => {
  it("matches equal tokens only", async () => {
    expect(await tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(await tokenMatches(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(await tokenMatches(TOKEN.slice(1), TOKEN)).toBe(false);
    expect(await tokenMatches("u".repeat(32), TOKEN)).toBe(false);
  });

  it("fails closed when the expected token is missing or shorter than 32 chars", async () => {
    const short = "s".repeat(31);
    expect(await tokenMatches(short, short)).toBe(false);
    expect(await tokenMatches("", "")).toBe(false);
    expect(await tokenMatches(TOKEN, undefined)).toBe(false);
    expect(await tokenMatches(null, TOKEN)).toBe(false);
    expect(await tokenMatches("", TOKEN)).toBe(false);
  });
});
