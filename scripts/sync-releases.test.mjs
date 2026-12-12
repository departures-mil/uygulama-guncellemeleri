import { execFileSync } from 'node:child_process'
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
    assets: { android: { size: 20, corsUrl: 'https://raw.example/app.apk', patches: {} } },
  }
  assert.equal(browserFeedNeedsSync(feed, null), true)
  assert.equal(browserFeedNeedsSync(feed, { ...feed, version: '0.9.0' }), true)
  assert.equal(browserFeedNeedsSync({ version: '1.0.0', assets: { android: { size: 20, patches: {} } } }, feed), true)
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

test('a large full package keeps its release URL and eligible patches keep their browser URLs', () => {
  const appId = 'demo-app'
  const centralRepository = 'departures-mil/updates'
  const centralTag = 'demo-app-v2.0.0'
  const android = {
    file: 'large.apk', size: 101 * 1024 * 1024, sha256: 'a'.repeat(64), corsUrl: 'https://old.example/large.apk',
    patches: { '1.0.0': { file: 'small.patch', size: 20, sha256: 'b'.repeat(64) } },
  }
  const central = createCentralManifest({
    schema: 1, app: appId, version: '2.0.0', assets: { android },
  }, { appId, centralRepository, centralTag })
  assert.equal(central.assets.android.url, 'https://github.com/departures-mil/updates/releases/download/demo-app-v2.0.0/large.apk')
  assert.equal(central.assets.android.corsUrl, undefined)
  assert.equal(central.assets.android.patches['1.0.0'].corsUrl, 'https://raw.githubusercontent.com/departures-mil/updates/mobile-demo-app/small.patch')
  assert.equal(browserFeedNeedsSync(central, central), false)
  assert.equal(browserFeedNeedsSync(central, { ...central, assets: { android } }), true)
})

test('Git publishes a verified browser snapshot and replaces an existing snapshot', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'central-mobile-test-'))
  const latestPath = path.join(directory, 'latest.json')
  const assetPath = path.join(directory, 'app.zip')
  const remoteUrl = path.join(directory, 'remote.git')
  const asset = Buffer.from('verified payload')
  const assetSha = createHash('sha256').update(asset).digest('hex')
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
  try {
    git('init', '--bare', '--quiet', remoteUrl)
    await writeFile(latestPath, '{"version":"1.0.0"}\n')
    await writeFile(assetPath, asset)
    const options = {
      appId: 'demo-app', centralRepository: 'departures-mil/updates', manifestPath: latestPath, remoteUrl,
      assets: [{ file: 'app.zip', filePath: assetPath, size: asset.length, sha256: assetSha }],
    }
    const first = await publishBrowserAssets(options)
    assert.equal(first.branch, 'mobile-demo-app')
    assert.equal(git('--git-dir', remoteUrl, 'show', 'mobile-demo-app:app.zip'), asset.toString())
    await writeFile(latestPath, '{"version":"2.0.0"}\n')
    const second = await publishBrowserAssets({ ...options, assets: [] })
    assert.notEqual(first.commit, second.commit)
    assert.equal(git('--git-dir', remoteUrl, 'ls-tree', '--name-only', second.branch), 'latest.json')
    assert.equal(git('--git-dir', remoteUrl, 'show', 'mobile-demo-app:latest.json'), '{"version":"2.0.0"}')
    await assert.rejects(publishBrowserAssets({
      ...options, assets: [{ ...options.assets[0], sha256: '0'.repeat(64) }],
    }), /SHA-256 mismatch/)
    assert.equal(git('--git-dir', remoteUrl, 'rev-parse', second.branch), second.commit)
  } finally {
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

test('WebView pages and their patches have a raw mirror separate from APKs', () => {
  const page = { file: 'page.html', size: 12, sha256: 'a'.repeat(64) }
  const input = { schema: 1, app: 'mahzen', version: '3.9.3', assets: {
    'android-web': { ...page, patches: { '3.9.2': { ...page, file: 'change.bin' } } }
  } }
  const feed = createCentralManifest(input, { appId: 'mahzen', centralRepository: 'owner/store', centralTag: 'mahzen-v3.9.3' })
  const asset = feed.assets['android-web']
  assert.equal(asset.corsUrl, 'https://raw.githubusercontent.com/owner/store/mobile-mahzen/page.html')
  assert.equal(asset.patches['3.9.2'].corsUrl, 'https://raw.githubusercontent.com/owner/store/mobile-mahzen/change.bin')
  assert.equal(browserFeedNeedsSync(feed, input), true)
  assert.equal(browserFeedNeedsSync(feed, feed), false)
})
