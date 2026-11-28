import type { Env } from "./config";
import { ApiError } from "./errors";
import { type Signer, loadSigner } from "./solana/keypair";

// Cache per isolate. Keyed by the secret string so a rotated secret (new
// deployment) is picked up; the cached CryptoKey is non-extractable.
let cached: { secret: string; signer: Promise<Signer> } | undefined;

export function getSigner(env: Env): Promise<Signer> {
  const secret = env.WALLET_SECRET_KEY;
  if (!secret) throw new ApiError(500, "misconfigured", "WALLET_SECRET_KEY is not set");
  if (cached?.secret !== secret) {
    const signer = loadSigner(secret).catch(() => {
      cached = undefined;
      // Never echo the underlying error: it could reference key material.
      throw new ApiError(500, "misconfigured", "WALLET_SECRET_KEY could not be loaded");
    });
    cached = { secret, signer };
  }
  return cached.signer;
}
