import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apiRequest,
  centralReleaseTag,
  compareVersions,
  createCentralRelease,
  getCentralRelease,
  publishRelease,
  sha256File,
  uploadAsset,
  writeCentralFile,
} from './sync-releases.mjs'

const CENTRAL_REPOSITORY = process.env.CENTRAL_REPOSITORY || 'departures-mil/uygulama-guncellemeleri'
const APP_ID = 'lokal-ai'

export async function sha512File(filePath) {
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk)
  return hash.digest('base64')
}

export function normalizeGitHubAssetName(name) {
  return name.replace(/\s/g, '.')
}

export function feedDiffersOnlyByAssetUrls(existingFeed, desiredFeed) {
  const normalize = (feed) => feed
    .replace(/^(\s+- url: ).*$/gm, '$1<asset-url>')
    .replace(/^(path: ).*$/gm, '$1<asset-url>')
  const countUrls = (feed) => (feed.match(/^\s+- url: .*$/gm) || []).length === 1
    && (feed.match(/^path: .*$/gm) || []).length === 1
  return countUrls(existingFeed) && countUrls(desiredFeed) && normalize(existingFeed) === normalize(desiredFeed)
}

export function createElectronFeed({
  version,
  installerName,
  installerUrl,
  sha512,
  size,
  notes,
  releaseDate,
  centralRepository = CENTRAL_REPOSITORY,
}) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid stable version: ${version}`)
  if (!/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(centralRepository)) throw new Error('Invalid central repository')
  if (path.basename(installerName) !== installerName || !installerName.endsWith('.exe')) {
    throw new Error('Installer must be a named .exe file')
  }
  const parsedUrl = new URL(installerUrl)
  const expectedPath = `/${centralRepository}/releases/download/${APP_ID}-v${version}/`
  if (
    parsedUrl.origin !== 'https://github.com'
    || parsedUrl.username
    || parsedUrl.password
    || parsedUrl.search
    || parsedUrl.hash
    || !parsedUrl.pathname.startsWith(expectedPath)
    || decodeURIComponent(path.posix.basename(parsedUrl.pathname)) !== installerName
  ) {
    throw new Error('Installer URL must point to this app version in the central repository')
  }
  if (Buffer.from(sha512, 'base64').length !== 64 || Buffer.from(sha512, 'base64').toString('base64') !== sha512) {
    throw new Error('Invalid installer SHA-512')
  }
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Invalid installer size')

  const quote = (value) => JSON.stringify(String(value))
  return [
    `version: ${quote(version)}`,
    'files:',
    `  - url: ${quote(installerUrl)}`,
    `    sha512: ${quote(sha512)}`,
    `    size: ${size}`,
    `path: ${quote(installerUrl)}`,
    `sha512: ${quote(sha512)}`,
    `releaseDate: ${quote(releaseDate)}`,
    `releaseNotes: ${quote(notes)}`,
    '',
  ].join('\n')
}

function parseArgs(args) {
  const values = new Map()
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index]
    if (!key.startsWith('--')) throw new Error(`Unexpected argument: ${key}`)
    if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing value for ${key}`)
    values.set(key.slice(2), args[++index])
  }
  const required = ['version', 'installer', 'notes']
  for (const key of required) if (!values.has(key)) throw new Error(`Required argument: --${key}`)
  return values
}

function quotedField(text, name) {
  const match = new RegExp(`^${name}: ("(?:[^"\\\\]|\\\\.)*")\\s*$`, 'm').exec(text || '')
  return match ? JSON.parse(match[1]) : null
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (!token) throw new Error('Set GITHUB_TOKEN or GH_TOKEN to publish the Electron update')
  const version = args.get('version')
  const tag = centralReleaseTag(APP_ID, version)
  const installerPath = path.resolve(args.get('installer'))
  const blockmapPath = path.resolve(args.get('blockmap') || `${installerPath}.blockmap`)
  await access(installerPath)
  await access(blockmapPath)

  const installerName = normalizeGitHubAssetName(path.basename(installerPath))
  const blockmapName = normalizeGitHubAssetName(path.basename(blockmapPath))
  const installerSize = (await stat(installerPath)).size
  const blockMapSize = (await stat(blockmapPath)).size
  if (!Number.isSafeInteger(blockMapSize) || blockMapSize <= 0) throw new Error('Blockmap must not be empty')
  const notes = args.get('notes')
  const installerUrl = `https://github.com/${CENTRAL_REPOSITORY}/releases/download/${tag}/${encodeURIComponent(installerName)}`
  const feedRoute = `/repos/${CENTRAL_REPOSITORY}/contents/feeds/${APP_ID}/latest.yml?ref=main`
  const existingFeedFile = await apiRequest(feedRoute, { token, allowNotFound: true })
  if (existingFeedFile && (existingFeedFile.encoding !== 'base64' || typeof existingFeedFile.content !== 'string')) {
    throw new Error('Current Lokal AI feed has an unsupported encoding')
  }
  const existingFeedText = existingFeedFile
    ? Buffer.from(existingFeedFile.content, 'base64').toString('utf8')
    : null
  const existingFeedVersion = existingFeedText
    ? /^version:\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(existingFeedText)?.[1]
    : null
  if (existingFeedText && !existingFeedVersion) throw new Error('Current Lokal AI feed has an invalid version')
  if (existingFeedVersion && compareVersions(version, existingFeedVersion) < 0) {
    throw new Error(`Refusing to replace current Lokal AI feed ${existingFeedVersion} with older ${version}`)
  }

  const priorRelease = await getCentralRelease(tag, CENTRAL_REPOSITORY, token)
  if (existingFeedVersion === version && !priorRelease) {
    throw new Error(`Lokal AI feed already advertises ${version}, but release ${tag} is missing`)
  }

  const release = priorRelease || await createCentralRelease(
    APP_ID,
    version,
    tag,
    'departures-mil/ai-desktop-app',
    { tag_name: 'local-build', body: notes },
    CENTRAL_REPOSITORY,
    token,
  )
  const releaseDate = existingFeedVersion === version
    ? quotedField(existingFeedText, 'releaseDate')
    : release.created_at || new Date().toISOString()
  if (!releaseDate) throw new Error('Current Lokal AI feed has an invalid release date')
  const feed = createElectronFeed({
    version,
    installerName,
    installerUrl,
    sha512: await sha512File(installerPath),
    size: installerSize,
    notes,
    releaseDate,
    centralRepository: CENTRAL_REPOSITORY,
  })
  const repairFeedUrls = existingFeedVersion === version
    && existingFeedText !== feed
    && feedDiffersOnlyByAssetUrls(existingFeedText, feed)
  if (existingFeedVersion === version && existingFeedText !== feed && !repairFeedUrls) {
    throw new Error(`Feed already advertises ${version} with different metadata`)
  }
  const releaseAssets = new Map((release.assets || []).map((asset) => [asset.name, asset]))
  const files = [
    [installerName, installerPath],
    [blockmapName, blockmapPath],
  ]
  const feedPath = path.join(path.dirname(installerPath), 'latest.yml')
  await writeFile(feedPath, feed, 'utf8')
  files.push(['latest.yml', feedPath])

  for (const [name, filePath] of files) {
    const existing = releaseAssets.get(name)
    const fileSize = (await stat(filePath)).size
    const fileDigest = `sha256:${await sha256File(filePath)}`
    if (existing && Number(existing.size) === fileSize && existing.digest === fileDigest) continue
    if (existing) {
      if (!release.draft && !(name === 'latest.yml' && repairFeedUrls)) {
        throw new Error(`Published release asset '${name}' does not match the local file`)
      }
      await apiRequest(`/repos/${CENTRAL_REPOSITORY}/releases/assets/${existing.id}`, { token, method: 'DELETE' })
    }
    if (!release.draft && !(name === 'latest.yml' && repairFeedUrls)) {
      throw new Error(`Published release is missing the expected asset '${name}'`)
    }
    await uploadAsset(release, name, filePath, token)
  }

  if (release.draft) await publishRelease(release, CENTRAL_REPOSITORY, token, true)
  if (existingFeedVersion !== version || repairFeedUrls) {
    await writeCentralFile(`feeds/${APP_ID}/latest.yml`, feed, `Update ${APP_ID} feed to ${version}`, CENTRAL_REPOSITORY, token)
  }
  console.log(`${APP_ID}: published ${tag} with ${installerName} and release notes "${notes}"`)
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
