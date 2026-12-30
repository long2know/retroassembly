import { attempt, attemptAsync } from 'es-toolkit'
import { isAmigaArchiveMedia } from '#@/constants/mounted-library.ts'
import { maxAmigaFloppyBytes } from '#@/utils/isomorphic/amiga-archive.ts'
import {
  type DecodeLha,
  inflatePuaeGzip,
  maxWHDArchiveSize,
  readPuaeBytes,
  readPuaeZip,
  readWHDArchive,
} from './puae-archive.ts'
import { validatePuaeDms } from './puae-dms.ts'
import { getWHDInstall, puaeArchiveNames, PuaeBootError, validatePuaeDisk } from './puae-media.ts'

function singleImage(files: Map<string, Uint8Array<ArrayBuffer>>, names: string[]) {
  const candidates = names.filter((path) => isAmigaArchiveMedia(path) || /\.(?:slave|gz|gzip)$/iu.test(path))
  const name = candidates[0]
  const bytes = files.get(name)
  if (candidates.length !== 1 || !bytes?.length) {
    throw new PuaeBootError('error.amigaZip')
  }
  return { bytes, name }
}

export async function unpackPuaeImage(bytes: Uint8Array<ArrayBuffer>, expected: '.adf' | '.hdf', allowZip = true) {
  const limit = expected === '.adf' ? maxAmigaFloppyBytes : maxWHDArchiveSize
  const expanded = await inflatePuaeGzip(bytes, limit)
  if (expanded.length < 4 || new DataView(expanded.buffer, expanded.byteOffset).getUint32(0) !== 0x50_4b_03_04) {
    return expanded
  }
  // Some ADZ/HDZ conversions gzip the original ZIP. Never recurse into a second archive.
  if (!allowZip) {
    throw new PuaeBootError('error.amigaZip')
  }
  const files = await readPuaeZip(expanded, limit)
  const image = singleImage(files, puaeArchiveNames(files))
  if (!image.name.toLowerCase().endsWith(expected)) {
    throw new PuaeBootError('error.amigaZip')
  }
  return image.bytes
}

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
    const image = singleImage(files, names)
    name = image.name
    payload = image.bytes
    if (/\.(?:adz|hdz)$/iu.test(name)) {
      const floppy = /\.adz$/iu.test(name)
      const expected = floppy ? '.adf' : '.hdf'
      const [, raw] = await attemptAsync(() => unpackPuaeImage(image.bytes, expected, false))
      if (!raw) {
        throw new PuaeBootError(floppy ? 'error.amigaDisk' : 'error.amigaHardfile')
      }
      payload = raw
      name = name.slice(0, -4) + expected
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
    image.extension === '.adz' ? await attemptAsync(() => unpackPuaeImage(media, '.adf')) : [null, media]
  if (!bytes) {
    throw new PuaeBootError('error.amigaDisk')
  }
  return { bytes: bytes.subarray(0, validatePuaeDisk(bytes)), extension: '.adf' }
}
