import { makeApproval, signApproval } from '../approvals.js';
import { answerFromChoice, turnAnswerAsk, type TurnAnswer } from '../turn-ask.js';
import type { CloudClient } from './cloud-client.js';

/**
 * The signed form of a person's answer to a cloud turn's ask
 * (docs/system/self-hosted-cloud.md §26.1, F2). Only a device calls this: the
 * key it signs with never leaves the device, and no agent tool reaches it.
 */
export async function signedAnswer(client: CloudClient, workspaceId: string, chatId: string, askId: string, answer: string | TurnAnswer): Promise<Record<string, unknown>> {
  const find = () => client.state.rows?.[workspaceId]?.asks[askId];
  if (!find()?.content && !find()?.resolvedBy) await client.catchUp(10_000).catch(() => {});
  const content = find()?.content;
  // Not open on this device: sent as it is, so the workspace says what it recorded (another device's answer).
  if (!content) return { chatId, askId, answer };
  const structured = typeof answer === 'string' ? answerFromChoice(content, answer) : answer;
  if (!structured || !client.hostKey || !client.boot) return { chatId, askId, answer: structured ?? answer };
  const payload = makeApproval({ ask: turnAnswerAsk({ askId, workspaceId, chatId, ask: content, answer: structured }), host: client.hostKey, boot: client.boot, decision: structured.decision, now: client.now() });
  return { chatId, askId, answer: structured, signed: signApproval(client.device.secretKey, payload) };
}
