// Test-only main entry. Never load real credentials or perform OS insertion.
const path = require('node:path');
const { app, ipcMain, systemPreferences } = require('electron');
app.setPath('userData', process.env.VE_TEST_USER_DATA);
systemPreferences.isTrustedAccessibilityClient = () => true; // macOS-only API
const cache = (p, exports) => { require.cache[require.resolve(p)] = { exports }; };
cache('../electron/env-loader', { loadEnvFile: () => ({}) });
cache('../electron/credentials', {
  removeLegacyGeminiKey() {}, getCredentials: () => ({ sonioxKey: 'offline-test-only' }),
  hasCredentials: () => true, saveCredentials() {}, saveDeepseekKey() {}, clearCredentials() {},
});
require('../electron/main');
globalThis.__inserted = [];
ipcMain.removeHandler('insert-text');
ipcMain.handle('insert-text', (_event, payload) => { globalThis.__inserted.push(payload); return { success: true }; });
