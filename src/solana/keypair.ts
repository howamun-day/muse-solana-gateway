import { decodeBase58, encodeBase58 } from "./base58";
import { bytesEqual, bytesToBase64Url } from "./bytes";

export interface Signer {
  /** Base58 public key. */
  readonly address: string;
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/**
 * Load a signer from a secret key in either format:
 *  - base58 of the 64-byte secret key (Phantom / Solflare export format)
 *  - JSON array of 64 numbers (solana-keygen `id.json` format)
 *
 * The private key is imported into WebCrypto as non-extractable, so it cannot
 * be read back out of the CryptoKey once loaded.
 */
export async function loadSigner(secret: string): Promise<Signer> {
  const raw = parseSecret(secret.trim());
  if (raw.length !== 64) throw new Error("wallet secret key must be 64 bytes");
  const seed = raw.subarray(0, 32);
  const publicKey = raw.slice(32, 64);

  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", d: bytesToBase64Url(seed), x: bytesToBase64Url(publicKey) },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  raw.fill(0);

  const signer: Signer = {
    address: encodeBase58(publicKey),
    publicKey,
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, message));
    },
  };

  // The JWK import trusts `x`; make sure it actually matches the seed so a
  // corrupted secret fails loudly instead of producing invalid signatures.
  await assertKeyConsistent(signer);
  return signer;
}

function parseSecret(secret: string): Uint8Array {
  if (secret.startsWith("[")) {
    const arr: unknown = JSON.parse(secret);
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error("wallet secret key JSON must be an array of bytes");
    }
    return Uint8Array.from(arr as number[]);
  }
  return decodeBase58(secret);
}

async function assertKeyConsistent(signer: Signer): Promise<void> {
  const probe = new TextEncoder().encode("muse-solana-gateway:key-check");
  const sig = await signer.sign(probe);
  const pub = await crypto.subtle.importKey("raw", signer.publicKey, { name: "Ed25519" }, false, [
    "verify",
  ]);
  const ok = await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, probe);
  if (!ok) throw new Error("wallet secret key is inconsistent (public half does not match seed)");
}

export function sameAddress(a: Uint8Array, b: Uint8Array): boolean {
  return bytesEqual(a, b);
}
