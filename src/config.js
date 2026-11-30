// Centralized configuration loader & metadata for CAHY CyberWatch Agent.
const path = require('path');

const APP_META = {
  name: 'CAHY CyberWatch',
  version: '2.0.0',
};

function createDefaultConfig(baseDir) {
  return {
    foxprofileHost: '127.0.0.1',
    foxprofilePort: 8010,
    foxprofileToken: '',
    webhookHost: '127.0.0.1',
    webhookPort: 5680,
    screenshotDir: path.join(baseDir, 'screenshots'),
    defaultProfile: '',
    n8nUrl: 'http://localhost:5678',
    n8nApiKey: '',
    authTokenSecret: '',
    webhookToken: '',
    browserIdleSeconds: 180,
    screenshotRetentionDays: 30,
    captureRetries: 1,
    captureJitterMinSeconds: 4,
    captureJitterMaxSeconds: 10,
    maxConcurrentBrowsers: 1,
  };
}

function applyEnvOverrides(cfg, env = process.env) {
  const strMap = {
    FOXPROFILE_HOST: 'foxprofileHost',
    FOXPROFILE_API_TOKEN: 'foxprofileToken',
    WEBHOOK_HOST: 'webhookHost',
    WEBHOOK_TOKEN: 'webhookToken',
    AUTH_TOKEN_SECRET: 'authTokenSecret',
    SCREENSHOT_DIR: 'screenshotDir',
    DEFAULT_PROFILE: 'defaultProfile',
    N8N_URL: 'n8nUrl',
    N8N_API_KEY: 'n8nApiKey',
  };
  const numMap = {
    FOXPROFILE_PORT: 'foxprofilePort',
    WEBHOOK_PORT: 'webhookPort',
    BROWSER_IDLE_SECONDS: 'browserIdleSeconds',
    SCREENSHOT_RETENTION_DAYS: 'screenshotRetentionDays',
    CAPTURE_RETRIES: 'captureRetries',
    CAPTURE_JITTER_MIN_SECONDS: 'captureJitterMinSeconds',
    CAPTURE_JITTER_MAX_SECONDS: 'captureJitterMaxSeconds',
    MAX_CONCURRENT_BROWSERS: 'maxConcurrentBrowsers',
  };

  for (const [envKey, cfgKey] of Object.entries(strMap)) {
    if (env[envKey] !== undefined && env[envKey] !== '') cfg[cfgKey] = env[envKey];
  }
  for (const [envKey, cfgKey] of Object.entries(numMap)) {
    if (env[envKey] !== undefined && env[envKey] !== '') {
      const n = Number(env[envKey]);
      if (Number.isFinite(n)) cfg[cfgKey] = n;
    }
  }
  return cfg;
}

function loadConfig(baseDir, overrides = {}) {
  const defaults = { ...createDefaultConfig(baseDir), ...overrides };
  const merged = applyEnvOverrides(defaults);
  if (merged.screenshotDir) {
    merged.screenshotDir = path.resolve(baseDir, merged.screenshotDir);
  }
  return merged;
}

module.exports = {
  APP_META,
  createDefaultConfig,
  loadConfig,
};
