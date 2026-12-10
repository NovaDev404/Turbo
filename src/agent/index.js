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

function normalizeToolName(name) {
  return String(name || '').replace(/^default_api:/i, '');
}

function parseToolArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toolResultFailed(result) {
  if (result === null || result === undefined || result === false) return true;
  if (typeof result !== 'object') return false;
  return result.ok === false || result.success === false || Boolean(result.error);
}

function toolFailureReason(result) {
  if (result === null || result === undefined) return 'Tool returned no result';
  if (result === false) return 'Tool returned false';
  if (typeof result !== 'object') return 'Tool reported failure';

  const details = [];
  if (typeof result.error === 'string' && result.error.trim()) {
    details.push(result.error.trim());
  }

  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  const stdout = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  const diagnostic = stderr || stdout;
  const hasFailedStatus = result.ok === false || result.success === false;

  if (hasFailedStatus && Number.isInteger(result.code)) {
    details.push(`Process exited with code ${result.code}`);
  }
  if (diagnostic && !details.some(detail => detail.includes(diagnostic))) {
    details.push(diagnostic);
  }

  return details.join(': ') || 'Tool reported failure (no error details were returned)';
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
  const outboundFiles = [];

  let messages = [
    { role: 'system', content: systemPrompt },
    ...history,
  ];

  let rounds = 0;
  let provider = null;
  let model = null;

  while (rounds < MAX_TOOL_ROUNDS) {
    rounds += 1;

    try {
      const result = await createChatCompletion({
        messages,
        tools,
        tool_choice: 'auto',
        // Pick a provider on the first turn, then keep its native tool history
        // intact for every subsequent round of this conversation.
        provider: provider || undefined,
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
          files: outboundFiles,
        };
      }

      for (const toolCall of toolCalls) {
        const modelToolName = toolCall?.function?.name || '';
        const toolName = normalizeToolName(modelToolName);
        const toolArgs = parseToolArguments(toolCall?.function?.arguments);
        const toolCallId = toolCall?.id || `call_${toolName || 'tool'}_${rounds}`;
        const detail = describeToolAction(toolName, toolArgs);

        if (onProgress) {
          await onProgress({
            phase: 'tool_start',
            round: rounds,
            tool: toolName,
            detail,
          });
        }

        let toolResult;
        try {
          toolResult = await executeTool(toolName, toolArgs, {
            client,
            message,
            contextMessages,
            outboundFiles,
          });
        } catch (error) {
          console.error(`[Turbo] Tool ${toolName} failed:`, error);
          toolResult = { error: error.message || String(error), code: error.code || null };
        }

        const failed = toolResultFailed(toolResult);
        if (onProgress) {
          await onProgress({
            phase: 'tool_done',
            round: rounds,
            tool: toolName,
            detail,
            summary: failed
              ? `Failed: ${toolFailureReason(toolResult).replace(/\\s+/g, ' ').slice(0, 350)}`
              : 'Done',
          });
        }

        const serialized = serializeToolResult(redactSensitiveFields(toolResult));
        messages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: serialized,
        });
      }
    } catch (error) {
      console.error('Agent error:', error);
      return {
        content: `Sorry, I encountered an error: ${error.message}`,
        provider: provider || 'unknown',
        model: model || 'unknown',
        rounds,
        isOwner,
        files: outboundFiles,
      };
    }
  }

  return {
    content: 'I reached the maximum number of tool rounds. Please continue our conversation.',
    provider,
    model,
    rounds,
    isOwner,
    files: outboundFiles,
  };
}

export { runAgent, normalizeToolName, parseToolArguments, toolResultFailed, toolFailureReason };
