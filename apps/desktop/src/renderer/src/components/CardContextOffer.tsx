import { useState } from 'react';
import { reviewCardContext } from '../lib/frame-confirm';

/** What an MCP app card last offered; `revision` counts its updates. */
export type CardContext = { text: string; revision: number };

/**
 * A card's context waits here (`ui/update-model-context`). The person presses
 * Review, and only Add in the dialog passes it to `add`. Nothing pops up by
 * itself: cards update their context on ordinary use.
 */
export function CardContextOffer({
  from,
  context,
  add,
}: {
  from: string;
  context: CardContext | null;
  add: (text: string) => Promise<unknown>;
}) {
  const [source] = useState(() => ({}));
  const [added, setAdded] = useState(0);
  const [failed, setFailed] = useState(0);
  if (!context) return null;
  const { text, revision } = context;
  if (added === revision) return <div className="mcp-context-offer">Context added to the next turn.</div>;
  const review = () =>
    void reviewCardContext(text, from, source, async (shown) => {
      setFailed(0);
      try {
        await add(shown);
      } catch (error) {
        setFailed(revision);
        throw error;
      }
      setAdded(revision);
    });
  return (
    <div className="mcp-context-offer">
      {failed === revision ? 'Couldn’t add it. Try again.' : 'This card has context for the next turn.'}
      <button type="button" onClick={review}>
        Review…
      </button>
    </div>
  );
}
