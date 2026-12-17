import { describe, expect, it } from 'vitest';
import { runnerText } from './CloudAssistants';

/** S3b (security review, finding 14): Settings → Cloud → Assistants says where the address is, and why it fails. */
describe('Assistants: the connector’s state', () => {
  it('shows progress while the address is set up, and the host’s reason when it does not start', () => {
    expect(runnerText({ state: 'certificate', error: null, tunnel: null })).toBe('Getting a certificate…');
    expect(runnerText({ state: 'serving', error: null, tunnel: 'connected' })).toBe('Serving');
    expect(runnerText({ state: 'error', error: 'your relay does not preserve new log kinds (log-kinds-open)', tunnel: null })).toMatch(/^Not serving: your relay does not preserve/);
    expect(runnerText(null)).toBe('Waiting for your cloud host');
  });
});
