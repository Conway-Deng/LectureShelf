import { parseOrganizationResult, resolveDeclaredTitle } from '../src/shelf-organization-contract.mjs';
import { lessonProviderResult } from '../src/shelf-lesson-contract.mjs';
import { readBoundedJson } from './bounded-json.mjs';
import { ILMU_MODEL, ILMU_URL } from './ilmu-mock.mjs';

import { MAX_OUTPUT_TOKENS, prepareOrganization } from '../src/shelf-organization-wire.mjs';

const MAX_RESPONSE_BYTES = 16_384;
const TIMEOUT_MS = 8_000;

export { prepareOrganization };

export function organizationConfigIssue(env) {
  if (env.COURSE_ORGANIZATION_MODE !== 'flash') return 'disabled';
  const key = env.ILMU_PRODUCT_API_KEY;
  if (typeof key !== 'string' || !/^[a-zA-Z0-9._~+\/=-]{8,512}$/u.test(key)
      || key === env.TUTOR_MOCK_INVITE) return 'missing_secret';
  return null;
}

function measuredTokens(usage, inputTokens) {
  if (!Number.isSafeInteger(usage?.prompt_tokens) || usage.prompt_tokens <= 0
      || usage.prompt_tokens > inputTokens || !Number.isSafeInteger(usage.completion_tokens)
      || usage.completion_tokens <= 0 || usage.completion_tokens > MAX_OUTPUT_TOKENS
      || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) return undefined;
  return usage.total_tokens;
}

export async function runOrganization(prepared, input, key, transport = (url, init) => fetch(url, init)) {
  const controller = new AbortController();
  let timer;
  async function complete() {
    const response = await transport(ILMU_URL, {
      method: 'POST',
      headers: new Headers({ authorization: `Bearer ${key}`, 'content-type': 'application/json' }),
      body: prepared.body,
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok || response.redirected) return { reason: 'provider_unavailable' };
    const wire = await readBoundedJson(response, MAX_RESPONSE_BYTES, controller.signal);
    const choice = wire?.choices?.[0];
    const message = choice?.message;
    if (wire?.object !== 'chat.completion' || wire.model !== ILMU_MODEL || !Array.isArray(wire.choices)
        || wire.choices.length !== 1 || choice?.index !== 0 || choice.finish_reason !== 'stop'
        || message?.role !== 'assistant' || typeof message.content !== 'string'
        || message.refusal || message.tool_calls != null || message.function_call != null
        || message.annotations?.length || wire.web_search != null) return { reason: 'invalid_response' };
    try {
      const content = JSON.parse(message.content);
      if (input.study) {
        const studied = lessonProviderResult(content, input);
        return studied ? { result: studied, tokens: measuredTokens(wire.usage, prepared.inputTokens) } : { reason: 'invalid_response' };
      }
      if (typeof content?.suggestedTitle === 'string') {
        const title = resolveDeclaredTitle(content.suggestedTitle, input.sources);
        if (!title) return { reason: 'invalid_response' };
        content.suggestedTitle = title;
      }
      const result = parseOrganizationResult(content, input);
      return result ? { result, tokens: measuredTokens(wire.usage, prepared.inputTokens) } : { reason: 'invalid_response' };
    } catch {
      return { reason: 'invalid_response' };
    }
  }
  try {
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ reason: 'timeout' }), TIMEOUT_MS);
    });
    return await Promise.race([timeout, complete()]);
  } catch {
    return { reason: 'provider_unavailable' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
