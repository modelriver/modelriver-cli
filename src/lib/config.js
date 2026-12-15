const fs = require('fs');
const path = require('path');
const os = require('os');
const { stripApiPath } = require('../utils/url-helpers');

const DEFAULT_API_URL = 'https://api.modelriver.com';
const CONFIG_DIR_MODE = 0o700;
const CONFIG_FILE_MODE = 0o600;
// Keys a .modelriverrc in the current directory may not set. A checked-out
// repository could otherwise send your API key to a server of its choosing
// (api_url), or your project's webhook payloads (forward_url).
const LOCAL_RC_FORBIDDEN_KEYS = ['api_url', 'api-url', 'forward_url', 'forward-url'];

class Config {
  constructor() {
    this.configFile = this.findConfigFile();
    this.config = this.loadConfig();
  }

  findConfigFile() {
    // Check for .modelriverrc in current directory
    const localRc = this.getLocalRcPath();
    if (fs.existsSync(localRc)) {
      return localRc;
    }

    // Check for ~/.modelriver/config.json
    const homeConfig = this.getHomeConfigPath();
    if (fs.existsSync(homeConfig)) {
      return homeConfig;
    }

    return null;
  }

  /**
   * <config dir>/config.json (what `modelriver login` saved), with a
   * .modelriverrc in the current directory on top: the rc's keys win, except
   * the ones it may not set. A folder with an rc still uses the saved login.
   * @returns {object}
   */
  loadConfig() {
    const home = readJsonObject(this.getHomeConfigPath());
    const localPath = this.getLocalRcPath();
    const local = readJsonObject(localPath);

    const ignored = LOCAL_RC_FORBIDDEN_KEYS.filter((key) => key in local);
    if (ignored.length > 0) {
      for (const key of ignored) delete local[key];
      this.ignoredLocalKeys = ignored;
      console.warn(
        `⚠ Ignoring ${ignored.join(', ')} in ${localPath}: a .modelriverrc in the current ` +
        'directory may not change the API URL or where webhooks are forwarded. ' +
        'Use --api-url / MODELRIVER_API_URL, or MODELRIVER_FORWARD_URL / modelriver login, instead.'
      );
    }

    this.localConfig = local;
    return { ...home, ...local };
  }

  getLocalRcPath() {
    return path.join(process.cwd(), '.modelriverrc');
  }

  get(key, defaultValue = null) {
    // Priority: env var > config file > default
    const envKey = `MODELRIVER_${key.toUpperCase().replace(/-/g, '_')}`;

    if (process.env[envKey]) {
      return process.env[envKey].trim();
    }

    const configKey = key.replace(/-/g, '_');
    if (typeof this.config[configKey] === 'string' && this.config[configKey]) {
      return this.config[configKey].trim();
    }

    return defaultValue;
  }

  getApiKey() {
    return this.get('api-key') || this.get('api_key');
  }

  /**
   * The API key from MODELRIVER_API_KEY or <config dir>/config.json, never from
   * a .modelriverrc in the current directory.
   * @returns {{key: string, source: string}|null} source is the env var name or the file path
   */
  getTrustedApiKey() {
    const fromEnv = process.env.MODELRIVER_API_KEY && process.env.MODELRIVER_API_KEY.trim();
    if (fromEnv) return { key: fromEnv, source: 'MODELRIVER_API_KEY' };

    const homePath = this.getHomeConfigPath();
    let home = null;
    try {
      home = JSON.parse(fs.readFileSync(homePath, 'utf8'));
    } catch (error) {
      return null;
    }
    const key = home && typeof home === 'object' ? (home.api_key || home['api-key']) : null;
    if (typeof key === 'string' && key.trim()) return { key: key.trim(), source: homePath };
    return null;
  }

  /**
   * The API key set by a .modelriverrc in the current directory, if one is in use.
   * @returns {string|null}
   */
  getLocalRcApiKey() {
    const local = this.localConfig || {};
    const key = local.api_key || local['api-key'];
    return typeof key === 'string' && key.trim() ? key.trim() : null;
  }

  getProjectId() {
    return this.get('project-id') || this.get('project_id');
  }

  /**
   * The API URL saved by `modelriver login` in <config dir>/config.json, or
   * null. Unlike getApiUrl(), it ignores MODELRIVER_API_URL, so login can
   * show what is saved and warn when the variable overrides it.
   * @returns {string|null}
   */
  getSavedApiUrl() {
    try {
      const home = JSON.parse(fs.readFileSync(this.getHomeConfigPath(), 'utf8'));
      const url = home && typeof home === 'object' ? (home.api_url || home['api-url']) : null;
      return typeof url === 'string' && url.trim() ? url.trim() : null;
    } catch (error) {
      return null;
    }
  }

  /**
   * MODELRIVER_API_URL, else the URL saved in <config dir>/config.json, else
   * production. Read from config.json even when a .modelriverrc is in use
   * (the rc may not set it), so `login --api-url` works in any folder.
   * @returns {string}
   */
  getApiUrl() {
    const fromEnv = process.env.MODELRIVER_API_URL && process.env.MODELRIVER_API_URL.trim();
    if (fromEnv) return fromEnv;
    return this.getSavedApiUrl() || DEFAULT_API_URL;
  }

  getForwardUrl() {
    return this.get('forward-url') || this.get('forward_url');
  }

  /**
   * MODELRIVER_FORWARD_URL, else the forward URL saved in
   * <config dir>/config.json, or null. Never a .modelriverrc's: login offers
   * it as the default and saves it to config.json, used in every folder.
   * @returns {string|null}
   */
  getSavedForwardUrl() {
    const fromEnv = process.env.MODELRIVER_FORWARD_URL && process.env.MODELRIVER_FORWARD_URL.trim();
    if (fromEnv) return fromEnv;
    try {
      const home = JSON.parse(fs.readFileSync(this.getHomeConfigPath(), 'utf8'));
      const url = home && typeof home === 'object' ? (home.forward_url || home['forward-url']) : null;
      return typeof url === 'string' && url.trim() ? url.trim() : null;
    } catch (error) {
      return null;
    }
  }

  getWebSocketUrl() {
    // Without the API path a saved URL may end in (/v1, /api/v1)
    const apiUrl = stripApiPath(this.getApiUrl());
    // Convert http:// to ws:// and https:// to wss://
    if (apiUrl.startsWith('https://')) {
      return apiUrl.replace('https://', 'wss://');
    }
    return apiUrl.replace('http://', 'ws://');
  }

  /**
   * The folder that holds config.json: MODELRIVER_CONFIG_DIR when set,
   * otherwise ~/.modelriver. (The tests always set MODELRIVER_CONFIG_DIR.)
   * @returns {string}
   */
  getConfigDir() {
    const override = process.env.MODELRIVER_CONFIG_DIR;
    if (override && override.trim()) {
      return path.resolve(override.trim());
    }
    return path.join(os.homedir(), '.modelriver');
  }

  /**
   * Get the path to the home config file
   * @returns {string} - Path to <config dir>/config.json (default ~/.modelriver/config.json)
   */
  getHomeConfigPath() {
    return path.join(this.getConfigDir(), 'config.json');
  }

  /**
   * Save configuration to <config dir>/config.json (default ~/.modelriver/config.json)
   * @param {object} configData - Configuration object to save
   */
  saveConfig(configData) {
    const configDir = this.getConfigDir();
    const configPath = this.getHomeConfigPath();

    // The folder is readable only by you (0700), the file too (0600).
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true, mode: CONFIG_DIR_MODE });
    }
    fs.chmodSync(configDir, CONFIG_DIR_MODE);

    // Load existing config and merge
    let existingConfig = {};
    if (fs.existsSync(configPath)) {
      try {
        const content = fs.readFileSync(configPath, 'utf8');
        existingConfig = JSON.parse(content);
      } catch (error) {
        // Ignore parse errors, start fresh
      }
    }

    // Merge with new config data
    const mergedConfig = { ...existingConfig, ...configData };

    // Write a new file with mode 0600 and move it into place, so the API key
    // is never in a file other users can read, even for a moment.
    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(mergedConfig, null, 2), { encoding: 'utf8', mode: CONFIG_FILE_MODE, flag: 'wx' });
      fs.chmodSync(tmpPath, CONFIG_FILE_MODE);
      fs.renameSync(tmpPath, configPath);
    } catch (error) {
      try { fs.unlinkSync(tmpPath); } catch (cleanupError) { /* already gone */ }
      throw error;
    }

    // Reload config (a .modelriverrc in the current directory still applies on top)
    this.configFile = this.findConfigFile();
    this.config = this.loadConfig();
  }

  /**
   * Save a single configuration value
   * @param {string} key - Configuration key
   * @param {string} value - Configuration value
   */
  save(key, value) {
    const configKey = key.replace(/-/g, '_');
    this.saveConfig({ [configKey]: value });
  }
}

/**
 * A JSON object read from a file, or {} when the file is missing, unreadable
 * or not an object.
 * @param {string} file
 * @returns {object}
 */
function readJsonObject(file) {
  try {
    const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    return loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? loaded : {};
  } catch (error) {
    return {};
  }
}

module.exports = new Config();
module.exports.Config = Config;
module.exports.CONFIG_DIR_MODE = CONFIG_DIR_MODE;
module.exports.CONFIG_FILE_MODE = CONFIG_FILE_MODE;


