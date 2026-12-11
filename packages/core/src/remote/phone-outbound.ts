/**
 * Prompts sent when a person clears an artifact or schema decision from
 * Needs you. The phone list and desktop Home send this same text. The
 * message goes to that chat. The next user turn clears the decision block.
 */

/** Acknowledge an artifact without opening the transcript. */
export function phoneArtifactAckText(title: string): string {
  const name = title.replace(/\s+/g, ' ').trim() || 'the artifact';
  return `Acknowledged the artifact "${name}".`;
}

/** Labels the phone row did not show. Keep in sync with apps/mobile/phone-outbound.ts. */
export function omittedFieldNote(omitted: string[] | undefined): string {
  const names = (omitted ?? []).map((name) => name.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!names.length) return '';
  const shown = names.slice(0, 12);
  const rest = names.length - shown.length;
  const more = rest > 0 ? ` and ${rest} more` : '';
  return `Not shown on the phone: ${shown.join(', ')}${more}.`;
}

/**
 * Submit a schema form. An empty field list means the form reached Needs you
 * without fields (an older phone still sends that from a bare Submit): say so,
 * never "submitted". Omitted labels tell the agent the row was not the whole form.
 */
export function phoneSchemaSubmitText(
  title: string,
  fields: Array<{ label: string; value: string }>,
  omitted?: string[],
): string {
  const name = title.replace(/\s+/g, ' ').trim() || 'the form';
  const lines = fields.map((field) => {
    const label = field.label.replace(/\s+/g, ' ').trim() || 'Field';
    const value = field.value.replace(/\s+/g, ' ').trim().slice(0, 200);
    return `- ${label}: ${value || '—'}`;
  });
  const note = omittedFieldNote(omitted);
  const head = lines.length
    ? `Submitted the schema form "${name}":\n${lines.join('\n')}`
    : `The schema form "${name}" reached Needs you without its fields, so nothing was filled in. Ask for the values in chat.`;
  return note ? `${head}\n${note}` : head;
}
