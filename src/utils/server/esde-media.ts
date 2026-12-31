import { createHash } from 'node:crypto'
import path from 'node:path'
import { HTTPException } from 'hono/http-exception'
import {
  esdeFilePrefix,
  type EsdeMedia,
  type MountedMediaFile,
  type MountedSource,
} from '#@/constants/mounted-library.ts'
import { createMountedFileStream, getMountedFileRevision, openMountedFile, type MountedRoot } from './mounted-files.ts'
import type { MountedReadResult } from './mounted-library-runtime.ts'

export interface IndexedEsdeMedia extends MountedMediaFile {
  kind: EsdeMedia['kind']
  romFileId: string
}

export function getEsdeFileId(root: MountedRoot, source: MountedSource, file: IndexedEsdeMedia) {
  const key = [root.identity, file.romFileId, source.revision, source.playlist?.revision, file.path, file.revision]
  const digest = createHash('sha256').update(JSON.stringify(key)).digest('hex')
  return `${esdeFilePrefix}${digest}${path.posix.extname(file.path).toLowerCase()}`
}

export function isEsdeMediaExtension(kind: EsdeMedia['kind'], extension: string) {
  if (kind === 'manuals') {
    return extension === '.pdf'
  }
  if (kind === 'videos') {
    return extension === '.mp4' || extension === '.webm'
  }
  return ['.jpg', '.jpeg', '.png', '.webp'].includes(extension)
}

function validSignature(extension: string, bytes: Buffer) {
  switch (extension) {
    case '.jpg':
    case '.jpeg':
      return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
    case '.png':
      return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    case '.webp':
      return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    case '.mp4':
      return /^ftyp(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/u.test(bytes.toString('latin1', 4, 12))
    case '.webm':
      return bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && bytes.includes('webm')
    case '.pdf':
      return bytes.toString('latin1', 0, 5) === '%PDF-'
    default:
      return false
  }
}

export async function openEsdeMedia(
  root: MountedRoot,
  { path: relative, kind, revision }: { path: string; kind: EsdeMedia['kind']; revision?: string },
) {
  const file = await openMountedFile(root, relative)
  try {
    if (revision && revision !== file.revision) {
      throw new HTTPException(409, { message: 'ES-DE media changed; rescan the mounted library' })
    }
    const extension = path.posix.extname(relative).toLowerCase()
    const header = Buffer.alloc(256)
    const { bytesRead } = await file.handle.read(header, 0, header.length, 0)
    const info = await file.handle.stat({ bigint: true })
    if (
      Number(info.nlink) !== 1 ||
      getMountedFileRevision(info) !== file.revision ||
      !isEsdeMediaExtension(kind, extension) ||
      !validSignature(extension, header.subarray(0, bytesRead))
    ) {
      throw new Error('Invalid ES-DE media')
    }
    return file
  } catch (error) {
    await file.handle.close()
    throw error
  }
}

function getRange(headers: Headers | undefined, size: number, etag: string) {
  const range = headers?.get('Range')
  const condition = headers?.get('If-Range')
  if (!range || (condition && condition !== etag) || !/^bytes=/iu.test(range)) {
    return 'full'
  }
  const match = /^bytes=(?<first>\d*)-(?<last>\d*)$/iu.exec(range)?.groups
  if (!match || !(match.first || match.last)) {
    return 'unsatisfiable'
  }
  const start = match.first ? Number(match.first) : Math.max(0, size - Number(match.last))
  const end = match.first && match.last ? Math.min(size - 1, Number(match.last)) : size - 1
  return start <= end ? { end, start } : 'unsatisfiable'
}

export async function readEsdeMedia(
  root: MountedRoot,
  media: IndexedEsdeMedia,
  { assertCurrent, headers, signal }: { assertCurrent: () => void; headers?: Headers; signal?: AbortSignal },
): Promise<MountedReadResult> {
  try {
    const { handle, revision, size } = await openEsdeMedia(root, media)
    try {
      assertCurrent()
      const httpEtag = `"${revision}"`
      const mediaRange = getRange(headers, size, httpEtag)
      if (mediaRange === 'unsatisfiable') {
        await handle.close()
        return { body: new Blob().stream(), httpEtag, mediaRange, size }
      }
      const range = mediaRange === 'full' ? { end: size - 1, start: 0 } : mediaRange
      return { body: createMountedFileStream(handle, signal, range), httpEtag, mediaRange, size }
    } catch (error) {
      await handle.close()
      throw error
    }
  } catch (error) {
    if (error instanceof HTTPException) {
      throw error
    }
    throw new HTTPException(503, { cause: error, message: 'ES-DE media unavailable or unsafe; rescan required' })
  }
}
