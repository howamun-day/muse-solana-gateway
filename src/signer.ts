import type { Env } from "./config";
import { ApiError } from "./errors";
import { type Signer, loadSigner } from "./solana/keypair";

// Cache per isolate, keyed by the secret string so a rotated secret (new
// deployment) is picked up.
let cached: { secret: string; signer: Signer } | undefined;

export async function getSigner(env: Env): Promise<Signer> {
  const secret = env.WALLET_SECRET_KEY;
  if (!secret) throw new ApiError(500, "misconfigured", "WALLET_SECRET_KEY is not set");
  if (cached?.secret !== secret) {
    try {
      cached = { secret, signer: loadSigner(secret) };
    } catch {
      cached = undefined;
      // Never echo the underlying error: it could reference key material.
      throw new ApiError(500, "misconfigured", "WALLET_SECRET_KEY could not be loaded");
    }
  }
  return cached.signer;
}
