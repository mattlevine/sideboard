import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SITE_DOCS } from './SiteLink';

const site = resolve(fileURLToPath(import.meta.url), '../../../../../../../site');

describe('links from the app to the website', () => {
  it.each(Object.entries(SITE_DOCS))('%s is a page and section in site/', (_name, href) => {
    const url = new URL(href);
    expect(url.origin).toBe('https://www.sideboard.build');
    const page = readFileSync(resolve(site, `.${url.pathname}`, 'index.html'), 'utf8');
    if (url.hash) expect(page).toContain(`id="${url.hash.slice(1)}"`);
  });
});
