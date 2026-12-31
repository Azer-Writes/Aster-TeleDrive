import { DEFAULT_CONFIG, DB_PATH, ensureDataDirs } from './config.js';
import { VaultDB } from './db.js';
import { TeleVaultEngine } from './engine.js';
import { createWebDavServer } from './webdav.js';
import { createDashboardServer } from './server.js';

async function main() {
  ensureDataDirs();
  const db = new VaultDB(DB_PATH);
  const engine = new TeleVaultEngine(db, DEFAULT_CONFIG);
  await engine.driver.init?.();

  const webdavServer = createWebDavServer(engine);
  const uiServer = createDashboardServer(engine);

  await new Promise((resolve) => webdavServer.listen(DEFAULT_CONFIG.webdavPort, DEFAULT_CONFIG.host, resolve));
  await new Promise((resolve) => uiServer.listen(DEFAULT_CONFIG.uiPort, DEFAULT_CONFIG.host, resolve));

  const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  console.log('=====================================================');
  console.log('  TeleVault - Zero-Knowledge Telegram Virtual Drive  ');
  console.log('=====================================================');
  console.log(`  Dashboard UI : http://${DEFAULT_CONFIG.host}:${DEFAULT_CONFIG.uiPort}`);
  console.log(`  WebDAV Drive : http://${DEFAULT_CONFIG.host}:${DEFAULT_CONFIG.webdavPort}`);
  console.log(`  RAM Usage    : ${memMb} MB (No Electron!)`);
  console.log(`  Backend      : ${engine.config.backend.toUpperCase()}`);
  console.log('=====================================================');

  const shutdown = async () => {
    console.log('\nShutting down TeleVault...');
    webdavServer.close();
    uiServer.close();
    await engine.driver?.disconnect?.();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
