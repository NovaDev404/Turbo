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
        case 'search': return 'Searching Discord messages for "' + (args.query || 'recent messages') + '"';
        case 'recent_messages': return 'Looking at recent Discord messages';
        case 'get_message': return 'Opening a Discord message';
        case 'list_channels': return args.query
          ? 'Finding Discord channels matching "' + args.query + '"'
          : 'Looking through available Discord channels';
        default: return 'Checking Discord messages';
      }
    case 'web_tool':
      if (action === 'search') return 'Searching the web for "' + (args.query || 'your query') + '"';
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
        return 'Listing certificates' + status;
      }
      if (action === 'get_details') return 'Checking certificate details';
      if (action === 'check') return 'Checking certificate URLs';
      return 'Checking certificates';
    case 'app_store_tool':
      if (action === 'recently_added') return 'Listing recently added apps';
      if (action === 'search') return 'Searching apps for "' + (args.query || '') + '"';
      if (action === 'get_details') return 'Getting app details';
      return 'Checking the app store';
    case 'run_bash':
      return describeBashAction(args.command);
    case 'run_python':
      return describePythonAction(args.code);
    case 'file_operation':
      switch (action) {
        case 'list': return 'Listing files in ' + (args.path || '.');
        case 'read': return 'Reading ' + target;
        case 'write': return 'Writing to ' + target;
        case 'delete': return 'Deleting ' + target;
        default: return 'Working with ' + target;
      }
    case 'download_url_file':
      return 'Downloading ' + target;
    case 'publish_to_web':
      return 'Publishing ' + target + ' to the web';
    case 'web_file_operation':
      switch (action) {
        case 'list': return 'Listing web files in ' + (args.path || '.');
        case 'read': return 'Reading web file ' + target;
        case 'write': return 'Writing to web file ' + target;
        case 'delete_file': return 'Deleting web file ' + target;
        case 'delete_folder': return 'Deleting web folder ' + target;
        default: return 'Working with web file ' + target;
      }
    case 'check_api_keys':
      return 'Checking API key status';
    default:
      return 'Running ' + name;
  }
}

export {
  shortTarget,
  firstUsefulShellSegment,
  describeBashAction,
  describePythonAction,
  describeToolAction,
};
