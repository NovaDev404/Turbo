import { createChatCompletion } from './aiProviders.js';
import { OWNER_USER_ID, executeTool, getToolsForUser } from './tools.js';
import { buildAgentSystemPrompt } from './systemPrompt.js';

const MAX_TOOL_ROUNDS = Number(process.env.MAX_TOOL_ROUNDS || 100);

function serializeToolResult(result) {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

function describeToolAction(name, args = {}) {
  switch (name) {
    case 'web_search':
      return `Searching the web for “${args.query || ''}”`;
    case 'read_web_page':
      return `Reading page ${args.url || ''}`;
    case 'run_bash':
      return `Running bash: ${String(args.command || '').slice(0, 120)}`;
    case 'run_python':
      return 'Running Python code in the sandbox';
    case 'list_files':
      return `Listing files in sandbox/${args.path || '.'}`;
    case 'read_file':
      return `Reading file sandbox/${args.path || ''}`;
    case 'write_file':
      return `Writing file sandbox/${args.path || ''}`;
    case 'download_url_file':
      return `Downloading ${args.url || ''}`;
    case 'list_available_attachments':
      return 'Listing available Discord attachments';
    case 'list_message_attachments':
      return 'Checking Discord attachments';
    case 'download_attachment':
    case 'download_discord_attachment':
      return `Downloading Discord attachment${args.filename ? ` ${args.filename}` : args.attachment_id ? ` ${args.attachment_id}` : ''}`;
    case 'read_attachment':
      return `Reading Discord attachment${args.filename ? ` ${args.filename}` : args.attachment_id ? ` ${args.attachment_id}` : ''}`;
    case 'analyze_image':
      return `Analyzing image${args.path ? ` ${args.path}` : args.url ? ` from URL` : ''}`;
    case 'send_file_to_discord':
    case 'attach_file':
      return `Queuing file for Discord: ${args.path || ''}`;
    case 'publish_to_web':
      return `Publishing sandbox/${args.path || ''} to web directory`;
    case 'list_web_files':
      return `Listing web directory ${args.path || '/'}`;
    case 'read_web_file':
      return `Reading web file ${args.path || ''}`;
    case 'write_web_file':
      return `Writing web file ${args.path || ''}`;
    case 'delete_web_file':
      return `Deleting web file ${args.path || ''}`;
    case 'delete_web_folder':
      return `Deleting web folder ${args.path || ''}`;
    case 'search_discord_history':
      return `Searching Discord history for “${args.query || ''}”`;
    case 'get_recent_discord_messages':
      return 'Fetching recent Discord messages';
    case 'get_discord_message':
      return `Fetching Discord message ${args.message_id || ''}`;
    case 'list_discord_channels':
      return 'Listing Discord channels';
    default:
      return `Running ${name}`;
  }
}

function summarizeToolResult(name, result) {
  if (!result || typeof result !== 'object') return 'done';
  if (result.error) return `error: ${String(result.error).slice(0, 120)}`;

  switch (name) {
    case 'web_search':
      return `${result.count ?? result.results?.length ?? 0} results`;
    case 'read_web_page':
      return result.title ? `got “${String(result.title).slice(0, 80)}”` : 'page loaded';
    case 'run_bash':
    case 'run_python':
      return result.ok ? 'ok' : `exit ${result.code ?? '?'}`;
    case 'list_files':
      return `${result.entries?.length ?? 0} entries`;
    case 'read_file':
      return result.truncated ? 'read (truncated)' : 'read';
    case 'write_file':
      return `wrote ${result.bytes ?? 0} bytes`;
    case 'download_url_file':
    case 'download_attachment':
    case 'download_discord_attachment':
      return `saved ${result.path || 'file'} (${result.bytes ?? 0} bytes)`;
    case 'list_available_attachments':
    case 'list_message_attachments':
      return `${result.attachments?.length ?? result.count ?? 0} attachments`;
    case 'read_attachment':
      return result.kind === 'text' ? 'attachment read' : result.kind === 'image' ? 'image analyzed' : 'attachment saved';
    case 'analyze_image':
      return 'image analyzed';
    case 'send_file_to_discord':
    case 'attach_file':
      return `queued ${result.queued || 'file'}`;
    case 'publish_to_web':
      return result.ok ? `published ${result.name}` : 'publish failed';
    case 'list_web_files':
      return `${result.entries?.length ?? 0} entries`;
    case 'read_web_file':
      return result.truncated ? 'read (truncated)' : 'read';
    case 'write_web_file':
      return `wrote ${result.bytes ?? 0} bytes`;
    case 'delete_web_file':
    case 'delete_web_folder':
      return result.ok ? 'deleted' : 'delete failed';
    case 'search_discord_history':
      return `${result.count ?? 0} matches`;
    case 'get_recent_discord_messages':
      return `${result.count ?? 0} messages`;
    case 'list_discord_channels':
      return `${result.count ?? 0} channels`;
    default:
      return 'done';
  }
}

async function runAgent({
  client,
  message,
  history,
  contextMessages,
  onProgress,
  isSupportChannel = false,
}) {
  const isOwner = String(message.author.id) === String(OWNER_USER_ID);
  const tools = getToolsForUser(message.author.id);
  const outboundFiles = [];

  const messages = [
    {
      role: 'system',
      content: buildAgentSystemPrompt(message.author, isOwner, isSupportChannel),
    },
    ...history,
  ];

  const toolTrace = [];
  let round = 0;
  let lastProvider = null;
  let lastModel = null;

  while (round < MAX_TOOL_ROUNDS) {
    round += 1;

    const completion = await createChatCompletion({
      messages,
      tools,
      temperature: 0.4,
      max_tokens: isOwner ? 1600 : 1000,
      tool_choice: 'auto',
    });

    lastProvider = completion.provider;
    lastModel = completion.model;
    const assistantMessage = completion.message;
    messages.push(assistantMessage);

    const toolCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : [];
    if (!toolCalls.length) {
      return {
        content: assistantMessage.content || 'Done.',
        provider: lastProvider,
        model: lastModel,
        rounds: round,
        toolTrace,
        files: outboundFiles,
        isOwner,
      };
    }

    for (const toolCall of toolCalls) {
      const name = toolCall.function?.name || 'unknown';
      let args = {};
      try {
        args = toolCall.function?.arguments ? JSON.parse(toolCall.function.arguments) : {};
      } catch {
        args = { _raw: toolCall.function?.arguments || '' };
      }

      const detail = describeToolAction(name, args);
      console.log(`[Turbo] Tool round ${round}: ${name} ${JSON.stringify(args).slice(0, 300)}`);
      if (onProgress) {
        await onProgress({
          round,
          phase: 'tool_start',
          tool: name,
          args,
          detail,
          toolTrace,
        });
      }

      const allowedNames = new Set(tools.map(tool => tool.function.name));
      let result;
      if (!allowedNames.has(name)) {
        result = { error: `Tool not allowed for this user: ${name}` };
      } else {
        result = await executeTool(name, args, {
          client,
          message,
          contextMessages,
          outboundFiles,
        });
      }

      const summary = summarizeToolResult(name, result);
      toolTrace.push({ round, name, args, result, detail, summary });
      if (onProgress) {
        await onProgress({
          round,
          phase: 'tool_done',
          tool: name,
          args,
          detail,
          summary,
          result,
          toolTrace,
        });
      }

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        name,
        content: serializeToolResult(result),
      });
    }
  }

  return {
    content: `I hit the tool-round safety limit (${MAX_TOOL_ROUNDS}) before finishing. Partial work may be in the tool trace.`,
    provider: lastProvider,
    model: lastModel,
    rounds: round,
    toolTrace,
    files: outboundFiles,
    isOwner,
  };
}

export { runAgent, MAX_TOOL_ROUNDS };
