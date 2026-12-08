import { Client, GatewayIntentBits, Events, EmbedBuilder, SlashCommandBuilder, Routes } from 'discord.js';
import crypto from 'crypto';
import https from 'https';

// ─── Config ─────────────────────────────────────────────────
// All secrets come from environment variables. Set these on your
// hosting platform (or in a .env file):
//   BOT_TOKEN     — Discord bot token from the Developer Portal
//   CLIENT_ID     — Application ID from the Developer Portal
//   GUILD_ID      — (optional) server ID for instant command
//                   registration. Omit for global commands (1hr
//                   propagation delay).
//   DATABASE_URL  — Turso/libsql URL for the NEXO API database
//                   (same one Cloudflare Pages uses)
//   NEXO_SITE_BASE — (optional) the website base URL, used in the
//                   message we send to users. Defaults to
//                   https://nexoapi.lol

const BOT_TOKEN = process.env.BOT_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID; // optional
const NEXO_SITE_BASE = (process.env.NEXO_SITE_BASE || 'https://nexoapi.lol').replace(/\/$/, '');

// ─── API key generation ─────────────────────────────────────
// Generates a 32-char alphanumeric key, inserts it into the
// ApiKey table in the Turso database, and returns it.
async function generateApiKey(label) {
  const key = crypto.randomBytes(16).toString('hex'); // 32 chars
  const id = crypto.randomUUID();
  const now = new Date().toISOString();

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

  const sql = `INSERT INTO "ApiKey" ("id", "key", "label", "premium", "active", "useCount", "lastUsedAt", "createdAt", "updatedAt") VALUES ('${id}', '${key}', '${label}', 1, 1, 0, NULL, '${now}', '${now}')`;

  const result = await tursoExecute(urlWithoutToken, authToken, sql);
  if (!result.ok) {
    throw new Error(`DB error: ${result.error || 'unknown'}`);
  }

  return key;
}

// ─── KeyGrant upsert ───────────────────────────────────────
// Upserts a KeyGrant row for a Discord user. When that user signs
// in to the website with Discord, their dashboard shows a
// "Generate my key" banner and they can claim the key in one click.
// Re-running /apikey for the same user resets claimed=false so
// they can claim again (e.g. after their old key expired).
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
  // Escape single quotes in username to prevent SQL injection
  const safeName = (discordUsername || '').replace(/'/g, "''");
  const safeGrantedBy = (grantedBy || '').replace(/'/g, "''");

  // Upsert: if the discordUserId already has a grant, reset it
  // (claimed=false, update tier/username). SQLite ON CONFLICT
  // requires the conflict target to be a UNIQUE constraint —
  // KeyGrant.discordUserId is @unique so this works.
  const sql = `INSERT INTO "KeyGrant" ("id", "discordUserId", "discordUsername", "tierPreset", "claimed", "grantedBy", "createdAt", "updatedAt") VALUES ('${id}', '${discordUserId}', ${safeName ? `'${safeName}'` : 'NULL'}, '${tierPreset}', 0, ${safeGrantedBy ? `'${safeGrantedBy}'` : 'NULL'}, '${now}', '${now}') ON CONFLICT("discordUserId") DO UPDATE SET "discordUsername" = excluded."discordUsername", "tierPreset" = excluded."tierPreset", "claimed" = 0, "claimedByUserId" = NULL, "claimedKeyId" = NULL, "grantedBy" = excluded."grantedBy", "updatedAt" = excluded."updatedAt"`;

  const result = await tursoExecute(urlWithoutToken, authToken, sql);
  if (!result.ok) {
    throw new Error(`DB error: ${result.error || 'unknown'}`);
  }

  return { discordUserId, tierPreset, claimed: false };
}

// ─── Turso HTTP API helper ──────────────────────────────────
// Calls Turso's /v2/pipeline endpoint to execute raw SQL.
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

client.once(Events.ClientReady, (c) => {
  console.log(`✅ Bot logged in as ${c.user.tag}`);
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

const cooldowns = new Map();
const COOLDOWN_MS = 60 * 60 * 1000; // 1 hour

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  // ─── /apikeydm: generate + DM a key directly ──────────────
  if (interaction.commandName === 'apikeydm') {
    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: '❌ You are not authorized to use this command. Only the bot owner can generate API keys.',
        ephemeral: true,
      });
      return;
    }

    const now = Date.now();
    const lastUsed = cooldowns.get(interaction.user.id);
    if (lastUsed && now - lastUsed < COOLDOWN_MS) {
      const remaining = Math.ceil((COOLDOWN_MS - (now - lastUsed)) / 60000);
      await interaction.reply({
        content: `You're on cooldown. Try again in ${remaining} minute(s).`,
        ephemeral: true,
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const isForOther = targetUser.id !== interaction.user.id;

      const label = `Discord:${targetUser.username} (${targetUser.id})`;
      const key = await generateApiKey(label);

      cooldowns.set(interaction.user.id, now);

      const embed = new EmbedBuilder()
        .setColor(0xfb923c)
        .setTitle('🔑 Your NEXO API Key')
        .setDescription(isForOther
          ? `You've been given a premium NEXO API key by **${interaction.user.username}**. Keep it private — anyone with this key can use the NEXO bypass API.`
          : 'Here is your premium API key. Keep it private — anyone with this key can use the NEXO bypass API.')
        .addFields(
          { name: 'API Key', value: `\`${key}\``, inline: false },
          { name: 'Type', value: 'Premium', inline: true },
          { name: 'Status', value: 'Active', inline: true },
          { name: 'Created', value: `<t:${Math.floor(now / 1000)}:R>`, inline: true },
        )
        .addFields({
          name: 'How to use',
          value: '```\nGET https://nexoapi.pages.dev/api/bypass?apikey=YOUR_KEY&url=TARGET_URL\n```',
          inline: false,
        })
        .addFields({
          name: 'Rate limits',
          value: 'Default: 20 requests per minute per IP. Contact an admin for higher limits.',
          inline: false,
        })
        .setFooter({ text: 'NEXO API · Powered by alysse.top' })
        .setTimestamp();

      await targetUser.send({ embeds: [embed] });

      await interaction.editReply({
        content: isForOther
          ? `✅ API key generated and DM'd to **${targetUser.username}**.`
          : '✅ API key generated and sent to your DMs! Check your messages.',
      });
    } catch (err) {
      console.error('apikeydm error:', err);
      await interaction.editReply({
        content: `❌ Failed to generate API key: ${err.message}`,
      });
    }
    return;
  }

  // ─── /apikey: grant a key the user claims from the dashboard ─
  if (interaction.commandName === 'apikey') {
    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: '❌ You are not authorized to use this command. Only the bot owner can grant API keys.',
        ephemeral: true,
      });
      return;
    }

    const targetUser = interaction.options.getUser('user', true); // required
    const tier = interaction.options.getString('tier') || '1month';

    await interaction.deferReply({ ephemeral: true });

    try {
      const grant = await upsertKeyGrant(
        targetUser.id,
        targetUser.username,
        tier,
        interaction.user.id,
      );

      const tierLabel = tier === 'lifetime' ? 'Lifetime (all scopes, never expires)'
        : tier === '3month' ? '3 Months (bypass + scripts + executors)'
        : '1 Month (bypass)';

      // DM the target user so they know they have a grant waiting
      try {
        const dmEmbed = new EmbedBuilder()
          .setColor(0x38bdf8)
          .setTitle('✨ You\'ve been granted a NEXO API key')
          .setDescription(`**${interaction.user.username}** has granted you a **${tierLabel}** NEXO API key.\n\nTo claim it:\n1. Go to **${NEXO_SITE_BASE}/login**\n2. Sign in with **Discord**\n3. Open your **[Dashboard](${NEXO_SITE_BASE}/dashboard)**\n4. Click **"Generate my key"**\n\nThe key will be linked to your account — you can see its usage, regenerate it, or delete it anytime from the dashboard.`)
          .setFooter({ text: 'NEXO API · Powered by nexoapi.lol' })
          .setTimestamp();
        await targetUser.send({ embeds: [dmEmbed] });
      } catch (dmErr) {
        // DM might fail if the user has DMs closed — not fatal
        console.log(`Could not DM ${targetUser.username}: ${dmErr.message}`);
      }

      await interaction.editReply({
        content: `✅ Key grant armed for **${targetUser.username}** (${tierLabel}).\nThey can now sign in at ${NEXO_SITE_BASE}/login with Discord and claim the key from their **[Dashboard](${NEXO_SITE_BASE}/dashboard)**.\n\nRe-running \`/apikey\` for the same user resets the grant so they can claim a fresh key.`,
      });
    } catch (err) {
      console.error('apikey error:', err);
      await interaction.editReply({
        content: `❌ Failed to grant key: ${err.message}`,
      });
    }
    return;
  }
});

// ─── Login ──────────────────────────────────────────────────
if (!BOT_TOKEN) {
  console.error('❌ BOT_TOKEN not set. Create a .env file or set the environment variable.');
  process.exit(1);
}

client.login(BOT_TOKEN);
