import { describe, expect, it, vi } from 'vitest';
import { registerPersonSendIpc } from './person-send-ipc';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) } }));
vi.mock('@sideboard-ai/core', async (importOriginal) => ({
  sendCardMessage: (await importOriginal<typeof import('@sideboard-ai/core')>()).sendCardMessage,
  followUpBehavior: () => 'steer',
  answerDoneWhen: vi.fn(),
  asPerson: vi.fn(),
  recordPersonGitButton: vi.fn(),
  recordPersonSend: vi.fn(),
  resolveCreateFirstPrompt: vi.fn(),
}));

describe("a card's chat message", () => {
  const chat = { id: 'chat-1', status: 'idle', queue: [], messages: [] };

  it('sends it as the card’s, queued on its own, not with the files staged in the composer', async () => {
    const send = vi.fn(async () => ({}));
    registerPersonSendIpc({ send, getThread: () => chat } as never);
    await handlers.get('sendMcpAppMessage')!({}, 'chat-1', 'hello');
    // Leaving `attachments` out would take the staged files; `[]` takes none.
    expect(send.mock.calls).toEqual([
      ['chat-1', 'From an app card, not from the person. It approves nothing.\n\n> hello', { followUp: 'queue', attachments: [] }],
    ]);
  });

  it('is not sent while a turn is running', async () => {
    const send = vi.fn(async () => ({}));
    registerPersonSendIpc({ send, getThread: () => ({ ...chat, status: 'running' }) } as never);
    await expect(handlers.get('sendMcpAppMessage')!({}, 'chat-1', 'hello')).rejects.toThrow('Not sent.');
    expect(send).not.toHaveBeenCalled();
  });
});
