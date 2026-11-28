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

/** GET/POST JSON with a timeout. Upstream bodies are truncated in errors. */
export async function fetchJson<T>(
  fetcher: FetchLike,
  service: string,
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 15_000, ...rest } = init;
  let res: Response;
  try {
    res = await fetcher(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new UpstreamError(service, 0, err instanceof Error ? err.message : "request failed");
  }
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(service, res.status, `HTTP ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(service, res.status, "invalid JSON response");
  }
}
