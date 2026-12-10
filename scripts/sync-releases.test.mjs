import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  compareVersions,
  createCentralManifest,
  centralReleaseTag,
  findCentralReleaseByTag,
  browserFeedNeedsSync,
  publishBrowserAssets,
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
    central.assets.android.corsUrl,
    'https://raw.githubusercontent.com/departures-mil/uygulama-guncellemeleri/mobile-demo-app/Demo-2.0.0.apk',
  )
  assert.equal(
    central.assets.android.patches['1.9.0'].url,
    'https://github.com/departures-mil/uygulama-guncellemeleri/releases/download/demo-app-v2.0.0/Demo-android.patch.bin',
  )
  assert.equal(
    central.assets.android.patches['1.9.0'].corsUrl,
    'https://raw.githubusercontent.com/departures-mil/uygulama-guncellemeleri/mobile-demo-app/Demo-android.patch.bin',
  )
  assert.equal(original.assets.android.url, undefined)
  assert.equal(central.sourceRepo, 'departures-mil/demo-app')
})

test('existing feeds are backfilled unless both main and mobile manifests advertise the CORS branch', () => {
  const feed = {
    version: '1.0.0',
    assets: { android: { corsUrl: 'https://raw.example/app.apk', patches: {} } },
  }
  assert.equal(browserFeedNeedsSync(feed, null), true)
  assert.equal(browserFeedNeedsSync(feed, { ...feed, version: '0.9.0' }), true)
  assert.equal(browserFeedNeedsSync({ version: '1.0.0', assets: { android: { patches: {} } } }, feed), true)
  assert.equal(browserFeedNeedsSync(feed, feed), false)
})

test('a desktop release can opt out of the browser mirror and keep full and patch URLs', () => {
  const appId = 'pixhawk-log-analiz'
  const centralRepository = 'departures-mil/uygulama-guncellemeleri'
  const centralTag = centralReleaseTag(appId, '1.1.30')
  const patch = { file: 'patch.bin', size: 2, sha256: 'b'.repeat(64) }
  const asset = { file: 'app.zip', size: 20, sha256: 'a'.repeat(64), patches: { '1.1.29': patch } }
  const central = createCentralManifest({
    schema: 1, app: appId, version: '1.1.30', assets: { 'win-app': asset },
  }, { appId, centralRepository, centralTag, browserMirror: false })
  const mirrored = central.assets['win-app']
  const base = `https://github.com/${centralRepository}/releases/download/${centralTag}`
  assert.equal(mirrored.url, `${base}/app.zip`)
  assert.equal(mirrored.corsUrl, undefined)
  assert.equal(mirrored.patches['1.1.29'].url, `${base}/patch.bin`)
  assert.equal(mirrored.patches['1.1.29'].corsUrl, undefined)
})

test('browser payload branch is replaced with hash-checked files and latest manifest', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'central-mobile-test-'))
  const latestPath = path.join(directory, 'latest.json')
  const assetPath = path.join(directory, 'app.zip')
  const asset = Buffer.from('verified payload')
  const assetSha = createHash('sha256').update(asset).digest('hex')
  const originalFetch = globalThis.fetch
  const requests = []
  try {
    await writeFile(latestPath, '{"version":"1.0.0"}\n')
    await writeFile(assetPath, asset)
    globalThis.fetch = async (url, options = {}) => {
      const method = options.method || 'GET'
      const body = options.body ? JSON.parse(options.body) : null
      requests.push({ url: String(url), method, body })
      if (String(url).endsWith('/git/ref/heads/mobile-demo-app')) {
        return new Response('missing', { status: 404 })
      }
      if (String(url).endsWith('/git/blobs')) {
        return new Response(JSON.stringify({ sha: `blob-${requests.length}` }), { status: 201 })
      }
      if (String(url).endsWith('/git/trees')) {
        return new Response(JSON.stringify({ sha: 'tree-sha' }), { status: 201 })
      }
      if (String(url).endsWith('/git/commits')) {
        return new Response(JSON.stringify({ sha: 'commit-sha' }), { status: 201 })
      }
      if (String(url).endsWith('/git/refs')) {
        return new Response(JSON.stringify({ ref: 'refs/heads/mobile-demo-app' }), { status: 201 })
      }
      return new Response('unexpected request', { status: 500 })
    }
    const result = await publishBrowserAssets({
      appId: 'demo-app',
      centralRepository: 'departures-mil/updates',
      token: 'test-token',
      manifestPath: latestPath,
      assets: [{ file: 'app.zip', filePath: assetPath, size: asset.length, sha256: assetSha }],
    })
    assert.deepEqual(result, { branch: 'mobile-demo-app', commit: 'commit-sha' })
    const treeRequest = requests.find((request) => request.url.endsWith('/git/trees'))
    assert.deepEqual(treeRequest.body.tree.map((item) => item.path), ['app.zip', 'latest.json'])
    assert.equal(requests.at(-1).body.ref, 'refs/heads/mobile-demo-app')
  } finally {
    globalThis.fetch = originalFetch
    await rm(directory, { recursive: true, force: true })
  }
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
