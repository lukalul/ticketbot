const {
  ChannelType,
  ComponentType,
  PermissionFlagsBits,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SectionBuilder,
  ThumbnailBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');
const stats = require('./stats');
const M = require('./messages');
const attachments = require('./attachments');
const { buildTranscriptHTML } = require('./transcript');

// ---------- concurrency: per-key async mutex ----------
// Serializes state-changing operations per ticket channel (and per user for
// creation), so e.g. two staff clicking Claim in the same millisecond can't
// both win — the second sees the updated state and gets a clean error.

const locks = new Map();

function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

/** Wraps an interaction handler so it runs under the channel's mutex. */
const channelLocked = (fn) => (interaction, ...args) =>
  withLock(`ch:${interaction.channelId}`, () => fn(interaction, ...args));

const COLORS = M.COLORS;

// ---------- ticket types (panel buttons) ----------

const BUTTON_STYLES = {
  Primary: ButtonStyle.Primary,
  Secondary: ButtonStyle.Secondary,
  Success: ButtonStyle.Success,
  Danger: ButtonStyle.Danger,
};

/** Live list of configured ticket types — always at least one entry. */
function getTicketTypes() {
  return Array.isArray(config.ticketTypes) && config.ticketTypes.length
    ? config.ticketTypes
    : [{ id: 'general', label: 'Support', emoji: '🎫', style: 'Primary' }];
}

/** Resolve one type by id, falling back gracefully if it was since removed/renamed. */
function getTicketType(id) {
  return getTicketTypes().find((t) => t.id === id) ?? { id, label: id, emoji: '🎫', style: 'Primary' };
}

function buttonStyleOf(type) {
  return BUTTON_STYLES[type?.style] ?? ButtonStyle.Primary;
}

/**
 * Components V2 building block used for every message the bot sends. Unlike
 * the old EmbedBuilder-shaped shim, every method here appends real, distinct
 * component types immediately (call order == render order — there's no more
 * buffering trick), so call sites read as an actual layout: a title/description
 * header, then whichever of addFields/addLine/addSection/addSeparator actually
 * fits the data, then optionally addFooter() and/or an action row.
 *
 * - setTitle/setDescription: the header. Gets the brand logo as a thumbnail
 *   (via a Section) if config.brandImageUrl is set — only the first of the two
 *   calls picks it up, matching how a classic embed's thumbnail sat once at
 *   the top regardless of how much text followed.
 * - addFields: the old bold-label stacked block, kept for the handful of
 *   places genuinely tabular key/value data still reads best that way.
 * - addLine: one plain paragraph — for simple info with nothing to visually
 *   separate it from.
 * - addSection(lines, accessory): a real Components V2 "row" — one or more
 *   text lines beside a single accessory (a ButtonBuilder for an action tied
 *   to that specific line, or a ThumbnailBuilder for an associated user's
 *   avatar). Discord requires an accessory on every Section, so this is only
 *   used where one actually makes sense.
 * - addSeparator: a visual break between logically distinct chunks.
 * - addFooter: the small "-# {brand} support • timestamp" line — explicit
 *   and opt-in (not automatic) since a single message can now contain
 *   multiple containers, and repeating it on every one would be noise.
 */
class BrandContainer extends ContainerBuilder {
  #thumbUsed = false;

  constructor(color) {
    super();
    this.setAccentColor(color ?? COLORS.main);
  }

  setTitle(title) {
    this.#emit(`# ${title}`);
    return this;
  }

  setDescription(description) {
    this.#emit(description);
    return this;
  }

  addFields(...fields) {
    const flat = fields.flat();
    if (!flat.length) return this;
    const text = flat.map((f) => `**${f.name}**\n${f.value}`).join('\n\n');
    super.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
    return this;
  }

  /** A plain paragraph — for content that needs no accessory or grouping. */
  addLine(text) {
    super.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
    return this;
  }

  /** Content that must render above everything else in the message, like a ping. */
  addLeadingText(text) {
    return this.addLine(text);
  }

  /**
   * A real Components V2 "row": one or more text lines beside a single
   * accessory. Pass a ButtonBuilder for an action tied to that line, or a
   * ThumbnailBuilder for an associated user's avatar.
   */
  addSection(lines, accessory) {
    const texts = (Array.isArray(lines) ? lines : [lines]).map((t) => new TextDisplayBuilder().setContent(t));
    const section = new SectionBuilder().addTextDisplayComponents(...texts);
    if (accessory instanceof ButtonBuilder) section.setButtonAccessory(accessory);
    else section.setThumbnailAccessory(accessory);
    super.addSectionComponents(section);
    return this;
  }

  addSeparator({ divider = true, spacing = SeparatorSpacingSize.Small } = {}) {
    super.addSeparatorComponents(new SeparatorBuilder().setDivider(divider).setSpacing(spacing));
    return this;
  }

  /** Small muted brand line — call once per message, on whichever container should carry it. */
  addFooter() {
    this.addSeparator();
    return this.addLine(`-# ${M.BRAND.footer} • <t:${Math.floor(Date.now() / 1000)}:f>`);
  }

  #emit(text) {
    if (config.brandImageUrl && !this.#thumbUsed) {
      this.#thumbUsed = true;
      super.addSectionComponents(
        new SectionBuilder()
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
          .setThumbnailAccessory(new ThumbnailBuilder().setURL(config.brandImageUrl))
      );
    } else {
      super.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
    }
  }
}

/** Branded container factory — theme accent color (from the active color scheme unless overridden). */
function brandContainer(color) {
  return new BrandContainer(color);
}

// ---------- role helpers ----------

function isHigherUp(member) {
  if (!member) return false;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  return config.higherUpRoleIds.some((id) => member.roles.cache.has(id));
}

function isStaff(member) {
  if (!member) return false;
  if (isHigherUp(member)) return true;
  if (config.staffTeamRoleId && member.roles.cache.has(config.staffTeamRoleId)) return true;
  return config.staffRoleIds.some((id) => member.roles.cache.has(id));
}

/**
 * Display helper — plain text, never a pingable mention. Shows the role badge
 * (Higher-Up / Staff, when a GuildMember is passed) and the raw Discord ID so
 * staff always know exactly who's referenced, even after a nickname changes.
 * Presence of `.user` distinguishes a GuildMember (has roles) from a bare User.
 */
function roleBadge(userOrMember) {
  if (!userOrMember?.user) return '';
  if (isHigherUp(userOrMember)) return ' `⭐ Higher-Up`';
  if (isStaff(userOrMember)) return ' `🛡️ Staff`';
  return '';
}

function userLabel(userOrMember) {
  const user = userOrMember.user ?? userOrMember;
  const display = userOrMember.displayName ?? user.globalName ?? user.username;
  return `${display} (@${user.username})${roleBadge(userOrMember)} \`ID: ${user.id}\``;
}

function roleLabel(role) {
  return `@${role.name} (role)`;
}

async function ephemeral(interaction, content) {
  const payload = { content, flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) return interaction.followUp(payload);
  return interaction.reply(payload);
}

async function sendLog(guild, container) {
  if (!config.logChannelId) return;
  const channel = guild.channels.cache.get(config.logChannelId);
  if (channel) await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2 }).catch(() => {});
}

/**
 * Post an event container inside the ticket channel (so it ends up in the transcript)
 * and mirror it to the log channel. `container` must already have any leading
 * ping text added (via .addLeadingText(), called before .setTitle()/.setDescription()
 * so it renders first) — `extra` only carries allowedMentions at this point,
 * since content can't coexist with IsComponentsV2.
 */
async function announceInTicket(channel, container, extra = {}) {
  await channel.send({ components: [container], flags: MessageFlags.IsComponentsV2, ...extra }).catch(() => {});
  await sendLog(channel.guild, container);
}

// ---------- panel ----------

async function postPanel(interaction, title, description) {
  const types = getTicketTypes();

  // One button per configured ticket type — unrelated choices, so a real
  // ActionRow (or several, chunked at 5 per row, Discord's per-row limit).
  const container = brandContainer()
    .setTitle(title || M.panel.title)
    .setDescription(description || M.panel.description(types))
    .addSeparator()
    .addFooter();

  const rows = [];
  for (let i = 0; i < types.length; i += 5) {
    const chunk = types.slice(i, i + 5);
    rows.push(
      new ActionRowBuilder().addComponents(
        chunk.map((t) =>
          new ButtonBuilder().setCustomId(`panel:type:${t.id}`).setLabel(t.label).setEmoji(t.emoji).setStyle(buttonStyleOf(t))
        )
      )
    );
  }
  container.addActionRowComponents(...rows.slice(0, 5)); // 5 rows is Discord's hard cap

  await interaction.channel.send({ components: [container], flags: MessageFlags.IsComponentsV2 });
  await ephemeral(interaction, 'Ticket panel posted.');
}

// ---------- ticket creation ----------

function baseOverwrites(guild, openerId) {
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: openerId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    {
      id: guild.members.me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageMessages,
      ],
    },
  ];

  // The whole staff team sees tickets through the shared staff team role.
  // Claim-locking works by denying SendMessages on this role; higher-up roles
  // keep their own explicit allow overwrites below, so they are never locked out.
  if (config.staffTeamRoleId && guild.roles.cache.has(config.staffTeamRoleId)) {
    overwrites.push({
      id: config.staffTeamRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    });
  }
  for (const roleId of config.higherUpRoleIds) {
    if (guild.roles.cache.has(roleId)) {
      overwrites.push({
        id: roleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.ManageMessages,
        ],
      });
    }
  }
  return overwrites;
}

// Anti-spam: per-user cooldown between ticket creations
const ticketCooldowns = new Map(); // userId -> timestamp of last ticket creation

function cooldownRemaining(userId) {
  const last = ticketCooldowns.get(userId);
  if (!last) return 0;
  const remaining = last + config.panelCooldownSeconds * 1000 - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

async function openTicketModal(interaction, typeId) {
  const ban = store.getBan(interaction.user.id);
  if (ban) {
    return ephemeral(interaction, M.ban.rejected(ban.reason));
  }

  const existing = store.findOpenTicketByUser(interaction.user.id);
  if (existing) {
    return ephemeral(interaction, M.errors.alreadyOpen(existing.channelId));
  }

  const cooldown = cooldownRemaining(interaction.user.id);
  if (cooldown > 0) {
    return ephemeral(interaction, M.errors.cooldown(cooldown));
  }

  const type = getTicketType(typeId);
  const modal = new ModalBuilder()
    .setCustomId(`ticketmodal:${typeId}`)
    .setTitle(M.modal.title(type.label));

  const reasonInput = new TextInputBuilder()
    .setCustomId('reason')
    .setLabel(M.modal.reasonLabel)
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setMinLength(5)
    .setMaxLength(1000)
    .setPlaceholder(M.modal.reasonPlaceholder);

  modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));

  await interaction.showModal(modal);
}

async function createTicket(interaction, typeId, reason) {
  const { guild, user, member } = interaction;
  const type = getTicketType(typeId);

  const ban = store.getBan(user.id);
  if (ban) {
    return ephemeral(interaction, M.ban.rejected(ban.reason));
  }

  const existing = store.findOpenTicketByUser(user.id);
  if (existing) {
    return ephemeral(interaction, M.errors.alreadyOpen(existing.channelId));
  }

  const cooldown = cooldownRemaining(user.id);
  if (cooldown > 0) {
    return ephemeral(interaction, M.errors.cooldown(cooldown));
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const number = store.nextTicketNumber();
  const name = `ticket-${String(number).padStart(4, '0')}`;

  let channel;
  try {
    // Tickets are created without a category — top level, outside any category.
    channel = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      topic: `Ticket #${number} | ${type.label} | Opened by ${user.username} (${user.id})`,
      permissionOverwrites: baseOverwrites(guild, user.id),
    });
  } catch (err) {
    console.error('Ticket channel creation failed:', err);
    await sendLog(
      guild,
      brandContainer(COLORS.red)
        .setTitle('⚠️ Ticket creation failed')
        .setDescription(
          `Could not create a ticket channel for ${userLabel(member ?? user)}.\n` +
            `Error: \`${(err.message || 'unknown').slice(0, 200)}\`\n\n` +
            'Check that the bot has **Manage Channels** and **Manage Roles**, and that its role is above the staff roles.'
        )
    );
    return interaction.editReply({
      content: M.errors.creationFailed,
    });
  }

  ticketCooldowns.set(user.id, Date.now());

  const ticket = {
    channelId: channel.id,
    guildId: guild.id,
    number,
    name,
    type: typeId,
    openerId: user.id,
    openerTag: user.username,
    openerName: member?.displayName ?? user.username,
    reason: reason || null,
    claimedById: null,
    claimedByTag: null,
    claimedByName: null,
    locked: false,
    addedUserIds: [],
    addedRoleIds: [],
    threadId: null,
    introMessageId: null,
    createdAt: new Date().toISOString(),
    closed: false,
    // Set by /rename — when present, close/reopen build the archived/active
    // name around it instead of falling back to the ticket-NNNN default, so
    // a custom name survives the whole close -> reopen -> close cycle.
    customName: null,
  };

  // Ping the opener and the whole staff team so staff are alerted immediately.
  // (Global policy: user/role pings allowed, @everyone/@here never.)
  const pings = [`<@${user.id}>`];
  const pingRoles = [];
  if (config.staffTeamRoleId && guild.roles.cache.has(config.staffTeamRoleId)) {
    pings.push(`<@&${config.staffTeamRoleId}>`);
    pingRoles.push(config.staffTeamRoleId);
  }

  // "Opened by" pairs naturally with the opener's avatar, and "Status" with
  // the button that actually changes it — real Sections instead of a bold-text
  // field grid + a disconnected button row. "Close Ticket" isn't tied to any
  // one line, so it stays a plain single-button row underneath. The ping line
  // is added first so it renders above the branded card, same spot it had as
  // a separate `content` field before.
  const openerAvatarURL = (member?.user ?? user).displayAvatarURL({ size: 128 });
  const container = brandContainer()
    .addLeadingText(pings.join(' '))
    .setTitle(M.ticket.welcomeTitle(type, String(number).padStart(4, '0')))
    .setDescription(M.ticket.welcomeDescription(userLabel(member ?? user)))
    .addSection(`**Opened by**\n${userLabel(member ?? user)}`, new ThumbnailBuilder().setURL(openerAvatarURL))
    .addSection(
      '**Status**\n🔓 Unclaimed',
      new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim Ticket').setEmoji('🙋').setStyle(ButtonStyle.Success)
    )
    .addLine(`**Reason**\n${(reason || 'Not provided').slice(0, 1024)}`)
    .addSeparator()
    .addFooter();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:close').setLabel('Close Ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger)
  );
  container.addActionRowComponents(row);

  // Persist the ticket BEFORE sending anything — if a later API call fails,
  // the channel is still tracked and staff can /delete it normally.
  store.setTicket(channel.id, ticket);

  const intro = await channel
    .send({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { users: [user.id], roles: pingRoles },
    })
    .catch((err) => {
      console.error('Failed to send ticket intro message:', err);
      return null;
    });
  if (intro) {
    ticket.introMessageId = intro.id;
    store.setTicket(channel.id, ticket);
  }

  store.historyUpsert(number, {
    number,
    name,
    type: typeId,
    openerId: user.id,
    openerTag: user.username,
    reason: reason || null,
    createdAt: ticket.createdAt,
    status: 'open',
  });

  // Staff discussion thread in the staff channel, cross-linked with the ticket.
  // Threads can't be scoped by role, so the thread inherits visibility from its
  // parent channel — the health check warns if that channel isn't staff-only.
  if (config.staffThreadChannelId && /^\d+$/.test(config.staffThreadChannelId)) {
    const staffChannel = guild.channels.cache.get(config.staffThreadChannelId);
    if (staffChannel?.threads) {
      try {
        const thread = await staffChannel.threads.create({
          name,
          autoArchiveDuration: 10080,
          reason: `Staff thread for ${name}`,
        });
        ticket.threadId = thread.id;
        store.setTicket(channel.id, ticket);

        await thread.send({
          components: [
            brandContainer()
              .setTitle(M.thread.introTitle(name))
              .setDescription(M.thread.introDescription(channel.id, userLabel(member ?? user)))
              .addFields({ name: 'Reason', value: (reason || 'Not provided').slice(0, 1024) }),
          ],
          flags: MessageFlags.IsComponentsV2,
        });
        await channel.send({
          components: [brandContainer().setDescription(M.thread.linkedInTicket(thread.id))],
          flags: MessageFlags.IsComponentsV2,
        });
      } catch (err) {
        console.error('Staff thread creation failed:', err);
        await sendLog(
          guild,
          brandContainer(COLORS.yellow)
            .setTitle('⚠️ Staff thread creation failed')
            .setDescription(
              `Could not create the staff thread for **${name}**: \`${(err.message || 'unknown').slice(0, 200)}\`\n` +
                'Check that the bot can **Create Public Threads** and **Send Messages in Threads** in the staff thread channel.'
            )
        );
      }
    }
  }

  await sendLog(
    guild,
    brandContainer(COLORS.green)
      .setTitle('🎫 Ticket opened')
      .setDescription(`**${name}** (${type.label}) opened by ${userLabel(member ?? user)} — <#${channel.id}>`)
  );

  await interaction.editReply({ content: `Your ticket has been created: <#${channel.id}>` });
}

// ---------- claiming / locking ----------

/**
 * Patches just the "Status" Section in place — its text line and its Claim
 * button accessory — leaving every other child of the intro container
 * (title, description, Opened by, Reason, footer, the standalone Close
 * button row) untouched via each one's own toJSON(). Same "only ever touch
 * Status" behavior as before, just targeting a Section + button accessory
 * now instead of a bold-text field plus a shared bottom ActionRow.
 */
async function updateIntroButtons(channel, ticket) {
  if (!ticket.introMessageId) return;
  const intro = await channel.messages.fetch(ticket.introMessageId).catch(() => null);
  if (!intro) return;

  const claimBtn = new ButtonBuilder()
    .setCustomId('ticket:claim')
    .setEmoji('🙋')
    .setStyle(ButtonStyle.Success);

  if (ticket.claimedById && ticket.locked) {
    claimBtn.setLabel(`Claimed by ${ticket.claimedByName}`).setDisabled(true);
  } else if (ticket.claimedById && !ticket.locked) {
    claimBtn.setLabel('Claim Ticket (unlocked)').setDisabled(false);
  } else {
    claimBtn.setLabel('Claim Ticket').setDisabled(false);
  }

  const container = intro.components[0];
  if (!container || container.type !== ComponentType.Container) return;

  const statusLine = ticket.claimedById
    ? `${ticket.locked ? '🔒' : '🔓'} Claimed by ${ticket.claimedByName}`
    : '🔓 Unclaimed';

  const patchedChildren = container.components.map((child) => {
    if (child.type !== ComponentType.Section) return child.toJSON();
    const isStatusSection = child.components.some(
      (c) => c.type === ComponentType.TextDisplay && /\*\*Status\*\*/.test(c.content)
    );
    if (!isStatusSection) return child.toJSON();
    const patchedTexts = child.components.map((c) =>
      c.type === ComponentType.TextDisplay && /\*\*Status\*\*/.test(c.content)
        ? { ...c.toJSON(), content: c.content.replace(/(\*\*Status\*\*\n)[^\n]*/, `$1${statusLine}`) }
        : c.toJSON()
    );
    return { ...child.toJSON(), components: patchedTexts, accessory: claimBtn.toJSON() };
  });

  await intro
    .edit({ components: [{ ...container.toJSON(), components: patchedChildren }], flags: MessageFlags.IsComponentsV2 })
    .catch(() => {});
}

/**
 * Deny SendMessages on the staff team role (and any basic staff roles that have
 * their own overwrite). Higher-up roles keep explicit allows, and an allow on any
 * of a member's roles beats a deny on another, so higher-ups are never locked out.
 */
async function applyLock(channel) {
  const roleIds = [config.staffTeamRoleId, ...config.staffRoleIds];
  for (const roleId of roleIds) {
    if (!roleId || config.higherUpRoleIds.includes(roleId)) continue;
    if (!channel.guild.roles.cache.has(roleId)) continue;
    if (roleId !== config.staffTeamRoleId && !channel.permissionOverwrites.cache.has(roleId)) continue;
    await channel.permissionOverwrites.edit(roleId, { SendMessages: false });
  }
}

async function removeLock(channel) {
  const roleIds = [config.staffTeamRoleId, ...config.staffRoleIds];
  for (const roleId of roleIds) {
    if (!roleId || config.higherUpRoleIds.includes(roleId)) continue;
    if (!channel.permissionOverwrites.cache.has(roleId)) continue;
    await channel.permissionOverwrites.edit(roleId, { SendMessages: true });
  }
}

async function claimTicket(interaction) {
  let ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, 'Only staff members can claim tickets.');
  if (member.id === ticket.openerId) return ephemeral(interaction, M.errors.cannotClaimOwn);

  if (ticket.claimedById) {
    if (ticket.claimedById === member.id) return ephemeral(interaction, 'You have already claimed this ticket.');
    if (ticket.locked && !isHigherUp(member)) {
      return ephemeral(
        interaction,
        `This ticket is claimed and locked by ${ticket.claimedByName}. They must \`/unlock\` it before another staff member can claim it.`
      );
    }
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // re-read after the await so a message-tracker write during it isn't lost
  ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return interaction.editReply({ content: 'This ticket no longer exists.' });

  const previousClaimerId = ticket.claimedById;

  ticket.claimedById = member.id;
  ticket.claimedByTag = member.user.username;
  ticket.claimedByName = member.displayName;
  ticket.locked = true;
  // claiming counts as staff attention — resets the 20-minute auto-unclaim clock
  ticket.lastStaffMessageAt = new Date().toISOString();
  store.setTicket(ticket.channelId, ticket);

  stats.record({ kind: 'claim', staffId: member.id, ticketNumber: ticket.number });
  store.historyUpsert(ticket.number, { claimedByName: member.displayName, claimedById: member.id });

  const channel = interaction.channel;

  // remove the previous claimer's personal overwrite (unless they must keep access)
  if (
    previousClaimerId &&
    previousClaimerId !== member.id &&
    previousClaimerId !== ticket.openerId &&
    !ticket.addedUserIds.includes(previousClaimerId)
  ) {
    await channel.permissionOverwrites.delete(previousClaimerId).catch(() => {});
  }

  await channel.permissionOverwrites.edit(member.id, {
    ViewChannel: true,
    SendMessages: true,
    ReadMessageHistory: true,
  });
  await applyLock(channel);
  await updateIntroButtons(channel, ticket);

  await announceInTicket(
    channel,
    brandContainer(COLORS.green)
      .setTitle('🙋 Ticket claimed')
      .setDescription(M.ticket.claimed(ticket.name, userLabel(member)))
  );

  await interaction.editReply({ content: 'You have claimed this ticket.' });
}

async function unlockTicket(interaction) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, M.errors.staffOnly);
  if (!ticket.claimedById || !ticket.locked) return ephemeral(interaction, 'This ticket is not locked.');
  if (ticket.claimedById !== member.id && !isHigherUp(member)) {
    return ephemeral(interaction, 'Only the staff member who claimed this ticket (or a higher-up) can unlock it.');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  ticket.locked = false;
  store.setTicket(ticket.channelId, ticket);

  await removeLock(interaction.channel);
  await updateIntroButtons(interaction.channel, ticket);

  await announceInTicket(
    interaction.channel,
    brandContainer(COLORS.yellow)
      .setTitle('🔓 Ticket unlocked')
      .setDescription(M.ticket.unlocked(userLabel(member), ticket.name))
  );

  await interaction.editReply({ content: 'Ticket unlocked.' });
}

// ---------- transfer ----------

/** Pass a claimed ticket directly to another staff member — no /unlock needed. */
async function transferTicket(interaction) {
  let ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, 'Only staff members can transfer tickets.');
  if (ticket.claimedById && ticket.claimedById !== member.id && !isHigherUp(member)) {
    return ephemeral(interaction, 'Only the current claimer (or a higher-up) can transfer this ticket.');
  }

  const targetUser = interaction.options.getUser('user', true);
  if (targetUser.bot) return ephemeral(interaction, 'You cannot transfer a ticket to a bot.');
  if (targetUser.id === ticket.claimedById) {
    return ephemeral(interaction, 'That staff member already has this ticket.');
  }
  if (targetUser.id === ticket.openerId) return ephemeral(interaction, M.errors.cannotClaimOwn);

  const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
  if (!targetMember || !isStaff(targetMember)) {
    return ephemeral(interaction, 'You can only transfer tickets to staff members.');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // re-read after the awaits so a message-tracker write during them isn't lost
  ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return interaction.editReply({ content: 'This ticket no longer exists.' });

  const channel = interaction.channel;
  const previousClaimerId = ticket.claimedById;

  ticket.claimedById = targetMember.id;
  ticket.claimedByTag = targetMember.user.username;
  ticket.claimedByName = targetMember.displayName;
  ticket.locked = true;
  // the new claimer gets a fresh auto-unclaim window
  ticket.lastStaffMessageAt = new Date().toISOString();
  ticket.escalated = false;
  store.setTicket(ticket.channelId, ticket);

  stats.record({ kind: 'claim', staffId: targetMember.id, ticketNumber: ticket.number });
  store.historyUpsert(ticket.number, { claimedByName: targetMember.displayName, claimedById: targetMember.id });

  if (
    previousClaimerId &&
    previousClaimerId !== targetMember.id &&
    previousClaimerId !== ticket.openerId &&
    !ticket.addedUserIds.includes(previousClaimerId)
  ) {
    await channel.permissionOverwrites.delete(previousClaimerId).catch(() => {});
  }

  await channel.permissionOverwrites.edit(targetMember.id, {
    ViewChannel: true,
    SendMessages: true,
    ReadMessageHistory: true,
  });
  await applyLock(channel);
  await updateIntroButtons(channel, ticket);

  await announceInTicket(
    channel,
    brandContainer(COLORS.green)
      .setTitle('🔁 Ticket transferred')
      .setDescription(M.ticket.transferred(userLabel(member), userLabel(targetMember), ticket.name))
  );

  await interaction.editReply({ content: `Ticket transferred to ${userLabel(targetMember)}.` });
}

// ---------- rename ----------

async function renameTicket(interaction, newName) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, 'Only staff members can rename tickets.');

  const cleaned = newName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 90);
  if (!cleaned) return ephemeral(interaction, 'That is not a valid channel name.');

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const oldName = ticket.name;
  await interaction.channel.setName(cleaned, `Ticket renamed by ${member.user.username}`);
  ticket.name = cleaned;
  ticket.customName = cleaned;
  store.setTicket(ticket.channelId, ticket);

  await announceInTicket(
    interaction.channel,
    brandContainer()
      .setTitle('✏️ Ticket renamed')
      .setDescription(M.ticket.renamed(userLabel(member), oldName, cleaned))
  );
  await noteInThread(interaction.guild, ticket, M.ticket.renamed(userLabel(member), oldName, cleaned), {
    rename: cleaned,
  });

  await interaction.editReply({
    content: `Ticket renamed to \`${cleaned}\`. (Note: Discord only allows 2 channel renames per 10 minutes — extra renames get queued.)`,
  });
}

// ---------- add / remove ----------

function rankOf(member) {
  return member.roles.highest?.position ?? 0;
}

async function addToTicket(interaction) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, M.errors.staffOnly);

  const targetUser = interaction.options.getUser('user');
  const targetRole = interaction.options.getRole('role');
  if ((!targetUser && !targetRole) || (targetUser && targetRole)) {
    return ephemeral(interaction, 'Provide exactly one of `user` or `role`.');
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = interaction.channel;

  let label;
  if (targetUser) {
    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);
    label = userLabel(targetMember ?? targetUser);
    await channel.permissionOverwrites.edit(targetUser.id, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
      AttachFiles: true,
    });
    if (!ticket.addedUserIds.includes(targetUser.id)) ticket.addedUserIds.push(targetUser.id);
  } else {
    label = roleLabel(targetRole);
    await channel.permissionOverwrites.edit(targetRole.id, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
      AttachFiles: true,
    });
    if (!ticket.addedRoleIds.includes(targetRole.id)) ticket.addedRoleIds.push(targetRole.id);
  }
  store.setTicket(ticket.channelId, ticket);

  // Ping whoever was added so they know they now have access.
  // Users always; roles only if they're a configured staff role — never random roles.
  const staffRoleIds = [config.staffTeamRoleId, ...config.staffRoleIds, ...config.higherUpRoleIds];
  let pingText = null;
  let pingMentions = {};
  if (targetUser) {
    pingText = `<@${targetUser.id}>`;
    pingMentions = { allowedMentions: { users: [targetUser.id] } };
  } else if (staffRoleIds.includes(targetRole.id)) {
    pingText = `<@&${targetRole.id}>`;
    pingMentions = { allowedMentions: { roles: [targetRole.id] } };
  }

  const addedContainer = brandContainer(COLORS.green);
  if (pingText) addedContainer.addLeadingText(pingText);
  addedContainer.setTitle('➕ Added to ticket').setDescription(M.ticket.added(userLabel(member), label, ticket.name));

  await announceInTicket(channel, addedContainer, pingMentions);

  await interaction.editReply({ content: `Added ${label} to this ticket.` });
}

async function removeFromTicket(interaction) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket || ticket.closed) return ephemeral(interaction, M.errors.notOpenTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, M.errors.staffOnly);

  const targetUser = interaction.options.getUser('user');
  const targetRole = interaction.options.getRole('role');
  if ((!targetUser && !targetRole) || (targetUser && targetRole)) {
    return ephemeral(interaction, 'Provide exactly one of `user` or `role`.');
  }

  const executorIsHigherUp = isHigherUp(member);
  const channel = interaction.channel;
  let label;

  if (targetUser) {
    if (targetUser.id === ticket.openerId) {
      return ephemeral(interaction, 'You cannot remove the person who opened this ticket. Use `/close` instead.');
    }
    if (targetUser.id === interaction.client.user.id) {
      return ephemeral(interaction, 'You cannot remove the bot from its own ticket.');
    }

    const targetMember = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

    // rank check: staff can only remove people at their rank or below (higher-ups bypass)
    if (targetMember && !executorIsHigherUp) {
      if (isHigherUp(targetMember)) {
        return ephemeral(interaction, 'You cannot remove a higher-up from a ticket.');
      }
      if (rankOf(targetMember) > rankOf(member)) {
        return ephemeral(interaction, 'You can only remove members whose rank is at or below your own.');
      }
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    label = userLabel(targetMember ?? targetUser);

    await channel.permissionOverwrites.edit(targetUser.id, {
      ViewChannel: false,
      SendMessages: false,
    });
    ticket.addedUserIds = ticket.addedUserIds.filter((id) => id !== targetUser.id);
    if (ticket.claimedById === targetUser.id) {
      ticket.claimedById = null;
      ticket.claimedByTag = null;
      ticket.claimedByName = null;
      ticket.locked = false;
      await removeLock(channel);
      await updateIntroButtons(channel, ticket);
    }
  } else {
    // rank check applies to roles too
    if (!executorIsHigherUp && targetRole.position > rankOf(member)) {
      return ephemeral(interaction, 'You can only remove roles at or below your own rank.');
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    label = roleLabel(targetRole);

    if (ticket.addedRoleIds.includes(targetRole.id)) {
      await channel.permissionOverwrites.delete(targetRole.id).catch(() => {});
    } else {
      await channel.permissionOverwrites.edit(targetRole.id, {
        ViewChannel: false,
        SendMessages: false,
      });
    }
    ticket.addedRoleIds = ticket.addedRoleIds.filter((id) => id !== targetRole.id);
  }
  store.setTicket(ticket.channelId, ticket);

  await announceInTicket(
    channel,
    brandContainer(COLORS.red)
      .setTitle('➖ Removed from ticket')
      .setDescription(M.ticket.removed(userLabel(member), label, ticket.name))
  );

  await interaction.editReply({ content: `Removed ${label} from this ticket.` });
}

// ---------- closing / transcripts ----------

async function generateAndSendTranscript(guild, ticket, meta, ticketChannel = null) {
  const messages = store.readMessages(ticket.channelId);
  const html = buildTranscriptHTML(ticket, messages, meta);

  const fileName = `transcript-${ticket.name}.html`;
  const localPath = path.join(store.TRANSCRIPTS_DIR, fileName);
  fs.writeFileSync(localPath, html);

  // Grouped into "who was involved" vs "what happened" instead of one flat
  // 6-field stack — a separator does the categorizing since none of these
  // rows have a natural button/avatar accessory to justify a Section.
  const summary = brandContainer(COLORS.red).setTitle(`📄 Transcript — ${ticket.name}`);
  if (meta.note) summary.setDescription(meta.note);
  summary
    .addLine(
      `**Opened by**\n${ticket.openerName} (@${ticket.openerTag})\n\n` +
        `**Claimed by**\n${ticket.claimedByName ? `${ticket.claimedByName} (@${ticket.claimedByTag})` : 'Unclaimed'}\n\n` +
        `**Closed by**\n${meta.closedByTag || 'Unknown'}`
    )
    .addSeparator()
    .addLine(
      `**Type**\n${getTicketType(ticket.type).label}\n\n` +
        `**Reason**\n${meta.reason || 'No reason provided'}\n\n` +
        `**Messages**\n${messages.length}`
    )
    .addFooter();

  const attachment = new AttachmentBuilder(Buffer.from(html, 'utf8'), { name: fileName });

  const transcriptChannel = guild.channels.cache.get(config.transcriptChannelId);
  if (transcriptChannel) {
    await transcriptChannel.send({ components: [summary], files: [attachment], flags: MessageFlags.IsComponentsV2 }).catch((err) => {
      console.error('Failed to send transcript:', err);
    });
  } else {
    console.warn(`Transcript channel ${config.transcriptChannelId} not found — transcript saved locally at ${localPath}`);
  }
  await sendLog(guild, summary);

  // The transcript file is staff-only (transcript channel + local copy).
  // The opener only gets a rating prompt: 1-5 stars + optional text feedback.
  // If their DMs are disabled, fall back to posting the prompt in the ticket channel.
  if (!meta.includeRating || stats.hasRating(ticket.number)) return;

  const opener = await guild.members.fetch(ticket.openerId).catch(() => null);
  if (!opener) return;

  // A real branded card (description + the 5-star row folded in) instead of
  // a bare content string next to a component array.
  const buildRatingContainer = (promptText) => {
    const staffId = ticket.claimedById || 'none';
    const row = new ActionRowBuilder().addComponents(
      [1, 2, 3, 4, 5].map((n) =>
        new ButtonBuilder()
          .setCustomId(`rate:${ticket.number}:${staffId}:${ticket.openerId}:${n}`)
          .setLabel(`${n} ⭐`)
          .setStyle(n >= 4 ? ButtonStyle.Success : n >= 3 ? ButtonStyle.Secondary : ButtonStyle.Danger)
      )
    );
    const ratingContainer = brandContainer().setDescription(promptText);
    ratingContainer.addActionRowComponents(row);
    return ratingContainer;
  };

  const dmSent = await opener
    .send({
      components: [buildRatingContainer(M.feedback.dmPrompt(ticket.name))],
      flags: MessageFlags.IsComponentsV2,
    })
    .then(() => true)
    .catch(() => false);

  if (dmSent) return;

  // DM failed (DMs disabled / bot blocked) — use fallbacks
  await sendLog(
    guild,
    brandContainer(COLORS.yellow)
      .setTitle('⚠️ Could not DM rating prompt')
      .setDescription(
        `Could not DM the rating prompt for **${ticket.name}** to ${ticket.openerName} (@${ticket.openerTag}) — ` +
          'they likely have DMs disabled. ' +
          (ticketChannel
            ? 'It was posted in the ticket channel instead (read-only for them).'
            : 'No rating will be collected for this ticket.')
      )
  );

  if (ticketChannel) {
    // let the opener see the closed channel (read-only) so they can leave a rating there
    await ticketChannel.permissionOverwrites
      .edit(ticket.openerId, { ViewChannel: true, SendMessages: false, ReadMessageHistory: true })
      .catch(() => {});
    await ticketChannel
      .send({
        components: [buildRatingContainer(`<@${ticket.openerId}> ${M.feedback.dmFailedFallback(ticket.name)}`)],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { users: [ticket.openerId] },
      })
      .catch(() => {});
  }
}

async function getTicketThread(guild, ticket) {
  if (!ticket.threadId) return null;
  const thread =
    guild.channels.cache.get(ticket.threadId) ?? (await guild.channels.fetch(ticket.threadId).catch(() => null));
  return thread && thread.isThread?.() ? thread : null;
}

/** Post a status note into the ticket's staff thread and keep its name/state in sync with the ticket. */
async function noteInThread(guild, ticket, description, { archive = false, lock = false, rename = null } = {}) {
  const thread = await getTicketThread(guild, ticket);
  if (!thread) return;
  try {
    if (thread.archived) await thread.setArchived(false);
    if (rename && thread.name !== rename) await thread.setName(rename).catch(() => {});
    await thread.send({ components: [brandContainer().setDescription(description)], flags: MessageFlags.IsComponentsV2 });
    if (lock) await thread.setLocked(true);
    if (archive) await thread.setArchived(true);
  } catch (err) {
    console.error('Failed to update staff thread:', err.message);
  }
}

/** The thread dies with the ticket — its messages are already in the transcript. */
async function deleteTicketThread(guild, ticket) {
  const thread = await getTicketThread(guild, ticket);
  if (!thread) return;
  await thread.delete('Ticket deleted — discussion preserved in the transcript').catch((err) => {
    console.error('Failed to delete staff thread:', err.message);
  });
}

// Pending 5-second countdowns: channelId -> { kind: 'close' | 'delete', timeout }
const pendingTimers = new Map();

function cancelPending(channelId) {
  const pending = pendingTimers.get(channelId);
  if (pending) {
    clearTimeout(pending.timeout);
    pendingTimers.delete(channelId);
  }
  return pending;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse durations like "2h", "30m", "1d 2h 30m" into ms. Returns null if invalid. */
function parseDuration(str) {
  const matches = [...String(str).toLowerCase().matchAll(/(\d+)\s*(d|h|m|s)/g)];
  if (!matches.length) return null;
  const unit = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
  return matches.reduce((total, [, n, u]) => total + Number(n) * unit[u], 0);
}

async function closeTicket(interaction, reason, durationStr) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket) return ephemeral(interaction, M.errors.notTicket);
  if (ticket.closed) {
    return ephemeral(interaction, 'This ticket is already closed. Use `/delete` to delete it or `/open` to reopen it.');
  }
  const pending = pendingTimers.get(interaction.channelId);
  if (pending) {
    return ephemeral(
      interaction,
      `This ticket is already being ${pending.kind === 'close' ? 'closed' : 'deleted'}. Use \`/open\` to cancel.`
    );
  }
  if (ticket.scheduledCloseAt) {
    return ephemeral(
      interaction,
      `This ticket is already scheduled to close <t:${Math.floor(Date.parse(ticket.scheduledCloseAt) / 1000)}:R>. Use \`/open\` to cancel it first.`
    );
  }

  const member = interaction.member;
  if (!isStaff(member) && member.id !== ticket.openerId) {
    return ephemeral(interaction, 'Only staff members or the ticket opener can close this ticket.');
  }

  const channel = interaction.channel;

  // Scheduled close: /close in:2h
  if (durationStr) {
    let ms = parseDuration(durationStr);
    if (ms === null) {
      return ephemeral(interaction, 'Invalid duration. Use formats like `30m`, `2h`, `1d`, or `1d 2h 30m`.');
    }
    ms = Math.max(60 * 1000, Math.min(ms, 7 * 24 * 3600 * 1000)); // clamp 1 minute – 7 days

    ticket.scheduledCloseAt = new Date(Date.now() + ms).toISOString();
    ticket.scheduledCloseBy = { id: member.id, label: userLabel(member) };
    ticket.scheduledCloseReason = reason || null;
    store.setTicket(channel.id, ticket);

    const unixTs = Math.floor(Date.parse(ticket.scheduledCloseAt) / 1000);
    const container = brandContainer(COLORS.yellow)
      .setTitle('⏰ Ticket close scheduled')
      .setDescription(M.close.scheduled(userLabel(member), unixTs, reason));
    await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
    await sendLog(interaction.guild, container);
    return;
  }

  await interaction.reply({
    components: [
      brandContainer(COLORS.yellow)
        .setTitle('🔒 Ticket closing in 5 seconds')
        .setDescription(M.close.closingCountdown(userLabel(member), reason)),
    ],
    flags: MessageFlags.IsComponentsV2,
  });

  const closer = { id: member.id, label: userLabel(member) };
  const timeout = setTimeout(() => {
    finalizeClose(channel, closer, reason).catch((err) => console.error('Failed to close ticket:', err));
  }, 5000);
  pendingTimers.set(channel.id, { kind: 'close', timeout });
}

// Timer/sweep entry points also go through the channel mutex
const finalizeClose = (channel, ...args) => withLock(`ch:${channel.id}`, () => finalizeCloseUnlocked(channel, ...args));
const finalizeDelete = (channel, ...args) => withLock(`ch:${channel.id}`, () => finalizeDeleteUnlocked(channel, ...args));

async function finalizeCloseUnlocked(channel, closer, reason) {
  pendingTimers.delete(channel.id);
  const ticket = store.getTicket(channel.id);
  if (!ticket || ticket.closed) return; // cancelled or channel gone in the meantime

  ticket.closed = true;
  ticket.closedAt = new Date().toISOString();
  ticket.closedByLabel = closer.label;
  ticket.closeReason = reason || null;
  ticket.scheduledCloseAt = null;
  ticket.scheduledCloseBy = null;
  ticket.scheduledCloseReason = null;
  // A custom /rename survives closing — archive it as "closed-<name>" instead
  // of falling back to the default closed-NNNN, so the thread and transcript
  // (both of which just follow ticket.name) keep the recognizable name too.
  ticket.name = ticket.customName ? `closed-${ticket.customName}` : `closed-${String(ticket.number).padStart(4, '0')}`;
  store.setTicket(channel.id, ticket);

  if (closer.id) {
    stats.record({ kind: 'close', staffId: closer.id, ticketNumber: ticket.number });
  }
  store.historyUpsert(ticket.number, {
    status: 'closed',
    name: ticket.name,
    closedAt: ticket.closedAt,
    closedByLabel: closer.label,
    closeReason: reason || null,
    claimedByName: ticket.claimedByName,
  });

  await channel.setName(ticket.name, 'Ticket closed').catch(() => {});

  // Archive: the opener and added users lose access; staff keep the channel.
  for (const id of [ticket.openerId, ...ticket.addedUserIds]) {
    await channel.permissionOverwrites.edit(id, { ViewChannel: false, SendMessages: false }).catch(() => {});
  }

  // Reopen/Delete used to be a separate "Ticket controls" message below this
  // one — folded into the same card now that Components V2 can carry both a
  // status line and its follow-up actions together. The log channel gets its
  // own plain copy without the buttons, since they only work in this channel.
  const closedContainer = brandContainer(COLORS.red)
    .setTitle('🔒 Ticket closed')
    .setDescription(M.close.closed(ticket.name, closer.label, reason));
  const controlsRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:open').setLabel('Reopen').setEmoji('🔓').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('ticket:delete').setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger)
  );
  closedContainer.addActionRowComponents(controlsRow);
  await channel.send({ components: [closedContainer], flags: MessageFlags.IsComponentsV2 }).catch(() => {});
  await sendLog(
    channel.guild,
    brandContainer(COLORS.red).setTitle('🔒 Ticket closed').setDescription(M.close.closed(ticket.name, closer.label, reason))
  );
  await noteInThread(channel.guild, ticket, M.thread.closed(ticket.name), { archive: true, rename: ticket.name });

  // small delay so the closing announcement lands in the message log / transcript
  await wait(1000);

  await generateAndSendTranscript(channel.guild, ticket, {
    closedByTag: closer.label,
    reason,
    includeRating: true,
  }, channel);
}

async function deleteTicketCommand(interaction, reason) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket) return ephemeral(interaction, M.errors.notTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, 'Only staff members can delete tickets.');

  const pending = pendingTimers.get(interaction.channelId);
  if (pending) {
    return ephemeral(
      interaction,
      `This ticket is already being ${pending.kind === 'close' ? 'closed' : 'deleted'}. Use \`/open\` to cancel first.`
    );
  }
  if (ticket.scheduledCloseAt) {
    return ephemeral(interaction, 'This ticket has a scheduled close. Use `/open` to cancel it first.');
  }

  const channel = interaction.channel;

  await interaction.reply({
    components: [
      brandContainer(COLORS.red)
        .setTitle('🗑️ Ticket deleting in 5 seconds')
        .setDescription(M.close.deletingCountdown(userLabel(member), reason)),
    ],
    flags: MessageFlags.IsComponentsV2,
  });

  const deleter = { id: member.id, label: userLabel(member) };
  const timeout = setTimeout(() => {
    finalizeDelete(channel, deleter, reason).catch((err) => console.error('Failed to delete ticket:', err));
  }, 5000);
  pendingTimers.set(channel.id, { kind: 'delete', timeout });
}

async function finalizeDeleteUnlocked(channel, deleter, reason) {
  pendingTimers.delete(channel.id);
  const ticket = store.getTicket(channel.id);
  if (!ticket) return; // cancelled or channel gone in the meantime

  if (!ticket.closed && deleter.id) {
    stats.record({ kind: 'close', staffId: deleter.id, ticketNumber: ticket.number });
  }
  store.historyUpsert(ticket.number, {
    status: 'deleted',
    deletedAt: new Date().toISOString(),
    deletedByLabel: deleter.label,
    closeReason: reason || ticket.closeReason || null,
    claimedByName: ticket.claimedByName,
  });

  await generateAndSendTranscript(channel.guild, ticket, {
    closedByTag: deleter.label,
    reason: reason || ticket.closeReason || 'Ticket deleted',
    note: ticket.closed ? 'This ticket was closed before being deleted.' : undefined,
    includeRating: !ticket.closed,
  });

  await sendLog(
    channel.guild,
    brandContainer(COLORS.red)
      .setTitle('🗑️ Ticket deleted')
      .setDescription(`**${ticket.name}** was deleted by ${deleter.label}. Reason: ${reason || 'No reason provided'}`)
  );

  // The transcript (which includes all thread messages) is already generated —
  // the thread is deleted together with the ticket channel.
  await deleteTicketThread(channel.guild, ticket);

  attachments.archiveAttachments(channel.id, ticket.name);
  store.deleteTicket(channel.id);
  store.deleteMessagesLog(channel.id);

  await channel.delete('Ticket deleted').catch(() => {});
}

/** /open — cancels a pending close/delete countdown, or reopens a closed ticket. */
async function openTicket(interaction) {
  const ticket = store.getTicket(interaction.channelId);
  if (!ticket) return ephemeral(interaction, M.errors.notTicket);

  const member = interaction.member;
  if (!isStaff(member)) return ephemeral(interaction, M.errors.staffOnly);

  const channel = interaction.channel;

  const pending = cancelPending(channel.id);
  if (pending) {
    const what = pending.kind === 'close' ? 'Closing' : 'Deletion';
    const description = M.close.cancelled(what, ticket.name, userLabel(member));
    const container = brandContainer(COLORS.green).setTitle('✅ Cancelled').setDescription(description);
    await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
    await sendLog(interaction.guild, container);
    await noteInThread(interaction.guild, ticket, description);
    return;
  }

  if (ticket.scheduledCloseAt) {
    ticket.scheduledCloseAt = null;
    ticket.scheduledCloseBy = null;
    ticket.scheduledCloseReason = null;
    store.setTicket(channel.id, ticket);

    const description = M.close.cancelled('Scheduled closing', ticket.name, userLabel(member));
    const container = brandContainer(COLORS.green).setTitle('✅ Scheduled close cancelled').setDescription(description);
    await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
    await sendLog(interaction.guild, container);
    await noteInThread(interaction.guild, ticket, description);
    return;
  }

  if (!ticket.closed) {
    return ephemeral(interaction, 'This ticket is not closed and has no pending close/delete to cancel.');
  }

  // Reopen a closed ticket
  ticket.closed = false;
  ticket.closedAt = null;
  ticket.closedByLabel = null;
  ticket.closeReason = null;
  ticket.name = ticket.customName || `ticket-${String(ticket.number).padStart(4, '0')}`;
  store.setTicket(channel.id, ticket);

  await channel.setName(ticket.name, 'Ticket reopened').catch(() => {});
  await channel.permissionOverwrites.edit(ticket.openerId, {
    ViewChannel: true,
    SendMessages: true,
    ReadMessageHistory: true,
    AttachFiles: true,
  }).catch(() => {});
  for (const id of ticket.addedUserIds) {
    await channel.permissionOverwrites.edit(id, {
      ViewChannel: true,
      SendMessages: true,
      ReadMessageHistory: true,
    }).catch(() => {});
  }

  store.historyUpsert(ticket.number, { status: 'open', name: ticket.name });

  const container = brandContainer(COLORS.green)
    .setTitle('🔓 Ticket reopened')
    .setDescription(M.close.reopened(ticket.name, userLabel(member)));
  await interaction.reply({ components: [container], flags: MessageFlags.IsComponentsV2 });
  await sendLog(interaction.guild, container);
  await noteInThread(interaction.guild, ticket, M.thread.reopened(ticket.name), { rename: ticket.name });
}

/** Called when a ticket channel is deleted manually (not via /delete). */
async function handleChannelDeleted(channel) {
  const ticket = store.getTicket(channel.id);
  if (!ticket) return;

  cancelPending(channel.id);

  store.historyUpsert(ticket.number, {
    status: 'deleted',
    deletedAt: new Date().toISOString(),
    deletedByLabel: 'Unknown (channel deleted manually)',
    claimedByName: ticket.claimedByName,
  });

  await generateAndSendTranscript(channel.guild, ticket, {
    closedByTag: 'Unknown (channel deleted manually)',
    reason: ticket.closeReason || 'Channel was deleted directly',
    note: 'This ticket channel was deleted manually instead of via /delete, so the transcript was generated automatically from cached messages.',
    includeRating: !ticket.closed,
  });

  await deleteTicketThread(channel.guild, ticket);

  attachments.archiveAttachments(channel.id, ticket.name);
  store.deleteTicket(channel.id);
  store.deleteMessagesLog(channel.id);
}

// ---------- background sweep: auto-unclaim + scheduled closes ----------

const AUTO_UNCLAIM_MINUTES = 20;

const autoUnclaim = (channel, ticket) => withLock(`ch:${channel.id}`, () => autoUnclaimUnlocked(channel, ticket));

async function autoUnclaimUnlocked(channel, ticket) {
  // re-check under the lock — a staff reply or claim may have landed meanwhile
  ticket = store.getTicket(channel.id);
  if (!ticket || ticket.closed || !ticket.claimedById || !ticket.lastUserMessageAt) return;
  const lastUser = Date.parse(ticket.lastUserMessageAt);
  const lastStaff = ticket.lastStaffMessageAt ? Date.parse(ticket.lastStaffMessageAt) : 0;
  if (lastUser <= lastStaff || Date.now() - lastUser < AUTO_UNCLAIM_MINUTES * 60 * 1000) return;
  const prevId = ticket.claimedById;
  const prevName = ticket.claimedByName;

  ticket.claimedById = null;
  ticket.claimedByTag = null;
  ticket.claimedByName = null;
  ticket.locked = false;
  store.setTicket(ticket.channelId, ticket);

  if (prevId && prevId !== ticket.openerId && !ticket.addedUserIds.includes(prevId)) {
    await channel.permissionOverwrites.delete(prevId).catch(() => {});
  }
  await removeLock(channel);
  await updateIntroButtons(channel, ticket);

  await announceInTicket(
    channel,
    brandContainer(COLORS.yellow)
      .setTitle('⏰ Ticket auto-unclaimed')
      .setDescription(M.ticket.autoUnclaimed(prevName ?? 'the claimer', AUTO_UNCLAIM_MINUTES))
  );
}

/**
 * Runs once a minute (from index.js): fires due scheduled closes and
 * auto-unclaims tickets where staff went silent after a user message.
 */
async function sweepTickets(client) {
  const now = Date.now();

  // prune expired anti-spam cooldowns so the map can't grow unbounded
  for (const [userId, last] of ticketCooldowns) {
    if (now - last > config.panelCooldownSeconds * 1000) ticketCooldowns.delete(userId);
  }

  for (const ticket of store.allTickets()) {
    const guild = client.guilds.cache.get(ticket.guildId);
    const channel = guild?.channels.cache.get(ticket.channelId);
    if (!channel || ticket.closed) continue;

    try {
      if (
        ticket.scheduledCloseAt &&
        now >= Date.parse(ticket.scheduledCloseAt) &&
        !pendingTimers.has(ticket.channelId)
      ) {
        const closer = ticket.scheduledCloseBy || { id: null, label: 'Scheduled close' };
        await finalizeClose(channel, closer, ticket.scheduledCloseReason);
        continue;
      }

      if (ticket.claimedById && ticket.lastUserMessageAt) {
        const lastUser = Date.parse(ticket.lastUserMessageAt);
        const lastStaff = ticket.lastStaffMessageAt ? Date.parse(ticket.lastStaffMessageAt) : 0;
        if (lastUser > lastStaff && now - lastUser >= AUTO_UNCLAIM_MINUTES * 60 * 1000) {
          await autoUnclaim(channel, ticket);
        }
      }

      // Escalation: alert higher-ups if a ticket sits unclaimed or unanswered
      if (!ticket.escalated) {
        const escalationMs = config.escalationMinutes * 60 * 1000;
        const lastStaff = ticket.lastStaffMessageAt ? Date.parse(ticket.lastStaffMessageAt) : 0;
        const lastUser = ticket.lastUserMessageAt ? Date.parse(ticket.lastUserMessageAt) : 0;

        const unclaimed = !ticket.claimedById && !lastStaff && now - Date.parse(ticket.createdAt) >= escalationMs;
        const unanswered = lastUser > lastStaff && now - lastUser >= escalationMs;

        if (unclaimed || unanswered) {
          await escalateTicket(
            channel,
            ticket,
            unclaimed
              ? `No staff member has claimed or responded to this ticket for **${config.escalationMinutes} minutes**.`
              : `The user has been waiting **${config.escalationMinutes}+ minutes** for a staff response.`
          );
        }
      }
    } catch (err) {
      console.error(`Sweep failed for ticket ${ticket.name}:`, err);
    }
  }
}

async function escalateTicket(channel, ticket, why) {
  ticket.escalated = true;
  store.setTicket(ticket.channelId, ticket);

  const higherUpRoles = config.higherUpRoleIds.filter((id) => channel.guild.roles.cache.has(id));
  const pings = higherUpRoles.map((id) => `<@&${id}>`).join(' ');

  const container = brandContainer(COLORS.red);
  if (pings) container.addLeadingText(pings);
  container.setTitle('🚨 Ticket escalated').setDescription(`**${ticket.name}** needs attention: ${why}`);

  // Deliberate higher-up ping so escalations are impossible to miss.
  await channel
    .send({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { roles: higherUpRoles },
    })
    .catch(() => {});

  // The log channel gets its own container with a channel link in the description
  // instead — the in-channel message doesn't need to link to the channel it's already in.
  await sendLog(
    channel.guild,
    brandContainer(COLORS.red)
      .setTitle('🚨 Ticket escalated')
      .setDescription(`**${ticket.name}** (<#${channel.id}>) needs attention: ${why}`)
  );
}

// ---------- bot permission / setup self-check ----------

const REQUIRED_PERMISSIONS = [
  ['ViewChannel', PermissionFlagsBits.ViewChannel],
  ['SendMessages', PermissionFlagsBits.SendMessages],
  ['ReadMessageHistory', PermissionFlagsBits.ReadMessageHistory],
  ['ManageChannels', PermissionFlagsBits.ManageChannels],
  ['ManageRoles', PermissionFlagsBits.ManageRoles],
  ['ManageMessages', PermissionFlagsBits.ManageMessages],
  ['AttachFiles', PermissionFlagsBits.AttachFiles],
  ['EmbedLinks', PermissionFlagsBits.EmbedLinks],
];

/** Returns a list of human-readable setup problems (empty = all good). */
function checkSetupIssues(guild) {
  const issues = [];
  const me = guild.members.me;
  if (!me) return ['Bot member not found in guild.'];

  for (const [name, flag] of REQUIRED_PERMISSIONS) {
    if (!me.permissions.has(flag)) issues.push(`Missing permission: **${name}**`);
  }

  if (config.staffTeamRoleId && !guild.roles.cache.has(config.staffTeamRoleId)) {
    issues.push(`Staff team role \`${config.staffTeamRoleId}\` not found in this server.`);
  }
  for (const [label, key] of [
    ['transcript channel', 'transcriptChannelId'],
    ['log channel', 'logChannelId'],
  ]) {
    const id = config[key];
    if (!id || !/^\d+$/.test(id)) {
      issues.push(`No ${label} configured — use \`/setup\`.`);
    } else if (!guild.channels.cache.has(id)) {
      issues.push(`Configured ${label} \`${id}\` not found.`);
    }
  }

  // Staff thread channel (optional feature, but if set it must be safe & usable)
  if (config.staffThreadChannelId && /^\d+$/.test(config.staffThreadChannelId)) {
    const ch = guild.channels.cache.get(config.staffThreadChannelId);
    if (!ch) {
      issues.push(`Configured staff thread channel \`${config.staffThreadChannelId}\` not found.`);
    } else {
      if (ch.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel)) {
        issues.push(
          'The staff thread channel is visible to **@everyone** — ticket threads inherit its visibility, so make it staff-only.'
        );
      }
      const botPerms = ch.permissionsFor(me);
      if (!botPerms?.has(PermissionFlagsBits.CreatePublicThreads) || !botPerms?.has(PermissionFlagsBits.SendMessagesInThreads)) {
        issues.push('The bot is missing **Create Public Threads** / **Send Messages in Threads** in the staff thread channel.');
      }
    }
  }

  return issues;
}

let lastReportedIssues = null;

/** Alerts the log channel (and console) when setup issues appear or change. */
async function reportSetupIssues(guild, force = false) {
  const issues = checkSetupIssues(guild);
  const signature = issues.join('|');
  if (!force && signature === lastReportedIssues) return issues;
  lastReportedIssues = signature;

  if (issues.length) {
    console.warn('⚠️ Setup issues:\n - ' + issues.join('\n - '));
    await sendLog(
      guild,
      brandContainer(COLORS.red)
        .setTitle('⚠️ Bot setup issues detected')
        .setDescription(issues.map((i) => `• ${i}`).join('\n').slice(0, 4000))
    );
  } else if (force) {
    console.log('✅ Bot permissions and configuration look good.');
  }
  return issues;
}

module.exports = {
  isStaff,
  isHigherUp,
  userLabel,
  ephemeral,
  sendLog,
  brandContainer,
  getTicketTypes,
  getTicketType,
  buttonStyleOf,
  postPanel,
  openTicketModal,
  // ticket creation is serialized per user (blocks double-submits),
  // everything else per channel (blocks simultaneous claims/closes/etc.)
  createTicket: (interaction, ...args) =>
    withLock(`user:${interaction.user.id}`, () => createTicket(interaction, ...args)),
  renameTicket: channelLocked(renameTicket),
  claimTicket: channelLocked(claimTicket),
  unlockTicket: channelLocked(unlockTicket),
  transferTicket: channelLocked(transferTicket),
  addToTicket: channelLocked(addToTicket),
  removeFromTicket: channelLocked(removeFromTicket),
  closeTicket: channelLocked(closeTicket),
  deleteTicketCommand: channelLocked(deleteTicketCommand),
  openTicket: channelLocked(openTicket),
  handleChannelDeleted: (channel) => withLock(`ch:${channel.id}`, () => handleChannelDeleted(channel)),
  sweepTickets,
  checkSetupIssues,
  reportSetupIssues,
};
