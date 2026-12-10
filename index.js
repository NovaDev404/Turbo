import { Client, GatewayIntentBits, Partials } from 'discord.js';
import dotenv from 'dotenv';
import { runAgent } from './agent.js';
import { OWNER_USER_ID } from './tools.js';

dotenv.config();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageTyping,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Message, Partials.Channel],
});

const AI_CHAT_SERVER_ID = process.env.AI_CHAT_SERVER_ID;
const DEBUG_MODE = process.argv.includes('--debug');

function debugLog(message) {
  if (DEBUG_MODE) {
    console.log(`[DEBUG] ${message}`);
  }
}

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

const MAX_HISTORY_MESSAGES = 30;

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
  const content = sanitizeUserText(
    discordMessage.content.replace(/<@!?[0-9]+>/g, '')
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
      currentMsg = await message.channel.messages.fetch(currentMsg.reference.messageId);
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
  // First strip any existing <> around URLs
  let cleaned = String(text || '').replace(/<([^>]+)>/g, '$1');
  // Convert markdown links [text](url) to just the URL
  cleaned = cleaned.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$2');
  // Then wrap all URLs with <>, stripping trailing punctuation
  return cleaned.replace(/(https?:\/\/[^\s<>]+|[a-zA-Z0-9-]+\.[a-zA-Z]{2,}\/[^\s<>]+)/g, (url) => `<${url.replace(/[.,;:!?)>]+$/, '')}>`);
}

function buildStatusMessage({ phase, detail, activeTool = null }) {
  if (phase === 'tool_start' && activeTool) {
    return `\`${activeTool.detail || `Running ${activeTool.name}`}\``;
  }
  if (phase === 'tool_done') {
    return `\`${detail || 'Done'}\``;
  }
  return '`Working…`';
}

async function safeEdit(statusMessage, content, files) {
  if (!statusMessage) return null;
  try {
    const options = { content };
    if (files?.length) options.files = files.slice(0, 10);
    return await statusMessage.edit(options);
  } catch (error) {
    debugLog(`Failed to edit status message: ${error.message}`);
    return null;
  }
}

async function handleChatMessage(message) {
  const currentTurn = messageToChatTurn(message, client.user.id);
  if (!currentTurn || currentTurn.role !== 'user') {
    await message.reply('Hey — say my name with a question or message and I will jump in.');
    return;
  }

  const isSupportChannel = message.channelId === '1524605204794708010';
  let statusMessage = null;
  let lastEditAt = 0;

  const typingInterval = setInterval(() => {
    message.channel.sendTyping().catch(() => {});
  }, 8000);

  message.channel.sendTyping().catch(() => {});

  try {
    const replyChain = await buildReplyChain(message);
    const history = buildHistoryFromChain(replyChain, client.user.id);
    debugLog(`Agent start for ${message.author.id} with ${history.length} transcript messages`);
    if (DEBUG_MODE) {
      debugLog(`Transcript: ${JSON.stringify(history, null, 2)}`);
    }

    const result = await runAgent({
      client,
      message,
      history,
      contextMessages: replyChain,
      isSupportChannel,
      onProgress: async (event) => {
        if (event.phase === 'tool_start' || event.phase === 'tool_done') {
          debugLog(`Round ${event.round} ${event.phase}: ${event.tool}`);
        }

        // Only show status messages when tools are running
        if (event.phase !== 'tool_start' && event.phase !== 'tool_done') return;

        // Create status message on first tool start
        if (event.phase === 'tool_start' && !statusMessage) {
          try {
            statusMessage = await message.reply(buildStatusMessage(event));
          } catch (error) {
            debugLog(`Failed to create status message: ${error.message}`);
          }
          return;
        }

        // Update existing status message
        if (statusMessage) {
          const now = Date.now();
          // Keep Discord edits responsive but avoid hammering rate limits.
          if (now - lastEditAt < 500) return;

          const content = buildStatusMessage({
            phase: event.phase,
            detail: event.detail,
            activeTool: event.tool ? { name: event.tool, detail: event.detail } : null,
          });

          await safeEdit(statusMessage, content);
          lastEditAt = Date.now();
        }
      },
    });

    clearInterval(typingInterval);

    debugLog(
      `AI via ${result.provider}/${result.model} rounds=${result.rounds} owner=${result.isOwner}: ${String(result.content).substring(0, 100)}...`
    );

    const content = hideUrlEmbeds(result.content);
    const chunks = splitDiscordMessage(content);
    // If tools were run, edit the status message with the result
    if (statusMessage) {
      const edited = await safeEdit(statusMessage, chunks[0], result.files);
      if (!edited) {
        const replyOptions = { content: chunks[0] };
        if (result.files?.length) replyOptions.files = result.files.slice(0, 10);
        await message.reply(replyOptions);
      }
      for (const chunk of chunks.slice(1)) {
        await message.channel.send(chunk);
      }
      return;
    }

    // No tools were run, just reply directly
    const replyOptions = { content: chunks[0] };
    if (result.files?.length) {
      replyOptions.files = result.files.slice(0, 10);
    }
    await message.reply(replyOptions);
    for (const chunk of chunks.slice(1)) {
      await message.channel.send(chunk);
    }
  } catch (error) {
    clearInterval(typingInterval);
    console.error('AI chat error:', error.message);
    debugLog(`AI chat error: ${error.message}`);

    try {
      if (statusMessage) {
        await safeEdit(statusMessage, `Something went wrong while generating a response.\n\`${error.message}\``);
      } else {
        await message.reply('Something went wrong while generating a response.');
      }
    } catch (replyError) {
      console.error('Failed to send error reply:', replyError.message);
    }
  }
}

client.once('clientReady', () => {
  console.log(`Logged in as ${client.user.tag}`);
  console.log('Turbo chat agent is ready');
  console.log(`Full agent owner id: ${OWNER_USER_ID}`);
  debugLog(`Debug mode: ${DEBUG_MODE}`);
  if (AI_CHAT_SERVER_ID) {
    debugLog(`Scoped to guild: ${AI_CHAT_SERVER_ID}`);
  }
});

client.on('messageCreate', async (message) => {
  if (message.author.bot) return;

  const isMention = message.mentions.has(client.user);
  const isDm = !message.guild;
  const isWakePrefix = startsWithTurboWake(message.content);
  const AUTO_REPLY_CHANNEL_ID = '1524605204794708010';
  const isAutoReplyChannel = message.channelId === AUTO_REPLY_CHANNEL_ID;

  if (AI_CHAT_SERVER_ID && message.guildId && message.guildId !== AI_CHAT_SERVER_ID) {
    return;
  }

  // Auto-reply channel: reply unless replying to someone else without tag
  if (isAutoReplyChannel) {
    if (message.reference?.messageId && !isWakePrefix) {
      try {
        const referenced = await message.channel.messages.fetch(message.reference.messageId);
        if (referenced?.author?.id !== client.user.id) {
          // Replying to someone else and not tagged - skip
          return;
        }
      } catch {
        // If we can't fetch, proceed anyway
      }
    }
    debugLog(`Chat request from ${message.author.username} (${message.author.id})`);
    await handleChatMessage(message);
    return;
  }

  // Other channels: only reply if mentioned, DM, wake prefix, or replying to Turbo
  if (!isMention && !isDm && !isWakePrefix) {
    if (message.attachments?.size && message.reference?.messageId) {
      try {
        const referenced = await message.channel.messages.fetch(message.reference.messageId);
        if (referenced?.author?.id === client.user.id) {
          debugLog(`Attachment reply request from ${message.author.username} (${message.author.id})`);
          await handleChatMessage(message);
        }
      } catch {
        // Ignore unavailable references.
      }
    }
    return;
  }

  debugLog(`Chat request from ${message.author.username} (${message.author.id})`);
  await handleChatMessage(message);
});

client.login(process.env.DISCORD_TOKEN);
