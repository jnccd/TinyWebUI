/**
 * llama.cpp can end a reasoning block mid-generation. The chat request opts in
 * with `reasoning_control: true`; while that completion streams, its id targets
 * POST /v1/chat/completions/control with `{ id, action: "reasoning_end" }`.
 *
 * This is llama.cpp's own protocol, not an OpenAI one. The endpoint is probed
 * once per local connection (with a fake id, which matches nothing) so the
 * page only offers Skip reasoning where it can work.
 */
import type { ProviderConfig } from './types.ts';

const PROBE_TIMEOUT_MS = 2500;
const SKIP_TIMEOUT_MS = 10_000;
const PROBE_ID = '__tinysuite_reasoning_probe__';
const probeCache = new Map<string, Promise<boolean>>();

/** The control route follows the chat route; llama.cpp also registers the /v1 spelling. */
function controlUrls(baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, '');
  return /\/v1$/i.test(base)
    ? [`${base}/chat/completions/control`]
    : [`${base}/v1/chat/completions/control`, `${base}/chat/completions/control`];
}

function controlHeaders(cfg: Pick<ProviderConfig, 'apiKey'>): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {})
  };
}

/** Whether this is a connection where llama.cpp's control protocol is worth probing. */
export function localInferenceEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1'
      || host.endsWith('.local')
      || /^(10\.|192\.168\.|169\.254\.)/.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  } catch {
    return false;
  }
}

type ControlReply =
  | { supported: true; success: boolean; message?: string }
  | { supported: false; error: string };

async function sendControl(cfg: Pick<ProviderConfig, 'baseUrl' | 'apiKey'>, body: Record<string, unknown>, timeoutMs: number): Promise<ControlReply> {
  let last = '';
  for (const url of controlUrls(cfg.baseUrl)) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: controlHeaders(cfg),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
      const data = await res.json().catch(() => null) as { success?: unknown; message?: unknown } | null;
      // 404/405 means this spelling is not here; the other one might be.
      if (res.status === 404 || res.status === 405) { last = `${res.status} ${res.statusText}`.trim(); continue; }
      if (res.ok && data && typeof data.success === 'boolean') {
        return { supported: true, success: data.success === true, ...(typeof data.message === 'string' ? { message: data.message } : {}) };
      }
      return { supported: false, error: res.ok ? 'the endpoint answered without a control result' : `${res.status} ${res.statusText}`.trim() };
    } catch (err) {
      return { supported: false, error: (err as Error).message || 'control request failed' };
    }
  }
  return { supported: false, error: last || 'the endpoint has no reasoning control route' };
}

/** Once per connection/model: does this endpoint speak llama.cpp's reasoning control? */
export function reasoningControlSupported(cfg: ProviderConfig): Promise<boolean> {
  const key = `${cfg.baseUrl}\0${cfg.apiKey || ''}\0${cfg.model}`;
  let probe = probeCache.get(key);
  if (!probe) {
    probe = sendControl(cfg, { id: PROBE_ID, action: 'reasoning_end', model: cfg.model }, PROBE_TIMEOUT_MS)
      .then((reply) => reply.supported);
    probeCache.set(key, probe);
  }
  return probe;
}

/** Ends the active completion's reasoning block, if it is still thinking. */
export async function skipReasoning(cfg: Pick<ProviderConfig, 'baseUrl' | 'apiKey' | 'model'>, completionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const reply = await sendControl(cfg, { id: completionId, action: 'reasoning_end', model: cfg.model }, SKIP_TIMEOUT_MS);
  if (reply.supported && reply.success) return { ok: true };
  if (reply.supported) return { ok: false, error: reply.message || 'the model is not reasoning right now' };
  return { ok: false, error: reply.error || 'this endpoint does not support reasoning control' };
}
