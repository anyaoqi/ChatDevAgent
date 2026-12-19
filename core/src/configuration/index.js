const paths = require('./paths');
const schema = require('./schema');
const loader = require('./loader');
const redact = require('./redact');
const reader = require('./reader');
const writer = require('./writer');
const migrate = require('./migrate');
const desktopPrefs = require('./desktop-prefs');
const template = require('./template');

module.exports = {
  ...paths,
  ...schema,
  ...loader,
  ...redact,
  ...reader,
  ...writer,
  ...migrate,
  ...desktopPrefs,
  ...template,
};
