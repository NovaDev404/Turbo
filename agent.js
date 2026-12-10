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

function shortTarget(value, fallback = 'item') {
  const target = String(value || '').trim();
  if (!target) return fallback;
  return target.split(/[\\/]/).filter(Boolean).pop() || fallback;
}

function firstUsefulShellSegment(command) {
  const segments = String(command || '')
    .split(/&&|\|\||[;\n|]/)
    .map(segment => segment.trim())
    .filter(Boolean);

  return segments.find(segment =>
    !/^(?:cd|set|export|source)\b/i.test(segment)
  ) || segments[0] || '';
}

function describeBashAction(command) {
  const raw = String(command || '').trim();
  if (!raw) return 'Preparing a sandbox command';

  const segment = firstUsefulShellSegment(raw);

  // Git tasks
  if (/\bgit\s+status\b/i.test(raw)) return 'Checking Git status';
  if (/\bgit\s+diff\b/i.test(raw)) return 'Reviewing code changes';
  if (/\bgit\s+log\b/i.test(raw)) return 'Checking recent Git commits';
  if (/\bgit\s+show\b/i.test(raw)) return 'Inspecting a Git commit';
  if (/\bgit\s+branch\b/i.test(raw)) return 'Checking Git branches';
  if (/\bgit\s+(?:pull|fetch)\b/i.test(raw)) return 'Fetching the latest Git changes';
  if (/\bgit\s+clone\b/i.test(raw)) return 'Cloning a Git repository';
  if (/\bgit\s+push\b/i.test(raw)) return 'Pushing Git changes to the remote repository';
  if (/\bgit\s+commit\b/i.test(raw)) return 'Creating a Git commit';
  if (/\bgit\s+add\b/i.test(raw)) return 'Staging Git changes';
  if (/\bgit\s+(?:checkout|switch)\b/i.test(raw)) return 'Switching Git branches';
  if (/\bgit\s+merge\b/i.test(raw)) return 'Merging Git changes';

  // JavaScript project tasks
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:ci|install)\b/i.test(raw)) return 'Installing JavaScript dependencies';
  if (/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]*build\b/i.test(raw)) return 'Building the project';
  if (/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]*test\b/i.test(raw)) return 'Running project tests';
  if (/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]*(?:lint|check|typecheck)\b/i.test(raw)) return 'Checking the project for issues';
  if (/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]*(?:dev|start)\b/i.test(raw)) return 'Starting the development server';
  const packageScript = raw.match(/\b(?:npm|pnpm|yarn|bun)\s+run\s+([\w:.-]+)/i);
  if (packageScript) return 'Running the ' + packageScript[1] + ' project script';

  // Python tasks
  if (/\b(?:pip|pip3)\s+install\b/i.test(raw) || /\bpython(?:3)?\s+-m\s+pip\s+install\b/i.test(raw)) return 'Installing Python dependencies';
  if (/\bpython(?:3(?:\.\d+)?)?\s+-m\s+pytest\b/i.test(raw) || /\bpytest\b/i.test(raw)) return 'Running Python tests';
  if (/\bpython(?:3(?:\.\d+)?)?\s+-m\s+(?:compileall|py_compile)\b/i.test(raw)) return 'Checking Python files for syntax errors';
  const pythonScript = raw.match(/\bpython(?:3(?:\.\d+)?)?\s+([^\s;&|]+)/i);
  if (pythonScript && !pythonScript[1].startsWith('-')) {
    return 'Running Python script ' + shortTarget(pythonScript[1]);
  }
  if (/\bpython(?:3(?:\.\d+)?)?\s+(?:-c|-)/i.test(raw)) return 'Running a Python snippet';

  // Node.js tasks
  const nodeScript = raw.match(/\bnode(?:js)?\s+([^\s;&|]+)/i);
  if (nodeScript && !nodeScript[1].startsWith('-')) {
    return 'Running Node.js script ' + shortTarget(nodeScript[1]);
  }
  if (/\bnode(?:js)?\s+(?:-e|-p|-)/i.test(raw)) return 'Running a Node.js snippet';

  // Common system and file tasks
  if (/\b(?:apt|apt-get)\s+install\b/i.test(raw)) return 'Installing system packages';
  if (/\b(?:curl|wget)\b/i.test(raw)) return 'Downloading data into the sandbox';
  if (/\b(?:grep|rg)\b/i.test(raw)) return 'Searching sandbox files';
  if (/\bfind\b/i.test(raw)) return 'Searching the sandbox for files';
  if (/\bmkdir\b/i.test(raw)) return 'Creating sandbox directories';
  if (/\b(?:rm|rmdir)\b/i.test(raw)) return 'Removing sandbox files';
  if (/\bcp\b/i.test(raw)) return 'Copying files in the sandbox';
  if (/\bmv\b/i.test(raw)) return 'Moving files in the sandbox';
  if (/\b(?:tar|unzip|zip)\b/i.test(raw)) return 'Working with an archive';
  if (/\bphp\b/i.test(raw)) return 'Running PHP code';
  if (/\bcomposer\s+install\b/i.test(raw)) return 'Installing PHP dependencies';
  if (/\bcomposer\s+update\b/i.test(raw)) return 'Updating PHP dependencies';

  // Avoid displaying raw arguments, which may contain credentials.
  const executable = segment.match(/^(?:sudo\s+)?(?:env\s+)?(?:-[^\s]+\s+)*([^\s;&|]+)/i)?.[1];
  if (/^(?:if|for|while|case|function|\{|\()/i.test(segment)) {
    return 'Running a multi-step shell script in the sandbox';
  }
  if (executable) return 'Running ' + shortTarget(executable) + ' in the sandbox';
  return raw.includes('\n')
    ? 'Running a multi-step shell script in the sandbox'
    : 'Working in the sandbox';
}

function describePythonAction(code) {
  const source = String(code || '').toLowerCase();
  if (!source.trim()) return 'Preparing Python code';
  if (/\bpytest\b|unittest\.|test_/.test(source)) return 'Running Python tests';
  if (/\b(?:pandas|numpy|polars|scipy)\b/.test(source)) return 'Analysing data with Python';
  if (/\b(?:matplotlib|seaborn|plotly)\b/.test(source)) return 'Creating a chart with Python';
  if (/\b(?:pillow|pil|cv2|opencv)\b/.test(source)) return 'Processing an image with Python';
  if (/\b(?:requests|httpx|urllib|aiohttp)\b/.test(source)) return 'Fetching data with Python';
  if (/\b(?:pathlib|shutil|glob|os\.|open\()/.test(source)) return 'Working with sandbox files using Python';
  if (/\b(?:json|csv|xml|yaml)\b/.test(source)) return 'Processing structured data with Python';
  return 'Executing Python code in the sandbox';
}

function describeToolAction(name, args = {}) {
  const action = String(args.action || '');
  const target = shortTarget(args.path || args.filename || args.name || args.url, 'file');

  switch (name) {
    case 'discord_message_tool':
      switch (action) {
        case 'search': return 'Searching Discord messages for “' + (args.query || 'recent messages') + '”';
        case 'recent_messages': return 'Looking at recent Discord messages';
        case 'get_message': return 'Opening a Discord message';
        case 'list_channels': return args.query
          ? 'Finding Discord channels matching “' + args.query + '”'
          : 'Looking through available Discord channels';
        default: return 'Checking Discord messages';
      }
    case 'web_tool':
      if (action === 'search') return 'Searching the web for “' + (args.query || 'your query') + '”';
      if (action === 'read') {
        try {
          return 'Reading ' + new URL(args.url).hostname;
        } catch {
          return 'Reading a webpage';
        }
      }
      return 'Looking something up on the web';
    case 'attachment_tool':
      switch (action) {
        case 'list': return 'Looking at available attachments';
        case 'list_message_attachments': return 'Checking attachments on a Discord message';
        case 'download': return 'Downloading ' + target;
        case 'read': return 'Reading ' + target;
        case 'analyze': return 'Analysing ' + target;
        case 'attach': return 'Preparing ' + target + ' to send';
        default: return 'Checking an attachment';
      }
    case 'certificate_tool':
      if (action === 'list') {
        const status = args.status && args.status !== 'all' ? ' (' + args.status + ')' : '';
        return 'Searching NexCerts' + status;
      }
      if (action === 'get_details') return 'Getting details for certificate' + (args.cert_id ? ' #' + args.cert_id : '');
      if (action === 'check') return 'Checking certificate files';
      return 'Checking certificate information';
    case 'app_store_tool':
      if (action === 'recently_added') return 'Looking at recently added apps';
      if (action === 'search') return 'Searching apps for “' + (args.query || 'your query') + '”';
      if (action === 'get_details') return 'Getting app details';
      return 'Looking through the app store';
    case 'run_bash':
      return describeBashAction(args.command);
    case 'run_python':
      return describePythonAction(args.code);
    case 'file_operation':
      if (action === 'list') return 'Listing sandbox files in ' + (args.path || '.');
      if (action === 'read') return 'Reading ' + target;
      if (action === 'write') return 'Saving ' + target;
      if (action === 'delete') return 'Deleting ' + target;
      return 'Working with sandbox files';
    case 'download_url_file':
      return 'Downloading ' + target;
    case 'publish_to_web':
      return 'Publishing ' + target + ' to the website';
    case 'web_file_operation':
      if (action === 'list') return 'Listing website files in ' + (args.path || '/');
      if (action === 'read') return 'Reading website file ' + target;
      if (action === 'write') return 'Updating website file ' + target;
      if (action === 'delete_file') return 'Deleting website file ' + target;
      if (action === 'delete_folder') return 'Deleting website folder ' + target;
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
      return result.ok ? 'Completed successfully' : `Command exited with code ${result.code ?? '?'}`;
    case 'run_python':
      return result.ok ? 'Completed successfully' : `Python exited with code ${result.code ?? '?'}`;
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
      const redactedArgs = redactSensitiveFields(args);
      console.log(`[Turbo] Tool round ${round}: ${name} ${JSON.stringify(redactedArgs).slice(0, 300)}`);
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
