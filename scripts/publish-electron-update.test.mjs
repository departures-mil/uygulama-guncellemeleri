import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  createElectronFeed,
  feedDiffersOnlyByAssetUrls,
  normalizeGitHubAssetName,
} from './publish-electron-update.mjs'

const sha512 = createHash('sha512').update('installer').digest('base64')

test('Electron feed points at app-scoped central assets and preserves the release note', () => {
  const feed = createElectronFeed({
    version: '1.0.1',
    installerName: 'Lokal.AI.Setup.1.0.1.exe',
    installerUrl: 'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/lokal-ai-v1.0.1/Lokal.AI.Setup.1.0.1.exe',
    sha512,
    size: 1200,
    notes: 'deneme',
    releaseDate: '2026-12-04T00:00:00.000Z',
  })
  assert.match(feed, /version: "1\.0\.1"/)
  assert.match(feed, /releaseNotes: "deneme"/)
  assert.doesNotMatch(feed, /blockMapSize/)
})

test('Electron feed rejects external and cross-app installer URLs', () => {
  const input = {
    version: '1.0.1',
    installerName: 'Lokal AI.exe',
    installerUrl: 'https://attacker.example/file.exe',
    sha512,
    size: 1200,
    notes: 'deneme',
    releaseDate: '2026-12-04T00:00:00.000Z',
  }
  assert.throws(() => createElectronFeed(input), /central repository/)
})

test('Electron feed rejects malformed installer hashes', () => {
  const input = {
    version: '1.0.1',
    installerName: 'Lokal AI.exe',
    installerUrl: 'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/lokal-ai-v1.0.1/Lokal%20AI.exe',
    sha512: 'invalid',
    size: 1200,
    notes: 'deneme',
    releaseDate: '2026-12-04T00:00:00.000Z',
  }
  assert.throws(() => createElectronFeed(input), /SHA-512/)
})

test('GitHub release asset names replace spaces with dots', () => {
  assert.strictEqual(normalizeGitHubAssetName('Lokal AI Setup 1.0.1.exe'), 'Lokal.AI.Setup.1.0.1.exe')
})

test('Electron feed correction only allows URL-only changes', () => {
  const desired = createElectronFeed({
    version: '1.0.1',
    installerName: 'Lokal.AI.Setup.1.0.1.exe',
    installerUrl: 'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/lokal-ai-v1.0.1/Lokal.AI.Setup.1.0.1.exe',
    sha512,
    size: 1200,
    notes: 'deneme',
    releaseDate: '2026-12-04T00:00:00.000Z',
  })
  const oldUrl = desired.replaceAll('Lokal.AI.Setup.1.0.1.exe', 'Lokal%20AI%20Setup%201.0.1.exe')
  assert.strictEqual(feedDiffersOnlyByAssetUrls(oldUrl, desired), true)
  assert.strictEqual(feedDiffersOnlyByAssetUrls(oldUrl.replace('deneme', 'different'), desired), false)
})
