import { createChatCompletion } from '../providers/index.js';
import { OWNER_USER_ID, executeTool, getToolsForUser } from '../../tools.js';
import { buildAgentSystemPrompt } from '../prompts/system.js';
import { describeToolAction } from './actions.js';

const MAX_TOOL_ROUNDS = Number(process.env.MAX_TOOL_ROUNDS || 100);

function serializeToolResult(result) {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function redactSensitiveFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  
  const sensitiveKeys = new Set([
    'key', 'apikey', 'api_key', 'token', 'password', 'secret',
    'auth', 'authorization', 'credential', 'bearer', 'session',
    'cookie', 'csrf', 'xsrf', 'private', 'access_token', 'refresh_token',
  ]);
  
  if (Array.isArray(obj)) {
    return obj.map(item => redactSensitiveFields(item));
  }
  
  const redacted = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (sensitiveKeys.has(lowerKey) || lowerKey.includes('secret') || lowerKey.includes('token') || lowerKey.includes('key')) {
      redacted[key] = '[REDACTED]';
    } else if (typeof value === 'object' && value !== null) {
      redacted[key] = redactSensitiveFields(value);
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

async function runAgent({ client, message, history, contextMessages, isSupportChannel = false, onProgress }) {
  const user = message.author;
  const isOwner = String(user.id) === String(OWNER_USER_ID);
  const tools = getToolsForUser(user.id);
  const systemPrompt = buildAgentSystemPrompt(user, isOwner, isSupportChannel);

  let messages = [
    { role: 'system', content: systemPrompt },
    ...history,
  ];

  let rounds = 0;
  let provider = null;
  let model = null;
  let files = [];

  while (rounds < MAX_TOOL_ROUNDS) {
    rounds += 1;

    try {
      const result = await createChatCompletion({
        messages,
        tools,
        tool_choice: 'auto',
      });

      provider = result.provider;
      model = result.model;
      const assistantMessage = result.message;
      messages.push(assistantMessage);

      const toolCalls = assistantMessage.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        return {
          content: assistantMessage.content || '',
          provider,
          model,
          rounds,
          isOwner,
          files,
        };
      }

      for (const toolCall of toolCalls) {
        const toolName = toolCall.function.name;
        const toolArgs = JSON.parse(toolCall.function.arguments || '{}');

        if (onProgress) {
          onProgress({
            phase: 'tool_start',
            round: rounds,
            tool: toolName,
            detail: describeToolAction(toolName, toolArgs),
          });
        }

        let toolResult;
        try {
          toolResult = await executeTool({
            name: toolName,
            args: toolArgs,
            context: { client, message, contextMessages },
          });
        } catch (error) {
          toolResult = { error: error.message || String(error) };
        }

        if (onProgress) {
          onProgress({
            phase: 'tool_done',
            round: rounds,
            tool: toolName,
            detail: describeToolAction(toolName, toolArgs),
            summary: toolResult?.ok ? 'Done' : 'Failed',
          });
        }

        const serialized = serializeToolResult(redactSensitiveFields(toolResult));
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: serialized,
        });

        if (toolResult.files) {
          files.push(...toolResult.files);
        }
      }
    } catch (error) {
      console.error('Agent error:', error);
      return {
        content: `Sorry, I encountered an error: ${error.message}`,
        provider: provider || 'unknown',
        model: model || 'unknown',
        rounds,
        isOwner,
        files,
      };
    }
  }

  return {
    content: 'I reached the maximum number of tool rounds. Please continue our conversation.',
    provider,
    model,
    rounds,
    isOwner,
    files,
  };
}

export { runAgent };
