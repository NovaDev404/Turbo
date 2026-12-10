import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  interactionToChatCompletion,
  toGeminiInput,
} from '../src/providers/gemini.js';

import { analyzeImageWithAlly } from '../src/providers/ally.js';

import {
  normalizeToolName,
  parseToolArguments,
  toolResultFailed,
  toolFailureReason,
} from '../src/agent/index.js';

import {
  fetchChannelMessages,
  userCanReadChannelHistory,
} from '../tools.js';

test('Ally vision sends OpenAI-compatible multimodal content to the Personal API route', async () => {
  const originalFetch = globalThis.fetch;
  let capturedRequest;

  globalThis.fetch = async (url, options) => {
    capturedRequest = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{ message: { content: 'The image shows a blue bicycle.' } }],
        });
      },
    };
  };

  try {
    const description = await analyzeImageWithAlly({
      apiKey: 'ally_usr_test_key',
      model: 'ally-2',
      prompt: 'What is in this picture?',
      mimeType: 'image/jpeg',
      base64Data: 'dGVzdA==',
    });

    assert.equal(description, 'The image shows a blue bicycle.');
    assert.equal(capturedRequest.url, 'https://ally.nabzclan.vip/v1/chat/completions');
    assert.equal(capturedRequest.options.headers.Authorization, 'Bearer ally_usr_test_key');
    assert.equal(capturedRequest.body.model, 'ally-2');
    assert.equal(capturedRequest.body.messages[0].content[0].text, 'What is in this picture?');
    assert.equal(
      capturedRequest.body.messages[0].content[1].image_url.url,
      'data:image/jpeg;base64,dGVzdA==',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini Interactions tool steps retain signatures and opaque fields', () => {
  const functionCall = {
    type: 'function_call',
    id: 'call_run_bash_1',
    name: 'default_api:run_bash',
    arguments: { command: 'printf ok' },
    signature: 'function-call-signature',
    provider_metadata: { marker: 'preserve-me' },
  };

  const retrievalCall = {
    type: 'tool_search_call',
    id: 'retrieval-1',
    name: 'search_tools',
    signature: 'retrieval-call-signature',
    provider_metadata: { marker: 'retrieval-call' },
  };
  const retrievalResult = {
    type: 'tool_search_result',
    call_id: 'retrieval-1',
    signature: 'retrieval-result-signature',
    provider_metadata: { marker: 'retrieval-result' },
  };

  const interaction = interactionToChatCompletion({
    id: 'interaction-1',
    steps: [
      {
        type: 'thought',
        signature: 'thought-signature',
        provider_metadata: { marker: 'thought-metadata' },
      },
      retrievalCall,
      retrievalResult,
      functionCall,
    ],
  });

  const assistantMessage = interaction.choices[0].message;
  assert.equal(
    assistantMessage.tool_calls[0].extra_content.google.thought_signature,
    'function-call-signature',
  );

  const { input } = toGeminiInput([
    { role: 'user', content: 'Run a harmless command.' },
    assistantMessage,
    { role: 'tool', tool_call_id: 'call_run_bash_1', content: 'ok' },
  ]);

  const replayedThought = input.find(step => step.type === 'thought');
  const replayedCall = input.find(step => step.type === 'function_call');
  const functionResult = input.find(step => step.type === 'function_result');

  assert.equal(replayedThought.signature, 'thought-signature');
  assert.deepEqual(replayedThought.provider_metadata, { marker: 'thought-metadata' });
  assert.deepEqual(input.find(step => step.type === 'tool_search_call'), retrievalCall);
  assert.deepEqual(input.find(step => step.type === 'tool_search_result'), retrievalResult);
  assert.deepEqual(replayedCall, functionCall);
  assert.equal(functionResult.call_id, functionCall.id);
  assert.equal(functionResult.name, functionCall.name);
  assert.equal(functionResult.result, 'ok');
});

test('Gemini accepts Chat Completions Google signature metadata', () => {
  const { input } = toGeminiInput([
    { role: 'user', content: 'Check this request.' },
    {
      role: 'assistant',
      tool_calls: [
        {
          id: 'call-2',
          type: 'function',
          extra_content: {
            google: { thought_signature: 'chat-completions-signature' },
          },
          function: {
            name: 'run_bash',
            arguments: '{"command":"pwd"}',
          },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call-2', content: '{"ok":true}' },
  ]);

  const functionCall = input.find(step => step.type === 'function_call');
  const functionResult = input.find(step => step.type === 'function_result');

  assert.equal(functionCall.signature, 'chat-completions-signature');
  assert.deepEqual(functionCall.arguments, { command: 'pwd' });
  assert.equal(functionResult.call_id, 'call-2');
  assert.equal(functionResult.name, 'run_bash');
  assert.deepEqual(functionResult.result, { ok: true });
});

test('Gemini creates a matching ID when the interaction omits one', () => {
  const interaction = interactionToChatCompletion({
    id: 'interaction-2',
    steps: [
      {
        type: 'function_call',
        name: 'run_bash',
        arguments: { command: 'pwd' },
        signature: 'signature-without-id',
      },
    ],
  });

  const assistantMessage = interaction.choices[0].message;
  const callId = assistantMessage.tool_calls[0].id;
  const { input } = toGeminiInput([
    { role: 'user', content: 'Run it.' },
    assistantMessage,
    { role: 'tool', tool_call_id: callId, content: 'sandbox' },
  ]);

  assert.ok(callId);
  assert.equal(input.find(step => step.type === 'function_call').id, callId);
  assert.equal(input.find(step => step.type === 'function_result').call_id, callId);
});

test('agent normalises namespaced tool names and parses arguments safely', () => {
  assert.equal(normalizeToolName('default_api:run_bash'), 'run_bash');
  assert.deepEqual(parseToolArguments('{"action":"search"}'), { action: 'search' });
  assert.deepEqual(parseToolArguments({ action: 'recent_messages' }), { action: 'recent_messages' });
  assert.deepEqual(parseToolArguments('{invalid json'), {});
});

test('agent status distinguishes successful data results from failures', () => {
  assert.equal(toolResultFailed({ count: 4, messages: [] }), false);
  assert.equal(toolResultFailed({ ok: true, path: 'attachments/file.txt' }), false);
  assert.equal(toolResultFailed({ error: 'Missing permission' }), true);
  assert.equal(toolResultFailed({ ok: false, error: 'Not found' }), true);
});

test('failed shell tools show exit code and stderr instead of a generic status', () => {
  const result = {
    ok: false,
    code: 128,
    stdout: '',
    stderr: 'fatal: not a git repository (or any of the parent directories): .git',
  };

  assert.equal(toolResultFailed(result), true);
  assert.equal(
    toolFailureReason(result),
    'Process exited with code 128: fatal: not a git repository (or any of the parent directories): .git',
  );
});

test('failed tools fall back to their explicit error message', () => {
  assert.equal(
    toolFailureReason({ ok: false, error: 'Docker is unavailable', code: null }),
    'Docker is unavailable',
  );
  assert.equal(
    toolFailureReason(null),
    'Tool returned no result',
  );
});


test('Discord message history paginates without repeating or skipping messages', async () => {
  const allMessages = Array.from({ length: 150 }, (_, index) => {
    const id = String(1000 - index);
    return {
      id,
      author: { id: 'author-1' },
      createdTimestamp: 150 - index,
    };
  });
  const requests = [];

  const channel = {
    messages: {
      async fetch(options) {
        requests.push(options);
        const start = options.before
          ? allMessages.findIndex(message => message.id === options.before) + 1
          : 0;
        const page = allMessages.slice(start, start + options.limit);
        return new Map(page.map(message => [message.id, message]));
      },
    },
  };

  const { messages: results, scanned } = await fetchChannelMessages(channel, { limit: 125 });

  assert.equal(results.length, 125);
  assert.equal(scanned, 125);
  assert.equal(new Set(results.map(message => message.id)).size, 125);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].limit, 100);
  assert.equal(requests[1].limit, 25);
  assert.equal(results[0].id, '1000');
  assert.equal(results.at(-1).id, '876');
});

test('Discord history permission checks resolve the requester in the target guild', async () => {
  let fetchedUserId = null;
  const targetGuild = {
    id: 'target-guild',
    members: {
      cache: new Map(),
      async fetch(userId) {
        fetchedUserId = userId;
        return { id: userId, guild: targetGuild };
      },
    },
  };
  const message = {
    channelId: 'source-channel',
    author: { id: 'requester-1' },
    member: { id: 'requester-1', guild: { id: 'source-guild' } },
  };
  const channel = {
    id: 'target-channel',
    guild: targetGuild,
    permissionsFor(member) {
      assert.equal(member.id, 'requester-1');
      assert.equal(member.guild.id, 'target-guild');
      return { has: () => true };
    },
  };

  assert.equal(await userCanReadChannelHistory(channel, message), true);
  assert.equal(fetchedUserId, 'requester-1');
});

test('Discord DM history is limited to the participating user and DM channel', async () => {
  const channel = {
    id: 'dm-1',
    isDMBased: () => true,
    recipient: { id: 'requester-1' },
  };
  const message = {
    channelId: 'dm-1',
    author: { id: 'requester-1' },
  };

  assert.equal(await userCanReadChannelHistory(channel, message), true);
  assert.equal(await userCanReadChannelHistory(channel, {
    ...message,
    author: { id: 'someone-else' },
  }), false);
  assert.equal(await userCanReadChannelHistory(channel, {
    ...message,
    channelId: 'another-dm',
  }), false);
});


test('Discord author filters cannot exceed the requested scan limit', async () => {
  let requestCount = 0;
  const channel = {
    messages: {
      async fetch({ limit }) {
        requestCount += 1;
        const page = Array.from({ length: limit }, (_, index) => ({
          id: String(5000 - index),
          author: { id: 'someone-else' },
          createdTimestamp: 100 - index,
        }));
        return new Map(page.map(message => [message.id, message]));
      },
    },
  };

  const { messages, scanned } = await fetchChannelMessages(channel, {
    scan: 50,
    authorId: 'wanted-author',
  });

  assert.deepEqual(messages, []);
  assert.equal(scanned, 50);
  assert.equal(requestCount, 1);
});
