/**
 * Model discovery for OpenAI-compatible endpoints.
 *
 * A chat endpoint's model-listing answer usually gives ids only. Local runtimes
 * also publish what the model can hold: llama.cpp's /v1/models puts the served
 * window in `meta.n_ctx` (its `context_length` is the trained maximum), Strata
 * puts it in `context_length` and `meta.n_ctx`, and some servers use OpenAI's
 * newer `max_model_len` / `limit.context` spellings. When the list says nothing
 * but the server has llama.cpp's /props next to /v1, that endpoint carries the
 * window in `default_generation_settings.n_ctx`.
 *
 * Only the endpoint's own numbers are used. A missing window stays missing:
 * inventing one would make the history or output budget wrong in a way the
 * person cannot see.
 */
import type { DiscoveredModel, DiscoverReply } from '../../shared/api.ts';

export interface DiscoverOptions {
  /** Injected by tests; the app uses the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const MAX_MODELS = 500;
const PROPS_TIMEOUT_MS = 2500;
const MODEL_TIMEOUT_MS = 8000;

const positiveInt = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** A context window from the first field the endpoint actually filled in. */
function windowOf(row: any): number | undefined {
  // llama.cpp's context_length is the model's trained maximum; meta.n_ctx is the
  // window this process serves. Prefer the served one when both are present.
  for (const value of [
    row?.meta?.n_ctx,
    row?.context_length,
    row?.max_model_len,
    row?.max_context_length,
    row?.context_window,
    row?.limit?.context
  ]) {
    const n = positiveInt(value);
    if (n) return n;
  }
  return undefined;
}

function outputOf(row: any): number | undefined {
  for (const value of [
    row?.max_output_tokens,
    row?.max_completion_tokens,
    row?.top_provider?.max_completion_tokens
  ]) {
    const n = positiveInt(value);
    if (n) return n;
  }
  return undefined;
}

/** Whether the endpoint explicitly says it can read pictures. Undefined means it did not say. */
function imagesOf(row: any): boolean | undefined {
  const modalities = row?.architecture?.input_modalities;
  if (Array.isArray(modalities)) return modalities.some((m: unknown) => m === 'image' || m === 'vision');
  if (typeof row?.modalities?.vision === 'boolean') return row.modalities.vision;
  if (typeof row?.vision === 'boolean') return row.vision;
  return undefined;
}

/**
 * A sensible output cap when the endpoint reports a window but no output
 * limit. The reply needs room without reserving nearly the whole window for a
 * model that was loaded to read long prompts.
 */
export function suggestedMaxOutputTokens(contextWindow: number | undefined): number | undefined {
  if (!contextWindow || contextWindow < 1) return undefined;
  return Math.max(64, Math.min(8192, Math.floor(contextWindow / 4)));
}

function endpointParts(baseUrl: string) {
  const base = new URL(baseUrl);
  const path = base.pathname.replace(/\/+$/, '');
  base.pathname = path;
  base.search = '';
  base.hash = '';
  return { base, path };
}

function propsUrl(baseUrl: string, model: string): string {
  const { base, path } = endpointParts(baseUrl);
  base.pathname = `${path.replace(/\/v1$/i, '')}/props`;
  base.searchParams.set('model', model);
  return base.toString();
}

function labelOf(row: any): string | undefined {
  for (const value of [row?.display_name, row?.name]) {
    if (typeof value === 'string' && value.trim() && value.trim() !== row?.id) return value.trim();
  }
  return undefined;
}

async function fetchJson(url: string, apiKey: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<{ ok: boolean; status: number; body: any }> {
  const res = await fetchImpl(url, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs)
  });
  let body: any = null;
  if (res.ok) body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

/** The model-listing URLs to try, following the same layout rules as chat requests. */
export function modelListUrls(baseUrl: string): string[] {
  try {
    const { base, path } = endpointParts(baseUrl);
    if (!path) return [`${base.origin}/v1/models`, `${base.origin}/models`];
    if (/\/v1$/i.test(path)) return [`${base.origin}${path}/models`];
    return [`${base.origin}${path}/models`, `${base.origin}${path}/v1/models`];
  } catch {
    return [];
  }
}

export interface ModelListProbe {
  /** True when the endpoint returned an OpenAI-style model list. */
  listed: boolean;
  /** True when at least one HTTP response came back. */
  reachable: boolean;
  /** The URL that listed the models, or the last one tried. */
  url?: string;
  /** The HTTP status of the listing, or of the last answer. */
  status?: number;
  rows: any[];
  /** Why no list was returned. */
  error?: string;
}

/**
 * Find an endpoint's model listing. A bare origin tries the standard /v1 path
 * first and the root path after it, matching how chat requests choose a path:
 * modern OpenAI-compatible servers often expose only /v1, while older local
 * runtimes may serve /models at the root.
 */
export async function probeModelList(baseUrl: string, apiKey = '', { fetch: fetchImpl = fetch, timeoutMs = MODEL_TIMEOUT_MS }: DiscoverOptions = {}): Promise<ModelListProbe> {
  const urls = modelListUrls(baseUrl);
  if (!urls.length) return { listed: false, reachable: false, rows: [], error: 'baseUrl must be an http(s) URL' };

  let last: { url: string; status: number } | null = null;
  for (const url of urls) {
    let got;
    try {
      got = await fetchJson(url, apiKey, fetchImpl, timeoutMs);
    } catch (err) {
      return { listed: false, reachable: false, url, rows: [], error: (err as Error).message };
    }
    const rows = got.ok
      ? Array.isArray(got.body?.data) ? got.body.data
        : Array.isArray(got.body?.models) ? got.body.models
        : null
      : null;
    if (rows) return { listed: true, reachable: true, url, status: got.status, rows };
    last = { url, status: got.status };
    if (got.status === 401 || got.status === 403) {
      return { listed: false, reachable: true, url, status: got.status, rows: [], error: `${got.status}: the endpoint rejected the key` };
    }
    // A missing route, or a 200 page that is not a model list, can mean the
    // server uses the other layout. A server error or 4xx answer is final.
    if (got.ok || got.status === 404 || got.status === 405) continue;
    break;
  }

  if (!last) return { listed: false, reachable: false, rows: [], error: 'the endpoint did not return a model list' };
  const { url, status } = last;
  return {
    listed: false,
    reachable: true,
    url,
    status,
    rows: [],
    error: status === 200 ? 'the endpoint did not return a model list' : `${status} from ${url}`
  };
}

/** The n_ctx a llama.cpp /props answer serves, or undefined when it has none. */
async function propsContext(baseUrl: string, model: string, apiKey: string, fetchImpl: typeof fetch): Promise<number | undefined> {
  try {
    const got = await fetchJson(propsUrl(baseUrl, model), apiKey, fetchImpl, PROPS_TIMEOUT_MS);
    if (!got.ok) return undefined;
    return positiveInt(got.body?.default_generation_settings?.n_ctx);
  } catch {
    // Not a llama.cpp server, or /props is disabled: the model-listing answer is all there is.
    return undefined;
  }
}

export async function discoverModels(baseUrl: string, apiKey = '', { fetch: fetchImpl = fetch, timeoutMs = MODEL_TIMEOUT_MS }: DiscoverOptions = {}): Promise<DiscoverReply> {
  const listed = await probeModelList(baseUrl, apiKey, { fetch: fetchImpl, timeoutMs });
  if (!listed.listed) {
    return {
      supported: false,
      models: [],
      ...(listed.error ? { error: listed.error } : {}),
      reachable: listed.reachable,
      ...(listed.status !== undefined ? { status: listed.status } : {})
    };
  }

  const byId = new Map<string, any>();
  for (const row of listed.rows.slice(0, MAX_MODELS)) {
    if (typeof row === 'string' && row.trim()) byId.set(row.trim(), { id: row.trim() });
    else if (row && typeof row === 'object' && typeof row.id === 'string' && row.id.trim()) byId.set(row.id.trim(), row);
  }

  const models: DiscoveredModel[] = [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, row]) => {
      const contextWindow = windowOf(row);
      const reportedOutput = outputOf(row);
      const output = reportedOutput && (!contextWindow || reportedOutput < contextWindow)
        ? reportedOutput
        : suggestedMaxOutputTokens(contextWindow);
      const label = labelOf(row);
      const images = imagesOf(row);
      return {
        id,
        ...(label ? { label } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(output ? { maxOutputTokens: output } : {}),
        ...(images !== undefined ? { images } : {})
      };
    });

  // Some llama.cpp builds omit meta.n_ctx from their model listing but answer /props. Try
  // it only where the list looks local and lacks a window: a remote provider's
  // /props would just be a 404 and must not multiply into one per model.
  const needProps = models.filter((m) => m.contextWindow === undefined && (
    models.length === 1 || byId.get(m.id)?.meta !== undefined || byId.get(m.id)?.owned_by === 'llamacpp'
  ));
  if (needProps.length) {
    const found = await Promise.all(needProps.map((m) => propsContext(baseUrl, m.id, apiKey, fetchImpl)));
    needProps.forEach((m, i) => {
      if (!found[i]) return;
      m.contextWindow = found[i];
      if (!m.maxOutputTokens) m.maxOutputTokens = suggestedMaxOutputTokens(found[i]);
    });
  }

  return {
    supported: true,
    models,
    reachable: true,
    status: 200
  };
}
