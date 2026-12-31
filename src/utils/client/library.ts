import { capitalize, trim } from 'es-toolkit'
import { parse } from 'goodcodes-parser'
import { Nostalgist } from 'nostalgist'
import { isAmigaPlatform, isMountedOnlyPlatform, platformMap } from '../../constants/platform.ts'
import { withBasePath } from '../isomorphic/base-url.ts'
import { getCDNUrl, libretroThumbnailsHost } from '../isomorphic/cdn.ts'

type LibretroThumbnailType = 'boxart' | 'logo' | 'snap' | 'title'

const { path } = Nostalgist.vendors

export function getDemoRomThumbnail(rom) {
  const platform = { genesis: 'md' }[rom.platform] || rom.platform
  const repo = `retrobrews/${platform}-games`
  // @ts-expect-error we know this is a valid call
  return getCDNUrl(repo, `${path.parse(rom.fileName).name}.png`)
}

export function getLibretroThumbnail({
  host = 'jsdelivr',
  platform,
  name,
  type = 'boxart',
}: {
  host?: 'jsdelivr' | 'libretro'
  name: string
  platform: string
  type?: LibretroThumbnailType
}) {
  if (!name || !platform) {
    return ''
  }
  let platformFullName = platformMap[platform]?.libretroName || platform
  if (!platformFullName) {
    return ''
  }
  if (platformFullName.includes('MAME')) {
    platformFullName = 'MAME'
  }

  const normalizedPlatformFullName = platformFullName.replaceAll(' ', '_')
  const repo = path.join('libretro-thumbnails', trim(normalizedPlatformFullName, '+'))

  const fileDirectory = `Named_${capitalize(type)}s`
  const normalizedFileName = `${name.replaceAll(/[&*/:`<>?\\]|\|"/gu, '_')}.png`
  const filePath = path.join(fileDirectory, normalizedFileName)

  if (host === 'jsdelivr') {
    // @ts-expect-error we know this is a valid call
    return getCDNUrl(repo, filePath)
  }

  const result = new URL([platformFullName, fileDirectory, normalizedFileName].join('/'), libretroThumbnailsHost).href

  return result
}

export function getRomLibretroThumbnail(
  rom: {
    platform?: string
    rawGameMetadata?: {
      libretro?: { name?: null | string; platform?: null | string } | null
    } | null
  },
  type: LibretroThumbnailType = 'boxart',
  host: 'jsdelivr' | 'libretro' = 'libretro',
) {
  const libretroGame = rom.rawGameMetadata?.libretro
  const name = libretroGame?.name
  if (!name || !rom.platform) {
    return ''
  }
  const platform = libretroGame?.platform || platformMap[rom.platform].libretroName || rom.platform
  return getLibretroThumbnail({ host, name, platform, type })
}

function platformAsset(platform: string, group: string, extension: string) {
  if (platform === 'amiga') {
    return withBasePath(group === 'logos' ? '/assets/amiga-wordmark.svg' : '/assets/amiga-check.svg')
  }
  if (isMountedOnlyPlatform(platform)) {
    return withBasePath(`/assets/amiga-models.svg#${platform}`)
  }
  return getCDNUrl('arianrhodsandlot/retroassembly-assets', `platforms/${group}/${platform}.${extension}`)
}

export function getPlatformIcon(platform: string) {
  return platformAsset(platform, 'icons', 'png')
}

export function getPlatformGameIcon(platform: string) {
  return platformAsset(platform, 'contents', 'svg')
}

export function getPlatformBanner(platform: string) {
  return platformAsset(platform, 'logos', 'svg')
}

export function getPlatformDevicePhoto(platform: string) {
  return platformAsset(platform, 'photos', 'png')
}

export function getPlatformDeviceBackground(platform: string) {
  return platformAsset(platform, 'backgrounds', 'png')
}

export function getPlatformBluredBackground(platform: string) {
  return platformAsset(platform, 'blured-backgrounds', 'jpg')
}

export function getRomGoodcodes(rom: {
  fileName?: string
  gameName?: null | string
  rawGameMetadata?: any
  name?: string
  platform?: string
}) {
  const file = path.parse(rom?.fileName || '')
  let name = rom.gameName || file.name

  if ('name' in rom) {
    name = rom.name ?? ''
  }

  if (!rom.gameName && rom.platform === 'arcade' && rom.rawGameMetadata?.libretro?.name) {
    name = rom.rawGameMetadata.libretro.name
  }
  if (isAmigaPlatform(rom.platform)) {
    if (rom.gameName || 'name' in rom) {
      return { ...parse(`0 - ${name}`), rom: name }
    }
    // TOSEC's (year)(publisher) can otherwise mark "Demo Studio" as a demo.
    const title = name.replace(/\(\d{4}\)\([^()]*\)/u, '')
    // GoodCodes strips one lowercase extension itself; stripping twice loses the ".2" in "v1.2".
    return parse(`0 - ${title}${file.ext.toLowerCase()}`)
  }
  return parse(`0 - ${name}`)
}

export function getCompactName(name: string) {
  return name.replaceAll(/[^\p{Letter}\p{Mark}\p{Number}]/gu, '').toLowerCase()
}
