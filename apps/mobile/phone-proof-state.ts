import { useEffect, useRef, useState } from 'react';
import { watchLinkDrop } from './media-cache';
import { macErrorNote, PHONE_OP_UNSUPPORTED } from './phone-pane-types';
import {
  PROOF_ANSWER_DROPPED,
  PROOF_ANSWER_LOST,
  PROOF_ANSWER_WAIT_MS,
  PROOF_UNSUPPORTED,
  proofAnswerSendId,
  proofEvidenceKey,
  proofFromPhoneReply,
  type PhoneProof,
  type PhoneProofAnswer,
} from './phone-proof-types';

/**
 * Proof tab state, kept while the person switches tabs: the open chat's pairs, the Send back draft,
 * and an Approve / Send back on its way (`sending` until the Mac's `received` ack).
 * A new capture set (another evidence key) clears the draft and the decision, so a revision can be decided again.
 */
export function usePhoneProof(send: (payload: object) => void, chatId: () => string | null) {
  const [proof, setProof] = useState<PhoneProof | null>(null);
  const [answer, setAnswerState] = useState<(PhoneProofAnswer & { chatId: string }) | null>(null);
  /** The pane owns the typed text; this keeps it across a tab switch without re-rendering App per keystroke. */
  const draftRef = useRef('');
  const proofRef = useRef(proof);
  const answerRef = useRef(answer);
  proofRef.current = proof;
  answerRef.current = answer;

  function setAnswer(next: (PhoneProofAnswer & { chatId: string }) | null) {
    answerRef.current = next;
    setAnswerState(next);
  }

  function show(next: PhoneProof) {
    if (!next.loading && proofEvidenceKey(next) !== proofEvidenceKey(proofRef.current)) {
      // A different capture set: the last decision was about other images.
      setAnswer(null);
      draftRef.current = '';
    }
    proofRef.current = next;
    setProof(next);
  }

  /** A sending answer fails here unless the Mac acks it first. */
  function fail(sendId: string, error: string) {
    const current = answerRef.current;
    if (current?.sendId === sendId && current.status === 'sending') setAnswer({ ...current, status: 'failed', error });
  }

  // While an answer is sending: give up after PROOF_ANSWER_WAIT_MS, or at once when the link drops.
  const sendingId = answer?.status === 'sending' ? answer.sendId : null;
  useEffect(() => {
    if (!sendingId) return;
    const timer = setTimeout(() => fail(sendingId, PROOF_ANSWER_LOST), PROOF_ANSWER_WAIT_MS);
    const unwatch = watchLinkDrop(() => fail(sendingId, PROOF_ANSWER_DROPPED));
    return () => {
      clearTimeout(timer);
      unwatch();
    };
  }, [sendingId]);

  function request() {
    const id = chatId();
    if (!id) return;
    const previous = proofRef.current;
    // Same chat: keep the pairs on screen while the refresh is in flight.
    proofRef.current = previous?.chatId === id ? { ...previous, loading: true, note: undefined } : { chatId: id, pairs: [], loading: true };
    setProof(proofRef.current);
    send({ op: 'proof', chatId: id });
  }

  /** Marks an answer as sending and returns the id the prompt carries for its ack (kept on a retry). */
  function beginAnswer(kind: PhoneProofAnswer['kind'], forChat: string, text: string): string {
    const sendId = proofAnswerSendId(answerRef.current, { kind, chatId: forChat, text }, newSendId);
    setAnswer({ kind, sendId, text, status: 'sending', chatId: forChat });
    return sendId;
  }

  function takeControl(control: object): boolean {
    const reply = proofFromPhoneReply(control);
    if (reply) {
      if (reply.chatId === chatId()) show(reply); // a reply for a chat left behind is dropped
      return true;
    }
    const record = control as { op?: unknown; chatId?: unknown; message?: unknown; sendId?: unknown };
    const current = answerRef.current;
    if (record.op === 'received' && current && record.sendId === current.sendId) {
      // Also a late ack after a timeout: the note did arrive.
      setAnswer({ ...current, status: 'sent', error: undefined });
      if (current.kind === 'send-back') draftRef.current = '';
      if (proofRef.current?.check?.sendBack) request(); // the Mac has it now: the verdict says so
      return true;
    }
    if (record.op !== 'error') return false;
    const raw = typeof record.message === 'string' ? record.message : '';
    if (current?.status === 'sending' && record.chatId === current.chatId) {
      fail(current.sendId, raw || PROOF_ANSWER_LOST);
      return false; // the transcript shows the error too
    }
    const waiting = proofRef.current?.loading ? proofRef.current : null;
    // An older Mac answers with no chat id. Any other error for this chat ends the wait.
    if (!waiting || !(record.chatId === waiting.chatId || (record.chatId == null && raw === PHONE_OP_UNSUPPORTED))) return false;
    show({ ...waiting, loading: false, note: macErrorNote(raw, PROOF_UNSUPPORTED) || 'Proof could not load.' });
    return true;
  }

  return { proof, answer, draftRef, request, beginAnswer, takeControl };
}

function newSendId(): string {
  return `proof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type PhoneProofTab = ReturnType<typeof usePhoneProof>;
