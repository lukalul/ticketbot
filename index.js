const {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
} = require('discord.js');
const config = require('./src/config');
const store = require('./src/store');
const stats = require('./src/stats');
const tickets = require('./src/tickets');
const extras = require('./src/extras');
const attachments = require('./src/attachments');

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

// ---------- slash command definitions ----------

const commands = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Post the ticket panel in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((o) => o.setName('title').setDescription('Override the panel title (default: set in src/messages.js)').setMaxLength(256))
    .addStringOption((o) =>
      o.setName('description').setDescription('Override the panel description (default: set in src/messages.js)').setMaxLength(4000)
    ),

  new SlashCommandBuilder()
    .setName('claim')
    .setDescription('Claim this ticket (staff only)'),

  new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Unlock this ticket so other staff can chat or claim it'),

  new SlashCommandBuilder()
    .setName('transfer')
    .setDescription('Transfer this claimed ticket directly to another staff member')
    .addUserOption((o) => o.setName('user').setDescription('Staff member to hand the ticket to').setRequired(true)),

  new SlashCommandBuilder()
    .setName('add')
    .setDescription('Add a user or role to this ticket (staff only)')
    .addUserOption((o) => o.setName('user').setDescription('User to add'))
    .addRoleOption((o) => o.setName('role').setDescription('Role to add')),

  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a user or role from this ticket (staff only)')
    .addUserOption((o) => o.setName('user').setDescription('User to remove'))
    .addRoleOption((o) => o.setName('role').setDescription('Role to remove')),

  new SlashCommandBuilder()
    .setName('rename')
    .setDescription('Rename this ticket channel (staff only)')
    .addStringOption((o) => o.setName('name').setDescription('New name for the ticket').setRequired(true).setMaxLength(90)),

  new SlashCommandBuilder()
    .setName('close')
    .setDescription('Close this ticket (5s to cancel with /open) — archives it and generates a transcript')
    .addStringOption((o) => o.setName('reason').setDescription('Reason for closing'))
    .addStringOption((o) => o.setName('in').setDescription('Schedule the close, e.g. 30m, 2h, 1d')),

  new SlashCommandBuilder()
    .setName('reply')
    .setDescription('Send a canned reply (staff only)')
    .addStringOption((o) => o.setName('name').setDescription('Which canned reply to send').setRequired(true).setAutocomplete(true)),

  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('Ticket leaderboard — tickets handled and first response times')
    .addStringOption((o) =>
      o.setName('period').setDescription('Time period (default: week)').addChoices(
        { name: 'Daily (last 24h)', value: 'day' },
        { name: 'Weekly (last 7 days)', value: 'week' },
        { name: 'Monthly (last 30 days)', value: 'month' },
        { name: 'All time', value: 'all' }
      )
    )
    .addStringOption((o) =>
      o.setName('sort').setDescription('Sort by (default: tickets handled)').addChoices(
        { name: 'Tickets handled', value: 'tickets' },
        { name: 'First response time', value: 'response' }
      )
    ),

  new SlashCommandBuilder()
    .setName('staffstats')
    .setDescription('Detailed stats for a staff member, including bad reviews (higher-ups only)')
    .addUserOption((o) => o.setName('user').setDescription('Staff member to inspect').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ticketban')
    .setDescription('Ban a user from creating tickets (higher-ups only)')
    .addUserOption((o) => o.setName('user').setDescription('User to ban').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason for the ban').setRequired(true)),

  new SlashCommandBuilder()
    .setName('ticketunban')
    .setDescription('Unban a user from creating tickets (higher-ups only)')
    .addUserOption((o) => o.setName('user').setDescription('User to unban').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason for the unban')),

  new SlashCommandBuilder()
    .setName('history')
    .setDescription("See a user's past tickets and ticket-ban status (staff only)")
    .addUserOption((o) => o.setName('user').setDescription('User to look up').setRequired(true)),

  new SlashCommandBuilder()
    .setName('test')
    .setDescription('Preview every embed/message the bot can send (authorized users only)'),

  new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Configure the ticket bot — opens a menu to choose what to change (bot admins only)'),

  new SlashCommandBuilder()
    .setName('delete')
    .setDescription('Delete this ticket channel (staff only, 5s to cancel with /open)')
    .addStringOption((o) => o.setName('reason').setDescription('Reason for deleting')),

  new SlashCommandBuilder()
    .setName('open')
    .setDescription('Cancel a pending close/delete, or reopen a closed ticket (staff only)'),
].map((c) => c.toJSON());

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
    } else if (interaction.isChannelSelectMenu()) {
      if (interaction.customId.startsWith('setup:pick:channel:')) return await extras.setupChannelPick(interaction);
    } else if (interaction.isRoleSelectMenu()) {
      if (interaction.customId.startsWith('setup:pick:role')) return await extras.setupRolePick(interaction);
    } else if (interaction.isButton()) {
      if (interaction.customId.startsWith('rate:')) {
        return await extras.ratingButton(interaction);
      }
      switch (interaction.customId) {
        case 'panel:discord':
          return await tickets.openTicketModal(interaction, 'discord');
        case 'panel:website':
          return await tickets.openTicketModal(interaction, 'website');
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
        const type = interaction.customId.split(':')[1];
        if (type === 'discord' || type === 'website') {
          return await tickets.createTicket(interaction, type, interaction.fields.getTextInputValue('reason'));
        }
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

// ---------- message logging for transcripts ----------

/** 'opener' | 'higherup' | 'staff' | null — who the message author is, for the transcript badge. */
function authorRoleTag(message, ticket) {
  if (message.author.bot) return null;
  if (message.author.id === ticket.openerId) return 'opener';
  if (!message.member) return null;
  if (tickets.isHigherUp(message.member)) return 'higherup';
  if (tickets.isStaff(message.member)) return 'staff';
  return null;
}

function serializeMessage(message, inThread, roleTag) {
  return {
    id: message.id,
    authorId: message.author.id,
    authorTag: `@${message.author.username}`,
    authorName: message.member?.displayName ?? message.author.globalName ?? message.author.username,
    bot: message.author.bot,
    thread: inThread,
    role: roleTag,
    content: message.cleanContent ?? message.content ?? '',
    attachments: message.attachments.map((a) => ({
      name: a.name,
      url: a.url,
      contentType: a.contentType ?? null,
      size: a.size ?? null,
    })),
    embeds: message.embeds.map((e) => ({
      title: e.title,
      description: e.description,
      color: e.color ?? null,
      url: e.url ?? null,
      timestamp: e.timestamp ?? null,
      author: e.author ? { name: e.author.name, iconURL: e.author.iconURL ?? null } : null,
      footer: e.footer ? { text: e.footer.text, iconURL: e.footer.iconURL ?? null } : null,
      thumbnail: e.thumbnail?.url ?? null,
      image: e.image?.url ?? null,
      fields: (e.fields || []).map((f) => ({ name: f.name, value: f.value, inline: Boolean(f.inline) })),
    })),
    createdAt: message.createdAt.toISOString(),
    edited: false,
    deleted: false,
    // filled in shortly after by the avatar downloader (fire-and-forget, like attachments)
    avatarLocalPath: null,
    avatarContentType: null,
  };
}

/** Animated avatars (Discord marks these with an "a_" hash prefix) are requested as .gif so they stay animated. */
function avatarURLFor(user) {
  const animated = typeof user.avatar === 'string' && user.avatar.startsWith('a_');
  return user.displayAvatarURL({ extension: animated ? 'gif' : 'png', size: 128 });
}

/** Resolve a message's channel to its ticket — directly or via the staff thread. */
function resolveTicket(channelId) {
  const direct = store.getTicket(channelId);
  if (direct) return { ticket: direct, inThread: false };
  const viaThread = store.findTicketByThread(channelId);
  if (viaThread) return { ticket: viaThread, inThread: true };
  return { ticket: null, inThread: false };
}

client.on(Events.MessageCreate, (message) => {
  if (!message.guild) return;
  const { ticket, inThread } = resolveTicket(message.channelId);
  if (!ticket) return;
  try {
    // thread messages are logged under the ticket's channel id so they land
    // in the same transcript, tagged as staff-thread messages
    store.appendMessage(ticket.channelId, serializeMessage(message, inThread, authorRoleTag(message, ticket)));
  } catch (err) {
    console.error('Failed to log message:', err);
  }

  // Download attachments in the background — Discord kills the CDN URLs when
  // the channel is deleted, so transcripts need local copies.
  if (message.attachments.size > 0) {
    attachments
      .downloadMessageAttachments(ticket.channelId, message)
      .then((enriched) => store.updateMessage(ticket.channelId, message.id, { attachments: enriched }))
      .catch((err) => console.error('Attachment download failed:', err));
  }

  // Download the author's avatar too (skips the network call if this author's
  // avatar was already fetched for this ticket) so the transcript can show it
  // even after the user changes their picture or the channel is gone.
  attachments
    .downloadAvatar(ticket.channelId, message.author.id, avatarURLFor(message.author))
    .then((avatar) => {
      if (avatar) store.updateMessage(ticket.channelId, message.id, { avatarLocalPath: avatar.localPath, avatarContentType: avatar.contentType });
    })
    .catch((err) => console.error('Avatar download failed:', err));

  // Staff-thread chatter is invisible to the user — it never counts as a
  // response, so skip activity tracking for it.
  if (inThread) return;

  // Track activity for auto-unclaim + first staff response time
  if (message.author.bot) return;
  try {
    const nowIso = new Date().toISOString();
    if (tickets.isStaff(message.member)) {
      ticket.lastStaffMessageAt = nowIso;
      ticket.escalated = false; // staff activity resets the escalation alert
      if (!ticket.firstResponseRecorded && message.author.id !== ticket.openerId) {
        ticket.firstResponseRecorded = true;
        const seconds = Math.max(0, Math.round((message.createdTimestamp - Date.parse(ticket.createdAt)) / 1000));
        stats.record({ kind: 'firstResponse', staffId: message.author.id, ticketNumber: ticket.number, seconds });
      }
    } else {
      ticket.lastUserMessageAt = nowIso;
    }
    store.setTicket(ticket.channelId, ticket);
  } catch (err) {
    console.error('Failed to track ticket activity:', err);
  }
});

client.on(Events.MessageUpdate, async (_old, message) => {
  if (message.partial) {
    message = await message.fetch().catch(() => null);
    if (!message) return;
  }
  if (!message.guild) return;
  const { ticket } = resolveTicket(message.channelId);
  if (!ticket) return;
  try {
    store.updateMessage(ticket.channelId, message.id, {
      content: message.cleanContent ?? message.content ?? '',
      edited: true,
    });
  } catch (err) {
    console.error('Failed to log message edit:', err);
  }
});

client.on(Events.MessageDelete, (message) => {
  const { ticket } = resolveTicket(message.channelId);
  if (!ticket) return;
  try {
    store.updateMessage(ticket.channelId, message.id, { deleted: true });
  } catch (err) {
    console.error('Failed to log message deletion:', err);
  }
});

// If a ticket channel is deleted manually, still produce a transcript automatically.
client.on(Events.ChannelDelete, async (channel) => {
  try {
    await tickets.handleChannelDeleted(channel);
  } catch (err) {
    console.error('Failed to handle deleted ticket channel:', err);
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
