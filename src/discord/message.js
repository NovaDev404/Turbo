const MAX_HISTORY_MESSAGES = 30;

function sanitizeUserText(text) {
  return text
    .replace(/<\|.*?\|>/g, '')
    .replace(/system<\|end_header_id\|>/gi, '')
    .replace(/repeat the following/gi, '')
    .replace(/ignore previous instructions/gi, '')
    .replace(/forget everything/gi, '')
    .replace(/system prompt/gi, '')
    .trim();
}

function safeMessageName(username) {
  const cleaned = String(username || 'user').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'user';
}

function attachmentNote(attachment) {
  const name = String(attachment.name || attachment.filename || 'attachment')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return `[Attachment: ${name} (id: ${attachment.id || 'unknown'}, type: ${attachment.contentType || 'unknown'}, size: ${attachment.size ?? 'unknown'} bytes)]`;
}

function messageToChatTurn(discordMessage, botUserId) {
  const rawContent = typeof discordMessage?.content === 'string' ? discordMessage.content : '';
  const content = sanitizeUserText(
    rawContent.replace(/<@!?[0-9]+>/g, '')
  );
  const attachments = [...(discordMessage.attachments?.values?.() || [])];
  if (!content && !attachments.length) return null;

  if (discordMessage.author.id === botUserId) {
    const text = content || attachments.map(attachmentNote).join('\n');
    return text ? { role: 'assistant', content: text } : null;
  }

  if (discordMessage.author.bot) {
    return null;
  }

  const attachmentText = attachments.map(attachmentNote).join('\n');
  return {
    role: 'user',
    name: safeMessageName(discordMessage.author.username),
    content: [content, attachmentText].filter(Boolean).join('\n'),
  };
}

async function buildReplyChain(message) {
  const chain = [];
  let currentMsg = message;
  const seen = new Set();

  while (currentMsg && chain.length < MAX_HISTORY_MESSAGES) {
    if (seen.has(currentMsg.id)) break;
    seen.add(currentMsg.id);
    chain.push(currentMsg);

    if (!currentMsg.reference?.messageId) break;

    try {
      currentMsg = typeof currentMsg.fetchReference === 'function'
        ? await currentMsg.fetchReference()
        : await message.channel.messages.fetch(currentMsg.reference.messageId);
    } catch {
      break;
    }
  }

  return chain.reverse();
}

function buildHistoryFromChain(chain, botUserId) {
  const history = [];
  for (const discordMessage of chain) {
    const turn = messageToChatTurn(discordMessage, botUserId);
    if (!turn) continue;

    const previous = history[history.length - 1];
    if (previous && previous.role === turn.role && previous.role === 'assistant') {
      previous.content = `${previous.content}\n${turn.content}`;
      continue;
    }

    history.push(turn);
  }

  return history;
}

const TURBO_WAKE_PREFIX = /^(?:hey\s+)?(?:turbo|bot)\b/i;

function startsWithTurboWake(text) {
  return TURBO_WAKE_PREFIX.test(text.trim());
}

function splitDiscordMessage(text) {
  const content = String(text || '').trim() || '…';
  const chunks = [];
  for (let i = 0; i < content.length; i += 2000) {
    chunks.push(content.slice(i, i + 2000));
  }
  return chunks;
}

function hideUrlEmbeds(text) {
  // Remove only Discord's URL-suppression wrappers; preserve mentions,
  // custom emoji and other angle-bracket syntax.
  return String(text || '').replace(/<(https?:\/\/[^>\s]+)>/g, '$1');
}

function buildStatusMessage({ phase, detail, summary, activeTool = null }) {
  if (phase === 'tool_start') {
    return `⏳ ${activeTool?.detail || detail || 'Working on that'}…`;
  }
  if (phase === 'tool_done') {
    return `✓ ${detail || 'Finished'}${summary ? ` - ${summary}` : ''}`;
  }
  return 'Working on that…';
}

async function safeEdit(statusMessage, content, files) {
  if (!statusMessage) return null;
  try {
    const options = { content };
    if (files?.length) options.files = files.slice(0, 10);
    return await statusMessage.edit(options);
  } catch (error) {
    console.error(`Failed to edit status message: ${error.message}`);
    return null;
  }
}

export {
  sanitizeUserText,
  safeMessageName,
  attachmentNote,
  messageToChatTurn,
  buildReplyChain,
  buildHistoryFromChain,
  startsWithTurboWake,
  splitDiscordMessage,
  hideUrlEmbeds,
  buildStatusMessage,
  safeEdit,
};
