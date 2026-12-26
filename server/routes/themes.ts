import type { CustomThemeView, ThemesReply } from '../../shared/api.ts';
import type { ServerResponse } from 'node:http';
import { json, readJson } from '../http.ts';
import { builtInIds, themeCssProblem, THEME_CSS_LIMIT, THEME_ID } from '../config/theme_css.ts';
import { readDeclaredTheme } from '../config/declared.ts';
import { logger } from '../log.ts';
import { ALL_USERS } from '../store/index.ts';
import { customizeFor } from '../access/policy.ts';
import { isSignedIn, type Auth } from '../access/auth_gate.ts';
import { audit } from '../audit.ts';
import type { Scope } from '../store/scope.ts';
import type { Route, RouteDeps } from './types.ts';

/** Themes one owner (a person, or "everyone") may keep. */
export const THEME_LIMIT = 50;

const log = logger('themes');

export function themeRoutes({ config, multiUser, saveConfig, source, store }: Pick<RouteDeps, 'config' | 'multiUser' | 'saveConfig' | 'source' | 'store'>): Route[] {
  // Signed in with sign-in on: theirs and everyone's. Sign-in off: one person, and everything is everyone's.
  const scopeOf = (auth: Auth): Scope => (multiUser() && auth.user ? auth.user.id : ALL_USERS);
  const mayChoose = (auth: Auth) => !multiUser() || customizeFor(config(), auth.role).includes('theme');
  // Themes for everyone: the admin's to add and remove; with sign-in off, the one person's.
  const mayShare = (auth: Auth) => !multiUser() || Boolean(auth.isAdmin);
  const signedIn = (auth: Auth) => isSignedIn(auth) && (!multiUser() || Boolean(auth.user));
  const declared = (id: unknown) => config().themes.find((t) => t.id === id);
  const refuse = (res: ServerResponse) => json(res, 401, { error: 'sign in first' });

  return [
    // Everything the Appearance section and the page's first paint need.
    { method: 'GET', path: /^\/api\/themes$/, feature: null, handle: ({ res, auth }) => {
      if (!signedIn(auth)) return refuse(res);
      const cfg = config();
      const choose = mayChoose(auth);
      const choice = multiUser() && auth.user && choose ? store.users.getPrefs(auth.user.id).theme ?? null : null;
      return json(res, 200, {
        default: cfg.theme || '',
        // null: follow the default. Sign-in off keeps the choice in the browser instead.
        choice,
        canChoose: choose,
        canShare: mayShare(auth),
        // Saving the default writes the config file, which a frozen deployment or a code pin forbids.
        multiUser: multiUser(),
        custom: [
          ...cfg.themes.map((t) => ({ id: t.id, name: t.name, shared: true, fromConfig: true })),
          ...store.themes.list(scopeOf(auth)).map((t) => ({ id: t.id, name: t.name, shared: t.user_id === null, fromConfig: false }))
        ]
      } satisfies ThemesReply);
    } },

    { method: 'GET', path: /^\/api\/themes\/([a-z0-9][a-z0-9-]{0,63})\.css$/, feature: null, handle: ({ res, auth, params: [id] }) => {
      if (!signedIn(auth)) return refuse(res);
      const inFile = declared(id);
      let css = store.themes.get(id, scopeOf(auth))?.css;
      if (inFile) {
        // Checked at start, but the file may have been edited or moved since.
        try { css = readDeclaredTheme(inFile, source.dataDir()); } catch (err) { log.warn(`theme "${id}" (${inFile.file}): ${err.message}`); }
      }
      if (css === undefined) return json(res, 404, { error: 'no such theme' });
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'content-length': Buffer.byteLength(css),
        // An id is never reused for other CSS, so a browser may keep it; private, as it can be one person's.
        'cache-control': 'no-store'
      });
      return res.end(css);
    } },

    { method: 'POST', path: /^\/api\/themes$/, feature: null, handle: async ({ req, res, auth }) => {
      if (!signedIn(auth)) return refuse(res);
      const { name, css, shared } = await readJson(req, THEME_CSS_LIMIT * 2);
      const forEveryone = !multiUser() || shared === true;
      if (forEveryone ? !mayShare(auth) : !mayChoose(auth)) {
        return json(res, 403, { error: forEveryone ? 'only an admin can add a theme for everyone' : 'your administrator has not enabled choosing a theme' });
      }
      const label = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
      if (!label || label.length > 60) return json(res, 400, { error: 'name must be 1-60 characters' });
      const problem = themeCssProblem(css);
      if (problem) return json(res, 400, { error: problem });
      // Sign-in on and not for everyone: mayChoose() passed, which only a signed-in user does.
      const owner = forEveryone ? null : auth.user!.id;
      if (store.themes.countOwned(owner) >= THEME_LIMIT) return json(res, 400, { error: `at most ${THEME_LIMIT} themes; delete one first` });
      // themeCssProblem() returned null, so css is a string.
      const theme = store.themes.add({ owner, name: label, css: css as string });
      if (forEveryone && multiUser()) audit('admin.theme_added', { by: auth.userId ?? null, id: theme.id });
      return json(res, 201, { id: theme.id, name: theme.name, shared: theme.user_id === null, fromConfig: false } satisfies CustomThemeView);
    } },

    { method: 'DELETE', path: /^\/api\/themes\/([a-z0-9][a-z0-9-]{0,63})$/, feature: null, handle: ({ res, auth, params: [id] }) => {
      if (!signedIn(auth)) return refuse(res);
      if (declared(id)) return json(res, 409, { error: 'this theme is set in the config file: remove it there' });
      const theme = store.themes.get(id, scopeOf(auth));
      if (!theme) return json(res, 404, { error: 'no such theme' });
      if (theme.user_id === null && !mayShare(auth)) return json(res, 403, { error: 'only an admin can delete a theme for everyone' });
      store.themes.remove(id);
      // The default must not name a theme that is gone: everyone falls back to the plain look.
      if (config().theme === id) saveConfig({ theme: '' }, auth.user?.id);
      if (theme.user_id === null && multiUser()) audit('admin.theme_removed', { by: auth.userId ?? null, id });
      return json(res, 200, { ok: true });
    } },

    // A person's own pick (sign-in on). null: follow the default; '' the plain look.
    { method: 'POST', path: /^\/api\/me\/theme$/, feature: null, handle: async ({ req, res, auth }) => {
      if (!signedIn(auth)) return refuse(res);
      if (!multiUser() || !auth.user) return json(res, 400, { error: 'with sign-in off the theme is kept in the browser' });
      if (!mayChoose(auth)) return json(res, 403, { error: 'your administrator has not enabled choosing a theme' });
      const { theme } = await readJson(req);
      if (theme !== null && theme !== '' && !(typeof theme === 'string' && THEME_ID.test(theme)
        && (builtInIds().has(theme) || declared(theme) || store.themes.get(theme, auth.user.id)))) {
        return json(res, 400, { error: 'theme must be a theme you can see, "" or null' });
      }
      store.users.setPref(auth.user.id, 'theme', theme);
      return json(res, 200, { choice: theme });
    } }
  ];
}
