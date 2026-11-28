import { Keypair, PublicKey, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

export interface Signer {
  /** Base58 public key. */
  readonly address: string;
  readonly publicKey: PublicKey;
  /** Add our signature to a (possibly partially signed) versioned transaction. */
  signTransaction(tx: VersionedTransaction): void;
}

/**
 * Load the wallet from its secret key in either format:
 *  - base58 of the 64-byte secret key (Phantom / Solflare export format)
 *  - JSON array of 64 numbers (solana-keygen `id.json` format)
 *
 * `Keypair.fromSecretKey` verifies that the public half matches the seed.
 */
export function loadSigner(secret: string): Signer {
  const keypair = Keypair.fromSecretKey(parseSecret(secret.trim()));
  return {
    address: keypair.publicKey.toBase58(),
    publicKey: keypair.publicKey,
    signTransaction(tx) {
      tx.sign([keypair]);
    },
  };
}

function parseSecret(secret: string): Uint8Array {
  if (secret.startsWith("[")) {
    const arr: unknown = JSON.parse(secret);
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error("wallet secret key JSON must be an array of bytes");
    }
    return Uint8Array.from(arr as number[]);
  }
  return bs58.decode(secret);
}

/** True when `value` is a base58 string that decodes to a 32-byte public key. */
export function isSolanaAddress(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  try {
    return bs58.decode(value).length === 32 && new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}
