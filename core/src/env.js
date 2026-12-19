const path = require('node:path');
const { parseEnvContent } = require('./env-parser');
const { loadRuntimeConfiguration } = require('./configuration/loader');

const WEAVER_DIR = path.resolve(__dirname, '..');

function loadWeaverEnv(baseDir = WEAVER_DIR) {
  return loadRuntimeConfiguration(baseDir);
}

module.exports = { parseEnvContent, loadWeaverEnv };
