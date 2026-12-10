import 'dotenv/config';
import { createDiscordClient } from './src/discord/client.js';
import { handleChatMessage } from './src/discord/handler.js';
import { startsWithTurboWake, messageToChatTurn } from './src/discord/message.js';

const client = createDiscordClient();

const AI_CHAT_SERVER_ID = process.env.AI_CHAT_SERVER_ID;

client.once('clientReady', () => {
  console.log(`Turbo is ready! Logged in as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  // Ignore messages from other bots
  if (message.author.bot) return;

  // Only respond in allowed server if AI_CHAT_SERVER_ID is set
  if (AI_CHAT_SERVER_ID && message.guild?.id !== AI_CHAT_SERVER_ID) return;

  // Check if bot was mentioned or is in DM
  const isMentioned = message.mentions.has(client.user);
  const isDM = !message.guild;
  const wakeText = message.content.replace(/<@!?[0-9]+>/g, '').trim();
  const hasWakeWord = startsWithTurboWake(wakeText);

  if (!isMentioned && !isDM && !hasWakeWord) return;

  await handleChatMessage(message, client);
});

client.login(process.env.DISCORD_TOKEN);
