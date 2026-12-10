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

function shortTarget(value, fallback = 'item') {
  const target = String(value || '').trim();
  if (!target) return fallback;
  return target.split(/[\\/]/).filter(Boolean).pop() || fallback;
}

function describeToolAction(name, args = {}) {
  const action = String(args.action || '');
  const target = shortTarget(args.path || args.filename || args.name || args.url, 'file');

  switch (name) {
    case 'discord_message_tool':
      switch (action) {
        case 'search': return `Searching Discord messages for “${args.query || 'recent messages'}”`;
        case 'recent_messages': return 'Looking at recent Discord messages';
        case 'get_message': return 'Opening a Discord message';
        case 'list_channels': return 'Looking through available Discord channels';
        default: return 'Checking Discord messages';
      }
    case 'web_tool':
      if (action === 'search') return `Searching the web for “${args.query || 'your query'}”`;
      if (action === 'read') return 'Reading a webpage';
      return 'Looking something up on the web';
    case 'attachment_tool':
      switch (action) {
        case 'list': return 'Looking at available attachments';
        case 'list_message_attachments': return 'Checking attachments on a Discord message';
        case 'download': return `Downloading ${target}`;
        case 'read': return `Reading ${target}`;
        case 'analyze': return 'Looking at an image';
        case 'attach': return `Preparing ${target} to send`;
        default: return 'Checking an attachment';
      }
    case 'certificate_tool':
      if (action === 'list') return 'Looking up certificates';
      if (action === 'get_details') return 'Getting certificate details';
      if (action === 'check') return 'Checking a certificate';
      return 'Checking certificate information';
    case 'app_store_tool':
      if (action === 'recently_added') return 'Looking at recently added apps';
      if (action === 'search') return `Searching apps for “${args.query || 'your query'}”`;
      if (action === 'get_details') return 'Getting app details';
      return 'Looking through the app store';
    case 'run_bash':
      return 'Running a command in the sandbox';
    case 'run_python':
      return 'Running Python in the sandbox';
    case 'file_operation':
      if (action === 'list') return `Searching sandbox files in ${args.path || '.'}`;
      if (action === 'read') return `Reading ${target}`;
      if (action === 'write') return `Saving ${target}`;
      if (action === 'delete') return `Deleting ${target}`;
      return 'Working with sandbox files';
    case 'download_url_file':
      return `Downloading ${target}`;
    case 'publish_to_web':
      return `Publishing ${target} to the website`;
    case 'web_file_operation':
      if (action === 'list') return `Looking through website files in ${args.path || '/'}`;
      if (action === 'read') return `Reading website file ${target}`;
      if (action === 'write') return `Updating website file ${target}`;
      if (action === 'delete_file') return `Deleting website file ${target}`;
      if (action === 'delete_folder') return `Deleting website folder ${target}`;
      return 'Working with website files';
    case 'check_api_keys':
      return 'Checking API key connections';
    default:
      return 'Working on that';
  }
}

function summarizeToolResult(name, result, args = {}) {
  if (!result || typeof result !== 'object') return 'done';
  if (result.error) return String(result.error).slice(0, 120);

  const action = String(args.action || '');
  switch (name) {
    case 'discord_message_tool':
      if (action === 'search') return `Found ${result.count ?? result.matches?.length ?? 0} matching messages`;
      if (action === 'recent_messages') return `Loaded ${result.count ?? result.messages?.length ?? 0} messages`;
      if (action === 'get_message') return 'Message loaded';
      if (action === 'list_channels') return `Found ${result.count ?? result.channels?.length ?? 0} channels`;
      return 'Discord check complete';
    case 'web_tool':
      if (action === 'search') return `Found ${result.count ?? result.results?.length ?? 0} results`;
      if (action === 'read') return result.title ? `Read “${String(result.title).slice(0, 70)}”` : 'Page read';
      return 'Web lookup complete';
    case 'attachment_tool':
      if (action === 'list' || action === 'list_message_attachments') return `Found ${result.count ?? result.attachments?.length ?? 0} attachments`;
      if (action === 'download') return `Downloaded ${result.path || 'attachment'}`;
      if (action === 'read') return 'Attachment read';
      if (action === 'analyze') return 'Image analysed';
      if (action === 'attach') return 'File prepared';
      return 'Attachment check complete';
    case 'certificate_tool':
      if (action === 'list') return `Found ${result.count ?? result.certificates?.length ?? 0} certificates`;
      if (action === 'check') return 'Certificate check complete';
      return 'Certificate details loaded';
    case 'app_store_tool':
      if (action === 'search') return `Found ${result.count ?? result.apps?.length ?? result.results?.length ?? 0} apps`;
      if (action === 'recently_added') return 'Recently added apps loaded';
      return 'App details loaded';
    case 'run_bash':
    case 'run_python':
      return result.ok ? 'Finished successfully' : `Finished with exit code ${result.code ?? '?'}`;
    case 'file_operation':
      if (action === 'list') return `Found ${result.entries?.length ?? 0} files`;
      if (action === 'read') return result.truncated ? 'File read (truncated)' : 'File read';
      if (action === 'write') return 'File saved';
      if (action === 'delete') return 'File deleted';
      return 'File operation complete';
    case 'download_url_file':
      return `Downloaded ${result.path || 'file'}`;
    case 'publish_to_web':
      return result.ok ? `Published ${result.name || 'file'}` : 'Publish failed';
    case 'web_file_operation':
      if (action === 'list') return `Found ${result.entries?.length ?? 0} website files`;
      if (action === 'read') return result.truncated ? 'Website file read (truncated)' : 'Website file read';
      if (action === 'write') return 'Website file updated';
      if (action === 'delete_file' || action === 'delete_folder') return result.ok ? 'Deleted' : 'Delete failed';
      return 'Website file operation complete';
    case 'check_api_keys':
      return 'API key check complete';
    default:
      return 'Done';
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

      const summary = summarizeToolResult(name, result, args);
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
