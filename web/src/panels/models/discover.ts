/**
 * Fills the settings draft from what an endpoint reports: every hosted model
 * gets a catalog entry, its context window, and a max-output cap when one is
 * known or can be derived from the window. An existing entry keeps its label,
 * prompt and choices; only the endpoint's own facts (window, and a blank
 * output cap) are filled in. Nothing is saved here: the page's Save does that.
 */
import { api } from '../../core/api.ts';
import type { DiscoverReply } from '../../../../shared/api.ts';
import { modelDraft, type Draft } from '../settings/draft.ts';

export interface DiscoverTarget {
  /** '' for the default connection; 'default' is sent for its stored-key lookup. */
  connector: string;
  id: string;
  baseUrl: string;
  apiKey: string;
}

function freshId(d: Draft, providerId: string): string {
  const base = providerId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
  let id = base;
  for (let n = 2; d.models.some((m) => m.id === id); n++) id = `${base}-${n}`;
  return id;
}

export async function discoverInto(draft: Draft, target: DiscoverTarget): Promise<string> {
  const out = await api.post<DiscoverReply>('/api/connectors/discover', {
    id: target.id || 'default', baseUrl: target.baseUrl.trim(), apiKey: target.apiKey
  });
  if (!out.supported) return out.error ? `Could not list models: ${out.error}` : 'The endpoint listed no models.';

  let added = 0;
  let updated = 0;
  for (const found of out.models) {
    const existing = draft.models.find((m) => (m.connector || '') === target.connector && (m.model || m.id) === found.id);
    if (existing) {
      let changed = false;
      if (found.contextWindow && existing.contextWindow !== String(found.contextWindow)) {
        existing.contextWindow = String(found.contextWindow);
        changed = true;
      }
      if (!existing.overrides.maxTokens && found.maxOutputTokens) {
        existing.overrides.maxTokens = String(found.maxOutputTokens);
        changed = true;
      }
      if (!existing.label && found.label) {
        existing.label = found.label;
        changed = true;
      }
      if (changed) updated++;
      continue;
    }
    const id = freshId(draft, found.id);
    draft.models.push(modelDraft({
      id,
      label: found.label || found.id,
      model: found.id,
      connector: target.connector,
      contextWindow: found.contextWindow,
      maxTokens: found.maxOutputTokens,
      images: found.images
    }));
    added++;
  }
  // A catalog with no default yet starts on the first model it gained; an
  // admin's existing pick is never moved by discovery.
  if (!draft.form.model.trim() && draft.models.length) draft.form.model = draft.models[0].id.trim();
  const counts = [added ? `${added} added` : '', updated ? `${updated} updated` : ''].filter(Boolean);
  return counts.length ? `Models: ${counts.join(' · ')}` : `All ${out.models.length} models are already listed.`;
}
