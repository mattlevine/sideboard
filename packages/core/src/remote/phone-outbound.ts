/**
 * Prompts the phone sends when a person clears an artifact or schema
 * decision from the Needs you list. The message goes to that chat.
 * The next user turn clears the decision block.
 */

/** Acknowledge an artifact without opening the transcript. */
export function phoneArtifactAckText(title: string): string {
  const name = title.replace(/\s+/g, ' ').trim() || 'the artifact';
  return `Acknowledged the artifact "${name}".`;
}

/**
 * Submit a schema form. An empty field list is the done action for a form
 * the phone could not render (no inline properties).
 */
export function phoneSchemaSubmitText(
  title: string,
  fields: Array<{ label: string; value: string }>,
): string {
  const name = title.replace(/\s+/g, ' ').trim() || 'the form';
  const lines = fields.map((field) => {
    const label = field.label.replace(/\s+/g, ' ').trim() || 'Field';
    const value = field.value.replace(/\s+/g, ' ').trim().slice(0, 200);
    return `- ${label}: ${value || '—'}`;
  });
  if (!lines.length) return `Submitted the schema form "${name}".`;
  return `Submitted the schema form "${name}":\n${lines.join('\n')}`;
}
