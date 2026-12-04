import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  compareVersions,
  createCentralManifest,
  centralReleaseTag,
  findCentralReleaseByTag,
  uploadAsset,
} from './sync-releases.mjs'

test('central tags keep app version streams independent', () => {
  assert.equal(centralReleaseTag('falcon-ofis', '1.89.4'), 'falcon-ofis-v1.89.4')
  assert.equal(centralReleaseTag('tv-bakim', '1.1.2'), 'tv-bakim-v1.1.2')
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1)
  assert.throws(() => centralReleaseTag('bad/id', '1.0.0'), /Invalid app ID/)
})

test('release lookup reuses drafts and prefers a published release when duplicate tags exist', () => {
  const draft = { tag_name: 'demo-v1.0.0', draft: true }
  const published = { tag_name: 'demo-v1.0.0', draft: false }
  assert.strictEqual(findCentralReleaseByTag([draft], draft.tag_name), draft)
  assert.strictEqual(findCentralReleaseByTag([draft, published], draft.tag_name), published)
  assert.strictEqual(findCentralReleaseByTag([], draft.tag_name), null)
})

test('central manifest points every full and delta asset to the app-scoped release', () => {
  const original = {
    schema: 1,
    app: 'demo-app',
    version: '2.0.0',
    assets: {
      android: {
        file: 'Demo-2.0.0.apk',
        size: 20,
        sha256: 'a'.repeat(64),
        patches: {
          '1.9.0': { file: 'Demo-android.patch.bin', size: 4, sha256: 'b'.repeat(64) },
        },
      },
    },
  }
  const central = createCentralManifest(original, {
    appId: 'demo-app',
    centralRepository: 'departures-mil/uygulama-guncellemeleri',
    sourceRepository: 'departures-mil/demo-app',
    centralTag: 'demo-app-v2.0.0',
    publishedAt: '2026-12-04T00:00:00.000Z',
  })

  assert.equal(
    central.assets.android.url,
    'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/demo-app-v2.0.0/Demo-2.0.0.apk',
  )
  assert.equal(
    central.assets.android.patches['1.9.0'].url,
    'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/demo-app-v2.0.0/Demo-android.patch.bin',
  )
  assert.equal(original.assets.android.url, undefined)
  assert.equal(central.sourceRepo, 'departures-mil/demo-app')
})

test('central manifest rejects mismatched app IDs and invalid files', () => {
  const base = { schema: 1, app: 'demo-app', version: '1.0.0', assets: {} }
  assert.throws(() => createCentralManifest(base, {
    appId: 'other-app',
    centralRepository: 'departures-mil/updates',
    sourceRepository: 'departures-mil/demo-app',
    centralTag: 'other-app-v1.0.0',
    publishedAt: 'now',
  }), /mismatch/)
  assert.throws(() => createCentralManifest({
    ...base,
    assets: { android: { file: '../bad.apk', size: 5, sha256: 'a'.repeat(64) } },
  }, {
    appId: 'demo-app',
    centralRepository: 'departures-mil/updates',
    sourceRepository: 'departures-mil/demo-app',
    centralTag: 'demo-app-v1.0.0',
    publishedAt: 'now',
  }), /filename/)
})

test('release asset uploads retry transient server errors', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'central-upload-test-'))
  const filePath = path.join(directory, 'asset.bin')
  const originalFetch = globalThis.fetch
  let attempts = 0
  try {
    await writeFile(filePath, 'payload')
    globalThis.fetch = async () => {
      attempts += 1
      return attempts === 1
        ? new Response('temporary server error', { status: 500 })
        : new Response(JSON.stringify({ name: 'asset.bin' }), { status: 201 })
    }
    const result = await uploadAsset(
      { upload_url: 'https://uploads.github.com/repos/a/b/releases/1/assets{?name,label}' },
      'asset.bin',
      filePath,
      'test-token',
    )
    assert.strictEqual(result.name, 'asset.bin')
    assert.strictEqual(attempts, 2)
  } finally {
    globalThis.fetch = originalFetch
    await rm(directory, { recursive: true, force: true })
  }
})
