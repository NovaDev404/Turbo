import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analyzeImageWithGemini,
  interactionToChatCompletion,
  toGeminiInput,
} from '../src/providers/gemini.js';

import { analyzeImageWithOpenRouter } from '../src/providers/openrouter.js';

import { analyzeImageWithAlly } from '../src/providers/ally.js';

import {
  VISION_PROVIDER_ORDER,
  runVisionFallback,
  normalizeVisionDescription,
} from '../src/providers/index.js';

import {
  normalizeToolName,
  parseToolArguments,
  toolResultFailed,
  toolFailureReason,
} from '../src/agent/index.js';

import {
  analyzeDiscordMessageImages,
  detectImageMimeType,
  fetchAttachmentBuffer,
  fetchChannelMessages,
  isDiscordAttachmentUrlExpired,
  isDiscordCdnHostname,
  resolveAttachmentCandidates,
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


test('vision provider treats no-image acknowledgements as failures', () => {
  assert.throws(
    () => normalizeVisionDescription(
      "I don't see an image attached to your message.",
      'ally',
    ),
    error => error.code === 'VISION_INPUT_NOT_RECEIVED' && error.status === 502,
  );
  assert.equal(
    normalizeVisionDescription('A bicycle is parked outside.', 'openrouter'),
    'A bicycle is parked outside.',
  );
});

test('vision fallback skips Ally text-only acknowledgement and continues to OpenRouter', async () => {
  const attempts = [];
  const imageBytes = Buffer.from('verified-image-bytes');
  const result = await runVisionFallback({
    prompt: 'What is shown?',
    mimeType: 'image/png',
    base64Data: imageBytes.toString('base64'),
    providers: [
      {
        provider: 'ally',
        keys: ['ally-test-key'],
        model: 'ally-2',
        analyze: async request => {
          attempts.push('ally');
          assert.equal(
            Buffer.from(request.base64Data, 'base64').toString(),
            imageBytes.toString(),
          );
          return "I don't see an image attached to your message.";
        },
      },
      {
        provider: 'openrouter',
        keys: ['openrouter-test-key'],
        model: 'nvidia/nemotron-3.5-super-vl:free',
        analyze: async request => {
          attempts.push('openrouter');
          assert.equal(
            Buffer.from(request.base64Data, 'base64').toString(),
            imageBytes.toString(),
          );
          return 'The image shows a city bicycle.';
        },
      },
    ],
  });

  assert.deepEqual(attempts, ['ally', 'openrouter']);
  assert.equal(result.provider, 'openrouter');
  assert.equal(result.description, 'The image shows a city bicycle.');
});

test('vision provider priority prefers OpenRouter and Gemini over undocumented Ally chat vision', () => {
  assert.deepEqual(VISION_PROVIDER_ORDER, ['openrouter', 'gemini', 'ally']);
});

test('PNG signature validation rejects an HTML error page saved as a PNG', () => {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(detectImageMimeType(pngSignature, 'image/png; charset=binary', 'IMG_5400.png'), 'image/png');

  assert.throws(
    () => detectImageMimeType(
      Buffer.from('<!doctype html><html><body>CDN error</body></html>'),
      'image/png',
      'IMG_5400.png',
    ),
    error => error.message.includes('HTML/XML rather than image bytes'),
  );
});

test('Gemini vision uses the native inline image format and API-key header', async () => {
  const originalFetch = globalThis.fetch;
  let request;

  globalThis.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          candidates: [{
            content: { parts: [{ text: 'A red car.' }, { text: ' Parked outside.' }] },
            finishReason: 'STOP',
          }],
        });
      },
    };
  };

  try {
    const result = await analyzeImageWithGemini({
      apiKey: 'gemini-test-key',
      model: 'gemini-2.5-flash',
      prompt: 'Describe this picture.',
      mimeType: 'image/jpeg',
      base64Data: 'dGVzdA==',
    });

    assert.equal(result, 'A red car.\n Parked outside.');
    assert.equal(
      request.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    assert.equal(request.options.headers['x-goog-api-key'], 'gemini-test-key');
    assert.equal(request.url.includes('key='), false);
    assert.equal(request.body.contents[0].role, 'user');
    assert.equal(request.body.contents[0].parts[0].text, 'Describe this picture.');
    assert.deepEqual(request.body.contents[0].parts[1].inline_data, {
      mime_type: 'image/jpeg',
      data: 'dGVzdA==',
    });
    assert.ok(request.options.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini vision preserves HTTP status and structured API errors', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 429,
    async text() {
      return JSON.stringify({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' },
      });
    },
  });

  try {
    await assert.rejects(
      analyzeImageWithGemini({
        apiKey: 'gemini-test-key',
        model: 'gemini-2.5-flash',
        mimeType: 'image/png',
        base64Data: 'dGVzdA==',
      }),
      error => {
        assert.equal(error.status, 429);
        assert.equal(error.statusCode, 429);
        assert.equal(error.message, 'Quota exceeded.');
        assert.equal(error.code, 429);
        assert.equal(error.error.status, 'RESOURCE_EXHAUSTED');
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gemini vision treats blocked or empty candidate output as a provider failure', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }],
      });
    },
  });

  try {
    await assert.rejects(
      analyzeImageWithGemini({
        apiKey: 'gemini-test-key',
        model: 'gemini-2.5-flash',
        base64Data: 'dGVzdA==',
      }),
      error => {
        assert.equal(error.status, 502);
        assert.match(error.message, /finish reason: SAFETY/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenRouter vision sends an OpenAI-compatible base64 image and parses text parts', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          choices: [{
            message: {
              content: [
                { type: 'text', text: 'A blue bicycle.' },
                { type: 'text', text: ' It has a basket.' },
              ],
            },
            finish_reason: 'stop',
          }],
        });
      },
    };
  };

  try {
    const result = await analyzeImageWithOpenRouter({
      apiKey: 'openrouter-test-key',
      model: 'nvidia/nemotron-3.5-super-vl:free',
      prompt: 'What is shown?',
      mimeType: 'image/jpeg',
      base64Data: 'dGVzdA==',
    });

    assert.equal(result, 'A blue bicycle.\n It has a basket.');
    assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(request.options.headers.Authorization, 'Bearer openrouter-test-key');
    assert.equal(request.body.model, 'nvidia/nemotron-3.5-super-vl:free');
    assert.equal(request.body.messages[0].content[0].text, 'What is shown?');
    assert.equal(
      request.body.messages[0].content[1].image_url.url,
      'data:image/jpeg;base64,dGVzdA==',
    );
    assert.ok(request.options.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenRouter vision preserves HTTP status and structured API errors', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 413,
    async text() {
      return JSON.stringify({
        error: { code: 'payload_too_large', message: 'Image payload is too large.' },
      });
    },
  });

  try {
    await assert.rejects(
      analyzeImageWithOpenRouter({
        apiKey: 'openrouter-test-key',
        model: 'nvidia/nemotron-3.5-super-vl:free',
        base64Data: 'dGVzdA==',
      }),
      error => {
        assert.equal(error.status, 413);
        assert.equal(error.statusCode, 413);
        assert.equal(error.message, 'Image payload is too large.');
        assert.equal(error.code, 'payload_too_large');
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenRouter vision treats empty model output as a provider failure', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        choices: [{ message: { content: null }, finish_reason: 'length' }],
      });
    },
  });

  try {
    await assert.rejects(
      analyzeImageWithOpenRouter({
        apiKey: 'openrouter-test-key',
        model: 'nvidia/nemotron-3.5-super-vl:free',
        base64Data: 'dGVzdA==',
      }),
      error => {
        assert.equal(error.status, 502);
        assert.match(error.message, /finish reason: length/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test('incoming Discord images are sent as base64 bytes to the vision provider', async () => {
  const originalFetch = globalThis.fetch;
  const imageBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('actual-image-payload'),
  ]);
  let visionRequest = null;
  let downloadedUrl = null;

  const oldImageMessage = {
    id: 'image-message',
    channelId: 'channel-vision',
    author: { id: 'user-vision', bot: false },
    attachments: new Map([['image-1', {
      id: 'image-1',
      name: 'IMG_5400.png',
      url: 'https://1.1.1.1/attachments/IMG_5400.png',
      contentType: 'image/png',
      size: imageBytes.length,
    }]]),
  };
  const currentMessage = {
    id: 'current-message',
    channelId: 'channel-vision',
    author: { id: 'user-vision', bot: false },
    content: 'What is in this picture?',
    attachments: new Map(),
  };

  globalThis.fetch = async url => {
    downloadedUrl = String(url);
    return new Response(imageBytes, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  try {
    const analyses = await analyzeDiscordMessageImages({
      message: currentMessage,
      contextMessages: [oldImageMessage, currentMessage],
    }, {
      prompt: currentMessage.content,
      vision: async request => {
        visionRequest = request;
        return {
          description: 'A photo of a red bicycle.',
          provider: 'openrouter',
        };
      },
    });

    assert.equal(downloadedUrl, 'https://1.1.1.1/attachments/IMG_5400.png');
    assert.equal(analyses.length, 1);
    assert.equal(analyses[0].name, 'IMG_5400.png');
    assert.equal(analyses[0].description, 'A photo of a red bicycle.');
    assert.equal(analyses[0].provider, 'openrouter');
    assert.equal(visionRequest.mimeType, 'image/png');
    assert.equal(
      Buffer.from(visionRequest.base64Data, 'base64').toString(),
      imageBytes.toString(),
    );
    assert.match(visionRequest.prompt, /What is in this picture\?/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Discord CDN detection includes cdn.discordapp.com attachment hosts', () => {
  assert.equal(isDiscordCdnHostname('cdn.discordapp.com'), true);
  assert.equal(isDiscordCdnHostname('media.discordapp.net'), true);
  assert.equal(isDiscordCdnHostname('cdn.discord.com'), true);
  assert.equal(isDiscordCdnHostname('example.com'), false);
});

test('Discord attachment downloads retry transient CDN connection failures', async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;

  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      throw new TypeError('fetch failed', { cause });
    }
    return new Response(Buffer.from('image-bytes'), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  try {
    const result = await fetchAttachmentBuffer({
      attachment: { id: 'attachment-1', name: 'IMG_5400.png', url: 'https://1.1.1.1/attachment.png' },
      summary: { id: 'attachment-1', name: 'IMG_5400.png', url: 'https://1.1.1.1/attachment.png' },
      message: null,
    });

    assert.equal(result.buffer.toString(), 'image-bytes');
    assert.equal(result.contentType, 'image/png');
    assert.equal(attempts, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Discord attachment errors include the underlying network cause', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const cause = Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' });
    throw new TypeError('fetch failed', { cause });
  };

  try {
    await assert.rejects(
      fetchAttachmentBuffer({
        attachment: { id: 'attachment-2', name: 'IMG_5400.png', url: 'https://1.1.1.1/attachment.png' },
        summary: { id: 'attachment-2', name: 'IMG_5400.png', url: 'https://1.1.1.1/attachment.png' },
        message: null,
      }),
      error => {
        assert.match(error.message, /ECONNRESET/);
        assert.match(error.message, /connection reset by peer/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Discord attachment downloader refreshes expired signed CDN URLs from the source message', async () => {
  const originalFetch = globalThis.fetch;
  const expiredAt = Math.floor(Date.now() / 1000) - 60;
  const expiredUrl = 'https://cdn.discordapp.com/attachments/1/2/IMG_5400.png?ex='
    + expiredAt.toString(16) + '&is=1&hm=old';
  const refreshedUrl = 'https://1.1.1.1/fresh-attachment.png';
  let fetchedUrl = null;
  const oldAttachment = {
    id: 'attachment-3',
    name: 'IMG_5400.png',
    url: expiredUrl,
    proxyURL: expiredUrl,
    size: 11,
    contentType: 'image/png',
  };
  const freshAttachment = { ...oldAttachment, url: refreshedUrl, proxyURL: refreshedUrl };
  const channel = {
    id: 'channel-1',
    isDMBased: () => true,
    recipient: { id: 'user-1' },
    messages: {
      async fetch(messageId) {
        assert.equal(messageId, 'message-1');
        return {
          id: 'message-1',
          channelId: 'channel-1',
          attachments: new Map([[freshAttachment.id, freshAttachment]]),
        };
      },
    },
  };
  const context = {
    message: { id: 'message-1', channelId: 'channel-1', author: { id: 'user-1' } },
    client: {
      channels: {
        async fetch(channelId) {
          assert.equal(channelId, 'channel-1');
          return channel;
        },
      },
    },
  };

  globalThis.fetch = async url => {
    fetchedUrl = String(url);
    return new Response(Buffer.from('fresh-image'), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  try {
    assert.equal(isDiscordAttachmentUrlExpired(expiredUrl), true);
    const result = await fetchAttachmentBuffer({
      attachment: oldAttachment,
      summary: {
        id: oldAttachment.id,
        name: oldAttachment.name,
        url: expiredUrl,
        proxy_url: null,
        message_id: 'message-1',
        channel_id: 'channel-1',
      },
      message: {
        id: 'message-1',
        channelId: 'channel-1',
        attachments: new Map([[oldAttachment.id, oldAttachment]]),
      },
    }, { context });

    assert.equal(result.buffer.toString(), 'fresh-image');
    assert.equal(fetchedUrl, refreshedUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Discord attachment message lookup reports deleted messages clearly', async () => {
  const channel = {
    id: 'channel-2',
    isTextBased: () => true,
    isDMBased: () => true,
    recipient: { id: 'user-2' },
    messages: {
      async fetch() {
        const error = new Error('Unknown Message');
        error.code = 10008;
        error.status = 404;
        throw error;
      },
    },
  };
  const context = {
    message: { id: 'current-message', channelId: 'channel-2', author: { id: 'user-2' } },
    client: { channels: { async fetch() { return channel; } } },
  };

  await assert.rejects(
    resolveAttachmentCandidates(context, { message_id: 'deleted-message' }),
    /10008: Unknown Message.*deleted/,
  );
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
