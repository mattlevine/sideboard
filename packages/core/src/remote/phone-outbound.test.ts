import { describe, expect, it } from 'vitest';
import { phoneArtifactAckText, phoneSchemaSubmitText } from './phone-outbound.js';

describe('phone decision prompts', () => {
  it('acknowledges an artifact and submits a schema form', () => {
    expect(phoneArtifactAckText('Notes')).toBe('Acknowledged the artifact "Notes".');
    expect(phoneArtifactAckText('  ')).toBe('Acknowledged the artifact "the artifact".');
    expect(phoneSchemaSubmitText('Publish post', [])).toBe('The schema form "Publish post" reached Needs you without its fields, so nothing was filled in. Ask for the values in chat.');
    expect(
      phoneSchemaSubmitText('Publish post', [
        { label: 'Title', value: 'Hello' },
        { label: 'Status', value: '   ' },
      ]),
    ).toBe('Submitted the schema form "Publish post":\n- Title: Hello\n- Status: —');
    expect(phoneSchemaSubmitText('Publish post', [{ label: 'Title', value: 'Hello' }], ['Slug', 'F'])).toBe(
      'Submitted the schema form "Publish post":\n- Title: Hello\nNot shown on the phone: Slug, F.',
    );
  });
});
