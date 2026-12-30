import { attemptAsync } from 'es-toolkit'
import type { Nostalgist } from 'nostalgist'
import { mountedFilePrefix } from '#@/constants/mounted-library.ts'
import { platformMap } from '#@/constants/platform.ts'
import { cdnHost } from '#@/utils/isomorphic/cdn.ts'
import { getFileMd5 } from '#@/utils/isomorphic/misc.ts'
import { getFileUrl } from './file.ts'
import { maxWHDArchiveSize, readWHDArchive } from './puae-archive.ts'
import { installPuaeControls } from './puae-controls.ts'
import {
  getWHDInstall,
  maxWHDExecutableSize,
  prepareWHDHelper,
  PuaeBootError,
  puaeConfig,
  validatePuaeDisk,
} from './puae-media.ts'

interface Unpacker {
  callMain: (args: string[]) => number
  FS: {
    readFile: (name: string) => Uint8Array<ArrayBuffer>
    writeFile: (name: string, data: Uint8Array) => void
  }
}

async function runtimeAsset(path: string, integrity: string) {
  const response = await fetch(new URL(path, cdnHost), { integrity, referrerPolicy: 'no-referrer' })
  if (!response.ok) {
    throw new Error(`Failed to fetch PUAE runtime asset: ${response.status}`)
  }
  return await response.arrayBuffer()
}

async function openUnpacker(stdout?: (byte: number) => void) {
  const [script, wasmBinary] = await Promise.all([
    runtimeAsset('npm/7z-wasm@1.2.0/7zz.es6.js', 'sha256-8gEMuNc0yscpCisnJ4sw8rvNDTVPkAFztMrWt9Rqdno='),
    runtimeAsset('npm/7z-wasm@1.2.0/7zz.wasm', 'sha256-4Wxpl+LqqJV1wN0fMFB0vmKcP02HJGJE03/RnevIooU='),
  ])
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
  try {
    const {
      default: unpack,
    }: {
      default: (args: {
        locateFile: () => string
        stdout?: (byte: number) => void
        wasmBinary: ArrayBuffer
      }) => Promise<Unpacker>
    } = await import(/* @vite-ignore */ url)
    return await unpack({ locateFile: () => '7zz.wasm', stdout, wasmBinary })
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function extractPuaeCore() {
  const [archive, { callMain, FS }] = await Promise.all([
    runtimeAsset(
      'npm/@emulatorjs/core-puae@4.2.3/puae-wasm.data',
      'sha256-i1jXdiRMZQyHLcqvhpOi11/ZKlIZxyUM9b5fUXsR8bU=',
    ),
    openUnpacker(),
  ])
  FS.writeFile('core.7z', new Uint8Array(archive))
  if (callMain(['x', 'core.7z', 'puae_libretro.js', 'puae_libretro.wasm'])) {
    throw new Error('Could not unpack PUAE')
  }
  // Expose the same Emscripten entry and cleanup hooks Nostalgist uses for ES modules.
  const js = new TextDecoder()
    .decode(FS.readFile('puae_libretro.js'))
    .replace(
      'readyPromiseResolve(Module)',
      'readyPromiseResolve({ Module, AL, Browser, JSEvents, stackSave, stackRestore, exit: _emscripten_force_exit })',
    )
  const adapter =
    '\nexport function getEmscripten({ Module }) { Module.parent = Module.canvas; return EJS_Runtime(Module) }'
  return {
    js: new Blob([js, adapter], { type: 'text/javascript' }),
    wasm: new Blob([FS.readFile('puae_libretro.wasm')], { type: 'application/wasm' }),
  }
}

async function decodeLha(archive: Uint8Array, output: Uint8Array) {
  let written = 0
  // 7-Zip validates CRCs and emits file data in archive order. Never extract user paths.
  const { callMain, FS } = await openUnpacker((byte) => {
    if (written >= output.length) {
      throw new Error('LHA output exceeds declared size')
    }
    output[written] = byte
    written += 1
  })
  FS.writeFile('game.lha', archive)
  if (callMain(['x', '-tlzh', '-so', '-bso0', '-bsp0', '-bse0', 'game.lha']) || written !== output.length) {
    throw new Error('Invalid LHA data')
  }
}

async function fetchFile(url: string, limit: number) {
  const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' })
  if (!response.ok || !response.body) {
    throw new Error('Amiga file is unavailable')
  }
  let size = 0
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.length
        if (size > limit) {
          throw new RangeError('Amiga file exceeds size limit')
        }
        controller.enqueue(chunk)
      },
    }),
  )
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

interface PuaeSource {
  bioses: { fileId: string; fileName: string }[]
  rom: { fileContent: string; fileName: string }
}

async function getKickstarts(bioses: PuaeSource['bioses']) {
  const firmware = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const { md5, name } of platformMap.amiga.bioses || []) {
    const bios = bioses.find(({ fileName }) => fileName === name)
    if (md5 && bios) {
      const [, bytes] = await attemptAsync(() => fetchFile(getFileUrl(bios.fileId), 512 * 1024))
      if (bytes && (await getFileMd5(new Blob([bytes]))) === md5) {
        firmware.set(name, bytes)
      }
    }
  }
  return firmware
}

interface PuaeFileSystem {
  mkdirTree: (path: string) => void
  writeFile: (path: string, bytes: Uint8Array) => void
}

function writeDrive(fs: PuaeFileSystem, root: '/WHDGame' | '/WHDLoad', files: Map<string, Uint8Array>) {
  for (const [name, bytes] of files) {
    const path = `${root}/${name}`
    fs.mkdirTree(path.slice(0, path.lastIndexOf('/')))
    fs.writeFile(path, bytes)
  }
}

export async function preparePuaeMedia(
  options: Parameters<typeof Nostalgist.prepare>[0],
  { bioses, rom }: PuaeSource,
  playlist: boolean,
) {
  const whd = /\.(?:zip|lha)$/iu.test(rom.fileName)
  const firmware = await getKickstarts(bioses)
  const configured = {
    ...options,
    bios: [...firmware].map(([fileName, fileContent]) => ({ fileContent, fileName })),
    cache: { core: true, shader: true },
    retroarchCoreConfig: puaeConfig(options.retroarchCoreConfig, [...firmware.keys()], whd),
  }
  if (playlist) {
    return { options: configured }
  }
  const [error, media] = await attemptAsync(() =>
    fetchFile(rom.fileContent, whd ? maxWHDArchiveSize : 11 * 1024 * 1024),
  )
  if (!media) {
    if (error instanceof RangeError) {
      throw new PuaeBootError(whd ? 'error.amigaArchive' : 'error.amigaDisk')
    }
    throw error
  }
  if (!whd) {
    validatePuaeDisk(media)
    return { options: { ...configured, rom: { fileContent: media, fileName: 'disk.adf' } } }
  }

  const [, install] = await attemptAsync(async () =>
    getWHDInstall(await readWHDArchive(media, /\.lha$/iu.test(rom.fileName) ? decodeLha : undefined)),
  )
  if (!install) {
    throw new PuaeBootError('error.amigaArchive')
  }
  const source = await runtimeAsset(
    'gh/EmulatorJS/libretro-uae@2245d3443cc12447c2c36c591ec50d6ed934fe69/retrodep/WHDLoad_files.zip.c',
    'sha256-Y+v5aOM/Mi13AF2Ki9cy8kdFkeAj+RvLUW/EgREpjiQ=',
  )
  const bytes = new TextDecoder().decode(source).match(/0x[\da-f]{2}/gu) || []
  const helper = await readWHDArchive(Uint8Array.from(bytes, Number))
  const override = bioses.find(
    ({ fileId, fileName }) => fileName === 'WHDLoad' && fileId.startsWith(`${mountedFilePrefix}bios/`),
  )
  await prepareWHDHelper(helper, install, {
    firmware,
    kickstart: configured.retroarchCoreConfig.puae_kickstart,
    loadExecutable: override ? () => fetchFile(getFileUrl(override.fileId), maxWHDExecutableSize) : undefined,
  })

  // PUAE 2245d34 traps during automatic WHDLoad setup. Boot only our fixed drive config.
  const config = new Blob([
    'filesystem2=rw,WHDLoad:WHDLoad:"/WHDLoad/",5\n',
    'filesystem2=rw,WHDSaves:WHDSaves:"/WHDSaves/",-128\n',
    'filesystem2=rw,DH0:Game:"/WHDGame/",0\n',
  ])
  return {
    mount(fs: PuaeFileSystem) {
      writeDrive(fs, '/WHDLoad', helper)
      writeDrive(fs, '/WHDGame', install.files)
      fs.mkdirTree('/WHDSaves')
    },
    options: { ...configured, rom: { fileContent: config, fileName: 'WHDInstall.uae' } },
  }
}

export function startPuae(emulator: Nostalgist) {
  installPuaeControls(emulator)
}
