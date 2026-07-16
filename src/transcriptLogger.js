const { Events, MessageFlags, ComponentType, cleanContent } = require('discord.js');
const store = require('./store');
const stats = require('./stats');
const tickets = require('./tickets');
const attachments = require('./attachments');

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

/** Recursively pulls all TextDisplay text out of a Components V2 component tree, in order. */
function extractComponentsV2Text(components) {
  const lines = [];
  for (const c of components ?? []) {
    if (c.type === ComponentType.TextDisplay) {
      lines.push(c.content);
    } else if (c.type === ComponentType.Section || c.type === ComponentType.Container) {
      lines.push(...extractComponentsV2Text(c.components));
    }
  }
  return lines;
}

/**
 * The bot's own announcements are sent as Components V2 (see brandContainer()
 * in tickets.js) — content can't coexist with that, so their text lives in
 * TextDisplay components instead of message.content. Recover it here (with the
 * same mention resolution message.cleanContent normally does) so transcripts
 * still show what the bot actually said instead of a blank line.
 */
function textContentOf(message) {
  const plain = message.cleanContent || message.content || '';
  if (plain) return plain;
  if (message.flags?.has(MessageFlags.IsComponentsV2)) {
    return cleanContent(extractComponentsV2Text(message.components).join('\n\n'), message.channel);
  }
  return '';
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
    content: textContentOf(message),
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

/** Attaches all message-logging listeners (MessageCreate/Update/Delete, ChannelDelete) to the client. */
function registerTranscriptLogging(client) {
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
}

module.exports = { registerTranscriptLogging };
