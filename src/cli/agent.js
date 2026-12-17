// Headless Capture & In-Browser FB Feed Agent (plain Node.js, low RAM, Docker-native).
// Connects to FoxProfile API (FOXPROFILE_HOST:FOXPROFILE_PORT) and n8n (N8N_URL).
const path = require('path');
const { loadConfig } = require('../config');
const { createWebhookServer } = require('../server');
const { cleanupOldScreenshots, stopAllSessions, cropPng } = require('../capture');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const config = loadConfig(ROOT_DIR);
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

const isLocalBind = ['127.0.0.1', 'localhost'].includes(config.webhookHost);
const inDockerInternal = process.env.ALLOW_DOCKER_INTERNAL === '1';
if (!isLocalBind && !config.webhookToken && !inDockerInternal) {
  console.error('Refusing to start: webhookHost is exposed but webhookToken is empty.');
  process.exit(1);
}

const server = createWebhookServer({ getConfig: () => config, crop: cropPng, writeLog: log });
server.listen(config.webhookPort, config.webhookHost, () =>
  log(
    `CAHY agent listening on http://${config.webhookHost}:${config.webhookPort} ` +
      `(foxprofile=${config.foxprofileHost}:${config.foxprofilePort})`,
  ),
);

// Create the S3/MinIO screenshot bucket once storage is reachable (MinIO may start after the agent).
const { getS3 } = require('../storage/screenshots');
const s3 = getS3(config);
if (s3) {
  (async () => {
    for (let attempt = 1; attempt <= 30; attempt++) {
      try {
        const created = await s3.ensureBucket();
        log(`s3: bucket ${s3.bucket} ${created ? 'created' : 'ready'} at ${config.s3Endpoint}`);
        return;
      } catch (err) {
        if (attempt === 30) log(`fail s3_init ${err.message}`);
        await new Promise((r) => setTimeout(r, 2000).unref());
      }
    }
  })();
}

// Daily screenshot retention sweep (local copies only; S3 keeps the long-term copy)
const sweep = () => {
  const removed = cleanupOldScreenshots(config.screenshotDir, config.screenshotRetentionDays);
  if (removed) log(`retention: removed ${removed} file(s)`);
};
sweep();
setInterval(sweep, 24 * 3600 * 1000).unref();

const shutdown = async () => {
  await stopAllSessions().catch(() => {});
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
