/**
 * Which management view is the person's memories.
 *
 * The MCP page shows every management view a server offers. The Memories page
 * is the one place for this job, so it finds TinyContext's per-person view in
 * the same list instead of hard-coding a server name. A server can be renamed
 * or replaced; the manifest says what it keeps and what its views are.
 */
import type { IntegrationServer } from '../../../../shared/api.ts';

type Manifest = NonNullable<IntegrationServer['manifest']>;
export type MemoryView = Manifest['views'][number];
export type MemorySource = { server: IntegrationServer; view: MemoryView };

export const isTinyContext = (s: IntegrationServer) =>
  s.name.toLowerCase() === 'tinycontext'
  || (s.manifest?.id ?? '').toLowerCase() === 'tinycontext'
  || /tinycontext/i.test(s.manifest?.title ?? '');

/**
 * Prefer TinyContext (what Tiny uses by default), then a view whose name says
 * memories, then a table over stats, then an available view. Only the person's
 * own views qualify, never an admin's instance-wide one.
 */
export function findMemoryView(servers: IntegrationServer[]): MemorySource | null {
  const found: { source: MemorySource; score: number }[] = [];
  for (const server of servers) {
    const manifest = server.manifest;
    if (!manifest) continue;
    for (const view of manifest.views) {
      if (view.scope !== 'user') continue;
      const named = /memor/i.test(`${view.id} ${view.title}`);
      const memoryServer = manifest.icon === 'memory';
      if (!named && !memoryServer) continue;
      const score = (isTinyContext(server) ? 100 : 0)
        + (view.id === 'memories' ? 20 : 0)
        + (named ? 10 : 0)
        + (view.kind === 'table' ? 5 : 0)
        + (view.available ? 1 : 0);
      found.push({ source: { server, view }, score });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found[0]?.source ?? null;
}
