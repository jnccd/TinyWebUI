import { json } from '../http.ts';
import { FEATURE } from '../../shared/features.ts';
import { RASTER_TYPES } from '../files/image_type.ts';
import type { Route, RouteDeps } from './types.ts';
import type { OutputsReply } from '../../shared/api.ts';


// An SVG the model wrote is shown as an image. Served with a policy that runs
// nothing, so opening its URL directly cannot run a script on this origin.
const SVG_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

// An HTML output previewed in the file viewer. It is fully self-contained:
// inline CSS and data: images render, while scripts, forms, frames and every
// network request are blocked. `sandbox` (the directive, like the iframe
// attribute) gives it an opaque origin even if its URL is opened directly.
const PREVIEW_POLICY = [
  "default-src 'none'", "script-src 'none'", "style-src 'unsafe-inline'", "img-src data:",
  "font-src data:", "connect-src 'none'", "media-src 'none'", "object-src 'none'", "frame-src 'none'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", 'sandbox'
].join('; ');

// The opt-in variant of the HTML preview. Scripts and remote resources are
// allowed, but the document is still sandboxed without allow-same-origin: it
// has an opaque origin, so it cannot read the app's page, storage or cookies,
// and forms and top-level navigation stay off.
const PREVIEW_ALLOW_POLICY = [
  "default-src 'none'", "script-src 'unsafe-inline' 'unsafe-eval' http: https: data: blob:",
  "style-src 'unsafe-inline' http: https: data: blob:", "img-src http: https: data: blob:",
  "font-src http: https: data: blob:", "media-src http: https: data: blob:",
  "connect-src http: https: ws: wss: data: blob:", "worker-src http: https: data: blob:",
  "object-src 'none'", "frame-src 'none'", "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'self'", 'sandbox allow-scripts'
].join('; ');

/**
 * Files the model made (store.outputs). Viewing serves an image as itself and
 * every text format as plain text, HTML included: a page the model wrote is
 * shown as its source, never run on this origin. `?download=1` hands over the
 * real type as an attachment, which the browser saves rather than opens.
 * `?preview=1` serves HTML only, under a locked-down policy that renders its
 * inline CSS in an opaque, script-free document for the file viewer. With
 * `&allow=1` (the viewer's opt-in checkbox) scripts and external resources
 * run too, still in an opaque sandbox with no access to the app's origin.
 */
export function outputRoutes({ store }: Pick<RouteDeps, 'store'>): Route[] {
  return [
    // Everything the person's chats made, for the Files page.
    { method: 'GET', path: /^\/api\/outputs$/, feature: FEATURE.CHAT, handle: ({ res, auth }) =>
      json(res, 200, { outputs: store.outputs.library(auth.userId) } satisfies OutputsReply) },

    { method: 'GET', path: /^\/api\/outputs\/([\w.-]+)\/raw$/, feature: FEATURE.CHAT, handle: ({ req, res, auth, params: [id] }) => {
      const meta = store.outputs.get(id, auth.userId);
      const data = meta && store.outputs.data(id, auth.userId);
      if (!meta || !data) return json(res, 404, { error: 'no such file' });
      const params = new URL(req.url || '/', 'http://x').searchParams;
      const download = params.get('download') === '1';
      const preview = !download && params.get('preview') === '1';
      const allow = preview && params.get('allow') === '1';
      if (preview && !meta.mime.toLowerCase().startsWith('text/html')) return json(res, 404, { error: 'no preview for this file' });
      const name = `filename*=UTF-8''${encodeURIComponent(meta.filename)}`;
      let type: string;
      if (preview) {
        type = 'text/html; charset=utf-8';
        res.setHeader('content-security-policy', allow ? PREVIEW_ALLOW_POLICY : PREVIEW_POLICY);
        res.setHeader('x-frame-options', 'SAMEORIGIN');
      } else if (download) type = RASTER_TYPES.has(meta.mime) || meta.mime === 'image/svg+xml' ? meta.mime : `${meta.mime}; charset=utf-8`;
      else if (RASTER_TYPES.has(meta.mime)) type = meta.mime;
      else if (meta.mime === 'image/svg+xml') { type = meta.mime; res.setHeader('content-security-policy', SVG_POLICY); }
      else type = 'text/plain; charset=utf-8';
      // An output never changes, so the browser may keep it.
      res.writeHead(200, {
        'content-type': type, 'content-length': data.length, 'cache-control': 'private, max-age=86400',
        'content-disposition': `${download ? 'attachment' : 'inline'}; ${name}`
      });
      res.end(data);
    } }
  ];
}
