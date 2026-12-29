import Anthropic from '@anthropic-ai/sdk-responder';

export type ResponderModelRequest = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
export type ResponderModelReply = Anthropic.Beta.Messages.BetaMessage;

/** One Messages API call. Tests pass a scripted one. */
export type ResponderModel = (
  request: ResponderModelRequest,
  options: { signal: AbortSignal; timeoutMs: number },
) => Promise<ResponderModelReply>;

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Models that take adaptive thinking and an effort level. Others get neither. */
const ADAPTIVE = /^claude-(fable|mythos|opus-(5|4-[678])|sonnet-(5|4-6)|haiku-5)/;
/** Models the API can re-run on another one when a safety classifier declines. */
const FALLBACK = /^claude-(fable-5|opus-5|sonnet-5-[56])/;

/**
 * The parts of a request that depend on the model. Run output about an intrusion can
 * trip a safety classifier, so where the API offers a fallback it is turned on.
 */
export function modelSettings(model: string): Partial<ResponderModelRequest> {
  return {
    ...(ADAPTIVE.test(model)
      ? { thinking: { type: 'adaptive' as const }, output_config: { effort: 'high' as const } }
      : {}),
    ...(FALLBACK.test(model) ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
  };
}

export function anthropicResponderModel(apiKey: string): ResponderModel {
  // The SDK adds these headers to every request, a credential among them: none may replace the person's key.
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  const client = new Anthropic({
    apiKey,
    // Nothing from the host's environment may add a credential, move the key to another server,
    // or log request bodies (they carry the run's output).
    authToken: null,
    baseURL: 'https://api.anthropic.com',
    logLevel: 'off',
    maxRetries: 1,
  });
  return (request, { signal, timeoutMs }) =>
    client.beta.messages.create(request, { signal, timeout: timeoutMs });
}
