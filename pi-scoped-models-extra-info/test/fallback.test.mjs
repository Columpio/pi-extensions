// router/auto must move to the next model on an error the engine itself does not retry.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { haveEngine, runPrompt } from './engine.mjs';

const skip = !haveEngine && 'the agent is not installed here';

// The gateway's refusal of one model for this client: HTTP 403, which the engine treats as final.
const RESTRICTED = `403: {"message":"Access to Explyt inference from third-party tools is currently restricted for the model 'OpenAI/gpt-6.2-sol'. Please switch to a different model or install Explyt AI Agent (https://explyt.ai/en/download). (request 79cb9754-eec7-403c-a058-fbb699afeff3)","type":"permission_error","code":"permission_error"}`;
// The gateway's capacity error as it arrives mid-stream: no HTTP status, so the engine does not retry it either.
const NO_CAPACITY = 'No provider is currently available for this model. Please retry later. (request d5d252c7-ffa8-4233-a855-3fdbe91b7dd2)';
// The same error with its HTTP status, which the engine retries by itself.
const OVERLOADED = '503: {"message":"No provider is currently available for this model. Please retry later.","type":"overloaded_error","param":null,"code":"upstream_capacity_exhausted","meta":null}';

const fail = (ai, errorMessage) => ai.fauxAssistantMessage('', { stopReason: 'error', errorMessage });

test('a model the gateway refuses is replaced by the next one in the same run', { skip }, async () => {
  const { asked, answers } = await runPrompt({
    respond: (model, ai) => (model === 'alpha' ? fail(ai, RESTRICTED) : ai.fauxAssistantMessage(`answer from ${model}`)),
  });
  assert.deepEqual(asked, ['alpha', 'beta']);
  assert.deepEqual(answers, [{ model: 'gw/beta', stopReason: 'stop', text: 'answer from beta' }]);
});

test('an error the engine retries by itself still moves to the next model', { skip }, async () => {
  const { asked, answers } = await runPrompt({
    respond: (model, ai) => (model === 'alpha' ? fail(ai, OVERLOADED) : ai.fauxAssistantMessage(`answer from ${model}`)),
  });
  assert.deepEqual(asked, ['alpha', 'beta']);
  assert.deepEqual(answers, [{ model: 'gw/beta', stopReason: 'stop', text: 'answer from beta' }]);
});

test('a model that fails after its own tool call is replaced, not asked again', { skip }, async () => {
  const { asked, answers } = await runPrompt({
    tools: ['probe'],
    respond: (model, ai, call) => {
      if (call === 1) return ai.fauxAssistantMessage([ai.fauxToolCall('probe', {})], { stopReason: 'toolUse' });
      return model === 'alpha' ? fail(ai, NO_CAPACITY) : ai.fauxAssistantMessage(`answer from ${model}`);
    },
  });
  assert.deepEqual(asked, ['alpha', 'alpha', 'beta']);
  assert.deepEqual(answers.at(-1), { model: 'gw/beta', stopReason: 'stop', text: 'answer from beta' });
});

test('when every model refuses, each is asked once and the run ends with the error', { skip }, async () => {
  const { asked, answers } = await runPrompt({ respond: (_model, ai) => fail(ai, RESTRICTED) });
  assert.deepEqual(asked, ['alpha', 'beta', 'gamma']);
  assert.equal(answers.at(-1).stopReason, 'error');
});

test('a model the user selected directly is not replaced', { skip }, async () => {
  const { asked, answers } = await runPrompt({ selected: 'gw/alpha', respond: (_model, ai) => fail(ai, RESTRICTED) });
  assert.deepEqual(asked, ['alpha']);
  assert.equal(answers.at(-1).stopReason, 'error');
});
