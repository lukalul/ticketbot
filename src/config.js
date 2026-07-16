/**
 * Live configuration: starts from config.js (see config.example.js for the
 * template — token/guildId/adminUserId only), then applies any overrides
 * saved by the /setup command (stored in the database). /setup changes take
 * effect immediately and survive restarts — no file editing needed.
 */
const base = require('../config');
const store = require('./store');

const DEFAULTS = {
  panelCooldownSeconds: 60,
  escalationMinutes: 30,
  brandName: 'Ticket Bot',
  brandImageUrl: null,
  colorScheme: 'purple',
  staffRoleIds: [],
  higherUpRoleIds: [],
  // Each entry becomes one button on the /panel message. `style` is a
  // ButtonStyle name (Primary/Secondary/Success/Danger). Configurable via
  // /setup -> Panel & ticket types.
  ticketTypes: [
    { id: 'discord', label: 'Discord Support', emoji: '🟪', description: 'issues related to this Discord server', style: 'Primary' },
    { id: 'website', label: 'Website Support', emoji: '🌐', description: 'issues related to our website', style: 'Success' },
  ],
};

const config = { ...DEFAULTS, ...base };

// Apply saved /setup overrides (deep-merge the categories object)
const overrides = store.getAllSettings();
for (const [key, value] of Object.entries(overrides)) {
  if (key === 'categories' && typeof value === 'object' && value !== null) {
    config.categories = { ...config.categories, ...value };
  } else {
    config[key] = value;
  }
}

/** Persist a setting override and apply it live. */
function setSetting(key, value) {
  if (key === 'categories' && typeof value === 'object' && value !== null) {
    config.categories = { ...config.categories, ...value };
    store.setSetting('categories', config.categories);
  } else {
    config[key] = value;
    store.setSetting(key, value);
  }
}

module.exports = config;
module.exports.setSetting = setSetting;
