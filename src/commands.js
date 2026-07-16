const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');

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

module.exports = commands;
