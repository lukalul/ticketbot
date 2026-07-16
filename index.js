const { Client, GatewayIntentBits, Partials, Events, MessageFlags } = require('discord.js');
const config = require('./src/config');
const tickets = require('./src/tickets');
const extras = require('./src/extras');
const commands = require('./src/commands');
const { registerTranscriptLogging } = require('./src/transcriptLogger');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message],
  // Mention policy: the bot may ping users and roles, but NEVER @everyone/@here —
  // 'everyone' is deliberately absent from parse, so even if @everyone ends up in
  // message content (e.g. a canned reply), it can never actually notify.
  allowedMentions: { parse: ['users', 'roles'] },
});

registerTranscriptLogging(client);

// ---------- events ----------

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  try {
    if (config.guildId && /^\d+$/.test(config.guildId)) {
      const guild = await c.guilds.fetch(config.guildId);
      await guild.commands.set(commands);
      console.log(`Registered ${commands.length} slash commands in guild ${guild.name}`);
    } else {
      await c.application.commands.set(commands);
      console.log(`Registered ${commands.length} global slash commands (guildId not set — may take up to an hour to appear)`);
    }
  } catch (err) {
    console.error('Failed to register slash commands:', err);
  }

  // Permission & configuration self-check (also re-checked every sweep)
  try {
    const guild = config.guildId && /^\d+$/.test(config.guildId) ? await c.guilds.fetch(config.guildId) : c.guilds.cache.first();
    if (guild) await tickets.reportSetupIssues(guild, true);
  } catch (err) {
    console.error('Setup check failed:', err);
  }

  // Run one sweep immediately so state persisted before a restart recovers
  // right away (overdue scheduled closes, auto-unclaims, escalations) instead
  // of waiting for the first 60s interval tick.
  tickets.sweepTickets(c).catch((err) => console.error('Startup sweep error:', err));
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      switch (interaction.commandName) {
        case 'panel':
          return await tickets.postPanel(interaction, interaction.options.getString('title'), interaction.options.getString('description'));
        case 'claim':
          return await tickets.claimTicket(interaction);
        case 'unlock':
          return await tickets.unlockTicket(interaction);
        case 'transfer':
          return await tickets.transferTicket(interaction);
        case 'add':
          return await tickets.addToTicket(interaction);
        case 'remove':
          return await tickets.removeFromTicket(interaction);
        case 'rename':
          return await tickets.renameTicket(interaction, interaction.options.getString('name'));
        case 'close':
          return await tickets.closeTicket(
            interaction,
            interaction.options.getString('reason'),
            interaction.options.getString('in')
          );
        case 'delete':
          return await tickets.deleteTicketCommand(interaction, interaction.options.getString('reason'));
        case 'open':
          return await tickets.openTicket(interaction);
        case 'reply':
          return await extras.replyCommand(interaction);
        case 'test':
          return await extras.testCommand(interaction);
        case 'stats':
          return await extras.statsCommand(interaction);
        case 'staffstats':
          return await extras.staffStatsCommand(interaction);
        case 'ticketban':
          return await extras.ticketBanCommand(interaction);
        case 'ticketunban':
          return await extras.ticketUnbanCommand(interaction);
        case 'history':
          return await extras.historyCommand(interaction);
        case 'setup':
          return await extras.setupCommand(interaction);
      }
    } else if (interaction.isAutocomplete()) {
      if (interaction.commandName === 'reply') return extras.replyAutocomplete(interaction);
    } else if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'setup:menu') return await extras.setupMenuSelect(interaction);
      if (interaction.customId === 'setup:pick:colorscheme') return await extras.setupColorSchemePick(interaction);
      if (interaction.customId === 'setup:pick:panel:edit') return await extras.setupPanelEditPick(interaction);
      if (interaction.customId === 'setup:pick:panel:remove') return await extras.setupPanelRemovePick(interaction);
    } else if (interaction.isChannelSelectMenu()) {
      if (interaction.customId.startsWith('setup:pick:channel:')) return await extras.setupChannelPick(interaction);
    } else if (interaction.isRoleSelectMenu()) {
      if (interaction.customId.startsWith('setup:pick:role')) return await extras.setupRolePick(interaction);
    } else if (interaction.isButton()) {
      if (interaction.customId.startsWith('rate:')) {
        return await extras.ratingButton(interaction);
      }
      if (interaction.customId.startsWith('panel:type:')) {
        return await tickets.openTicketModal(interaction, interaction.customId.slice('panel:type:'.length));
      }
      switch (interaction.customId) {
        case 'ticket:claim':
          return await tickets.claimTicket(interaction);
        case 'ticket:close':
          return await tickets.closeTicket(interaction, 'Closed via button');
        case 'ticket:open':
          return await tickets.openTicket(interaction);
        case 'ticket:delete':
          return await tickets.deleteTicketCommand(interaction, 'Deleted via button');
        case 'setup:reopen':
          return await extras.setupReopen(interaction);
      }
    } else if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('ticketmodal:')) {
        const typeId = interaction.customId.slice('ticketmodal:'.length);
        return await tickets.createTicket(interaction, typeId, interaction.fields.getTextInputValue('reason'));
      } else if (interaction.customId.startsWith('ratemodal:')) {
        return await extras.ratingModal(interaction);
      } else if (interaction.customId.startsWith('setup:modal:')) {
        return await extras.setupModalSubmit(interaction);
      }
    }
  } catch (err) {
    console.error('Interaction error:', err);
    if (!interaction.isRepliable()) return;
    const payload = { content: 'Something went wrong while handling that action.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

// Background sweep every 60s: auto-unclaim, scheduled closes, escalation alerts,
// and a permission re-check (alerts only when something changes)
setInterval(() => {
  tickets.sweepTickets(client).catch((err) => console.error('Ticket sweep error:', err));
  const guild = client.guilds.cache.get(config.guildId) ?? client.guilds.cache.first();
  if (guild) tickets.reportSetupIssues(guild).catch(() => {});
}, 60 * 1000);

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
// Log-and-continue: a single failed handler shouldn't take the whole bot down.
// State is in SQLite, so even if something is left half-done the sweep recovers it.
process.on('uncaughtException', (err) => console.error('Uncaught exception:', err));

if (!config.token || config.token === 'YOUR_BOT_TOKEN_HERE') {
  console.error('Please set your bot token in config.js before starting the bot (see config.example.js).');
  process.exit(1);
}

/*
 * REQUIRED PRIVILEGED GATEWAY INTENTS
 * This bot cannot function without these two intents, enabled at
 * https://discord.com/developers/applications -> your app -> Bot:
 *   - SERVER MEMBERS INTENT   (role checks, member fetches, add/remove)
 *   - MESSAGE CONTENT INTENT  (transcripts, response-time tracking, auto-unclaim)
 * Without them Discord rejects the connection (or silently hands the bot
 * empty message content), so we fail loudly here instead.
 */
client.login(config.token).catch((err) => {
  const msg = String(err?.message ?? err);
  if (msg.includes('disallowed intents') || msg.includes('Privileged intent')) {
    console.error(
      '\n❌ LOGIN REJECTED: privileged gateway intents are not enabled.\n\n' +
        'Fix: open https://discord.com/developers/applications → your application → Bot →\n' +
        'Privileged Gateway Intents → enable BOTH:\n' +
        '  • SERVER MEMBERS INTENT\n' +
        '  • MESSAGE CONTENT INTENT\n' +
        'then save and start the bot again.\n'
    );
  } else if (msg.includes('TOKEN_INVALID') || msg.toLowerCase().includes('invalid token')) {
    console.error('\n❌ LOGIN REJECTED: the bot token in config.js is invalid. Copy a fresh token from the developer portal (Bot → Reset Token).\n');
  } else {
    console.error('Login failed:', err);
  }
  process.exit(1);
});
