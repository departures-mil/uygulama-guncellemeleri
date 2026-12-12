import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const API_ROOT = 'https://api.github.com'
const RAW_ROOT = 'https://raw.githubusercontent.com'
const DEFAULT_REPOSITORY = 'departures-mil/uygulama-guncellemeleri'
const MAX_BROWSER_ASSET_BYTES = 100 * 1024 * 1024
const USER_AGENT = 'departures-mil-central-update-sync'

const browserChannels = ['win-app', 'android', 'android-web']

export function compareVersions(left, right) {
  const pattern = /^v?(\d+)\.(\d+)\.(\d+)$/
  const a = pattern.exec(String(left))
  const b = pattern.exec(String(right))
  if (!a || !b) throw new Error(`Invalid stable version: ${left} / ${right}`)
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index])
    if (difference) return Math.sign(difference)
  }
  return 0
}

function assertAppId(appId) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(appId)) throw new Error(`Invalid app ID: ${appId}`)
}

function assertAsset(info, context) {
  if (!info || typeof info.file !== 'string' || /[\\/]/.test(info.file) || info.file.includes('..')) {
    throw new Error(`${context}: invalid asset filename`)
  }
  if (!Number.isSafeInteger(Number(info.size)) || Number(info.size) <= 0) {
    throw new Error(`${context}: invalid asset size`)
  }
  if (!/^[a-f0-9]{64}$/i.test(info.sha256 || '')) {
    throw new Error(`${context}: invalid SHA-256`)
  }
}

export function centralReleaseTag(appId, version) {
  assertAppId(appId)
  compareVersions(version, version)
  return `${appId}-v${version.replace(/^v/, '')}`
}

export function createCentralManifest(manifest, { appId, centralRepository, sourceRepository, centralTag, publishedAt, browserMirror = true }) {
  assertAppId(appId)
  if (!manifest || manifest.schema !== 1 || manifest.app !== appId) {
    throw new Error(`Manifest app/schema mismatch for ${appId}`)
  }
  compareVersions(manifest.version, manifest.version)
  if (!/^[^/]+\/[^/]+$/.test(centralRepository)) throw new Error('Invalid central repository')

  const result = structuredClone(manifest)
  const assetUrl = (file) => `https://github.com/${centralRepository}/releases/download/${encodeURIComponent(centralTag)}/${encodeURIComponent(file)}`
  const browserAssetUrl = (file) => `https://raw.githubusercontent.com/${centralRepository}/mobile-${appId}/${encodeURIComponent(file)}`

  for (const [channel, asset] of Object.entries(result.assets || {})) {
    const mirrorChannel = browserMirror && browserChannels.includes(channel)
    assertAsset(asset, `${appId}/${channel}`)
    asset.url = assetUrl(asset.file)
    if (mirrorChannel && Number(asset.size) <= MAX_BROWSER_ASSET_BYTES) asset.corsUrl = browserAssetUrl(asset.file)
    else delete asset.corsUrl
    for (const [baseVersion, patch] of Object.entries(asset.patches || {})) {
      assertAsset(patch, `${appId}/${channel}/${baseVersion}`)
      patch.url = assetUrl(patch.file)
      if (mirrorChannel && Number(patch.size) <= MAX_BROWSER_ASSET_BYTES) patch.corsUrl = browserAssetUrl(patch.file)
      else delete patch.corsUrl
    }
  }

  result.repo = centralRepository.split('/')[1]
  result.sourceRepo = sourceRepository
  result.tag = centralTag
  result.published = publishedAt
  return result
}

function apiHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
}

export async function apiRequest(route, { token, method = 'GET', body, allowNotFound = false } = {}) {
  const response = await fetch(`${API_ROOT}${route}`, {
    method,
    headers: {
      ...apiHeaders(token),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (allowNotFound && response.status === 404) return null
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1000)
    throw new Error(`GitHub API ${method} ${route} failed (${response.status}): ${detail}`)
  }
  if (response.status === 204) return null
  return response.json()
}

async function getSourceRelease(sourceRepository, token) {
  const route = `/repos/${sourceRepository}/releases/latest`
  const release = await apiRequest(route, { token, allowNotFound: true })
  if (!release) throw new Error(`${sourceRepository} has no public latest release`)
  return release
}

function findReleaseAsset(release, name) {
  const asset = release.assets.find((entry) => entry.name === name)
  if (!asset || typeof asset.browser_download_url !== 'string') {
    throw new Error(`${release.html_url}: release asset '${name}' is missing`)
  }
  return asset
}

async function downloadFile(url, destination, expectedSize) {
  const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': USER_AGENT } })
  if (!response.ok || !response.body) throw new Error(`Asset download failed (${response.status}): ${url}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx' }))
  const info = await stat(destination)
  if (info.size !== expectedSize) {
    throw new Error(`Downloaded asset size mismatch for ${path.basename(destination)}: expected ${expectedSize}, got ${info.size}`)
  }
}

export async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('hex')
}

function collectManifestAssets(manifest, release) {
  const assets = new Map()
  function add(info, context) {
    assertAsset(info, context)
    const sourceAsset = findReleaseAsset(release, info.file)
    if (Number(sourceAsset.size) !== Number(info.size)) {
      throw new Error(`${context}: source release size does not match latest.json`)
    }
    const existing = assets.get(info.file)
    if (existing && (existing.sha256 !== info.sha256 || existing.size !== Number(info.size))) {
      throw new Error(`Conflicting manifest entries for asset '${info.file}'`)
    }
    assets.set(info.file, { file: info.file, size: Number(info.size), sha256: info.sha256.toLowerCase(), sourceAsset })
  }

  for (const [channel, info] of Object.entries(manifest.assets || {})) {
    add(info, `${manifest.app}/${channel}`)
    for (const [baseVersion, patch] of Object.entries(info.patches || {})) {
      add(patch, `${manifest.app}/${channel}/${baseVersion}`)
    }
  }
  return [...assets.values()]
}

async function getCurrentFeed(appId, centralRepository, token) {
  const route = `/repos/${centralRepository}/contents/feeds/${encodeURIComponent(appId)}/latest.json?ref=main`
  const file = await apiRequest(route, { token, allowNotFound: true })
  if (!file) return null
  if (file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new Error(`Central feed for ${appId} has an unsupported encoding`)
  }
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
}

async function getMobileBranchManifest(appId, centralRepository, token) {
  const branch = `mobile-${appId}`
  const file = await apiRequest(
    `/repos/${centralRepository}/contents/latest.json?ref=${encodeURIComponent(branch)}`,
    { token, allowNotFound: true },
  )
  if (!file) return null
  if (file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new Error(`Mobile feed for ${appId} has an unsupported encoding`)
  }
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
}

function browserManifestReady(feed) {
  if (!feed) return false
  for (const channel of browserChannels) {
    const asset = feed.assets?.[channel]
    if (!asset) continue
    for (const entry of [asset, ...Object.values(asset.patches || {})]) {
      if (Boolean(entry.corsUrl) !== (Number(entry.size) <= MAX_BROWSER_ASSET_BYTES)) return false
    }
  }
  return true
}

export function browserFeedNeedsSync(currentFeed, mobileFeed) {
  if (!currentFeed) return false
  if (!mobileFeed || compareVersions(currentFeed.version, mobileFeed.version) !== 0) return true
  return !browserManifestReady(currentFeed) || !browserManifestReady(mobileFeed)
}

export function findCentralReleaseByTag(releases, tag) {
  const matches = releases.filter((release) => release.tag_name === tag)
  return matches.find((release) => !release.draft) || matches[0] || null
}

export async function getCentralRelease(tag, centralRepository, token) {
  const release = await apiRequest(
    `/repos/${centralRepository}/releases/tags/${encodeURIComponent(tag)}`,
    { token, allowNotFound: true },
  )
  if (release) return release
  const releases = await apiRequest(`/repos/${centralRepository}/releases?per_page=100`, { token })
  return findCentralReleaseByTag(releases, tag)
}

export async function createCentralRelease(appId, version, tag, sourceRepository, sourceRelease, centralRepository, token) {
  return apiRequest(`/repos/${centralRepository}/releases`, {
    token,
    method: 'POST',
    body: {
      tag_name: tag,
      target_commitish: 'main',
      name: `${appId} v${version}`,
      body: `Mirrored from ${sourceRepository} (${sourceRelease.tag_name}).\n\n${sourceRelease.body || ''}`.trim(),
      draft: true,
      prerelease: false,
    },
  })
}

export async function uploadAsset(release, name, filePath, token) {
  const baseUrl = release.upload_url.replace(/\{\?.*$/, '')
  const uploadUrl = `${baseUrl}?name=${encodeURIComponent(name)}`
  const blob = await openAsBlob(filePath)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        ...apiHeaders(token),
        'Content-Type': 'application/octet-stream',
      },
      body: blob,
    })
    if (response.ok) return response.json()
    const detail = (await response.text()).slice(0, 1000)
    if (response.status < 500 || attempt === 2) {
      throw new Error(`Central asset upload failed for ${name} (${response.status}): ${detail}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * (2 ** attempt)))
  }
  throw new Error(`Central asset upload failed for ${name} after retries`)
}

async function ensureCentralAssets(release, assets, manifestPath, tempDir, centralRepository, token, browserFiles) {
  if (!release.draft) findReleaseAsset(release, 'latest.json')
  const required = release.draft ? [...assets, { file: 'latest.json', filePath: manifestPath }] : assets
  const existingByName = new Map((release.assets || []).map((asset) => [asset.name, asset]))

  for (const item of required) {
    const existing = existingByName.get(item.file)
    const expectedDigest = item.sha256 && 'sha256:' + item.sha256.toLowerCase()
    if (!browserFiles.has(item.file) && expectedDigest && existing?.digest === expectedDigest && Number(existing.size) === item.size) continue
    let filePath = item.filePath
    if (!filePath) {
      filePath = path.join(tempDir, item.file)
      await downloadFile(item.sourceAsset.browser_download_url, filePath, item.size)
      const actualHash = await sha256File(filePath)
      if (actualHash !== item.sha256) {
        throw new Error(`SHA-256 mismatch for ${item.file}: expected ${item.sha256}, got ${actualHash}`)
      }
    }

    const actualSize = (await stat(filePath)).size
    const actualDigest = `sha256:${await sha256File(filePath)}`
    if (existing && Number(existing.size) === actualSize && existing.digest === actualDigest) continue
    if (!release.draft) {
      throw new Error(`Published release asset '${item.file}' is missing or does not match its verified source`)
    }
    if (existing) {
      await apiRequest(`/repos/${centralRepository}/releases/assets/${existing.id}`, {
        token,
        method: 'DELETE',
      })
    }
    const uploaded = await uploadAsset(release, item.file, filePath, token)
    existingByName.set(uploaded.name, uploaded)
  }
}

export async function publishRelease(release, centralRepository, token, makeLatest = false) {
  if (!release.draft) return release
  return apiRequest(`/repos/${centralRepository}/releases/${release.id}`, {
    token,
    method: 'PATCH',
    body: { draft: false, prerelease: false, make_latest: makeLatest ? 'true' : 'false' },
  })
}

export async function writeCentralFile(filePath, content, message, centralRepository, token) {
  const route = `/repos/${centralRepository}/contents/${filePath}`
  const prior = await apiRequest(`${route}?ref=main`, { token, allowNotFound: true })
  const body = {
    message,
    content: Buffer.from(content).toString('base64'),
    branch: 'main',
    ...(prior?.sha ? { sha: prior.sha } : {}),
  }
  await apiRequest(route, { token, method: 'PUT', body })
}

export async function publishBrowserAssets({
  appId, centralRepository, token, manifestPath, assets,
  remoteUrl = `https://github.com/${centralRepository}.git`,
}) {
  assertAppId(appId)
  const branch = `mobile-${appId}`
  const ref = `refs/heads/${branch}`
  const directory = await mkdtemp(path.join(os.tmpdir(), `central-git-${appId}-`))
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  if (token) {
    const basic = Buffer.from('x-access-token:' + token).toString('base64')
    Object.assign(env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
    })
  }
  const git = (...args) => execFileSync('git', args, { cwd: directory, env, encoding: 'utf8' }).trim()
  const manifest = { file: 'latest.json', filePath: manifestPath }
  const files = [...assets, manifest]
  try {
    for (const item of assets) {
      assertAsset(item, `${appId}/mobile`)
      if ((await stat(item.filePath)).size !== Number(item.size)) {
        throw new Error(`${appId}: mobile asset size mismatch for ${item.file}`)
      }
      if ((await sha256File(item.filePath)) !== item.sha256.toLowerCase()) {
        throw new Error(`${appId}: mobile asset SHA-256 mismatch for ${item.file}`)
      }
    }
    git('init', '--quiet')
    for (const item of files) await copyFile(item.filePath, path.join(directory, item.file))
    git('-c', 'core.autocrlf=false', 'add', '--force', '--', ...files.map(({ file }) => file))
    git('-c', 'user.name=central-release-sync', '-c', 'user.email=central-release-sync@users.noreply.github.com',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Refresh ${branch} browser assets`)
    const prior = git('ls-remote', '--refs', remoteUrl, ref).split('	')[0]
    git('push', '--quiet', `--force-with-lease=${ref}:${prior}`, remoteUrl, `HEAD:${ref}`)
    return { branch, commit: git('rev-parse', 'HEAD') }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function writeFeed(manifest, appId, centralRepository, token) {
  const content = `${JSON.stringify(manifest, null, 2)}\n`
  await writeCentralFile(`feeds/${appId}/latest.json`, content, `Update ${appId} feed to ${manifest.version}`, centralRepository, token)
}

export async function syncApp(app, { centralRepository, token, dryRun = false, log = console.log }) {
  assertAppId(app.id)
  if (!/^[^/]+\/[^/]+$/.test(app.sourceRepo)) throw new Error(`Invalid source repo for ${app.id}`)
  const sourceRelease = await getSourceRelease(app.sourceRepo, token)
  const sourceManifestAsset = findReleaseAsset(sourceRelease, 'latest.json')
  const response = await fetch(sourceManifestAsset.browser_download_url, {
    redirect: 'follow',
    headers: { 'User-Agent': USER_AGENT },
  })
  if (!response.ok) throw new Error(`Could not download latest.json from ${app.sourceRepo} (${response.status})`)
  const manifest = await response.json()
  if (!manifest || manifest.app !== app.id || manifest.schema !== 1) {
    throw new Error(`${app.sourceRepo} latest.json does not match registered app ID '${app.id}'`)
  }
  compareVersions(manifest.version, manifest.version)

  const currentFeed = await getCurrentFeed(app.id, centralRepository, token)
  const versionOrder = currentFeed ? compareVersions(manifest.version, currentFeed.version) : 1
  if (versionOrder < 0) {
    log(`${app.id}: central feed is newer than its source (${currentFeed.version})`)
    return { appId: app.id, status: 'current', version: currentFeed.version }
  }

  const browserMirror = app.browserMirror !== false
  const backfillMobile = versionOrder === 0
  if (backfillMobile) {
    if (!browserMirror || !browserFeedNeedsSync(currentFeed, await getMobileBranchManifest(app.id, centralRepository, token))) {
      log(`${app.id}: central feed current (${currentFeed.version})`)
      return { appId: app.id, status: 'current', version: currentFeed.version }
    }
  }

  const centralTag = backfillMobile
    ? (currentFeed.tag || centralReleaseTag(app.id, currentFeed.version))
    : centralReleaseTag(app.id, manifest.version)
  const centralManifest = createCentralManifest(manifest, {
    appId: app.id,
    centralRepository,
    sourceRepository: app.sourceRepo,
    centralTag,
    publishedAt: backfillMobile ? (currentFeed.published || new Date().toISOString()) : new Date().toISOString(),
    browserMirror,
  })
  const assets = collectManifestAssets(manifest, sourceRelease)
  log(`${app.id}: ${sourceRelease.tag_name} -> ${centralTag}; channels=${Object.keys(manifest.assets).join(',')}; assets=${assets.length}`)
  if (dryRun) {
    return {
      appId: app.id,
      status: backfillMobile ? 'dry-run-mobile-backfill' : 'dry-run',
      version: manifest.version,
      assetCount: assets.length,
    }
  }

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), `central-update-${app.id}-`))
  try {
    const centralManifestPath = path.join(temporaryDirectory, 'latest.json')
    await writeFile(centralManifestPath, `${JSON.stringify(centralManifest, null, 2)}\n`, 'utf8')
    const browserFiles = new Set()
    for (const channel of browserChannels) {
      const asset = centralManifest.assets[channel]
      if (!asset) continue
      for (const entry of [asset, ...Object.values(asset.patches || {})]) {
        if (entry.corsUrl) browserFiles.add(entry.file)
      }
    }
    const browserAssets = assets
      .filter((asset) => browserFiles.has(asset.file))
      .map((asset) => ({ ...asset, filePath: path.join(temporaryDirectory, asset.file) }))

    if (backfillMobile) {
      for (const asset of browserAssets) {
        await downloadFile(asset.sourceAsset.browser_download_url, asset.filePath, asset.size)
        const actualHash = await sha256File(asset.filePath)
        if (actualHash !== asset.sha256) {
          throw new Error(`SHA-256 mismatch for mobile backfill ${asset.file}: expected ${asset.sha256}, got ${actualHash}`)
        }
      }
      await publishBrowserAssets({
        appId: app.id,
        centralRepository,
        token,
        manifestPath: centralManifestPath,
        assets: browserAssets,
      })
      await writeFeed(centralManifest, app.id, centralRepository, token)
      return { appId: app.id, status: 'mobile-backfilled', version: manifest.version, tag: centralTag }
    }

    let centralRelease = await getCentralRelease(centralTag, centralRepository, token)
    if (!centralRelease) {
      centralRelease = await createCentralRelease(
        app.id,
        manifest.version,
        centralTag,
        app.sourceRepo,
        sourceRelease,
        centralRepository,
        token,
      )
    }
    await ensureCentralAssets(centralRelease, assets, centralManifestPath, temporaryDirectory, centralRepository, token, browserFiles)
    await publishRelease(centralRelease, centralRepository, token)
    if (browserMirror) {
      await publishBrowserAssets({
        appId: app.id,
        centralRepository,
        token,
        manifestPath: centralManifestPath,
        assets: browserAssets,
      })
    }
    await writeFeed(centralManifest, app.id, centralRepository, token)
    return { appId: app.id, status: 'published', version: manifest.version, tag: centralTag }
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true })
  }
}

async function main() {
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
  const registry = JSON.parse(await readFile(path.join(scriptDirectory, '..', 'apps.json'), 'utf8'))
  if (registry.schema !== 1 || !Array.isArray(registry.apps) || !Array.isArray(registry.electronApps)) {
    throw new Error('Invalid apps.json registry')
  }

  const centralRepository = process.env.CENTRAL_REPOSITORY || DEFAULT_REPOSITORY
  const bootstrap = registry.electronApps.find((app) => app.id === 'lokal-ai')
  if (!bootstrap || !/^feeds\/lokal-ai\/latest\.yml$/.test(bootstrap.feed || '')) {
    throw new Error('Lokal AI Electron bootstrap feed is missing from apps.json')
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const dryRun = process.argv.includes('--dry-run')
  const onlyIndex = process.argv.indexOf('--only')
  const onlyApp = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : ''
  if (!dryRun && !token) throw new Error('Set GITHUB_TOKEN or GH_TOKEN to publish central releases')
  if (!dryRun) {
    const electronFeed = await apiRequest(
      `/repos/${centralRepository}/contents/${bootstrap.feed}?ref=main`,
      { token, allowNotFound: true },
    )
    if (!electronFeed || electronFeed.encoding !== 'base64') {
      console.log('Waiting for the Lokal AI Electron bootstrap feed; app release sync was skipped')
      return
    }
    const feedText = Buffer.from(electronFeed.content, 'base64').toString('utf8')
    const version = /^version:\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(feedText)?.[1]
    if (!version) throw new Error('Lokal AI Electron bootstrap feed has an invalid version')
    if (!(await getCentralRelease(centralReleaseTag(bootstrap.id, version), centralRepository, token))) {
      console.log('Waiting for the published Lokal AI Electron bootstrap release; app release sync was skipped')
      return
    }
  }

  const apps = onlyApp ? registry.apps.filter((app) => app.id === onlyApp) : registry.apps
  if (onlyApp && apps.length === 0) throw new Error(`App '${onlyApp}' is not in apps.json`)

  const results = []
  for (const app of apps) {
    try {
      results.push(await syncApp(app, { centralRepository, token, dryRun }))
    } catch (error) {
      console.error(`${app.id}: ERROR: ${error.message}`)
      results.push({ appId: app.id, status: 'failed', error: error.message })
    }
  }

  for (const result of results) {
    if (result.status !== 'failed') console.log(`${result.appId}: ${result.status}${result.version ? ` (${result.version})` : ''}`)
  }
  const failures = results.filter((result) => result.status === 'failed')
  if (failures.length) throw new Error(`Central sync failed for ${failures.length} app(s)`)
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
