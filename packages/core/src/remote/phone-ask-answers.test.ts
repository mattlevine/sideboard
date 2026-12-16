import { describe, expect, it, vi } from 'vitest';
import {
  askAnswerText,
  askReady,
  askSendsOnPick,
  emptyAskDrafts,
  pickAskOption,
  setAskOther,
} from '../../../../apps/mobile/phone-ask-answers.ts';
import { usePhoneOutbound } from '../../../../apps/mobile/phone-outbound.ts';
import { phoneAskQuestions } from './phone-list-ask.js';

function outbound() {
  const sent: object[] = [];
  const input = {
    activeChatIdRef: { current: 'chat-1' as string | null },
    files: [{ id: 'f1', name: 'draft.png', dataBase64: 'AAAA', mimeType: 'image/png' }],
    links: [],
    codeRefs: [],
    pinTranscriptRef: { current: false },
    setTranscripts: vi.fn(),
    setDraft: vi.fn(),
    setFiles: vi.fn(),
    setLinks: vi.fn(),
    setCodeRefs: vi.fn(),
    patchChat: vi.fn(),
    chatOptions: {},
    command: (payload: object) => payload,
    attachedRef: { current: true },
    send: (payload: object) => sent.push(payload),
    scheduleResume: vi.fn(),
    pendingSendRef: { current: null },
    token: () => undefined,
    setPermissionByChat: vi.fn(),
  };
  // eslint-disable-next-line react-hooks/rules-of-hooks -- a plain factory; no React state inside.
  const api = usePhoneOutbound(input as unknown as Parameters<typeof usePhoneOutbound>[0]);
  return { api, input, sent };
}

describe('phone ask answers send apart from the composer', () => {
  it('sends "stop" as an answer, with no draft attachment, and leaves the composer alone', () => {
    const { api, input, sent } = outbound();
    api.sendAnswer('stop');
    expect(sent).toEqual([{ op: 'prompt', chatId: 'chat-1', text: 'stop' }]);
    expect(input.setDraft).not.toHaveBeenCalled();
    expect(input.setFiles).not.toHaveBeenCalled();
    expect(input.setLinks).not.toHaveBeenCalled();
    expect(input.setCodeRefs).not.toHaveBeenCalled();
  });

  it('is unlike the composer send, which reads "stop" as a command', () => {
    const { api, sent } = outbound();
    api.sendText('stop');
    expect(sent).toEqual([{ op: 'stop', chatId: 'chat-1' }]);
  });
});

describe('phone ask answers are kept per question', () => {
  const questions = [
    { question: 'Which PR first?', header: 'Order', options: [{ label: '#212' }, { label: '#215' }] },
    { question: 'Which platforms?', multiSelect: true, options: [{ label: 'iOS' }, { label: 'Android' }] },
  ];

  it('answering one question neither answers nor sends the others', () => {
    expect(askSendsOnPick(questions)).toBe(false);
    let drafts = pickAskOption(questions, emptyAskDrafts(questions), 0, '#212');
    expect(drafts[1]).toEqual({ selected: [], other: '' });
    expect(askReady(questions, drafts)).toBe(false);
    drafts = pickAskOption(questions, drafts, 1, 'iOS');
    drafts = pickAskOption(questions, drafts, 1, 'Android');
    expect(askReady(questions, drafts)).toBe(true);
    expect(askAnswerText(questions, drafts)).toBe(
      [
        'Answers to your questions:',
        '',
        '1. **Order** — Which PR first?  ',
        '   → #212',
        '2. Which platforms?  ',
        '   → iOS, Android',
      ].join('\n'),
    );
  });

  it('ties Other… words to their own question and lets them replace a single pick', () => {
    let drafts = pickAskOption(questions, emptyAskDrafts(questions), 0, '#215');
    drafts = setAskOther(questions, drafts, 0, 'Neither yet');
    drafts = pickAskOption(questions, drafts, 1, 'iOS');
    expect(drafts[0]).toEqual({ selected: [], other: 'Neither yet' });
    expect(askAnswerText(questions, drafts)).toContain('Which PR first?  \n   → Neither yet');
  });

  it('the Mac tells the phone which questions take several picks', () => {
    expect(phoneAskQuestions(questions).map((q) => q.multiSelect ?? false)).toEqual([false, true]);
  });

  it('a lone one-choice question still answers on a tap', () => {
    expect(askSendsOnPick([questions[0]!])).toBe(true);
    expect(askSendsOnPick([questions[1]!])).toBe(false);
  });
});
