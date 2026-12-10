import { runAgent } from '../agent/index.js';
import {
  messageToChatTurn,
  buildReplyChain,
  buildHistoryFromChain,
  splitDiscordMessage,
  hideUrlEmbeds,
  buildStatusMessage,
  safeEdit,
} from './message.js';

const DEBUG_MODE = process.argv.includes('--debug');
const SUPPORT_CHANNEL_ID = '1524605204794708010';

function debugLog(message) {
  if (DEBUG_MODE) {
    console.log(`[DEBUG] ${message}`);
  }
}

async function handleChatMessage(message, client) {
  const currentTurn = messageToChatTurn(message, client.user.id);
  if (!currentTurn || currentTurn.role !== 'user') {
    await message.reply('Hey! Say my name with a question or message and I will jump in.');
    return;
  }

  const isSupportChannel = message.channelId === SUPPORT_CHANNEL_ID;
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

        if (event.phase !== 'tool_start' && event.phase !== 'tool_done') return;

        if (event.phase === 'tool_start' && !statusMessage) {
          try {
            statusMessage = await message.reply(buildStatusMessage(event));
          } catch (error) {
            debugLog(`Failed to create status message: ${error.message}`);
          }
          return;
        }

        if (statusMessage) {
          const now = Date.now();
          if (now - lastEditAt < 500) return;

          const content = buildStatusMessage({
            phase: event.phase,
            detail: event.detail,
            summary: event.summary,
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
    await message.reply('Sorry, something went wrong. Please try again.');
  }
}

export { handleChatMessage };
