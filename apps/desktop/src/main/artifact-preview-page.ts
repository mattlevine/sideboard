import {
  ARTIFACT_THEME_COLORS,
  injectArtifactTheme,
  type ArtifactTheme,
} from '@sideboard-ai/core';
import {
  ARTIFACT_MISSING_MSG,
  injectArtifactNavigationGuard,
} from './artifact-nav-guard';

export const ARTIFACT_PREVIEW_SCHEME = 'sideboard-artifact';

/** The pane's `--bg` per theme, so the iframe never paints the other color while loading. */
export function artifactPreviewBootBg(theme: ArtifactTheme): string {
  return ARTIFACT_THEME_COLORS[theme].bg;
}

export function artifactPreviewUrl(id: string, rev = 0): string {
  return `${ARTIFACT_PREVIEW_SCHEME}://preview/${encodeURIComponent(id)}?v=${rev}`;
}

/**
 * Unique origin per app (`sideboard-artifact://mcpui-<hash>/`) so one app
 * cannot read another. Hostname is the storage key.
 */
export function mcpUiPreviewUrl(frameId: string, rev = 0): string {
  return `${ARTIFACT_PREVIEW_SCHEME}://${frameId}/app.html?v=${rev}`;
}

/** Parse `sideboard-artifact://preview/<id>?v=` from a protocol request URL. */
export function parseArtifactPreviewId(requestUrl: string): string {
  try {
    const url = new URL(requestUrl);
    if (url.hostname.startsWith('mcpui-')) return url.hostname;
    let id = decodeURIComponent((url.pathname || '').replace(/^\//, ''));
    if (!id && url.hostname && url.hostname !== 'preview') {
      id = decodeURIComponent(url.hostname);
    }
    return id;
  } catch {
    return '';
  }
}

/**
 * Shown when the map has no HTML. Must not flash copy or the other theme's
 * color — the parent keeps a loader up and republishes. Blank page in the
 * pane's color + postMessage.
 */
export function missingArtifactPreviewHtml(theme: ArtifactTheme = 'dark'): string {
  return `<!DOCTYPE html><html data-theme="${theme}"><head><meta charset="utf-8"><meta name="color-scheme" content="${theme}"><style>html,body{margin:0;height:100%;background:${artifactPreviewBootBg(theme)}}</style></head><body><script>try{parent.postMessage({type:${JSON.stringify(ARTIFACT_MISSING_MSG)},url:String(location.href)},'*')}catch(e){}</script></body></html>`;
}

/** Cover unstyled HTML until load; nav-guard script removes it and pings ready. */
export function injectArtifactPreviewBoot(html: string, theme: ArtifactTheme = 'dark'): string {
  if (html.includes('data-sideboard-artifact-boot')) return html;
  const style = `<style data-sideboard-artifact-boot>#sideboard-artifact-boot{position:fixed;inset:0;z-index:2147483647;background:${artifactPreviewBootBg(theme)}}</style>`;
  const cover = `<div id="sideboard-artifact-boot" data-sideboard-artifact-boot></div>`;
  let out = html;
  if (/<head[\s>]/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1>${style}`);
  } else if (/<html[\s>]/i.test(out)) {
    out = out.replace(/<html([^>]*)>/i, `<html$1><head>${style}</head>`);
  } else {
    out = `${style}${out}`;
  }
  if (/<body[\s>]/i.test(out)) {
    out = out.replace(/<body([^>]*)>/i, `<body$1>${cover}`);
  } else {
    out = `${cover}${out}`;
  }
  return out;
}

/**
 * The served artifact page: theme layer (follows Sideboard's theme live, see
 * core `artifact-theme.ts`), boot cover, then the nav/ready guard.
 */
export function prepareArtifactPreviewHtml(html: string, theme: ArtifactTheme = 'dark'): string {
  const themed = injectArtifactTheme(html, theme, { follow: true });
  return injectArtifactNavigationGuard(injectArtifactPreviewBoot(themed, theme));
}
