/**
 * Fills the settings draft from what an endpoint reports: every hosted model
 * gets a catalog entry, its context window, and a max-output cap when one is
 * known or can be derived from the window. An existing entry keeps its label,
 * prompt and choices; only the endpoint's own facts (window, and a blank
 * output cap) are filled in. Entries Discover added are marked, so a later
 * listing can remove the ones the endpoint no longer offers without touching a
 * hand-added model. Nothing is saved here: the page's Save does that.
 */
import { api } from '../../core/api.ts';
import type { DiscoverReply, DiscoveredModel } from '../../../../shared/api.ts';
import { modelDraft, type Draft, type ModelDraft } from '../settings/draft.ts';

export interface DiscoverTarget {
  /** '' for the default connection; 'default' is sent for its stored-key lookup. */
  connector: string;
  id: string;
  baseUrl: string;
  apiKey: string;
}

/** Whether the endpoint listed anything, and the line the page shows for it. */
export interface DiscoverOutcome {
  ok: boolean;
  message: string;
  added: number;
  updated: number;
  removed: number;
}

/** The id Discover gives a provider model when it first lists it. */
function generatedId(providerId: string): string {
  return providerId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
}

/**
 * Whether an entry came from Discover. New entries carry the flag explicitly.
 * Entries from before the flag did not, so those are recognized only when the
 * id looks generated from the provider model id and the label is that same
 * model id. A hand-added entry with a different label, or with the flag false,
 * is never removed automatically.
 */
function looksDiscovered(m: ModelDraft): boolean {
  if (m.discovered === true) return true;
  if (m.discovered === false) return false;
  const model = (m.model || '').trim();
  const label = (m.label || '').trim();
  if (!model || !label || label !== model) return false;
  const id = (m.id || '').trim();
  // A simple id equal to the provider id is how a hand-written entry is
  // usually made. Only an id that differs from the model (the generated form)
  // is evidence this one came from Discover.
  if (id === model) return false;
  const base = generatedId(model);
  return id === base || (id.startsWith(base) && /^-\d+$/.test(id.slice(base.length)));
}

function freshId(d: Draft, providerId: string): string {
  const base = generatedId(providerId);
  let id = base;
  for (let n = 2; d.models.some((m) => m.id === id); n++) id = `${base}-${n}`;
  return id;
}

/** Merge one endpoint listing into the draft, including pruning stale Discover entries. */
export function mergeDiscovered(draft: Draft, target: DiscoverTarget, found: DiscoveredModel[]): DiscoverOutcome {
  const foundIds = new Set(found.map((m) => m.id));
  const sameConnector = (m: ModelDraft) => (m.connector || '') === target.connector;

  let removed = 0;
  draft.models = draft.models.filter((m) => {
    if (!sameConnector(m) || foundIds.has(m.model || m.id)) return true;
    if (!looksDiscovered(m)) return true;
    removed++;
    return false;
  });

  let added = 0;
  let updated = 0;
  for (const f of found) {
    const existing = draft.models.find((m) => sameConnector(m) && (m.model || m.id) === f.id);
    if (existing) {
      let changed = false;
      if (existing.discovered === undefined && looksDiscovered(existing)) {
        existing.discovered = true;
        changed = true;
      }
      if (f.contextWindow && existing.contextWindow !== String(f.contextWindow)) {
        existing.contextWindow = String(f.contextWindow);
        changed = true;
      }
      if (!existing.overrides.maxTokens && f.maxOutputTokens) {
        existing.overrides.maxTokens = String(f.maxOutputTokens);
        changed = true;
      }
      if (!existing.label && f.label) {
        existing.label = f.label;
        changed = true;
      }
      if (changed) updated++;
      continue;
    }
    const id = freshId(draft, f.id);
    draft.models.push(modelDraft({
      id,
      label: f.label || f.id,
      model: f.id,
      connector: target.connector,
      contextWindow: f.contextWindow,
      maxTokens: f.maxOutputTokens,
      images: f.images,
      discovered: true
    }));
    added++;
  }

  // A removed Discover entry can have been the default. Keep a default that
  // still names an entry; otherwise start on the first one that remains.
  const current = draft.form.model.trim();
  if (!current || !draft.models.some((m) => m.id === current || (m.model || m.id) === current)) {
    const on = draft.models.filter((m) => m.enabled !== false);
    draft.form.model = (on[0] || draft.models[0])?.id.trim() || '';
  }

  const counts = [
    added ? `${added} added` : '',
    updated ? `${updated} updated` : '',
    removed ? `${removed} removed` : ''
  ].filter(Boolean);
  const message = counts.length
    ? `Models: ${counts.join(' · ')}`
    : found.length ? `All ${found.length} models are already listed.` : 'The endpoint listed no models.';
  return { ok: true, message, added, updated, removed };
}

export async function discoverInto(draft: Draft, target: DiscoverTarget): Promise<DiscoverOutcome> {
  const out = await api.post<DiscoverReply>('/api/connectors/discover', {
    id: target.id || 'default', baseUrl: target.baseUrl.trim(), apiKey: target.apiKey
  });
  if (!out.supported) {
    return {
      ok: false,
      message: out.error ? `Could not list models: ${out.error}` : 'The endpoint listed no models.',
      added: 0, updated: 0, removed: 0
    };
  }
  return mergeDiscovered(draft, target, out.models);
}
