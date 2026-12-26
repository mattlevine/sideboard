import { describe, expect, it, vi } from 'vitest';
import { registerPersonSendIpc } from './person-send-ipc';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) } }));
vi.mock('@sideboard-ai/core', () => ({
  followUpBehavior: () => 'steer',
  answerDoneWhen: vi.fn(),
  asPerson: vi.fn(),
  recordPersonGitButton: vi.fn(),
  recordPersonSend: vi.fn(),
  resolveCreateFirstPrompt: vi.fn(),
}));

describe("a card's chat message", () => {
  it('sends the text alone, not the files staged in the composer', async () => {
    const send = vi.fn(async () => ({}));
    registerPersonSendIpc({ send } as never);
    await handlers.get('sendMcpAppMessage')!({}, 'chat-1', 'hello');
    // Leaving `attachments` out would take the staged files; `[]` takes none.
    expect(send.mock.calls).toEqual([['chat-1', 'hello', { followUp: 'steer', attachments: [] }]]);
  });
});
