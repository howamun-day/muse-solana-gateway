const MIN_TOKEN_LENGTH = 32;

/** Extract a bearer token from `Authorization: Bearer ...` or `X-API-Key`. */
export function extractToken(headers: Headers): string | null {
  const auth = headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return m ? m[1]!.trim() : null;
  }
  return headers.get("x-api-key")?.trim() || null;
}

/**
 * Constant-time token check. Both sides are hashed first so the comparison
 * time does not depend on the expected token's length or content.
 * Returns false (never throws) when the expected token is missing or weak, so
 * a misconfigured deployment fails closed.
 */
export async function tokenMatches(provided: string | null, expected: string | undefined): Promise<boolean> {
  if (!provided || !expected || expected.length < MIN_TOKEN_LENGTH) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}
