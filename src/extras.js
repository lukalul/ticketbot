const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  TextDisplayBuilder,
  ThumbnailBuilder,
  MessageFlags,
  ChannelType,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  AttachmentBuilder,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const stats = require('./stats');
const M = require('./messages');
const attachments = require('./attachments');
const { buildTranscriptHTML } = require('./transcript');
const { DATA_DIR } = require('./db');
const {
  isStaff,
  isHigherUp,
  userLabel,
  ephemeral,
  sendLog,
  brandContainer,
  checkSetupIssues,
  getTicketTypes,
  getTicketType,
  buttonStyleOf,
} = require('./tickets');

const COLORS = M.COLORS;

/**
 * The bot admin — set only via `adminUserId` in config.js, never through a
 * bot command, so this gate can't be granted by anyone who doesn't already
 * have it (and can't be social-engineered through Discord). Sole gate for
 * /setup and /test, and by extension the only person who can change roles.
 */
function isAdmin(userId) {
  return typeof config.adminUserId === 'string' && config.adminUserId.length > 0 && userId === config.adminUserId;
}

function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${seconds % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function channelIdOk(configId) {
  return typeof configId === 'string' && /^\d+$/.test(configId);
}

// ---------- /reply ----------

async function replyCommand(interaction) {
  if (!isStaff(interaction.member)) {
    return ephemeral(interaction, M.errors.staffOnly);
  }
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) {
    return ephemeral(interaction, M.errors.notOpenTicket);
  }
  const name = interaction.options.getString('name');
  const text = M.replies[name];
  if (!text) {
    const available = Object.keys(M.replies).join(', ') || '(none configured yet)';
    return ephemeral(interaction, `No canned reply named \`${name}\`. Available: ${available}`);
  }
  await interaction.reply({ content: text });
}

function replyAutocomplete(interaction) {
  const focused = interaction.options.getFocused().toLowerCase();
  const choices = Object.keys(M.replies)
    .filter((k) => k.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((k) => ({ name: k, value: k }));
  return interaction.respond(choices).catch(() => {});
}

// ---------- /stats (leaderboard) ----------

const PERIOD_LABELS = { day: 'Last 24 hours', week: 'Last 7 days', month: 'Last 30 days', all: 'All time' };

async function statsCommand(interaction) {
  if (channelIdOk(config.statsChannelId) && interaction.channelId !== config.statsChannelId) {
    return ephemeral(interaction, `This command can only be used in <#${config.statsChannelId}>.`);
  }

  const period = interaction.options.getString('period') || 'week';
  const sort = interaction.options.getString('sort') || 'tickets';

  await interaction.deferReply();

  const perStaff = stats.perStaff(period);
  if (perStaff.size === 0) {
    return interaction.editReply({
      components: [
        brandContainer().setTitle('📊 Ticket Leaderboard').setDescription(`No ticket activity recorded for **${PERIOD_LABELS[period]}**.`),
      ],
      flags: MessageFlags.IsComponentsV2,
    });
  }

  const rows = [...perStaff.entries()].map(([staffId, s]) => ({ staffId, ...s }));
  if (sort === 'response') {
    rows.sort((a, b) => {
      if (a.avgResponseSeconds === null) return 1;
      if (b.avgResponseSeconds === null) return -1;
      return a.avgResponseSeconds - b.avgResponseSeconds;
    });
  } else {
    rows.sort((a, b) => b.claims - a.claims || b.closes - a.closes);
  }

  // Each row is a real Section — rank/stats text beside that staff member's
  // avatar — instead of one bold-text block. A brand logo thumbnail (if
  // configured) already costs a Section of its own at the top, so cap rows
  // at 9 instead of 10 in that case to stay comfortably under the
  // 40-component limit (title/desc/separator + up to 10 * 3-component rows
  // + a possible brand-logo Section is right at the edge otherwise).
  const medals = ['🥇', '🥈', '🥉'];
  const maxRows = config.brandImageUrl ? 9 : 10;
  const shown = rows.slice(0, maxRows);

  const container = brandContainer()
    .setTitle('📊 Ticket Leaderboard')
    .setDescription(
      `**Period:** ${PERIOD_LABELS[period]} • **Sorted by:** ${sort === 'response' ? 'Fastest first response' : 'Tickets handled'}`
    )
    .addSeparator();

  for (let i = 0; i < shown.length; i++) {
    const r = shown[i];
    const user = await interaction.client.users.fetch(r.staffId).catch(() => null);
    const name = user ? user.username : `Unknown (${r.staffId})`;
    const rank = medals[i] ?? `**${i + 1}.**`;
    const stars = r.avgStars !== null ? ` | ⭐ ${r.avgStars.toFixed(1)}` : '';
    const line = `${rank} **${name}** — 🎫 ${r.claims} claimed, 🔒 ${r.closes} closed | ⚡ avg first response: ${fmtDuration(r.avgResponseSeconds)}${stars}`;
    if (user) {
      container.addSection(line, new ThumbnailBuilder().setURL(user.displayAvatarURL({ size: 64 })));
    } else {
      container.addLine(line);
    }
  }
  if (rows.length > shown.length) {
    container.addLine(`*+ ${rows.length - shown.length} more not shown.*`);
  }

  await interaction.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
}

// ---------- /staffstats (higher-ups only) ----------

async function staffStatsCommand(interaction) {
  if (!isHigherUp(interaction.member)) {
    return ephemeral(interaction, M.errors.higherUpOnly);
  }
  if (channelIdOk(config.staffStatsChannelId) && interaction.channelId !== config.staffStatsChannelId) {
    return ephemeral(interaction, `This command can only be used in <#${config.staffStatsChannelId}>.`);
  }

  const target = interaction.options.getUser('user', true);
  await interaction.deferReply();

  const all = stats.perStaff('all').get(target.id);
  const weekly = stats.perStaff('week').get(target.id);

  // This whole card is about one person, so "All time" pairs with their
  // avatar as a real Section instead of just another bold-text field.
  const container = brandContainer()
    .setTitle(`📋 Staff stats — ${target.username}`)
    .addSection(
      all
        ? `**All time**\n🎫 ${all.claims} claimed | 🔒 ${all.closes} closed | ⚡ avg response: ${fmtDuration(all.avgResponseSeconds)} | ⭐ ${all.avgStars !== null ? `${all.avgStars.toFixed(1)} (${all.ratings} ratings)` : 'no ratings'}`
        : '**All time**\nNo activity recorded.',
      new ThumbnailBuilder().setURL(target.displayAvatarURL({ size: 64 }))
    )
    .addLine(
      weekly
        ? `**Last 7 days**\n🎫 ${weekly.claims} claimed | 🔒 ${weekly.closes} closed | ⚡ avg response: ${fmtDuration(weekly.avgResponseSeconds)}`
        : '**Last 7 days**\nNo activity recorded.'
    )
    .addSeparator();

  // Bad reviews (1-2 stars) with feedback text — its own group below the separator.
  const badReviews = stats.ratingsForStaff(target.id, 2).slice(-10).reverse();
  if (badReviews.length) {
    const lines = badReviews.map((r) => {
      const date = new Date(r.at).toISOString().slice(0, 10);
      const feedback = r.feedback ? `"${r.feedback.slice(0, 150)}"` : '*no comment left*';
      return `${'⭐'.repeat(r.stars)} — ticket #${r.ticketNumber} (${date})\n> ${feedback}`;
    });
    container.addLine(`**⚠️ Bad reviews (${badReviews.length} shown)**\n` + lines.join('\n').slice(0, 1024));
  } else {
    container.addLine('**⚠️ Bad reviews**\nNone — clean record! 🎉');
  }

  await interaction.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
}

// ---------- /ticketban & /ticketunban ----------

async function ticketBanCommand(interaction) {
  if (!isHigherUp(interaction.member)) {
    return ephemeral(interaction, 'Only higher-ups can ban users from tickets.');
  }
  const target = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason', true);

  if (target.bot) return ephemeral(interaction, 'Bots cannot open tickets anyway.');
  const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
  if (targetMember && isHigherUp(targetMember)) {
    return ephemeral(interaction, 'You cannot ticket-ban a higher-up.');
  }

  store.setBan(target.id, {
    reason,
    byId: interaction.member.id,
    byLabel: userLabel(interaction.member),
    at: new Date().toISOString(),
  });

  const container = brandContainer(COLORS.red)
    .setTitle('🚫 Ticket ban')
    .setDescription(M.ban.banned(userLabel(interaction.member), `${target.username} (${target.id})`, reason));
  await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
  await sendLog(interaction.guild, container);
}

async function ticketUnbanCommand(interaction) {
  if (!isHigherUp(interaction.member)) {
    return ephemeral(interaction, 'Only higher-ups can unban users from tickets.');
  }
  const target = interaction.options.getUser('user', true);
  const reason = interaction.options.getString('reason');

  if (!store.removeBan(target.id)) {
    return ephemeral(interaction, `${target.username} is not ticket-banned.`);
  }

  const container = brandContainer(COLORS.green)
    .setTitle('✅ Ticket unban')
    .setDescription(M.ban.unbanned(userLabel(interaction.member), `${target.username} (${target.id})`, reason));
  await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
  await sendLog(interaction.guild, container);
}

// ---------- /history ----------

const STATUS_ICONS = { open: '🟢 Open', closed: '🔒 Closed', deleted: '🗑️ Deleted' };

async function historyCommand(interaction) {
  if (!isStaff(interaction.member)) {
    return ephemeral(interaction, M.errors.staffOnly);
  }
  const target = interaction.options.getUser('user', true);
  await interaction.deferReply();

  const ban = store.getBan(target.id);
  // Ban status pairs with the target's avatar as a real Section (this whole
  // card is about them), separated from the ticket list below.
  const container = brandContainer()
    .setTitle(`📜 Ticket history — ${target.username}`)
    .addSection(
      ban
        ? `**Ticket ban**\n🚫 **BANNED** — Reason: ${ban.reason}\nBy ${ban.byLabel} on ${new Date(ban.at).toISOString().slice(0, 10)}`
        : '**Ticket ban**\n✅ Not banned',
      new ThumbnailBuilder().setURL(target.displayAvatarURL({ size: 64 }))
    )
    .addSeparator();

  const history = store.historyByUser(target.id);
  if (!history.length) {
    container.addLine('**Tickets**\nThis user has never opened a ticket.');
  } else {
    const lines = history.slice(0, 10).map((t) => {
      const opened = t.createdAt ? new Date(t.createdAt).toISOString().slice(0, 10) : '?';
      const status = STATUS_ICONS[t.status] ?? t.status;
      const claimed = t.claimedByName ? ` | handled by ${t.claimedByName}` : '';
      const closeReason = t.closeReason ? ` | close reason: ${t.closeReason.slice(0, 60)}` : '';
      return `**#${String(t.number).padStart(4, '0')}** (${getTicketType(t.type).label}) — ${status} | opened ${opened}${claimed}${closeReason}`;
    });
    container.addLine(`**Tickets (${history.length} total, newest first)**\n` + lines.join('\n').slice(0, 1024));
  }

  await interaction.editReply({ components: [container], flags: MessageFlags.IsComponentsV2 });
}

// ---------- /setup — one command, a dropdown menu drives everything ----------

const CHANNEL_KEYS = {
  transcripts: 'transcriptChannelId',
  logs: 'logChannelId',
  stats: 'statsChannelId',
  staffstats: 'staffStatsChannelId',
  staffthreads: 'staffThreadChannelId',
};
const CHANNEL_LABELS = {
  transcripts: 'Transcript channel',
  logs: 'Log channel',
  stats: 'Stats channel',
  staffstats: 'Staff-stats channel',
  staffthreads: 'Staff threads channel',
};

function fmtId(id, prefix) {
  return id && /^\d+$/.test(id) ? `${prefix}${id}>` : '*not set*';
}

const MENU_OPTIONS = [
  { value: 'show', label: 'Show configuration', description: 'View all current settings + health check', emoji: '📋' },
  { value: 'branding', label: 'Branding', description: 'Bot display name + logo image shown in embeds', emoji: '🎨' },
  { value: 'colorscheme', label: 'Color scheme', description: 'Pick the accent color for all bot messages', emoji: '🎨' },
  { value: 'panel', label: 'Panel & ticket types', description: 'Add/edit/remove the ticket type buttons shown on the panel', emoji: '🗂️' },
  { value: 'channel:transcripts', label: 'Transcript channel', description: 'Where closed-ticket transcripts are posted', emoji: '📄' },
  { value: 'channel:logs', label: 'Log channel', description: 'Where all ticket events are logged', emoji: '📝' },
  { value: 'channel:stats', label: 'Stats channel', description: 'Where /stats can be used', emoji: '📊' },
  { value: 'channel:staffstats', label: 'Staff-stats channel', description: 'Where /staffstats can be used', emoji: '🔍' },
  { value: 'channel:staffthreads', label: 'Staff threads channel', description: 'Must be staff-only — hosts ticket discussion threads', emoji: '🧵' },
  { value: 'staffteam', label: 'Staff team role', description: 'Gets ticket access + creation pings', emoji: '👥' },
  { value: 'staffroles', label: 'Basic staff roles', description: 'Select every role that counts as staff', emoji: '🛡️' },
  { value: 'higherup', label: 'Higher-up roles', description: 'Never locked out, bypass rank checks', emoji: '⭐' },
  { value: 'cooldown', label: 'Panel cooldown', description: 'Anti-spam delay between ticket creations', emoji: '⏳' },
  { value: 'escalation', label: 'Escalation time', description: 'When higher-ups get pinged about ignored tickets', emoji: '🚨' },
];

function mainMenuPayload() {
  const options = MENU_OPTIONS.map((o) =>
    new StringSelectMenuOptionBuilder().setLabel(o.label).setDescription(o.description).setValue(o.value).setEmoji(o.emoji)
  );
  const menu = new StringSelectMenuBuilder()
    .setCustomId('setup:menu')
    .setPlaceholder('Choose what to configure...')
    .addOptions(options);
  const container = brandContainer().setTitle('⚙️ Bot Setup').setDescription('Pick a setting below to view or change it.');
  container.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

function backRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('setup:reopen').setLabel('⚙️ Setup Menu').setStyle(ButtonStyle.Secondary)
  );
}

function confirmPayload(summary) {
  const container = brandContainer(COLORS.green).setTitle('⚙️ Configuration updated').setDescription(summary);
  container.addActionRowComponents(backRow());
  return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

async function logSettingChange(guild, member, summary) {
  await sendLog(
    guild,
    brandContainer().setTitle('⚙️ Configuration changed').setDescription(`**${userLabel(member)}**: ${summary}`)
  );
}

/**
 * One giant stacked field block doesn't read like real settings — split into
 * a small container per category instead, each with its own title (and the
 * health check gets its own accent color). Discord allows multiple top-level
 * containers in one message, so this is still a single /setup screen.
 */
function buildShowContainers(guild) {
  const roleList = (ids) => (ids.length ? ids.map((id) => `<@&${id}>`).join(', ') : '*none set*');
  const issues = checkSetupIssues(guild);

  const branding = brandContainer()
    .setTitle('🎨 Branding')
    .addFields(
      { name: 'Bot name', value: M.BRAND.name, inline: true },
      { name: 'Color scheme', value: config.colorScheme, inline: true },
      { name: 'Embed image', value: config.brandImageUrl ? config.brandImageUrl : '*none set*', inline: true }
    );

  const panelTypes = brandContainer()
    .setTitle('🗂️ Panel & ticket types')
    .setDescription(getTicketTypes().map((t) => `${t.emoji} **${t.label}**${t.description ? ` — ${t.description}` : ''}`).join('\n'));

  const channels = brandContainer()
    .setTitle('📡 Channels')
    .setDescription('Tickets are created as top-level channels (no category).')
    .addFields(
      { name: 'Transcript channel', value: fmtId(config.transcriptChannelId, '<#'), inline: true },
      { name: 'Log channel', value: fmtId(config.logChannelId, '<#'), inline: true },
      { name: 'Stats channel', value: fmtId(config.statsChannelId, '<#'), inline: true },
      { name: 'Staff-stats channel', value: fmtId(config.staffStatsChannelId, '<#'), inline: true },
      { name: 'Staff threads channel', value: fmtId(config.staffThreadChannelId, '<#'), inline: true }
    );

  const roles = brandContainer()
    .setTitle('👥 Roles & Access')
    .addFields(
      { name: 'Staff team role', value: fmtId(config.staffTeamRoleId, '<@&'), inline: true },
      { name: 'Staff roles', value: roleList(config.staffRoleIds), inline: true },
      { name: 'Higher-up roles', value: roleList(config.higherUpRoleIds), inline: true },
      {
        name: 'Bot admin (/setup + /test)',
        value:
          typeof config.adminUserId === 'string' && config.adminUserId.length
            ? `<@${config.adminUserId}>\n*set in config.js only, not changeable here*`
            : '⚠️ *not set — nobody can use /setup or /test until `adminUserId` is set in config.js*',
      }
    );

  const timing = brandContainer()
    .setTitle('⏱️ Timing')
    .addFields(
      { name: 'Panel cooldown', value: `${config.panelCooldownSeconds}s`, inline: true },
      { name: 'Escalation after', value: `${config.escalationMinutes} min`, inline: true }
    );

  const health = brandContainer(issues.length ? COLORS.red : COLORS.green)
    .setTitle(issues.length ? '⚠️ Issues' : '✅ Health check')
    .setDescription(issues.length ? issues.map((i) => `• ${i}`).join('\n').slice(0, 1024) : 'No problems detected.')
    .addFooter();

  return [branding, panelTypes, channels, roles, timing, health];
}

async function setupCommand(interaction) {
  if (!isAdmin(interaction.user.id)) {
    return ephemeral(interaction, 'You are not authorized to use /setup. (Set who can via `adminUserId` in config.js.)');
  }
  const payload = mainMenuPayload();
  await interaction.reply({ ...payload, flags: payload.flags | MessageFlags.Ephemeral });
}

async function setupReopen(interaction) {
  await interaction.update(mainMenuPayload());
}

/** Main dropdown selection — routes to the show embed, a picker component, or a modal. */
async function setupMenuSelect(interaction) {
  const value = interaction.values[0];

  if (value === 'show') {
    const containers = buildShowContainers(interaction.guild);
    containers[containers.length - 1].addActionRowComponents(backRow());
    return interaction.update({ components: containers, flags: MessageFlags.IsComponentsV2 });
  }

  if (value === 'branding') {
    const modal = new ModalBuilder().setCustomId('setup:modal:branding').setTitle('Branding');
    const nameInput = new TextInputBuilder()
      .setCustomId('name')
      .setLabel('Bot display name')
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(100)
      .setValue(M.BRAND.name);
    const imageInput = new TextInputBuilder()
      .setCustomId('image')
      .setLabel('Embed image URL (blank to clear)')
      .setStyle(TextInputStyle.Short)
      .setRequired(false)
      .setMaxLength(500)
      .setValue(config.brandImageUrl || '');
    modal.addComponents(
      new ActionRowBuilder().addComponents(nameInput),
      new ActionRowBuilder().addComponents(imageInput)
    );
    return interaction.showModal(modal);
  }

  if (value === 'colorscheme') {
    const options = Object.keys(M.PALETTES).map((key) =>
      new StringSelectMenuOptionBuilder()
        .setLabel(key.charAt(0).toUpperCase() + key.slice(1))
        .setValue(key)
        .setDefault(key === config.colorScheme)
    );
    const select = new StringSelectMenuBuilder()
      .setCustomId('setup:pick:colorscheme')
      .setPlaceholder('Choose a color scheme...')
      .addOptions(options);
    const colorContainer = brandContainer()
      .setTitle('🎨 Color scheme')
      .setDescription('Pick the accent color used across every message the bot sends. Success/error/warning colors stay the same regardless.');
    colorContainer.addActionRowComponents(new ActionRowBuilder().addComponents(select), backRow());
    return interaction.update({ components: [colorContainer], flags: MessageFlags.IsComponentsV2 });
  }

  if (value === 'panel') {
    const types = getTicketTypes();
    const editOptions = [
      ...types.map((t) =>
        new StringSelectMenuOptionBuilder().setLabel(`Edit: ${t.label}`).setDescription(`id: ${t.id}`).setValue(`edit:${t.id}`).setEmoji(t.emoji)
      ),
      new StringSelectMenuOptionBuilder().setLabel('Add new ticket type').setDescription('Adds another button to the panel').setValue('add').setEmoji('➕'),
    ];
    const editSelect = new StringSelectMenuBuilder()
      .setCustomId('setup:pick:panel:edit')
      .setPlaceholder('Add or edit a ticket type...')
      .addOptions(editOptions);

    const rows = [new ActionRowBuilder().addComponents(editSelect)];
    if (types.length > 1) {
      const removeOptions = types.map((t) =>
        new StringSelectMenuOptionBuilder().setLabel(`Remove: ${t.label}`).setValue(t.id).setEmoji('🗑️')
      );
      const removeSelect = new StringSelectMenuBuilder()
        .setCustomId('setup:pick:panel:remove')
        .setPlaceholder('Remove a ticket type...')
        .addOptions(removeOptions);
      rows.push(new ActionRowBuilder().addComponents(removeSelect));
    }

    const panelTypesContainer = brandContainer()
      .setTitle('🗂️ Panel & ticket types')
      .setDescription(
        'Each ticket type below becomes one button on the `/panel` message.\n\n' +
          types.map((t) => `${t.emoji} **${t.label}**${t.description ? ` — ${t.description}` : ''}`).join('\n')
      );
    panelTypesContainer.addActionRowComponents(...rows, backRow());
    return interaction.update({ components: [panelTypesContainer], flags: MessageFlags.IsComponentsV2 });
  }

  if (value.startsWith('channel:')) {
    const key = value.split(':')[1];
    const select = new ChannelSelectMenuBuilder()
      .setCustomId(`setup:pick:channel:${key}`)
      .setPlaceholder(`Pick the ${CHANNEL_LABELS[key].toLowerCase()}...`)
      .addChannelTypes(ChannelType.GuildText)
      .setMinValues(1)
      .setMaxValues(1);
    const currentId = config[CHANNEL_KEYS[key]];
    if (currentId && /^\d+$/.test(currentId)) select.setDefaultChannels(currentId);
    const channelContainer = brandContainer().setTitle(`📄 ${CHANNEL_LABELS[key]}`).setDescription('Pick the channel below.');
    channelContainer.addActionRowComponents(new ActionRowBuilder().addComponents(select), backRow());
    return interaction.update({ components: [channelContainer], flags: MessageFlags.IsComponentsV2 });
  }

  if (value === 'staffteam') {
    const select = new RoleSelectMenuBuilder()
      .setCustomId('setup:pick:role:staffteam')
      .setPlaceholder('Pick the staff team role...')
      .setMinValues(1)
      .setMaxValues(1);
    if (config.staffTeamRoleId) select.setDefaultRoles(config.staffTeamRoleId);
    const staffTeamContainer = brandContainer()
      .setTitle('👥 Staff team role')
      .setDescription('This role gets ticket access and creation pings.');
    staffTeamContainer.addActionRowComponents(new ActionRowBuilder().addComponents(select), backRow());
    return interaction.update({ components: [staffTeamContainer], flags: MessageFlags.IsComponentsV2 });
  }

  if (value === 'staffroles' || value === 'higherup') {
    const isHigher = value === 'higherup';
    const current = isHigher ? config.higherUpRoleIds : config.staffRoleIds;
    const select = new RoleSelectMenuBuilder()
      .setCustomId(`setup:pick:roles:${isHigher ? 'higherup' : 'staff'}`)
      .setPlaceholder(`Select all ${isHigher ? 'higher-up' : 'basic staff'} roles...`)
      .setMinValues(0)
      .setMaxValues(25);
    if (current.length) select.setDefaultRoles(...current);
    const rolesContainer = brandContainer()
      .setTitle(isHigher ? '⭐ Higher-up roles' : '🛡️ Basic staff roles')
      .setDescription('Select every role that should count — this replaces the current list.');
    rolesContainer.addActionRowComponents(new ActionRowBuilder().addComponents(select), backRow());
    return interaction.update({ components: [rolesContainer], flags: MessageFlags.IsComponentsV2 });
  }

  if (value === 'cooldown' || value === 'escalation') {
    const isCooldown = value === 'cooldown';
    const modal = new ModalBuilder()
      .setCustomId(`setup:modal:${value}`)
      .setTitle(isCooldown ? 'Panel Cooldown' : 'Escalation Time');
    const input = new TextInputBuilder()
      .setCustomId('value')
      .setLabel(isCooldown ? 'Seconds between ticket creations (0-3600)' : 'Minutes before higher-ups are pinged (5-1440)')
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setValue(String(isCooldown ? config.panelCooldownSeconds : config.escalationMinutes));
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return interaction.showModal(modal);
  }
}

async function setupChannelPick(interaction) {
  const key = interaction.customId.split(':')[3];
  const channel = interaction.channels.first();
  config.setSetting(CHANNEL_KEYS[key], channel.id);
  const summary = `The **${CHANNEL_LABELS[key]}** is now <#${channel.id}>.`;
  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

async function setupColorSchemePick(interaction) {
  const scheme = interaction.values[0];
  config.setSetting('colorScheme', scheme);
  const summary = `Color scheme set to **${scheme}**.`;
  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function panelTypeModal(customId, title, current = {}) {
  const modal = new ModalBuilder().setCustomId(customId).setTitle(title);
  const labelInput = new TextInputBuilder()
    .setCustomId('label')
    .setLabel('Button label')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(80)
    .setValue(current.label || '');
  const emojiInput = new TextInputBuilder()
    .setCustomId('emoji')
    .setLabel('Emoji')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(100)
    .setValue(current.emoji || '');
  const descInput = new TextInputBuilder()
    .setCustomId('description')
    .setLabel('Short description (shown on the panel)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(150)
    .setValue(current.description || '');
  modal.addComponents(
    new ActionRowBuilder().addComponents(labelInput),
    new ActionRowBuilder().addComponents(emojiInput),
    new ActionRowBuilder().addComponents(descInput)
  );
  return modal;
}

/** Dropdown from the Panel & ticket types screen — either "Add new" or "Edit: <existing>". */
async function setupPanelEditPick(interaction) {
  const value = interaction.values[0];

  if (value === 'add') {
    return interaction.showModal(panelTypeModal('setup:modal:panel:add', 'Add ticket type'));
  }

  const id = value.slice('edit:'.length);
  const type = getTicketTypes().find((t) => t.id === id);
  if (!type) return ephemeral(interaction, 'That ticket type no longer exists.');

  return interaction.showModal(panelTypeModal(`setup:modal:panel:edit:${id}`, 'Edit ticket type', type));
}

/** Dropdown from the Panel & ticket types screen — removes the picked type outright. */
async function setupPanelRemovePick(interaction) {
  const id = interaction.values[0];
  const types = getTicketTypes();
  if (types.length <= 1) {
    return ephemeral(interaction, 'At least one ticket type must remain.');
  }
  const removed = types.find((t) => t.id === id);
  config.setSetting('ticketTypes', types.filter((t) => t.id !== id));
  const summary = `Removed ticket type **${removed?.label ?? id}**.`;
  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

/** Submit handler for the Add/Edit ticket type modals — see setupModalSubmit's 'panel' branch. */
async function setupPanelModalSubmit(interaction, parts) {
  const action = parts[3]; // 'add' | 'edit'
  const label = interaction.fields.getTextInputValue('label').trim();
  const emoji = interaction.fields.getTextInputValue('emoji').trim();
  const description = interaction.fields.getTextInputValue('description').trim();

  if (!label) return interaction.reply({ content: 'Label cannot be empty.', flags: MessageFlags.Ephemeral });
  if (!emoji) return interaction.reply({ content: 'Emoji cannot be empty.', flags: MessageFlags.Ephemeral });

  const types = getTicketTypes();
  let summary;

  if (action === 'add') {
    let id = slugify(label) || 'type';
    if (types.some((t) => t.id === id)) id = `${id}-${Date.now().toString(36)}`;
    config.setSetting('ticketTypes', [...types, { id, label, emoji, description: description || undefined, style: 'Primary' }]);
    summary = `Added ticket type **${label}**.`;
  } else {
    const id = parts[4];
    config.setSetting(
      'ticketTypes',
      types.map((t) => (t.id === id ? { ...t, label, emoji, description: description || undefined } : t))
    );
    summary = `Updated ticket type **${label}**.`;
  }

  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

async function setupRolePick(interaction) {
  const parts = interaction.customId.split(':'); // setup:pick:role:staffteam | setup:pick:roles:staff | setup:pick:roles:higherup
  const kind = parts[2];
  const which = parts[3];

  let summary;
  if (kind === 'role' && which === 'staffteam') {
    const roleId = interaction.values[0];
    config.setSetting('staffTeamRoleId', roleId);
    summary = `The staff team role is now <@&${roleId}>.`;
  } else if (kind === 'roles' && which === 'staff') {
    config.setSetting('staffRoleIds', interaction.values);
    summary = interaction.values.length
      ? `Basic staff roles set to: ${interaction.values.map((id) => `<@&${id}>`).join(', ')}`
      : 'Basic staff roles cleared — none set.';
  } else if (kind === 'roles' && which === 'higherup') {
    config.setSetting('higherUpRoleIds', interaction.values);
    summary = interaction.values.length
      ? `Higher-up roles set to: ${interaction.values.map((id) => `<@&${id}>`).join(', ')}`
      : 'Higher-up roles cleared — none set.';
  } else {
    return;
  }

  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

async function setupModalSubmit(interaction) {
  const parts = interaction.customId.split(':'); // setup:modal:<which>[:<sub>[:<id>]]
  const which = parts[2]; // 'cooldown' | 'escalation' | 'branding' | 'panel'

  if (which === 'panel') {
    return setupPanelModalSubmit(interaction, parts);
  }

  if (which === 'branding') {
    const name = interaction.fields.getTextInputValue('name').trim();
    const image = interaction.fields.getTextInputValue('image').trim();
    if (!name) {
      return interaction.reply({ content: 'Bot display name cannot be empty.', flags: MessageFlags.Ephemeral });
    }
    if (image && !/^https?:\/\/\S+$/i.test(image)) {
      return interaction.reply({ content: 'Embed image must be a full http(s) URL, or left blank to clear it.', flags: MessageFlags.Ephemeral });
    }
    config.setSetting('brandName', name);
    config.setSetting('brandImageUrl', image || null);
    const summary = `Bot name set to **${name}**${image ? `, embed image set.` : ', embed image cleared.'}`;
    await interaction.update(confirmPayload(summary));
    return logSettingChange(interaction.guild, interaction.member, summary);
  }

  const n = Number(interaction.fields.getTextInputValue('value').trim());

  let summary;
  if (which === 'cooldown') {
    if (!Number.isInteger(n) || n < 0 || n > 3600) {
      return interaction.reply({ content: 'Enter a whole number of seconds between 0 and 3600.', flags: MessageFlags.Ephemeral });
    }
    config.setSetting('panelCooldownSeconds', n);
    summary = `Panel cooldown set to **${n}s** between ticket creations per user.`;
  } else if (which === 'escalation') {
    if (!Number.isInteger(n) || n < 5 || n > 1440) {
      return interaction.reply({ content: 'Enter a whole number of minutes between 5 and 1440.', flags: MessageFlags.Ephemeral });
    }
    config.setSetting('escalationMinutes', n);
    summary = `Tickets now escalate to higher-ups after **${n} minutes** without staff attention.`;
  } else {
    return;
  }

  await interaction.update(confirmPayload(summary));
  await logSettingChange(interaction.guild, interaction.member, summary);
}

// ---------- /test — preview every message the bot can send ----------

async function testCommand(interaction) {
  if (!isAdmin(interaction.user.id)) {
    return ephemeral(interaction, 'You are not authorized to use /test. (Set who can via `adminUserId` in config.js.)');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const channel = interaction.channel;
  const label = userLabel(interaction.member);
  const name = 'ticket-0001';
  const num = '0001';
  const unixTs = Math.floor(Date.now() / 1000) + 7200;
  const reason = 'Sample reason: I cannot log into my account.';

  const disabled = (row) => {
    row.components.forEach((b) => b.setDisabled(true));
    return row;
  };
  const testTypes = getTicketTypes();
  const sampleType = testTypes[0] ?? { id: 'general', label: 'Support', emoji: '🎫', style: 'Primary' };
  const panelRows = [];
  for (let i = 0; i < testTypes.length; i += 5) {
    const chunk = testTypes.slice(i, i + 5);
    panelRows.push(
      disabled(
        new ActionRowBuilder().addComponents(
          chunk.map((t, idx) =>
            new ButtonBuilder().setCustomId(`test:p${i + idx}`).setLabel(t.label).setEmoji(t.emoji).setStyle(buttonStyleOf(t))
          )
        )
      )
    );
  }
  // The intro card's Claim button is a Section accessory now, not part of a
  // row — only Close (unrelated to any one line) stays a standalone row.
  const closeRow = disabled(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('test:c2').setLabel('Close Ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger)
    )
  );
  const ratingRow = disabled(
    new ActionRowBuilder().addComponents(
      [1, 2, 3, 4, 5].map((n) =>
        new ButtonBuilder()
          .setCustomId(`test:r${n}`)
          .setLabel(`${n} ⭐`)
          .setStyle(n >= 4 ? ButtonStyle.Success : n >= 3 ? ButtonStyle.Secondary : ButtonStyle.Danger)
      )
    )
  );

  const snippets = (title, entries) =>
    brandContainer()
      .setTitle(title)
      .addFields(entries.map(([n, v]) => ({ name: n, value: String(v).slice(0, 1024) })));

  const avatarURLSample = interaction.user.displayAvatarURL({ size: 64 });

  // Real Sections: "Opened by" pairs with the opener's avatar, "Status" with
  // the (disabled, sample) Claim button — same shape as the real intro card.
  // Close is folded straight into this card (not attached elsewhere), same as createTicket does for real.
  const introCard = brandContainer()
    .setTitle(M.ticket.welcomeTitle(sampleType, num))
    .setDescription(M.ticket.welcomeDescription(label))
    .addSection(`**Opened by**\n${label}`, new ThumbnailBuilder().setURL(avatarURLSample))
    .addSection(
      '**Status**\n🔓 Unclaimed',
      new ButtonBuilder().setCustomId('test:c1').setLabel('Claim Ticket').setEmoji('🙋').setStyle(ButtonStyle.Success).setDisabled(true)
    )
    .addLine(`**Reason**\n${reason}`)
    .addSeparator()
    .addFooter();
  introCard.addActionRowComponents(closeRow);

  // Buttons folded straight into the panel preview card, same as postPanel does for real.
  const panelCard = brandContainer().setTitle(M.panel.title).setDescription(M.panel.description(testTypes)).addSeparator().addFooter();
  panelCard.addActionRowComponents(...panelRows.slice(0, 5));

  // Reopen/Delete are folded straight into the "Ticket closed" card now,
  // instead of a separate "Ticket controls" message underneath it.
  const closedCard = brandContainer(COLORS.red).setTitle('🔒 Ticket closed').setDescription(M.close.closed('closed-0001', label, reason));
  closedCard.addActionRowComponents(
    disabled(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('test:o1').setLabel('Reopen').setEmoji('🔓').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('test:o2').setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger)
      )
    )
  );

  // Rating prompt is a real branded card with the 5-star row folded in now,
  // not bare content next to a component array.
  const ratingCard = brandContainer().setDescription(M.feedback.dmPrompt(name));
  ratingCard.addActionRowComponents(ratingRow);

  // Same "who" / "what" grouping (separator, not a 6-field stack) as the real transcript summary.
  const transcriptCard = brandContainer(COLORS.red)
    .setTitle('📄 Transcript — closed-0001')
    .addLine(`**Opened by**\n${label}\n\n**Claimed by**\n${label}\n\n**Closed by**\n${label}`)
    .addSeparator()
    .addLine(`**Type**\n${sampleType.label}\n\n**Reason**\n${reason}\n\n**Messages**\n42`);

  // Same per-row Section + avatar thumbnail as the real /stats leaderboard.
  const leaderboardCard = brandContainer()
    .setTitle('📊 Ticket Leaderboard')
    .setDescription('**Period:** Last 7 days • **Sorted by:** Tickets handled')
    .addSeparator()
    .addSection(
      `🥇 **${interaction.user.username}** — 🎫 12 claimed, 🔒 10 closed | ⚡ avg first response: 3m 42s | ⭐ 4.8`,
      new ThumbnailBuilder().setURL(avatarURLSample)
    );

  // Same avatar-Section + separator-grouped bad reviews as the real /staffstats.
  const staffStatsCard = brandContainer()
    .setTitle(`📋 Staff stats — ${interaction.user.username}`)
    .addSection(
      '**All time**\n🎫 12 claimed | 🔒 10 closed | ⚡ avg response: 3m 42s | ⭐ 4.8 (6 ratings)',
      new ThumbnailBuilder().setURL(avatarURLSample)
    )
    .addLine('**Last 7 days**\n🎫 5 claimed | 🔒 4 closed | ⚡ avg response: 2m 58s')
    .addSeparator()
    .addLine('**⚠️ Bad reviews (1 shown)**\n⭐⭐ — ticket #0007 (2026-07-01)\n> "Took too long to respond"');

  // Same avatar-Section + separator-grouped ticket list as the real /history.
  const historyCard = brandContainer()
    .setTitle(`📜 Ticket history — ${interaction.user.username}`)
    .addSection('**Ticket ban**\n✅ Not banned', new ThumbnailBuilder().setURL(avatarURLSample))
    .addSeparator()
    .addLine(
      `**Tickets (2 total, newest first)**\n**#${num}** (${sampleType.label}) — 🔒 Closed | opened 2026-07-10 | handled by Staff | close reason: resolved`
    );

  // Each section becomes one message: an optional header TextDisplay, plus
  // brandContainer() cards, plus any preview button rows (folded into the last
  // card, same spot classic embeds+components used to render). Discord caps a
  // single message at 40 total components (nested ones included), so the three
  // sections with several cards each are split into two sends apiece to stay
  // under it — same content, same order, just spread across an extra message.
  const sections = [
    {
      content: '## 🧪 /test — 1. Panel & ticket creation',
      containers: [
        panelCard,
        introCard,
        brandContainer().setDescription(M.thread.linkedInTicket(interaction.channelId)),
        brandContainer()
          .setTitle(M.thread.introTitle(name))
          .setDescription(M.thread.introDescription(interaction.channelId, label))
          .addLine(`**Reason**\n${reason}`),
        brandContainer(COLORS.green)
          .setTitle('🎫 Ticket opened')
          .setDescription(`**${name}** (${sampleType.label}) opened by ${label} — <#${interaction.channelId}>`),
      ],
    },
    {
      content: '## 🧪 2. Claiming & management (1/2)',
      containers: [
        brandContainer(COLORS.green).setTitle('🙋 Ticket claimed').setDescription(M.ticket.claimed(name, label)),
        brandContainer(COLORS.yellow).setTitle('🔓 Ticket unlocked').setDescription(M.ticket.unlocked(label, name)),
        brandContainer(COLORS.green).setTitle('🔁 Ticket transferred').setDescription(M.ticket.transferred(label, label, name)),
        brandContainer(COLORS.yellow).setTitle('⏰ Ticket auto-unclaimed').setDescription(M.ticket.autoUnclaimed(label, 20)),
      ],
    },
    {
      content: '## 🧪 2. Claiming & management (2/2)',
      containers: [
        brandContainer(COLORS.red)
          .setTitle('🚨 Ticket escalated')
          .setDescription(`**${name}** needs attention: No staff member has claimed or responded to this ticket for **${config.escalationMinutes} minutes**.`),
        brandContainer().setTitle('✏️ Ticket renamed').setDescription(M.ticket.renamed(label, name, 'ticket-login-issue')),
        brandContainer(COLORS.green).setTitle('➕ Added to ticket').setDescription(M.ticket.added(label, label, name)),
        brandContainer(COLORS.red).setTitle('➖ Removed from ticket').setDescription(M.ticket.removed(label, '@Some Role (role)', name)),
      ],
    },
    {
      content: '## 🧪 3. Closing, deleting, reopening (1/2)',
      containers: [
        brandContainer(COLORS.yellow).setTitle('🔒 Ticket closing in 5 seconds').setDescription(M.close.closingCountdown(label, reason)),
        brandContainer(COLORS.yellow).setTitle('⏰ Ticket close scheduled').setDescription(M.close.scheduled(label, unixTs, reason)),
        closedCard,
        brandContainer(COLORS.red).setTitle('🗑️ Ticket deleting in 5 seconds').setDescription(M.close.deletingCountdown(label, reason)),
      ],
    },
    {
      content: '## 🧪 3. Closing, deleting, reopening (2/2)',
      containers: [
        brandContainer(COLORS.green).setTitle('✅ Cancelled').setDescription(M.close.cancelled('Closing', name, label)),
        brandContainer(COLORS.green).setTitle('✅ Scheduled close cancelled').setDescription(M.close.cancelled('Scheduled closing', name, label)),
        brandContainer(COLORS.green).setTitle('🔓 Ticket reopened').setDescription(M.close.reopened(name, label)),
        brandContainer(COLORS.red).setTitle('🗑️ Ticket deleted').setDescription(`**closed-0001** was deleted by ${label}. Reason: ${reason}`),
      ],
    },
    {
      content: '## 🧪 4. Staff thread notes',
      containers: [
        brandContainer().setDescription(M.thread.closed(name)),
        brandContainer().setDescription(M.thread.reopened(name)),
        brandContainer().setDescription(M.thread.deleted(name)),
      ],
    },
    {
      content: '## 🧪 5. Transcript & rating',
      containers: [
        transcriptCard,
        brandContainer(COLORS.green)
          .setTitle('⭐ Ticket rating — 5/5')
          .setDescription(`Ticket **#${num}** rated **5 ⭐** by ${label}.\nStaff: ${label}\nFeedback: "Great support, thank you!"`),
        brandContainer(COLORS.yellow)
          .setTitle('⚠️ Could not DM rating prompt')
          .setDescription(`Could not DM the rating prompt for **${name}** to ${label} — they likely have DMs disabled. It was posted in the ticket channel instead (read-only for them).`),
        ratingCard,
        snippets('💬 Rating text snippets', [
          ['Thanks', M.feedback.thanks(5)],
          ['Already rated', M.feedback.alreadyRated],
          ['Not your rating', M.feedback.notYourRating],
          ['DM-failed fallback', M.feedback.dmFailedFallback(name)],
        ]),
      ],
    },
    {
      content: '## 🧪 6. Bans & error texts',
      containers: [
        brandContainer(COLORS.red).setTitle('🚫 Ticket ban').setDescription(M.ban.banned(label, label, 'Spamming tickets')),
        brandContainer(COLORS.green).setTitle('✅ Ticket unban').setDescription(M.ban.unbanned(label, label, 'Appealed successfully')),
        snippets('💬 Error / notice snippets', [
          ['Ban rejected', M.ban.rejected('Spamming tickets')],
          ['Not a ticket channel', M.errors.notTicket],
          ['Not an open ticket', M.errors.notOpenTicket],
          ['Staff only', M.errors.staffOnly],
          ['Higher-up only', M.errors.higherUpOnly],
          ['Already open', M.errors.alreadyOpen(interaction.channelId)],
          ['Cooldown', M.errors.cooldown(42)],
          ['Creation failed', M.errors.creationFailed],
        ]),
      ],
    },
    {
      content: '## 🧪 7. Admin & alerts (1/2)',
      containers: [
        brandContainer(COLORS.green).setTitle('⚙️ Configuration updated').setDescription('The **logs** channel is now <#123456789>. *(sample)*'),
        brandContainer().setTitle('⚙️ Configuration changed').setDescription(`**${label}**: Panel cooldown set to **60s**. *(sample)*`),
        brandContainer(COLORS.red).setTitle('⚠️ Bot setup issues detected').setDescription('• Missing permission: **ManageChannels** *(sample)*\n• No transcript channel configured — use `/setup`.'),
        brandContainer(COLORS.red).setTitle('⚠️ Ticket creation failed').setDescription(`Could not create a ticket channel for ${label}.\nError: \`Missing Permissions\` *(sample)*`),
        brandContainer(COLORS.yellow).setTitle('⚠️ Staff thread creation failed').setDescription(`Could not create the staff thread for **${name}**: \`Missing Permissions\` *(sample)*`),
      ],
    },
    {
      content: '## 🧪 7. Admin & alerts (2/2)',
      containers: [leaderboardCard, staffStatsCard, historyCard],
    },
    {
      content: '## 🧪 8. `/setup` menu (this is exactly what staff see — every option below is real)',
      containers: [],
      rows: [
        new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('test:setupmenu')
            .setPlaceholder('Choose what to configure...')
            .setDisabled(true)
            .addOptions(
              MENU_OPTIONS.map((o) =>
                new StringSelectMenuOptionBuilder().setLabel(o.label).setDescription(o.description).setValue(o.value).setEmoji(o.emoji)
              )
            )
        ),
      ],
    },
    {
      // "Show configuration" is itself multiple small containers grouped by
      // category in one message — demonstrated for real here (not sample data),
      // since it's the most structurally novel pattern in this whole command.
      content: '## 🧪 8b. `/setup` -> Show configuration (real data, multiple containers in one message)',
      containers: buildShowContainers(interaction.guild),
    },
    {
      content: '## 🧪 8c. `/setup` -> Panel & ticket types (real data)',
      containers: [
        brandContainer()
          .setTitle('🗂️ Panel & ticket types')
          .setDescription(
            'Each ticket type below becomes one button on the `/panel` message.\n\n' +
              testTypes.map((t) => `${t.emoji} **${t.label}**${t.description ? ` — ${t.description}` : ''}`).join('\n')
          ),
      ],
      rows: [
        disabled(
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId('test:panelmenu')
              .setPlaceholder('Add or edit a ticket type...')
              .addOptions(
                testTypes
                  .map((t) => new StringSelectMenuOptionBuilder().setLabel(`Edit: ${t.label}`).setValue(`edit:${t.id}`).setEmoji(t.emoji))
                  .concat(new StringSelectMenuOptionBuilder().setLabel('Add new ticket type').setValue('add').setEmoji('➕'))
              )
          )
        ),
      ],
    },
  ];

  let sent = 0;
  for (const section of sections) {
    const containers = section.containers ?? [];
    const rows = section.rows ?? [];
    // Buttons render below the cards, same spot as when they were a sibling
    // `components:` array next to `embeds:` — folded into the last card here
    // so it's one cohesive tree, unless the section has no cards at all (8).
    if (containers.length && rows.length) {
      containers[containers.length - 1].addActionRowComponents(...rows);
    }
    const topLevel = [];
    if (section.content) topLevel.push(new TextDisplayBuilder().setContent(section.content));
    topLevel.push(...containers);
    if (!containers.length) topLevel.push(...rows);
    await channel.send({ components: topLevel, flags: MessageFlags.IsComponentsV2 });
    sent += containers.length;
  }

  // ---------- 9. Live demo: your real avatar embedded in a real generated transcript ----------
  // Unlike everything above (which is sample data), this actually downloads the
  // caller's avatar and runs it through buildTranscriptHTML for real, so staff
  // can open the file and see exactly how it will look in a real ticket —
  // animated avatars stay animated.
  await channel.send({ content: '## 🧪 9. Avatar-in-transcript demo (this one is real, not a sample)' });

  const animated = typeof interaction.user.avatar === 'string' && interaction.user.avatar.startsWith('a_');
  const avatarURL = interaction.user.displayAvatarURL({ extension: animated ? 'gif' : 'png', size: 128 });
  const previewChannelId = `test-preview-${interaction.user.id}`;
  const avatarInfo = await attachments.downloadAvatar(previewChannelId, interaction.user.id, avatarURL).catch(() => null);

  const demoTicket = {
    name: 'ticket-test-preview',
    type: sampleType.id,
    openerName: interaction.member.displayName,
    openerTag: `@${interaction.user.username}`,
    openerId: interaction.user.id,
    createdAt: new Date().toISOString(),
    reason: 'Demonstrating the avatar-in-transcript feature via /test.',
  };
  const demoMessages = [
    {
      id: '1',
      authorId: interaction.user.id,
      authorName: interaction.member.displayName,
      authorTag: `@${interaction.user.username}`,
      role: 'opener',
      content: `This is a live sample message from **you** — your real avatar (${animated ? 'an animated GIF' : 'a static image'}) is saved and embedded below exactly as it will appear in a real ticket transcript.`,
      createdAt: new Date().toISOString(),
      avatarLocalPath: avatarInfo?.localPath ?? null,
      avatarContentType: avatarInfo?.contentType ?? null,
    },
  ];
  const demoHtml = buildTranscriptHTML(demoTicket, demoMessages, { closedByTag: label, reason: 'Preview only' });
  const demoFile = new AttachmentBuilder(Buffer.from(demoHtml, 'utf8'), { name: 'avatar-demo-transcript.html' });

  await channel.send({
    content: avatarInfo
      ? `Your avatar downloaded successfully (\`${avatarInfo.contentType}\`). Open the attached file in a browser${animated ? ' — it will actually animate' : ''}.`
      : "Couldn't download your avatar just now (network hiccup or you have no custom avatar) — the fallback colored-initial circle is shown instead in the attached sample.",
    files: [demoFile],
  });

  // this was just a preview, not a real ticket — don't leave the avatar cache behind
  try {
    fs.rmSync(path.join(DATA_DIR, 'avatars', previewChannelId), { recursive: true, force: true });
  } catch {
    /* non-critical cleanup */
  }

  // ---------- 10. Full feature list ----------
  const featureList = brandContainer()
    .setTitle(`📋 ${M.BRAND.name} — Feature List`)
    .addFields(
      {
        name: '🎫 Tickets',
        value:
          '• Panel-based creation — ticket types (labels, emojis, descriptions) fully configurable via `/setup`\n' +
          '• `/panel title: description:` to override the panel text per-post\n' +
          '• Top-level channels, sequentially numbered\n' +
          '• One open ticket per user + anti-spam cooldown\n' +
          '• `/rename` — sticks through close/reopen (thread + transcript follow it too)',
      },
      {
        name: '🙋 Claiming',
        value:
          '• Claim button + `/claim` — locks the ticket to other staff\n' +
          "• Staff can't claim (or be transferred) their own ticket\n" +
          '• `/unlock`, `/transfer` — hand off without unlocking\n' +
          '• Higher-ups never locked out\n' +
          '• Auto-unclaim after 20 min of staff silence, escalation ping after 30 min unattended',
      },
      {
        name: '🧵 Staff threads',
        value:
          '• Auto-created per ticket in a staff-only channel, cross-linked both ways\n' +
          '• Renamed / archived / reopened / deleted in lockstep with the ticket\n' +
          '• Logged into the same transcript, tagged STAFF THREAD',
      },
      {
        name: '🔒 Closing & deleting',
        value:
          '• `/close` (5s cancellable) — archives, keeps the channel\n' +
          '• `/close in:2h` — scheduled close\n' +
          '• `/delete` (5s cancellable) — transcript then gone\n' +
          '• `/open` — cancel any countdown, or reopen a closed ticket',
      },
      {
        name: '📄 Transcripts',
        value:
          '• Discord-authentic dark UI, grouped messages, full markdown, rich embed cards\n' +
          '• Avatars + image attachments saved and embedded as base64 — **animated GIFs stay animated**\n' +
          '• Strict chronological ordering (snowflake tiebreak) even merging ticket + thread\n' +
          '• Role/thread/bot/edited/deleted badges + Discord IDs shown; staff-only, never sent to the user',
      },
      {
        name: '⭐ Feedback & stats',
        value:
          '• DM rating prompt (1–5 ⭐ + text feedback) on close\n' +
          '• `/stats` leaderboard (day/week/month/all, sort by tickets or response time)\n' +
          '• `/staffstats` — full numbers + every bad review, higher-ups only',
      },
      {
        name: '🛡️ Moderation & admin',
        value:
          '• `/ticketban` / `/ticketunban`, `/history`, rank-checked `/add` / `/remove`\n' +
          '• `/reply` canned replies (ticket-only) — edit `src/messages.js` to add more\n' +
          '• `/setup` — one dropdown-driven command for every setting, including **Branding**, **Color scheme**, and **Panel & ticket types**, with a health check\n' +
          '• `/test` (this command) — allowlisted preview of everything the bot can send',
      },
      {
        name: '🧩 Components V2 UI',
        value:
          '• Every message is real Components V2 layout, not a bold-text stand-in for embeds\n' +
          '• Status lines pair with their one related button as a Section accessory (Claim, the rating stars)\n' +
          '• Leaderboard/history/stats rows pair with the relevant avatar as a Section thumbnail\n' +
          '• `/setup` -> Show configuration is several small containers grouped by category, not one giant block\n' +
          '• `colorScheme` picks the accent color everywhere; success/error/warning colors never change',
      },
      {
        name: '⚙️ Reliability',
        value:
          '• SQLite storage, concurrency-safe (per-channel/per-user mutex — no double-claims)\n' +
          '• Privileged intents + permission checks enforced at startup and every minute\n' +
          '• Mention policy: users/staff roles only, **never** @everyone/@here',
      }
    );

  await channel.send({ components: [featureList], flags: MessageFlags.IsComponentsV2 });

  await interaction.editReply({
    content:
      `✅ Test complete — sent ${sections.length} sample messages (${sent} cards, all buttons/menus disabled), ` +
      'one real avatar-in-transcript demo, and a full feature list. Nothing here was saved as an actual ticket.',
  });
}

// ---------- rating buttons / feedback modal (arrive via DM) ----------

async function ratingButton(interaction) {
  const [, ticketNumber, staffId, openerId, stars] = interaction.customId.split(':');
  if (interaction.user.id !== openerId) {
    return interaction.reply({ content: M.feedback.notYourRating, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  if (stats.hasRating(Number(ticketNumber))) {
    return interaction.reply({ content: M.feedback.alreadyRated, flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  const modal = new ModalBuilder()
    .setCustomId(`ratemodal:${ticketNumber}:${staffId}:${openerId}:${stars}`)
    .setTitle(M.feedback.modalTitle);

  const feedbackInput = new TextInputBuilder()
    .setCustomId('feedback')
    .setLabel(M.feedback.feedbackLabel)
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(500)
    .setPlaceholder(M.feedback.feedbackPlaceholder);

  modal.addComponents(new ActionRowBuilder().addComponents(feedbackInput));
  await interaction.showModal(modal);
}

async function ratingModal(interaction) {
  const [, ticketNumberStr, staffId, openerId, starsStr] = interaction.customId.split(':');
  const ticketNumber = Number(ticketNumberStr);
  const stars = Number(starsStr);

  if (interaction.user.id !== openerId) {
    return interaction.reply({ content: M.feedback.notYourRating, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  if (stats.hasRating(ticketNumber)) {
    return interaction.reply({ content: M.feedback.alreadyRated, flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  const feedback = interaction.fields.getTextInputValue('feedback') || '';

  stats.record({
    kind: 'rating',
    staffId: staffId === 'none' ? null : staffId,
    ticketNumber,
    stars,
    feedback,
    byUserId: interaction.user.id,
  });

  await interaction.reply({ content: M.feedback.thanks(stars) }).catch(() => {});

  // Mirror the rating to the log channel
  const guild = interaction.client.guilds.cache.get(config.guildId);
  if (guild) {
    const staffNote = staffId === 'none' ? 'Unclaimed ticket' : `Staff: <@${staffId}>`;
    await sendLog(
      guild,
      brandContainer(stars >= 4 ? COLORS.green : stars >= 3 ? COLORS.yellow : COLORS.red)
        .setTitle(`⭐ Ticket rating — ${stars}/5`)
        .setDescription(
          `Ticket **#${String(ticketNumber).padStart(4, '0')}** rated **${stars} ⭐** by <@${interaction.user.id}>.\n` +
            `${staffNote}\n` +
            `Feedback: ${feedback ? `"${feedback}"` : '*none*'}`
        )
    );
  }
}

module.exports = {
  replyCommand,
  replyAutocomplete,
  setupCommand,
  setupReopen,
  setupMenuSelect,
  setupChannelPick,
  setupRolePick,
  setupColorSchemePick,
  setupPanelEditPick,
  setupPanelRemovePick,
  setupModalSubmit,
  statsCommand,
  staffStatsCommand,
  ticketBanCommand,
  ticketUnbanCommand,
  historyCommand,
  testCommand,
  ratingButton,
  ratingModal,
};
