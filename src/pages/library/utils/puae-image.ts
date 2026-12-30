import { attempt, attemptAsync } from 'es-toolkit'
import { isAmigaArchiveMedia } from '#@/constants/mounted-library.ts'
import { maxAmigaFloppyBytes } from '#@/utils/isomorphic/amiga-archive.ts'
import { type DecodeLha, inflatePuaeGzip, maxWHDArchiveSize, readPuaeBytes, readWHDArchive } from './puae-archive.ts'
import { validatePuaeDms } from './puae-dms.ts'
import { getWHDInstall, puaeArchiveNames, PuaeBootError, validatePuaeDisk } from './puae-media.ts'

export async function resolvePuaeImage(fileName: string, download: () => Promise<Response>, decodeLha?: DecodeLha) {
  let name = fileName
  let payload: Uint8Array<ArrayBuffer> | undefined
  const zip = /\.zip$/iu.test(name)
  const lha = /\.lha$/iu.test(name)
  if (lha && !decodeLha) {
    throw new PuaeBootError('error.amigaArchive')
  }
  if (zip || lha) {
    const response = await download()
    const [, files] = await attemptAsync(async () =>
      readWHDArchive(await readPuaeBytes(response, maxWHDArchiveSize), lha ? decodeLha : undefined),
    )
    if (!files) {
      throw new PuaeBootError(zip ? 'error.amigaZip' : 'error.amigaArchive')
    }
    const names = puaeArchiveNames(files)
    const slave = names.find((path) => /\.slave$/iu.test(path))
    if (lha || slave) {
      // A disk image can be data for an installed slave, never an alternative boot.
      const [, install] = attempt(() => getWHDInstall(files))
      if (!install) {
        throw new PuaeBootError('error.amigaArchive')
      }
      return { install, kind: 'whd', name: slave || fileName } as const
    }
    const candidates = names.filter((path) => isAmigaArchiveMedia(path))
    if (candidates.length !== 1) {
      throw new PuaeBootError('error.amigaZip')
    }
    name = candidates[0]
    payload = files.get(name)
    if (!payload?.length) {
      throw new PuaeBootError('error.amigaZip')
    }
  }

  async function read(limit: number, key: PuaeBootError['key']) {
    if (payload) {
      if (payload.length > limit) {
        throw new PuaeBootError(key)
      }
      return payload
    }
    const response = await download()
    const [error, bytes] = await attemptAsync(() => readPuaeBytes(response, limit))
    if (!bytes) {
      if (error instanceof RangeError) {
        throw new PuaeBootError(key)
      }
      throw error
    }
    return bytes
  }
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase()
  if (extension === '.adf' || extension === '.adz' || extension === '.dms') {
    return { extension, kind: 'floppy', name, read } as const
  }
  if (extension === '.hdf' || extension === '.hdz') {
    return { extension, kind: 'hardfile', name, read } as const
  }
  if (extension === '.iso' || extension === '.chd') {
    return { extension, kind: 'cd32', name, read } as const
  }
  throw new PuaeBootError(zip ? 'error.amigaZip' : 'error.amigaDisk')
}

export async function preparePuaeFloppy(image: Awaited<ReturnType<typeof resolvePuaeImage>>) {
  if (image.kind !== 'floppy') {
    throw new PuaeBootError('error.amigaDisk')
  }
  if (image.extension === '.dms') {
    const bytes = await image.read(maxAmigaFloppyBytes, 'error.amigaDMS')
    validatePuaeDms(bytes)
    return { bytes, extension: '.dms' }
  }
  const media = await image.read(maxAmigaFloppyBytes, 'error.amigaDisk')
  const [, bytes] =
    image.extension === '.adz' ? await attemptAsync(() => inflatePuaeGzip(media, maxAmigaFloppyBytes)) : [null, media]
  if (!bytes) {
    throw new PuaeBootError('error.amigaDisk')
  }
  validatePuaeDisk(bytes)
  return { bytes, extension: '.adf' }
}
