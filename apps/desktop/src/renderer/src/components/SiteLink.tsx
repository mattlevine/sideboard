const SITE = 'https://www.sideboard.build';

/**
 * Where the app's short text sends a person for the rest (docs/system/conventions.md, UI).
 * Each page is one the site already serves, so a link never 404s before the site is
 * deployed: until then it opens the page without the new section. SiteLink.test.ts
 * checks each page and section against site/.
 */
export const SITE_DOCS = {
  cloudCopy: `${SITE}/docs/remote/#copying-to-your-cloud`,
  connections: `${SITE}/docs/remote/#connected-accounts-in-your-cloud`,
  slack: `${SITE}/docs/remote/#slack`,
  relay: `${SITE}/docs/relay/`,
  mcpServers: `${SITE}/docs/agents/#connectors-mcp-servers`,
  automations: `${SITE}/docs/agents/#automations`,
  continueInCloud: `${SITE}/docs/agents/#continue-in-cloud`,
  assignedTickets: `${SITE}/docs/agents/#assigned-tickets`,
  repoListeners: `${SITE}/docs/agents/#repo-listeners`,
} as const;

export function SiteLink({ page, children }: { page: keyof typeof SITE_DOCS; children: string }) {
  return (
    <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(SITE_DOCS[page])}>
      {children}
    </button>
  );
}
