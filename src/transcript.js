/**
 * HTML transcript generator.
 *
 * Design is hand-built (not a runtime dependency) to authentically match
 * Discord's dark theme UI - visually inspired by looking at the
 * discord-transcript-v2 project (github.com/aymenelouadi/discord-html-transcripts-components-v2)
 * for message-grouping/embed-card/markdown conventions. We don't call that
 * library directly: it renders from a *live* channel fetch, which can't
 * recover messages a user deleted, and can't run at all once a channel has
 * already been manually deleted - both cases this bot must handle, since
 * everything here is built from our own persisted message cache instead.
 *
 * Inputs/shape are unchanged from before: buildTranscriptHTML(ticket, messages, meta).
 */
const fs = require('fs');
const M = require('./messages');
const config = require('./config');

const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)/i;
const MAX_INLINE_PER_IMAGE = 2 * 1024 * 1024; // 2MB per image
const MAX_INLINE_TOTAL = 8 * 1024 * 1024; // 8MB of inlined images per transcript
const GROUP_WINDOW_MS = 7 * 60 * 1000; // consecutive same-author messages within 7 min collapse visually

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Full precision, unambiguous - always UTC, always to the second. */
function fmtTime(iso) {
  if (!iso) return 'Unknown';
  const d = new Date(iso);
  return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

function fmtTimeShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toISOString().slice(11, 19) + ' UTC';
}

function fmtColor(intOrNull) {
  if (typeof intOrNull !== 'number') return null;
  return '#' + intOrNull.toString(16).padStart(6, '0');
}

// ---------- deterministic avatar-initial circle ----------

const AVATAR_PALETTE = ['#a855f7', '#5865f2', '#57f287', '#fee75c', '#ed4245', '#eb459e', '#00a8fc', '#f5a623'];

function avatarColor(id) {
  let hash = 0;
  const str = String(id ?? '');
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

const MAX_AVATAR_TOTAL = 3 * 1024 * 1024; // 3MB avatar budget per transcript, separate from the attachment budget

/**
 * Real downloaded avatars are embedded as base64 (an animated GIF avatar
 * stays animated — the animation lives in the image bytes, not in how the
 * <img> was loaded). Falls back to a colored initial circle when no avatar
 * was captured, it's over budget, or the file can't be read. Cached per
 * author so a repeated group header doesn't re-read/re-charge the same file.
 */
function buildAvatarRenderer() {
  let budget = MAX_AVATAR_TOTAL;
  const cache = new Map();

  return function renderAvatar(m) {
    if (cache.has(m.authorId)) return cache.get(m.authorId);

    let html = null;
    if (m.avatarLocalPath) {
      try {
        const stat = fs.statSync(m.avatarLocalPath);
        if (stat.size <= budget) {
          budget -= stat.size;
          const b64 = fs.readFileSync(m.avatarLocalPath).toString('base64');
          html = '<img class="avatar" src="data:' + esc(m.avatarContentType || 'image/png') + ';base64,' + b64 + '" alt="">';
        }
      } catch {
        /* fall through to initials */
      }
    }
    if (!html) {
      const letter = esc(String(m.authorName ?? '?').trim().charAt(0).toUpperCase() || '?');
      html = '<div class="avatar" style="background:' + avatarColor(m.authorId) + '">' + letter + '</div>';
    }
    cache.set(m.authorId, html);
    return html;
  };
}

// ---------- lightweight Discord-markdown renderer (operates on already-escaped text) ----------

function renderInlineMarkdown(text) {
  return text
    .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>')
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\|\|([^|]+)\|\|/g, '<span class="spoiler">$1</span>')
    .replace(/^&gt;\s?(.*)$/gm, '<span class="blockquote-line">$1</span>');
}

/**
 * Escapes, then converts Discord markdown to HTML. Fenced code blocks are
 * pulled out into a plain-ASCII placeholder token BEFORE inline transforms
 * run, so bold/italic/etc. regexes never touch code content, then restored
 * verbatim afterward.
 */
function renderContent(raw) {
  const escaped = esc(raw);

  const codeBlocks = [];
  const withTokens = escaped.replace(/```([\s\S]*?)```/g, function (_m, code) {
    codeBlocks.push(code.replace(/^\w*\n/, ''));
    return ' @@CODEBLOCK' + (codeBlocks.length - 1) + '@@ ';
  });

  const withMarkdown = renderInlineMarkdown(withTokens);

  const withCodeBlocks = withMarkdown.replace(/@@CODEBLOCK(\d+)@@/g, function (_m, idx) {
    return '<pre class="code-block"><code>' + codeBlocks[Number(idx)] + '</code></pre>';
  });

  // Convert remaining newlines to <br>, but not inside <pre> blocks (CSS preserves those).
  return withCodeBlocks
    .split(/(<pre class="code-block">[\s\S]*?<\/pre>)/g)
    .map(function (part) {
      return part.startsWith('<pre') ? part : part.replace(/\n/g, '<br>');
    })
    .join('');
}

// ---------- attachments (unchanged base64-embedding pipeline) ----------

function buildAttachmentRenderer() {
  let inlineBudget = MAX_INLINE_TOTAL;
  return function (a) {
    if (a.localPath && IMAGE_TYPES.test(a.contentType || '')) {
      try {
        const stat = fs.statSync(a.localPath);
        if (stat.size <= MAX_INLINE_PER_IMAGE && stat.size <= inlineBudget) {
          inlineBudget -= stat.size;
          const b64 = fs.readFileSync(a.localPath).toString('base64');
          return (
            '<div class="attachment-card"><img class="attachment-img" src="data:' +
            esc(a.contentType) +
            ';base64,' +
            b64 +
            '" alt="' +
            esc(a.name) +
            '"><div class="attachment-name">📎 ' +
            esc(a.name) +
            '</div></div>'
          );
        }
      } catch {
        /* fall through to link */
      }
    }
    let note;
    if (a.localPath && IMAGE_TYPES.test(a.contentType || '')) {
      note = "image too large to embed - saved in the bot's local archive";
    } else if (a.localPath) {
      note = "saved in the bot's local archive";
    } else {
      note = 'link may expire after the channel is deleted';
    }
    return (
      '<div class="attachment-link">📎 <a href="' +
      esc(a.url) +
      '" target="_blank" rel="noopener">' +
      esc(a.name) +
      '</a> <span class="muted">(' +
      note +
      ')</span></div>'
    );
  };
}

// ---------- embed card (color/author/footer/thumbnail/image now captured) ----------

function renderEmbed(e) {
  const barColor = fmtColor(e.color) || '#a855f7';
  const author = e.author
    ? '<div class="embed-author">' +
      (e.author.iconURL ? '<img class="embed-author-icon" src="' + esc(e.author.iconURL) + '" alt="">' : '') +
      '<span>' +
      esc(e.author.name) +
      '</span></div>'
    : '';
  const title = e.title
    ? '<div class="embed-title">' +
      (e.url
        ? '<a href="' + esc(e.url) + '" target="_blank" rel="noopener">' + esc(e.title) + '</a>'
        : esc(e.title)) +
      '</div>'
    : '';
  const description = e.description ? '<div class="embed-desc">' + renderContent(e.description) + '</div>' : '';
  const fields = (e.fields || [])
    .map(function (f) {
      return (
        '<div class="embed-field' +
        (f.inline ? ' inline' : '') +
        '"><div class="embed-field-name">' +
        renderContent(f.name) +
        '</div><div class="embed-field-value">' +
        renderContent(f.value) +
        '</div></div>'
      );
    })
    .join('');
  const thumbnail = e.thumbnail ? '<img class="embed-thumbnail" src="' + esc(e.thumbnail) + '" alt="">' : '';
  const image = e.image ? '<img class="embed-image" src="' + esc(e.image) + '" alt="">' : '';
  const footerParts = [];
  if (e.footer && e.footer.text) footerParts.push(esc(e.footer.text));
  if (e.timestamp) footerParts.push(fmtTime(e.timestamp));
  const footer = footerParts.length
    ? '<div class="embed-footer">' +
      (e.footer && e.footer.iconURL ? '<img class="embed-footer-icon" src="' + esc(e.footer.iconURL) + '" alt="">' : '') +
      '<span>' +
      footerParts.join(' • ') +
      '</span></div>'
    : '';

  return (
    '<div class="embed" style="border-left-color:' +
    barColor +
    '">\n  <div class="embed-body">\n    ' +
    author +
    '\n    ' +
    title +
    '\n    ' +
    description +
    '\n    ' +
    (fields ? '<div class="embed-fields">' + fields + '</div>' : '') +
    '\n    ' +
    image +
    '\n    ' +
    footer +
    '\n  </div>\n  ' +
    thumbnail +
    '\n</div>'
  );
}

// ---------- message grouping ----------

/** Sort strictly chronologically. Discord snowflake IDs are monotonic, so they break same-timestamp ties reliably. */
function sortMessages(messages) {
  return [...messages].sort(function (a, b) {
    const t = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (t !== 0) return t;
    try {
      const ai = BigInt(a.id);
      const bi = BigInt(b.id);
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    } catch {
      return 0;
    }
  });
}

function sameGroup(prev, cur) {
  if (!prev) return false;
  if (prev.authorId !== cur.authorId) return false;
  if (prev.role !== cur.role) return false; // a role change (e.g. mid-transcript promotion) starts a fresh header
  return Date.parse(cur.createdAt) - Date.parse(prev.createdAt) < GROUP_WINDOW_MS;
}

/**
 * Build a self-contained HTML transcript from the cached message log.
 * ticket:  ticket record from the store
 * messages: array of logged message entries
 * meta: { closedByTag, reason, note }
 */
function buildTranscriptHTML(ticket, messages, meta) {
  meta = meta || {};
  const ordered = sortMessages(messages);
  const renderAttachment = buildAttachmentRenderer();
  const renderAvatar = buildAvatarRenderer();

  let html = '';
  // Grouping is tracked per channel context (main ticket channel vs. staff
  // thread) rather than by literal previous entry: the two are merged into one
  // chronological timeline, so an interleaved thread message would otherwise
  // wrongly break up a run of consecutive ticket-channel messages (and vice
  // versa) just because it landed between them in time.
  const lastByContext = { false: null, true: null };

  for (const m of ordered) {
    const prev = lastByContext[Boolean(m.thread)];

    // Author/context badges (role, thread, bot) describe who's talking or
    // where — the same for every message in a stack, so they belong in the
    // header only, once per stack. edited/deleted describe one specific
    // message, so those still show per-message even inside a stack.
    const groupBadges = [];
    if (m.role === 'higherup') groupBadges.push('<span class="badge higherup">⭐ HIGHER-UP</span>');
    else if (m.role === 'staff') groupBadges.push('<span class="badge staffrole">🛡️ STAFF</span>');
    else if (m.role === 'opener') groupBadges.push('<span class="badge opener">🙋 OPENER</span>');
    if (m.thread) groupBadges.push('<span class="badge thread">STAFF THREAD</span>');
    if (m.bot) groupBadges.push('<span class="badge bot">BOT</span>');

    const msgBadges = [];
    if (m.edited) msgBadges.push('<span class="badge edited">edited</span>');
    if (m.deleted) msgBadges.push('<span class="badge deleted">deleted</span>');

    const attachments = (m.attachments || []).map(renderAttachment).join('');
    const embeds = (m.embeds || []).map(renderEmbed).join('');
    const content = m.content ? '<div class="content">' + renderContent(m.content) + '</div>' : '';

    const isGrouped = sameGroup(prev, m);
    const rowClasses = [
      'message',
      m.deleted ? 'is-deleted' : '',
      m.thread ? 'in-thread' : '',
      isGrouped ? 'grouped' : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (isGrouped) {
      html +=
        '<div class="' +
        rowClasses +
        '">\n  <div class="gutter-time">' +
        fmtTimeShort(m.createdAt) +
        '</div>\n  <div class="msg-body">\n    ' +
        (msgBadges.length ? '<div class="msg-badges">' + msgBadges.join(' ') + '</div>' : '') +
        '\n    ' +
        content +
        '\n    ' +
        attachments +
        '\n    ' +
        embeds +
        '\n  </div>\n</div>';
    } else {
      html +=
        '<div class="' +
        rowClasses +
        '">\n  ' +
        renderAvatar(m) +
        '\n  <div class="msg-body">\n    <div class="msg-header">\n      <span class="author">' +
        esc(m.authorName) +
        '</span>\n      <span class="tag">' +
        esc(m.authorTag) +
        '</span>\n      <span class="uid">ID: ' +
        esc(m.authorId) +
        '</span>\n      ' +
        groupBadges.join(' ') +
        ' ' +
        msgBadges.join(' ') +
        '\n      <span class="time" title="' +
        esc(m.createdAt) +
        '">' +
        fmtTime(m.createdAt) +
        '</span>\n    </div>\n    ' +
        content +
        '\n    ' +
        attachments +
        '\n    ' +
        embeds +
        '\n  </div>\n</div>';
    }
    lastByContext[Boolean(m.thread)] = m;
  }

  const metaRows = [
    ['Ticket', esc(ticket.name)],
    ['Type', esc((config.ticketTypes || []).find((t) => t.id === ticket.type)?.label ?? ticket.type)],
    ['Opened by', esc(ticket.openerName) + ' (' + esc(ticket.openerTag) + ') `ID: ' + esc(ticket.openerId) + '`'],
    ['Opened at', fmtTime(ticket.createdAt)],
    ['Open reason', esc(ticket.reason || 'Not provided')],
    ['Claimed by', ticket.claimedByName ? esc(ticket.claimedByName) + ' (' + esc(ticket.claimedByTag) + ')' : 'Unclaimed'],
    ['Closed by', esc(meta.closedByTag || 'Unknown')],
    ['Closed at', fmtTime(new Date().toISOString())],
    ['Reason', esc(meta.reason || 'No reason provided')],
  ];
  if (meta.note) metaRows.push(['Note', esc(meta.note)]);

  const metaHtml = metaRows
    .map(function (row) {
      return '<div class="meta-row"><span class="meta-key">' + row[0] + '</span><span class="meta-val">' + row[1] + '</span></div>';
    })
    .join('');

  return (
    '<!DOCTYPE html>\n' +
    '<html lang="en">\n' +
    '<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>Transcript — ' + esc(ticket.name) + '</title>\n' +
    '<style>\n' +
    '  :root { color-scheme: dark; }\n' +
    '  * { box-sizing: border-box; }\n' +
    '  body { margin: 0; background: #313338; color: #dbdee1; font-family: "gg sans", "Segoe UI", system-ui, sans-serif; }\n' +
    '  .banner { background: linear-gradient(135deg, #a855f7, #6d28d9); padding: 20px 24px; }\n' +
    '  .banner h1 { margin: 0; font-size: 22px; color: #fff; }\n' +
    '  .banner .subtitle { color: rgba(255,255,255,0.85); font-size: 13px; margin-top: 4px; }\n' +
    '  .wrap { max-width: 900px; margin: 0 auto; padding: 24px 16px 64px; }\n' +
    '  .meta { background: #2b2d31; border-radius: 8px; padding: 14px 18px; margin-bottom: 24px; }\n' +
    '  .meta-row { display: flex; gap: 12px; padding: 3px 0; font-size: 14px; }\n' +
    '  .meta-key { width: 110px; color: #949ba4; flex-shrink: 0; }\n' +
    '  .meta-val { color: #dbdee1; }\n' +
    '  .msg-count { color: #949ba4; font-size: 13px; margin-bottom: 12px; }\n' +
    '  .message { display: flex; gap: 16px; padding: 3px 12px; border-radius: 6px; align-items: flex-start; }\n' +
    '  .message:hover { background: #2e3035; }\n' +
    '  .message.is-deleted { opacity: 0.5; }\n' +
    '  .message.in-thread { border-left: 3px solid #6d28d9; background: #2b2a33; }\n' +
    // Grouped rows keep a visible (not hover-only) timestamp — this is a static
    // archive meant to be read top-to-bottom, not a live chat someone hovers over.
    '  .message.grouped .gutter-time { width: 40px; flex-shrink: 0; font-size: 10px; color: #72767d; text-align: right; padding-top: 3px; user-select: none; }\n' +
    '  .avatar { width: 40px; height: 40px; border-radius: 50%; flex-shrink: 0; display: flex; align-items: center; justify-content: center; color: #fff; font-weight: 700; font-size: 16px; margin-top: 2px; object-fit: cover; background-size: cover; }\n' +
    '  .msg-body { flex: 1; min-width: 0; padding: 4px 0; }\n' +
    '  .msg-header { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }\n' +
    '  .author { font-weight: 600; color: #f2f3f5; }\n' +
    '  .tag { color: #80848e; font-size: 12px; }\n' +
    '  .uid { color: #5c6370; font-size: 10px; font-family: "Consolas", monospace; }\n' +
    '  .time { color: #80848e; font-size: 11px; margin-left: auto; }\n' +
    '  .msg-badges { display: flex; align-items: center; gap: 4px; margin-bottom: 2px; }\n' +
    '  .badge { font-size: 10px; padding: 1px 5px; border-radius: 4px; text-transform: uppercase; font-weight: 700; }\n' +
    '  .badge.bot { background: #a855f7; color: #fff; }\n' +
    '  .badge.thread { background: #6d28d9; color: #fff; }\n' +
    '  .badge.edited { background: #4e5058; color: #dbdee1; }\n' +
    '  .badge.deleted { background: #da373c; color: #fff; }\n' +
    '  .badge.higherup { background: #f5a623; color: #1a1a1a; }\n' +
    '  .badge.staffrole { background: #57f287; color: #06341f; }\n' +
    '  .badge.opener { background: #4e5058; color: #fff; }\n' +
    '  .content { margin-top: 2px; font-size: 15px; line-height: 1.375; word-wrap: break-word; }\n' +
    '  .content strong { font-weight: 700; }\n' +
    '  .content em { font-style: italic; }\n' +
    '  .content del { text-decoration: line-through; }\n' +
    '  .content .inline-code { background: #2b2d31; border: 1px solid #1e1f22; border-radius: 3px; padding: 0 4px; font-family: "Consolas", monospace; font-size: 13px; }\n' +
    '  .content .code-block { background: #2b2d31; border: 1px solid #1e1f22; border-radius: 6px; padding: 8px 10px; font-family: "Consolas", monospace; font-size: 13px; white-space: pre-wrap; overflow-x: auto; margin: 4px 0; }\n' +
    '  .content .blockquote-line { display: block; border-left: 3px solid #4e5058; padding-left: 10px; color: #b5bac1; margin: 2px 0; }\n' +
    '  .content .spoiler { background: #1e1f22; color: transparent; border-radius: 3px; cursor: default; }\n' +
    '  .content .spoiler:hover { background: #2b2d31; color: inherit; }\n' +
    '  .attachment-card { margin-top: 6px; max-width: 420px; }\n' +
    '  .attachment-img { max-width: 100%; max-height: 340px; border-radius: 8px; display: block; border: 1px solid #1e1f22; }\n' +
    '  .attachment-name { font-size: 12px; color: #949ba4; margin-top: 3px; }\n' +
    '  .attachment-link { margin-top: 4px; font-size: 13px; }\n' +
    '  .attachment-link a { color: #00a8fc; text-decoration: none; }\n' +
    '  .muted { color: #80848e; font-size: 12px; }\n' +
    '  .embed { display: flex; gap: 12px; border-left: 4px solid #a855f7; background: #2b2d31; border-radius: 4px; padding: 10px 12px; margin-top: 6px; max-width: 560px; }\n' +
    '  .embed-body { flex: 1; min-width: 0; }\n' +
    '  .embed-author { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: #f2f3f5; margin-bottom: 4px; }\n' +
    '  .embed-author-icon { width: 18px; height: 18px; border-radius: 50%; }\n' +
    '  .embed-title { font-weight: 600; color: #f2f3f5; font-size: 14px; margin-bottom: 2px; }\n' +
    '  .embed-title a { color: #00a8fc; text-decoration: none; }\n' +
    '  .embed-desc { font-size: 13px; color: #dbdee1; }\n' +
    '  .embed-fields { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }\n' +
    '  .embed-field { font-size: 13px; flex: 1 1 100%; }\n' +
    '  .embed-field.inline { flex: 1 1 30%; min-width: 120px; }\n' +
    '  .embed-field-name { color: #f2f3f5; font-weight: 600; margin-bottom: 2px; }\n' +
    '  .embed-field-value { color: #dbdee1; }\n' +
    '  .embed-thumbnail { width: 64px; height: 64px; border-radius: 4px; object-fit: cover; flex-shrink: 0; }\n' +
    '  .embed-image { max-width: 100%; max-height: 300px; border-radius: 4px; margin-top: 8px; display: block; }\n' +
    '  .embed-footer { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #949ba4; margin-top: 8px; }\n' +
    '  .embed-footer-icon { width: 16px; height: 16px; border-radius: 50%; }\n' +
    '  .footer { margin-top: 28px; color: #80848e; font-size: 12px; text-align: center; }\n' +
    '</style>\n' +
    '</head>\n' +
    '<body>\n' +
    '<div class="banner">\n' +
    '  <h1>#' + esc(ticket.name) + '</h1>\n' +
    '  <div class="subtitle">' + esc(M.BRAND.name) + ' support transcript</div>\n' +
    '</div>\n' +
    '<div class="wrap">\n' +
    '  <div class="meta">' + metaHtml + '</div>\n' +
    '  <div class="msg-count">' + ordered.length + ' message' + (ordered.length === 1 ? '' : 's') + '</div>\n' +
    '  ' + (html || '<div class="muted">No messages were sent in this ticket.</div>') + '\n' +
    '  <div class="footer">' + esc(M.BRAND.name) + ' support — transcript generated automatically</div>\n' +
    '</div>\n' +
    '</body>\n' +
    '</html>'
  );
}

module.exports = { buildTranscriptHTML };
