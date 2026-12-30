import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { ZipReader } from '@zip.js/zip.js'
import {
  getMountedFormat,
  isAmigaArchiveMedia,
  mountedAmigaFloppyExtensions,
  mountedAmigaMaxDiscs,
  type MountedMediaFile,
} from '#@/constants/mounted-library.ts'
import { ArchiveIndex, maxAmigaFloppyBytes, maxWHDArchiveSize } from '#@/utils/isomorphic/amiga-archive.ts'
import { getMountedFileRevision, getMountedPath, openMountedFile, type MountedRoot } from './mounted-files.ts'
import { MountedZipReader } from './mounted-identification.ts'

// Inspect the central directory only. The browser validates and expands the original archive.
async function hasSingleFloppy(file: MountedZipReader) {
  const reader = new ZipReader(file, { filenameValidation: 'balanced', strictness: 'strict', useWebWorkers: false })
  try {
    const index = new ArchiveIndex()
    let found = false
    for await (const entry of reader.getEntriesGenerator()) {
      if (entry.encrypted || entry.symlink || ![0, 8].includes(entry.compressionMethod)) {
        return false
      }
      const name = index.add(entry)
      if (entry.directory || /(?:^|\/)(?:\.|__MACOSX\/)/iu.test(name)) {
        continue
      }
      if (mountedAmigaFloppyExtensions.includes(path.posix.extname(name).toLowerCase())) {
        if (found || !entry.uncompressedSize || entry.uncompressedSize > maxAmigaFloppyBytes) {
          return false
        }
        found = true
      } else if (isAmigaArchiveMedia(name) || /\.slave$/iu.test(name)) {
        return false
      }
    }
    return found
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      throw error
    }
    return false
  } finally {
    await reader.close()
  }
}

export async function inspectMountedAmigaZip(root: MountedRoot, disc: MountedMediaFile) {
  const { handle, revision, size } = await openMountedFile(root, disc.path)
  try {
    if (revision !== disc.revision) {
      throw new Error('Mounted ZIP changed during scan; retry the scan')
    }
    const valid = size > 0 && size <= maxWHDArchiveSize && (await hasSingleFloppy(new MountedZipReader(handle, size)))
    if (getMountedFileRevision(await handle.stat({ bigint: true })) !== revision) {
      throw new Error('Mounted ZIP changed during scan; retry the scan')
    }
    return valid
  } finally {
    await handle.close()
  }
}

export async function inferAmigaDiskNames(root: MountedRoot, directory: string) {
  const entries = await readdir(await getMountedPath(root, directory), { withFileTypes: true })
  const ordered = new Map<number, string>()
  let set: string | undefined
  let total: number | undefined
  for (const entry of entries) {
    const { name } = entry
    const { ext, name: stem } = path.posix.parse(name)
    if (!entry.isFile()) {
      return
    }
    if (!getMountedFormat('amiga', ext) && !isAmigaArchiveMedia(name)) {
      continue
    }
    // Any real manifest, even an unusable one, takes precedence over inference.
    if (
      (!mountedAmigaFloppyExtensions.includes(ext.toLowerCase()) && ext.toLowerCase() !== '.zip') ||
      name.trim() !== name ||
      name.startsWith('#') ||
      /[\p{Cc}\uFEFF]/u.test(name)
    ) {
      return
    }
    const [label, extra] = stem.matchAll(/\(dis[ck]\s+(?<number>\d{1,2})\s+of\s+(?<count>\d{1,2})\)/giu)
    if (!label?.index || !label.groups || extra) {
      return
    }
    const number = Number(label.groups.number)
    const count = Number(label.groups.count)
    const identity = stem.replace(label[0], '(Disk)')
    set ??= identity
    total ??= count
    if (
      set !== identity ||
      total !== count ||
      total < 2 ||
      total > mountedAmigaMaxDiscs ||
      number < 1 ||
      number > total ||
      ordered.has(number)
    ) {
      return
    }
    ordered.set(number, name)
  }
  if (ordered.size === total) {
    return [...ordered].toSorted(([left], [right]) => left - right).map(([, name]) => name)
  }
}
