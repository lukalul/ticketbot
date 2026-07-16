/**
 * ALL user-facing bot text lives in this file — edit anything here freely,
 * the rest of the code just reads from it.
 *
 * Functions receive values (names, numbers, ...) and return the final text.
 */

const config = require('./config');

// BRAND.name/footer read live from config.brandName (set via /setup ->
// Branding, or config.js) so a rename applies instantly without a restart.
const BRAND = {
  get name() {
    return (config.brandName && String(config.brandName).trim()) || 'Ticket Bot';
  },
  get footer() {
    return `${BRAND.name} support`;
  },
};

/**
 * Named accent-color schemes, picked via /setup -> Color scheme. Each palette
 * defines all four colors so the shape always matches COLORS below, but
 * green/red/yellow are deliberately kept identical across every palette —
 * those are universal status signals (success/error/warning), not brand
 * decoration, and a "warning" must never visually read as a "success" no
 * matter which scheme is active. Only `main` (the brand accent) varies, and
 * each one is chosen to stay clearly outside the red/green/yellow hue range.
 */
const PALETTES = {
  purple: { main: 0xa855f7, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c },
  blue: { main: 0x3b82f6, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c },
  teal: { main: 0x14b8a6, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c },
  monochrome: { main: 0x99aab5, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c },
};

/** Live palette lookup — reads config.colorScheme fresh on every access, same as BRAND. */
function activePalette() {
  return PALETTES[config.colorScheme] ?? PALETTES.purple;
}

const COLORS = {
  get main() {
    return activePalette().main;
  },
  get green() {
    return activePalette().green;
  },
  get red() {
    return activePalette().red;
  },
  get yellow() {
    return activePalette().yellow;
  },
};

module.exports = {
  BRAND,
  PALETTES,
  COLORS,

  // ---------- ticket panel ----------
  // These are only the fallback defaults — /panel accepts title:/description:
  // options to override them per-post, and they're also shown as placeholders
  // in /test. The button list itself comes from config.ticketTypes (edit via
  // /setup -> Panel & ticket types), so the description is generated from
  // whatever types are currently configured rather than hardcoded.
  panel: {
    title: '🎫 Support',
    description: (types) =>
      'Need help? Open a ticket by clicking one of the buttons below.\n\n' +
      types.map((t) => `${t.emoji} **${t.label}**${t.description ? ` — ${t.description}` : ''}`).join('\n') +
      '\n\nA staff member will assist you as soon as possible.',
  },

  // ---------- ticket opening form ----------
  modal: {
    title: (typeLabel) => `${typeLabel} Ticket`.slice(0, 45),
    reasonLabel: 'Why are you opening this ticket?',
    reasonPlaceholder: 'Describe your issue...',
  },

  // ---------- inside the ticket ----------
  ticket: {
    welcomeTitle: (type, number) => `${type.emoji} ${type.label} — Ticket #${number}`,
    welcomeDescription: (openerLabel) =>
      `Welcome ${openerLabel}!\n\n` +
      `Thank you for contacting **${BRAND.name}** support. ` +
      'A staff member will claim this ticket and assist you shortly.',

    claimed: (ticketName, staffLabel) =>
      `**${ticketName}** has been claimed by **${staffLabel}**.\n` +
      'The ticket is now locked — other staff members cannot chat here until it is unlocked with `/unlock`.',
    unlocked: (staffLabel, ticketName) =>
      `**${staffLabel}** unlocked **${ticketName}**.\n` +
      'Other staff members can now chat here, and another staff member may take over with `/claim`.',
    transferred: (fromLabel, toLabel, ticketName) =>
      `**${fromLabel}** transferred **${ticketName}** to **${toLabel}**.\n` +
      'The ticket stays locked — the new claimer now handles it.',
    autoUnclaimed: (staffLabel, minutes) =>
      `This ticket was automatically unclaimed because **${staffLabel}** did not respond within ${minutes} minutes of the last user message.\n` +
      'Any staff member can now claim it.',

    renamed: (staffLabel, oldName, newName) =>
      `**${staffLabel}** renamed the ticket from **${oldName}** to **${newName}**.`,
    added: (staffLabel, targetLabel, ticketName) =>
      `**${staffLabel}** added **${targetLabel}** to **${ticketName}**.`,
    removed: (staffLabel, targetLabel, ticketName) =>
      `**${staffLabel}** removed **${targetLabel}** from **${ticketName}**.`,
  },

  // ---------- staff discussion thread ----------
  thread: {
    introTitle: (ticketName) => `🧵 Staff thread — ${ticketName}`,
    introDescription: (channelId, openerLabel) =>
      `Private staff discussion for ticket <#${channelId}>, opened by **${openerLabel}**.\n` +
      'Everything posted here is staff-only, but it **is** included in the ticket transcript.',
    linkedInTicket: (threadId) => `🧵 A staff discussion thread was created for this ticket: <#${threadId}> *(staff only)*`,
    closed: (ticketName) => `The ticket **${ticketName}** was closed — this thread is archived. It will reopen if the ticket does.`,
    reopened: (ticketName) => `The ticket **${ticketName}** was reopened — this thread is active again.`,
    deleted: (ticketName) => `The ticket **${ticketName}** was deleted — this thread is now locked. The transcript contains all messages.`,
  },

  // ---------- closing / deleting ----------
  close: {
    closingCountdown: (staffLabel, reason) =>
      `**${staffLabel}** is closing this ticket.\n` +
      `Reason: ${reason || 'No reason provided'}\n\n` +
      '⏳ A staff member can use `/open` within 5 seconds to cancel.',
    scheduled: (staffLabel, unixTs, reason) =>
      `**${staffLabel}** scheduled this ticket to close <t:${unixTs}:R> (<t:${unixTs}:f>).\n` +
      `Reason: ${reason || 'No reason provided'}\n\n` +
      'A staff member can use `/open` at any time before then to cancel.',
    closed: (ticketName, staffLabel, reason) =>
      `**${ticketName}** was closed by **${staffLabel}**.\n` +
      `Reason: ${reason || 'No reason provided'}\n\n` +
      'Staff can use `/open` to reopen it or `/delete` to delete the channel.',
    deletingCountdown: (staffLabel, reason) =>
      `**${staffLabel}** is deleting this ticket.\n` +
      `Reason: ${reason || 'No reason provided'}\n\n` +
      '⏳ A staff member can use `/open` within 5 seconds to cancel.\n' +
      'A transcript will be generated before the channel is deleted.',
    cancelled: (what, ticketName, staffLabel) =>
      `${what} of **${ticketName}** was cancelled by **${staffLabel}**.`,
    reopened: (ticketName, staffLabel) => `**${ticketName}** was reopened by **${staffLabel}**.`,
  },

  // ---------- feedback / rating ----------
  feedback: {
    dmPrompt: (ticketName) =>
      `Your **${BRAND.name}** support ticket **${ticketName}** has been closed.\n\n` +
      'How did we do? Rate your support experience below:',
    thanks: (stars) =>
      `Thank you for your feedback! You rated your support experience **${stars} ⭐**.`,
    alreadyRated: 'You have already submitted feedback for this ticket — thank you!',
    notYourRating: 'Only the person who opened this ticket can rate it.',
    dmFailedFallback: (ticketName) =>
      `your ticket **${ticketName}** has been closed (we couldn't DM you — your DMs are disabled). ` +
      'You can rate your support experience below:',
    modalTitle: 'Support Feedback',
    feedbackLabel: 'Any comments about your experience?',
    feedbackPlaceholder: 'Optional — tell us what went well or what we can improve.',
  },

  // ---------- ticket bans ----------
  ban: {
    rejected: (reason) =>
      `🚫 You are banned from creating support tickets.\nReason: ${reason || 'No reason provided'}`,
    banned: (staffLabel, targetLabel, reason) =>
      `**${staffLabel}** banned **${targetLabel}** from creating tickets.\nReason: ${reason}`,
    unbanned: (staffLabel, targetLabel, reason) =>
      `**${staffLabel}** unbanned **${targetLabel}** from creating tickets.\nReason: ${reason || 'No reason provided'}`,
  },

  // ---------- common error / notice texts ----------
  errors: {
    notTicket: 'This is not a ticket channel.',
    notOpenTicket: 'This is not an open ticket channel.',
    staffOnly: 'Only staff members can use this command.',
    higherUpOnly: 'Only higher-ups can use this command.',
    alreadyOpen: (channelId) =>
      `You already have an open ticket: <#${channelId}>. Only one ticket may be open at a time.`,
    cooldown: (seconds) => `⏳ Please wait **${seconds}s** before opening another ticket.`,
    creationFailed: 'Sorry, the ticket could not be created — staff have been notified of the problem.',
    cannotClaimOwn: 'You cannot claim your own ticket.',
  },

  /**
   * Canned replies for the /reply command — add your own entries here.
   * Key = the name staff type in /reply, value = the message the bot sends.
   */
  replies: {
    example:
      'Hello! Thanks for contacting support — a staff member is looking into your issue. ' +
      'Please make sure you have provided a description of the problem.',
  },
};
