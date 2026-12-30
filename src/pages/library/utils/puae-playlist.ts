import { Nostalgist } from 'nostalgist'
import {
  isCompatiblePlaylistState,
  mountedAmigaMaxDiscs,
  type MountedPlaylist,
  type MountedPlaylistState,
} from '#@/constants/mounted-library.ts'
import { withPuaeControls } from './puae-controls.ts'
import { preparePuaeFloppy, resolvePuaeImage } from './puae-image.ts'
import { PuaeBootError } from './puae-media.ts'

const contentDirectory = '/home/web_user/retroarch/userdata/content'

function diskControl(emulator: Nostalgist, count: number) {
  const module = emulator.getEmscriptenModule()
  const { stackRestore, stackSave } = emulator.getEmscripten()
  if (
    !('cwrap' in module) ||
    typeof module.cwrap !== 'function' ||
    typeof stackSave !== 'function' ||
    typeof stackRestore !== 'function'
  ) {
    throw new Error('PUAE disk controls are unavailable')
  }
  const getCount: () => number = module.cwrap('get_disk_count', 'number', [])
  const getIndex: () => number = module.cwrap('get_current_disk', 'number', [])
  const setIndex: (index: number) => void = module.cwrap('set_current_disk', null, ['number'])

  function current() {
    const disc = getIndex() + 1
    if (getCount() !== count || !Number.isInteger(disc) || disc < 1 || disc > count) {
      throw new Error('PUAE did not confirm the mounted playlist')
    }
    return disc
  }

  function confirm(disc: number) {
    if (current() !== disc) {
      throw new Error('PUAE did not confirm the mounted disk')
    }
  }

  function insert(disc: number) {
    const stack = stackSave()
    try {
      setIndex(disc - 1)
    } finally {
      stackRestore(stack)
    }
  }

  function change(to: number) {
    const from = current()
    if (from === to) {
      return
    }
    try {
      insert(to)
    } catch (error) {
      // In 2245d34 the core and frontend disagree on path_parent_dir's return
      // type. Ejection traps in floppy_close_redirect *after* opening the tray.
      // Finish the same operation once, only with the original index intact.
      if (!(error instanceof WebAssembly.RuntimeError) || !/\bunreachable\b/iu.test(error.message)) {
        throw error
      }
      confirm(from)
      insert(to)
    }
    confirm(to)
  }
  return { change, confirm }
}

export async function preparePuaePlaylist(
  options: Parameters<typeof Nostalgist.prepare>[0],
  playlist: MountedPlaylist,
  {
    fetchDisc,
    lifecycle,
  }: {
    fetchDisc: (disc: number, method: 'GET' | 'HEAD') => Promise<Response>
    lifecycle: AbortController
  },
) {
  const { signal } = lifecycle
  if (playlist.discs.length < 2 || playlist.discs.length > mountedAmigaMaxDiscs) {
    throw new Error('Invalid number of Amiga playlist disks')
  }
  const names = playlist.discs.map(({ path }, index) => `disk-${index + 1}${/\.dms$/iu.test(path) ? '.dms' : '.adf'}`)
  const listeners = new Set<() => void>()
  let active: number | undefined
  let busy = false
  let started = false

  async function download(disc: number) {
    try {
      const image = await resolvePuaeImage(playlist.discs[disc - 1].path, () => fetchDisc(disc, 'GET'))
      const { bytes, extension } = await preparePuaeFloppy(image)
      signal.throwIfAborted()
      names[disc - 1] = `disk-${disc}${extension}`
      return bytes
    } catch (error) {
      if (error instanceof PuaeBootError) {
        throw new PuaeBootError('error.amigaPlaylistDisk', String(disc))
      }
      throw error
    }
  }

  const first = await download(1)
  const manifest = `${names.join('\n')}\n`
  const emulator = await Nostalgist.prepare(
    withPuaeControls({
      ...options,
      retroarchCoreConfig: {
        ...options.retroarchCoreConfig,
        puae_floppy_multidrive: 'disabled',
        puae_floppy_write_protection: 'enabled',
        puae_floppy_write_redirect: 'disabled',
      },
      rom: [
        { fileContent: new Blob([manifest]), fileName: 'game.m3u' },
        { fileContent: first, fileName: names[0] },
      ],
      state: undefined,
    }),
  )
  const disks = diskControl(emulator, names.length)

  async function exclusive<T>(operation: () => Promise<T>) {
    signal.throwIfAborted()
    if (busy) {
      throw new Error('Another playlist operation is in progress')
    }
    busy = true
    try {
      return await operation()
    } finally {
      busy = false
    }
  }

  function publish(disc: number | undefined) {
    active = disc
    emulator.getEmulatorOptions().multiDiscIndex = disc
    for (const listener of listeners) {
      listener()
    }
  }

  function confirmed() {
    if (!active) {
      throw new Error('No confirmed PUAE disk')
    }
    try {
      disks.confirm(active)
      return active
    } catch (error) {
      publish(undefined)
      throw error
    }
  }

  async function select(disc: number) {
    if (!Number.isInteger(disc) || disc < 1 || disc > names.length) {
      throw new Error('Invalid PUAE disk')
    }
    await fetchDisc(disc, 'HEAD')
    signal.throwIfAborted()
    confirmed()
    insert(disc)
  }

  function insert(disc: number) {
    try {
      disks.change(disc)
      publish(disc)
    } catch (error) {
      publish(undefined)
      throw error
    }
  }

  async function restore(url: string, state: MountedPlaylistState) {
    if (!isCompatiblePlaylistState(playlist, state)) {
      throw new Error('The saved state belongs to another playlist revision')
    }
    await select(state.disc)
    const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal })
    if (!response.ok) {
      throw new Error('Could not fetch playlist state')
    }
    await emulator.loadState(response)
    // PUAE's disk change is delayed by the emulated drive. A snapshot taken
    // before Resume contains the former DF0 path, which restoration reselects.
    insert(state.disc)
  }

  return {
    emulator,
    playlistPlayback: {
      close() {
        lifecycle.abort()
        listeners.clear()
      },
      getDisc: () => active,
      hasStarted: () => started,
      loadState: (url: string, state: MountedPlaylistState) => exclusive(() => restore(url, state)),
      playlist,
      saveState: () =>
        exclusive(async () => {
          const disc = confirmed()
          const result = await emulator.saveState()
          if (result.multiDiscIndex !== disc || confirmed() !== disc) {
            throw new Error('PUAE disk changed while saving')
          }
          return result
        }),
      select: (disc: number) => exclusive(() => select(disc)),
      start: (resume?: { state: MountedPlaylistState; url: string }) =>
        exclusive(async () => {
          await fetchDisc(1, 'HEAD')
          // PUAE drops missing images while parsing M3U. Stage every validated
          // floppy before launch, using only application-generated virtual names.
          const fs = emulator.getEmscriptenFS()
          for (let index = 1; index < names.length; index += 1) {
            const bytes = await download(index + 1)
            fs.writeFile(`${contentDirectory}/${names[index]}`, bytes)
          }
          // A ZIP may contain DMS, which must keep its suffix for PUAE's native decoder.
          const resolved = `${names.join('\n')}\n`
          if (resolved !== manifest) {
            fs.writeFile(`${contentDirectory}/game.m3u`, new TextEncoder().encode(resolved))
          }
          await emulator.start()
          disks.confirm(1)
          publish(1)
          if (resume) {
            await restore(resume.url, resume.state)
          }
          started = true
        }),
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  }
}
