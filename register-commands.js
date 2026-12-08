import { REST, Routes, SlashCommandBuilder } from 'discord.js';

// Registers the slash commands with Discord.
// Run this once: `node register-commands.js`
// The commands appear globally (all servers the bot is in) within
// ~1 hour. For instant testing in one server, set GUILD_ID and
// it registers immediately.

const BOT_TOKEN = process.env.BOT_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

if (!BOT_TOKEN || !CLIENT_ID) {
  console.error('❌ BOT_TOKEN and CLIENT_ID must be set.');
  console.error('Example: BOT_TOKEN=xxx CLIENT_ID=xxx node register-commands.js');
  process.exit(1);
}

const commands = [
  // /apikeydm — generate a key and DM it directly (legacy)
  new SlashCommandBuilder()
    .setName('apikeydm')
    .setDescription('Generate a premium NEXO API key and DM it to you or a specified user')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('The user to DM the key to (leave empty to DM yourself)')
        .setRequired(false),
    )
    .toJSON(),

  // /apikey — grant a key the user claims from the website dashboard
  new SlashCommandBuilder()
    .setName('apikey')
    .setDescription('Grant a user a NEXO API key they can claim from the website dashboard')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('The Discord user to grant the key to')
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName('tier')
        .setDescription('The tier/preload for the granted key')
        .setRequired(false)
        .addChoices(
          { name: '1 Month (bypass)', value: '1month' },
          { name: '3 Months (bypass + scripts + executors)', value: '3month' },
          { name: 'Lifetime (all scopes)', value: 'lifetime' },
        ),
    )
    .toJSON(),
];

const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);

try {
  console.log('⏳ Registering slash commands...');

  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), {
      body: commands,
    });
    console.log('✅ Registered /apikeydm + /apikey in guild (instant).');
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), {
      body: commands,
    });
    console.log('✅ Registered /apikeydm + /apikey globally (takes ~1hr to appear).');
  }
} catch (err) {
  console.error('❌ Registration failed:', err);
}
