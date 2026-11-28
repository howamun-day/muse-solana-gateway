export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class UpstreamError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    message: string,
  ) {
    super(`${service}: ${message}`);
    this.name = "UpstreamError";
  }
}

const MAX_429_WAIT_MS = 2_500;

/**
 * GET/POST JSON with a timeout. Upstream bodies are truncated in errors.
 * A 429 is retried once after a short wait: the upstream rejected the request
 * without processing it, so the retry cannot duplicate a side effect.
 */
export async function fetchJson<T>(
  fetcher: FetchLike,
  service: string,
  url: string,
  init: RequestInit & { timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const { timeoutMs = 15_000, sleep = defaultSleep, ...rest } = init;
  let res: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetcher(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      // Runtime fetch errors can quote the URL, which may embed an API key
      // (e.g. SOLANA_RPC_URL). Only report the kind of failure.
      const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new UpstreamError(service, 0, timeout ? "request timed out" : "network error");
    }
    if (res.status !== 429 || attempt === 1) break;
    await res.body?.cancel();
    await sleep(retryDelayMs(res));
  }
  res = res!;
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(service, res.status, `HTTP ${res.status}: ${redact(text.slice(0, 300), url)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(service, res.status, "invalid JSON response");
  }
}

function retryDelayMs(res: Response): number {
  const retryAfter = Number(res.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, MAX_429_WAIT_MS);
  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    const ms = reset * 1000 - Date.now();
    if (ms > 0) return Math.min(ms, MAX_429_WAIT_MS);
  }
  return MAX_429_WAIT_MS;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Remove the request URL and anything that looks like a credential from upstream text. */
export function redact(text: string, url: string): string {
  let out = text;
  try {
    const u = new URL(url);
    for (const secret of [u.href, u.pathname.length > 1 ? u.pathname : "", u.search]) {
      if (secret) out = out.split(secret).join("[redacted]");
    }
  } catch {
    /* not a URL */
  }
  return out.replace(/(api[-_]?key|token|secret)=([^&\s"']+)/gi, "$1=[redacted]");
}
