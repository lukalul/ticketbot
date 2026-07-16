/**
 * Ticket Bot configuration template.
 *
 * Copy this file to `config.js` in the project root and fill in your real
 * values there. `config.js` is gitignored — it holds your bot token and
 * server-specific IDs, so it's never committed or published. This file
 * (`config.example.js`) is the one that ships in the repo, with placeholders
 * only, so it's safe to open source.
 *
 * Anything not listed here (channels, staff/higher-up roles, panel cooldown,
 * escalation time, branding, ticket types shown on the panel) doesn't need
 * to be set here at all — configure it in-Discord after the bot is running,
 * with `/setup`.
 */
module.exports = {
  // Your bot's token, from https://discord.com/developers/applications
  // -> your application -> Bot -> Reset Token. Keep this secret; anyone with
  // it can fully control your bot.
  token: 'YOUR_BOT_TOKEN_HERE',

  // The Discord server (guild) ID this bot runs in. Right-click your server
  // icon with Developer Mode on (User Settings -> Advanced -> Developer
  // Mode) and "Copy Server ID". Slash commands register instantly to this
  // one server; if left blank, they register globally instead (works
  // everywhere, but can take up to an hour to show up after each restart).
  guildId: 'YOUR_SERVER_ID_HERE',

  // The Discord user ID of the ONE person allowed to run /setup and /test.
  // This is the only gate for both commands — no Discord permission (not
  // even Administrator) grants access on its own, and it's deliberately
  // only settable here, in this file, never through a bot command. That
  // person configures every other channel/role setting via /setup once the
  // bot is running. Leave blank and nobody can use /setup or /test.
  adminUserId: 'YOUR_DISCORD_USER_ID_HERE',
};
