import { type FileEntry, Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import type { Nostalgist } from 'nostalgist'
import { platformMap } from '#@/constants/platform.ts'
import { cdnHost } from '#@/utils/isomorphic/cdn.ts'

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

export async function extractPuaeCore() {
  // The standard RetroArch web distribution omits PUAE. Unpack only the pinned
  // non-threaded core, never a player's archive, using 7-Zip's in-memory FS.
  const [archive, script, wasmBinary] = await Promise.all([
    runtimeAsset(
      'npm/@emulatorjs/core-puae@4.2.3/puae-wasm.data',
      'sha256-i1jXdiRMZQyHLcqvhpOi11/ZKlIZxyUM9b5fUXsR8bU=',
    ),
    runtimeAsset('npm/7z-wasm@1.2.0/7zz.es6.js', 'sha256-8gEMuNc0yscpCisnJ4sw8rvNDTVPkAFztMrWt9Rqdno='),
    runtimeAsset('npm/7z-wasm@1.2.0/7zz.wasm', 'sha256-4Wxpl+LqqJV1wN0fMFB0vmKcP02HJGJE03/RnevIooU='),
  ])
  const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }))
  try {
    const {
      default: unpack,
    }: {
      default: (args: { locateFile: () => string; wasmBinary: ArrayBuffer }) => Promise<Unpacker>
    } = await import(/* @vite-ignore */ url)
    const { callMain, FS } = await unpack({ locateFile: () => '7zz.wasm', wasmBinary })
    FS.writeFile('core.7z', new Uint8Array(archive))
    if (callMain(['x', 'core.7z', 'puae_libretro.js', 'puae_libretro.wasm'])) {
      throw new Error('Could not unpack PUAE')
    }
    // Expose the same Emscripten entry and cleanup hooks Nostalgist uses for ES modules.
    const js = new TextDecoder()
      .decode(FS.readFile('puae_libretro.js'))
      .replace(
        'readyPromiseResolve(Module)',
        'readyPromiseResolve({ Module, AL, Browser, JSEvents, exit: _emscripten_force_exit })',
      )
    const adapter =
      '\nexport function getEmscripten({ Module }) { Module.parent = Module.canvas; return EJS_Runtime(Module) }'
    return {
      js: new Blob([js, adapter], { type: 'text/javascript' }),
      wasm: new Blob([FS.readFile('puae_libretro.wasm')], { type: 'application/wasm' }),
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function puaeConfig(settings: Record<string, string> = {}, hasBios = false) {
  return {
    puae_autoloadfastforward: 'enabled',
    puae_joyport: 'mouse',
    puae_model: 'A1200',
    puae_use_whdload: 'files',
    ...settings,
    puae_kickstart: hasBios ? settings.puae_kickstart || 'auto' : 'aros',
  }
}

async function mountZip(emulator: Nostalgist, archive: Uint8Array, root: '/WHDGame' | '/WHDLoad') {
  const fs = emulator.getEmscriptenFS()
  const reader = new ZipReader(new Uint8ArrayReader(archive))
  try {
    const entries: { entry: FileEntry; name: string }[] = []
    let expandedSize = 0
    for await (const entry of reader.getEntriesGenerator()) {
      if (entry.directory) {
        continue
      }
      const name = entry.filename.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '')
      expandedSize += entry.uncompressedSize
      if (
        entry.encrypted ||
        entry.symlink ||
        entries.length >= 4096 ||
        expandedSize > 128 * 1024 * 1024 ||
        name.includes('\0') ||
        name.split('/').some((part) => !part || part === '.' || part === '..')
      ) {
        throw new Error('Invalid WHDLoad archive')
      }
      entries.push({ entry, name })
    }
    const slave = entries.find(({ name }) => /\.slave$/iu.test(name))
    if (root === '/WHDGame' && !slave) {
      throw new Error('No installed WHDLoad game found')
    }
    const folder = slave ? slave.name.slice(0, slave.name.lastIndexOf('/') + 1) : ''
    let data = false
    let load = false
    for (const { entry, name } of entries) {
      if (!name.startsWith(folder)) {
        continue
      }
      const path = name.slice(folder.length)
      const file = `${root}/${path}`
      fs.mkdirTree(file.slice(0, file.lastIndexOf('/')))
      fs.writeFile(file, await entry.getData(new Uint8ArrayWriter(), { checkCrc32: true }))
      data ||= /^data\//iu.test(path)
      load ||= /^load$/iu.test(path)
    }
    if (slave && !load) {
      fs.writeFile('/WHDGame/game.slave', fs.readFile(`/WHDGame/${slave.name.slice(folder.length)}`))
      fs.writeFile('/WHDGame/load', `C:WHDLoad game.slave PRELOAD${data ? ' DATA=data' : ''}\n`)
    }
  } finally {
    await reader.close()
  }
}

export async function preparePuaeMedia(emulator: Nostalgist) {
  const [rom] = emulator.getEmulatorOptions().rom
  const extension = rom.extension.toLowerCase()
  if (extension !== '.zip' && extension !== '.lha') {
    return
  }
  // PUAE 2245d34 traps in its automatic WHDLoad setup. Mount the original
  // installation and the core's helper in this session's virtual filesystem.
  const fs = emulator.getEmscriptenFS()
  if (extension === '.zip') {
    await mountZip(emulator, await rom.getUint8Array(), '/WHDGame')
  } else {
    fs.writeFile('/WHDGame.lha', await rom.getUint8Array())
  }
  const source = await runtimeAsset(
    'gh/EmulatorJS/libretro-uae@2245d3443cc12447c2c36c591ec50d6ed934fe69/retrodep/WHDLoad_files.zip.c',
    'sha256-Y+v5aOM/Mi13AF2Ki9cy8kdFkeAj+RvLUW/EgREpjiQ=',
  )
  const bytes = new TextDecoder().decode(source).match(/0x[\da-f]{2}/gu) || []
  await mountZip(emulator, Uint8Array.from(bytes, Number), '/WHDLoad')
  for (const { name } of platformMap.amiga.bioses || []) {
    const file = `/home/web_user/retroarch/userdata/system/${name}`
    if (fs.analyzePath(file).exists) {
      fs.writeFile(`/WHDLoad/Devs/Kickstarts/${name}`, fs.readFile(file))
    }
  }
  fs.mkdirTree('/WHDSaves')
  const config = `/home/web_user/retroarch/userdata/content/${rom.baseName}.uae`
  fs.writeFile(
    config,
    [
      'filesystem2=rw,WHDLoad:WHDLoad:"/WHDLoad/",5',
      'filesystem2=rw,WHDSaves:WHDSaves:"/WHDSaves/",-128',
      extension === '.zip' ? 'filesystem2=rw,DH0:Game:"/WHDGame/",0' : 'filesystem2=ro,DH0:Game:"/WHDGame.lha",0',
      '',
    ].join('\n'),
  )
  Object.assign(emulator.getEmscriptenModule(), { arguments: [config] })
}

export function startPuae(emulator: Nostalgist) {
  const module = emulator.getEmscriptenModule()
  if (!('cwrap' in module) || typeof module.cwrap !== 'function') {
    throw new Error('PUAE controls are unavailable')
  }
  const setKeyboard = module.cwrap('ejs_set_keyboard_enabled', null, ['number'])
  const setRunning = module.cwrap('toggleMainLoop', null, ['number'])
  setKeyboard(1)
  Object.assign(module, {
    _cmd_reset: module.cwrap('system_restart', null, []),
    _cmd_toggle_pause() {
      setRunning(emulator.getStatus() === 'paused' ? 1 : 0)
    },
  })
}
