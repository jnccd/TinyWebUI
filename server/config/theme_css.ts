/**
 * What an imported theme may be, wherever it comes from (an upload, or a file
 * `themes` in the config names), and the ids the shipped ones have taken.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PAGE_DIR } from '../http.ts';

/** Bytes of CSS one imported theme may hold: a palette and some rules, not a stylesheet fork. */
export const THEME_CSS_LIMIT = 64 * 1024;
/** What an imported theme's rules are scoped under; the page sets it while one is on. */
export const CUSTOM_SCOPE = '[data-theme="custom"]';
export const THEME_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The ids uploads are given (store/themes.ts), which a declared theme may not take. */
export const UPLOADED_ID = /^t-[0-9a-f]{8}$/;

// The built page's copy first (what is actually served); the source's when the
// page is not built, as in development and the tests.
const MANIFESTS = [
  join(PAGE_DIR, 'themes', 'manifest.json'),
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'public', 'themes', 'manifest.json')
];

/** The ids of the themes shipped in web/public/themes, read per call so a dropped-in folder counts without a restart. */
export function builtInIds(): Set<string> {
  for (const file of MANIFESTS) {
    try {
      const themes: unknown = JSON.parse(readFileSync(file, 'utf8')).themes;
      return new Set(Array.isArray(themes) ? themes.map((t) => t?.id).filter((id) => typeof id === 'string') : []);
    } catch { /* not there: try the next */ }
  }
  return new Set();
}

/**
 * Why `css` cannot be imported as a theme, or null. The page's CSP already
 * refuses stylesheets and fonts from elsewhere; refusing them here too says
 * so at import instead of leaving a theme that silently half-loads.
 */
export function themeCssProblem(css: unknown): string | null {
  if (typeof css !== 'string' || !css.trim()) return 'the theme file is empty';
  if (Buffer.byteLength(css) > THEME_CSS_LIMIT) return `a theme may be at most ${THEME_CSS_LIMIT / 1024} KB`;
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/@import\b/i.test(code)) return 'a theme cannot @import other stylesheets';
  if (/url\(\s*(?!['"]?\s*data:)/i.test(code)) return 'a theme cannot load files from elsewhere (only data: URLs)';
  // Without the scope, a rule loses to the dark palette's own selector, so
  // half the theme would apply. Start from the template and it is there.
  if (!code.includes(CUSTOM_SCOPE)) return `no rules under :root${CUSTOM_SCOPE}; start from the template`;
  return null;
}
