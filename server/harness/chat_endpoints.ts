/**
 * Which URL a chat request should use.
 *
 * A connector's URL is normally the API root (`.../v1`), but local runtimes
 * are often entered as just the origin (`http://localhost:8080`). llama.cpp
 * answers `/chat/completions` and `/v1/chat/completions`; Strata only answers
 * `/v1/chat/completions`, while its discovery endpoint is served at both
 * `/models` and `/v1/models`. For a bare origin the standard /v1 path is
 * therefore tried first, with the root path kept as a fallback for a server
 * that only serves that. The working choice is remembered for the address;
 * a 404 from it sends the next request through the other layout again.
 */
const remembered = new Map<string, string>();

const normalise = (baseUrl: string) => baseUrl.replace(/\/+$/, '');

function candidates(baseUrl: string): string[] {
  const base = normalise(baseUrl);
  let path = '';
  try {
    path = new URL(base).pathname.replace(/\/+$/, '');
  } catch {
    // Not a URL: leave the path alone and let the provider explain it.
  }
  if (/\/v1$/i.test(path)) return [`${base}/chat/completions`];
  if (!path) return [`${base}/v1/chat/completions`, `${base}/chat/completions`];
  return [`${base}/chat/completions`, `${base}/v1/chat/completions`];
}

/** The chat URLs to try, in order, with a previously found layout first. */
export function chatEndpoints(baseUrl: string): string[] {
  const base = normalise(baseUrl);
  const urls = candidates(base);
  const cached = remembered.get(base);
  return cached && urls.includes(cached) ? [cached, ...urls.filter((url) => url !== cached)] : urls;
}

/** Remember the path that worked, so switching back does not pay for detection again. */
export function rememberChatEndpoint(baseUrl: string, url: string): void {
  const base = normalise(baseUrl);
  if (!candidates(base).includes(url)) return;
  remembered.set(base, url);
}

/** Forget one address (or all of them); tests use this between cases. */
export function forgetChatEndpoint(baseUrl?: string): void {
  if (baseUrl === undefined) remembered.clear();
  else remembered.delete(normalise(baseUrl));
}
