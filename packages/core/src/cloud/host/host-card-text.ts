import type { CloudHost } from './cloud-host.js';
import type { CardSpec } from './host-journal-ops.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';

/**
 * What an approval card says (docs/system/self-hosted-cloud.md §26.1): a tool
 * call's arguments, a pull request's title. The journal and `cards.json` keep
 * the card's ids, what a device signs and a placeholder. The words are in one
 * encrypted file per card, under the mirror key, so Lock deletes them; they
 * also go when the card is answered, expires, is withdrawn, or its workspace
 * is archived. Devices get them beside a journal page or a snapshot.
 */

/** What a device from before card words travelled apart shows instead. */
export const SEALED_CARD_TITLE = 'Update Sideboard on this device to read this request';
/** MCP writes, merges (a workspace's and an assistant's) and an assistant's archive. A consent card is shown in full. */
const SEALED_KINDS = new Set(['mcp-write', 'merge', 'archive']);
export type CardText = { title: string; detail?: string };

const fileOf = (askId: string) => `cards/${hashName(askId)}`;
const filesOf = (host: CloudHost) => mirrorState(host).mirror.files;

/** A card, or a journaled card's body, that still has its words. */
export const carriesWords = (card: { kind?: unknown; display?: unknown }): boolean =>
  SEALED_KINDS.has(String(card.kind)) && Boolean(card.display) && !(card.display as CardSpec['display'])!.sealed;

export const wordless = (display: NonNullable<CardSpec['display']>): NonNullable<CardSpec['display']> => ({
  title: SEALED_CARD_TITLE,
  ...(display.origin ? { origin: display.origin } : {}),
  sealed: true,
});

/** Keeps the card's words sealed and returns it without them. */
export function sealCard(host: CloudHost, card: CardSpec): CardSpec {
  if (!carriesWords(card)) return card;
  const { title, detail } = card.display!;
  filesOf(host).writeJson(fileOf(card.askId), { title, ...(detail ? { detail } : {}) }, true);
  return { ...card, display: wordless(card.display!) };
}

export function cardText(host: CloudHost, askId: string): CardText | null {
  try {
    return filesOf(host).json<CardText>(fileOf(askId));
  } catch {
    host.say('the copy of a card’s words could not be read');
    return null;
  }
}

export const forgetCardText = (host: CloudHost, askId: string): void => filesOf(host).remove(fileOf(askId));

/** The words of every open sealed card, by ask id. */
export function cardTexts(host: CloudHost, cards: Record<string, CardSpec>): Record<string, CardText> {
  return Object.fromEntries(
    Object.values(cards).flatMap((c) => {
      const text = c.display?.sealed ? cardText(host, c.askId) : null;
      return text ? [[c.askId, text]] : [];
    }),
  );
}
