import { Client, GatewayIntentBits, Events, EmbedBuilder, REST, Routes } from 'discord.js';
import crypto from 'crypto';
import https from 'https';

// ─── Config ─────────────────────────────────────────────────
// Only TWO env vars are required:
//   BOT_TOKEN     — Discord bot token from the Developer Portal
//   DATABASE_URL  — Turso/libsql URL for the NEXO API database
//
// Everything else is optional:
//   GUILD_ID      — a server ID for INSTANT command registration.
//                   Omit and commands register globally (~1hr).
//   OWNER_IDS     — comma-separated Discord user IDs who can run
//                   /apikey. Empty = everyone (not recommended).
//   NEXO_SITE_BASE — website URL used in messages (default
//                   https://nexoapi.lol)
//
// No CLIENT_ID needed — the bot fetches its own application ID from
// the token. No register-commands.js step — commands auto-register
// on startup.

const BOT_TOKEN = process.env.BOT_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '';
const NEXO_SITE_BASE = (process.env.NEXO_SITE_BASE || 'https://nexoapi.lol').replace(/\/$/, '');

// ─── KeyGrant upsert ───────────────────────────────────────
// Upserts a KeyGrant row for a Discord user. When that user signs
// in to the website with Discord, their dashboard shows a
// "Generate my key" banner and they can claim the key in one click.
// The key is then LOCKED to their account — they can see its usage,
// regenerate it, or delete it from the dashboard anytime.
async function upsertKeyGrant(discordUserId, discordUsername, tierPreset, grantedBy) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl || !dbUrl.startsWith('libsql://')) {
    throw new Error('DATABASE_URL not set or not a libsql:// URL');
  }

  let authToken = '';
  let urlWithoutToken = dbUrl;
  try {
    const parsed = new URL(dbUrl);
    authToken = parsed.searchParams.get('authToken') || '';
    parsed.searchParams.delete('authToken');
    urlWithoutToken = parsed.toString().replace(/\?$/, '');
  } catch {}

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const safeName = (discordUsername || '').replace(/'/g, "''");
  const safeGrantedBy = (grantedBy || '').replace(/'/g, "''");

  const sql = `INSERT INTO "KeyGrant" ("id", "discordUserId", "discordUsername", "tierPreset", "claimed", "grantedBy", "createdAt", "updatedAt") VALUES ('${id}', '${discordUserId}', ${safeName ? `'${safeName}'` : 'NULL'}, '${tierPreset}', 0, ${safeGrantedBy ? `'${safeGrantedBy}'` : 'NULL'}, '${now}', '${now}') ON CONFLICT("discordUserId") DO UPDATE SET "discordUsername" = excluded."discordUsername", "tierPreset" = excluded."tierPreset", "claimed" = 0, "claimedByUserId" = NULL, "claimedKeyId" = NULL, "grantedBy" = excluded."grantedBy", "updatedAt" = excluded."updatedAt"`;

  const result = await tursoExecute(urlWithoutToken, authToken, sql);
  if (!result.ok) {
    throw new Error(`DB error: ${result.error || 'unknown'}`);
  }

  return { discordUserId, tierPreset, claimed: false };
}

// ─── Turso HTTP API helper ──────────────────────────────────
async function tursoExecute(dbUrl, authToken, sql) {
  const httpUrl = dbUrl.replace('libsql://', 'https://').replace('http://', 'https://');
  const body = JSON.stringify({
    requests: [{ type: 'execute', stmt: { sql } }],
  });

  return new Promise((resolve) => {
    const url = new URL(`${httpUrl}/v2/pipeline`);
    if (authToken) url.searchParams.set('authToken', authToken);

    const options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
    };

    const req = https.request(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve({ ok: res.statusCode === 200, error: json.error || undefined });
        } catch {
          resolve({ ok: res.statusCode === 200, error: data });
        }
      });
    });

    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.write(body);
    req.end();
  });
}

// ─── Bot setup ──────────────────────────────────────────────
const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`✅ Bot logged in as ${c.user.tag}`);

  // Auto-register slash commands — no separate register script needed.
  // The application ID comes straight from the bot token.
  try {
    const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
    const app = await rest.get(Routes.oauth2CurrentApplication());
    const appId = app.id;

    const commands = [
      new (await import('discord.js')).SlashCommandBuilder()
        .setName('apikey')
        .setDescription('Grant a user a NEXO API key they claim from the website dashboard')
        .addUserOption((option) =>
          option
            .setName('user')
            .setDescription('The Discord user to grant the key to')
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName('tier')
            .setDescription('The tier for the granted key')
            .setRequired(false)
            .addChoices(
              { name: '1 Month (bypass)', value: '1month' },
              { name: '3 Months (bypass + scripts + executors)', value: '3month' },
              { name: 'Lifetime (all scopes)', value: 'lifetime' },
            ),
        )
        .toJSON(),
    ];

    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(appId, GUILD_ID), { body: commands });
      console.log(`✅ /apikey registered instantly in guild ${GUILD_ID}`);
    } else {
      await rest.put(Routes.applicationCommands(appId), { body: commands });
      console.log('✅ /apikey registered globally (takes up to ~1hr to appear everywhere)');
    }
  } catch (err) {
    console.error('⚠️ Command registration failed:', err?.message || err);
  }
});

// ─── Owner/admin IDs ───────────────────────────────────────
const OWNER_IDS = (process.env.OWNER_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isAuthorized(userId) {
  if (OWNER_IDS.length === 0) return true;
  return OWNER_IDS.includes(userId);
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'apikey') return;

  if (!isAuthorized(interaction.user.id)) {
    await interaction.reply({
      content: '❌ You are not authorized to use this command. Only the bot owner can grant API keys.',
      ephemeral: true,
    });
    return;
  }

  const targetUser = interaction.options.getUser('user', true);
  const tier = interaction.options.getString('tier') || '1month';

  await interaction.deferReply({ ephemeral: true });

  try {
    await upsertKeyGrant(targetUser.id, targetUser.username, tier, interaction.user.id);

    const tierLabel = tier === 'lifetime' ? 'Lifetime (all scopes, never expires)'
      : tier === '3month' ? '3 Months (bypass + scripts + executors)'
      : '1 Month (bypass)';

    // DM the target user — they go to the website to make their key.
    // The bot NEVER DMs the key itself.
    try {
      const dmEmbed = new EmbedBuilder()
        .setColor(0xffffff)
        .setTitle('You\'ve been granted a NEXO API key')
        .setDescription(
          `**${interaction.user.username}** granted you a **${tierLabel}** NEXO API key.\n\n` +
          `**To make your key:**\n` +
          `1. Go to **${NEXO_SITE_BASE}/login**\n` +
          `2. Sign in with **Discord**\n` +
          `3. Open your **[Dashboard](${NEXO_SITE_BASE}/dashboard)**\n` +
          `4. Click **"Generate my key"**\n\n` +
          `Your key gets locked to your account — you can see its requests, regenerate it, or delete it anytime from the dashboard.`
        )
        .setFooter({ text: 'NEXO API' })
        .setTimestamp();
      await targetUser.send({ embeds: [dmEmbed] });
    } catch (dmErr) {
      console.log(`Could not DM ${targetUser.username}: ${dmErr?.message || dmErr}`);
    }

    await interaction.editReply({
      content: `✅ Key grant armed for **${targetUser.username}** (${tierLabel}).\nThey've been DM'd a link — they sign in at ${NEXO_SITE_BASE}/login with Discord and claim the key from their **[Dashboard](${NEXO_SITE_BASE}/dashboard)**.\n\nRe-running \`/apikey\` for the same user resets the grant so they can claim a fresh key.`,
    });
  } catch (err) {
    console.error('apikey error:', err);
    await interaction.editReply({
      content: `❌ Failed to grant key: ${err?.message || err}`,
    });
  }
});

// ─── Login ──────────────────────────────────────────────────
if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN not set. Set it as an environment variable.');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('❌ DATABASE_URL not set. Set it as an environment variable (the Turso URL, same one the website uses).');
  process.exit(1);
}

client.login(BOT_TOKEN);
