import { delay } from 'es-toolkit'
import type { Nostalgist } from 'nostalgist'
import { getKeyNameFromCode } from './keyboard.ts'

type Options = Parameters<typeof Nostalgist.prepare>[0]

const pendingLoads = new WeakMap<Nostalgist, (success: boolean) => void>()

export function withPuaeControls(options: Options): Options {
  let emulator: Nostalgist | undefined
  return {
    ...options,
    onLaunch(instance) {
      emulator = instance
      return options.onLaunch?.(instance)
    },
    onLog(log) {
      options.onLog?.(log)
      if (!emulator) {
        return
      }
      if (log.source === 'core' && log.message === 'State restored') {
        pendingLoads.get(emulator)?.(true)
      } else if (log.message.startsWith('[State]: Failed to load')) {
        pendingLoads.get(emulator)?.(false)
      }
    },
    respondToGlobalEvents: false,
    retroarchConfig: {
      ...options.retroarchConfig,
      libretro_log_level: 1,
      log_verbosity: true,
    },
  }
}

function getHooks(emulator: Nostalgist) {
  const module = emulator.getEmscriptenModule()
  if (!('cwrap' in module) || typeof module.cwrap !== 'function') {
    throw new Error('PUAE controls are unavailable')
  }
  return {
    frame: module.cwrap('get_current_frame_count', 'number', []),
    input: module.cwrap('simulate_input', null, ['number', 'number', 'number']),
    keyboard: module.cwrap('ejs_set_keyboard_enabled', null, ['number']),
    load: module.cwrap('load_state', 'number', ['string', 'number']),
    run: module.cwrap('toggleMainLoop', null, ['number']),
    save: module.cwrap('save_state_info', 'string', []),
    screenshot: module.cwrap('cmd_take_screenshot', null, []),
  }
}

function installSnapshots(emulator: Nostalgist, hooks: ReturnType<typeof getHooks>, signal: AbortSignal) {
  const module = emulator.getEmscriptenModule()
  const core = emulator.getEmulator()
  const fs = emulator.getEmscriptenFS()
  const thumbnail = '/screenshot.png'
  const snapshot = '/game.state'
  let saving = false

  core.screenshot = async function screenshot() {
    if (fs.analyzePath(thumbnail).exists) {
      fs.unlink(thumbnail)
    }
    hooks.screenshot()
    if (emulator.getStatus() === 'paused') {
      // EJS services pending screenshots before its pause check. Wake the
      // callback, not the guest, so thumbnails match the frozen frame.
      hooks.run(1)
      hooks.run(0)
    }
    const deadline = performance.now() + 5000
    while (!fs.analyzePath(thumbnail).exists) {
      signal.throwIfAborted()
      if (performance.now() > deadline) {
        throw new Error('PUAE did not produce a screenshot')
      }
      await delay(20)
    }
    const image = new Blob([fs.readFile(thumbnail)], { type: 'image/png' })
    fs.unlink(thumbnail)
    return image
  }

  core.saveState = async function saveState() {
    signal.throwIfAborted()
    if (saving || pendingLoads.has(emulator) || hooks.frame() < 2) {
      throw new Error('PUAE is not ready to save')
    }
    // The EJS build disables RetroArch's file-based SAVE_STATE command.
    // save_state_info returns size|address|success, valid until the next save.
    const result: string = hooks.save()
    const [size, offset, ok] = result.split('|').map(Number)
    if (
      ok !== 1 ||
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(offset) ||
      size <= 0 ||
      offset <= 0 ||
      !('HEAPU8' in module) ||
      !(module.HEAPU8 instanceof Uint8Array) ||
      offset + size > module.HEAPU8.length
    ) {
      throw new Error('PUAE could not serialize the running machine')
    }
    const state = new Blob([module.HEAPU8.slice(offset, offset + size)], { type: 'application/octet-stream' })
    const { multiDiscIndex } = emulator.getEmulatorOptions()
    saving = true
    try {
      return { multiDiscIndex, state, thumbnail: await core.screenshot() }
    } finally {
      saving = false
    }
  }

  core.loadState = async function loadState(file) {
    const bytes = await file.getUint8Array()
    signal.throwIfAborted()
    if (saving || pendingLoads.has(emulator) || !bytes.length) {
      throw new Error('PUAE is not ready to load')
    }
    const paused = emulator.getStatus() === 'paused'
    const ready = Promise.withResolvers<boolean>()
    function fail() {
      ready.resolve(false)
    }
    fs.writeFile(snapshot, bytes)
    pendingLoads.set(emulator, ready.resolve)
    const timer = setTimeout(fail, 10_000)
    signal.addEventListener('abort', fail, { once: true })
    try {
      // load_state only enqueues a task and echoes its second argument.
      // Wait for PUAE itself to confirm deserialization.
      hooks.load(snapshot, 0)
      if (paused) {
        hooks.run(1)
      }
      if (!(await ready.promise)) {
        throw new Error('PUAE did not confirm the restored state')
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      pendingLoads.delete(emulator)
      if (!signal.aborted) {
        if (paused) {
          hooks.run(0)
        }
        fs.unlink(snapshot)
      }
    }
  }
}

const buttons = ['b', 'y', 'select', 'start', 'up', 'down', 'left', 'right', 'a', 'x', 'l', 'r', 'l2', 'r2', 'l3', 'r3']

function installInput(emulator: Nostalgist, hooks: ReturnType<typeof getHooks>, signal: AbortSignal) {
  const canvas = emulator.getCanvas()
  const core = emulator.getEmulator()
  const { retroarchConfig, retroarchCoreConfig } = emulator.getEmulatorOptions()
  const useJoystick = retroarchCoreConfig.puae_joyport === 'joystick'
  const keys = new Map<string, number>()
  const gamepad = buttons.map((button, index) => {
    const binding = `input_player1_${button === 'l' || button === 'r' ? `${button}1` : button}`
    const key = retroarchConfig[binding]
    if (useJoystick && key && key !== 'f11') {
      keys.set(key, index)
    }
    return Number(retroarchConfig[`${binding}_btn`])
  })
  const hardware = new Set<number>()
  const virtual = new Set<number>()
  const mapped = new Set<number>()
  const active = new Set<number>()
  let resetFrame: number | undefined
  const heldKeys = new Set<string>()

  function sync() {
    if (!hardware.size && !mapped.size && !virtual.size && !active.size) {
      return
    }
    for (const index of buttons.keys()) {
      const down = hardware.has(index) || virtual.has(index) || mapped.has(index)
      if (down !== active.has(index)) {
        hooks.input(0, index, Number(down))
        if (down) {
          active.add(index)
        } else {
          active.delete(index)
        }
      }
    }
  }

  function handleKey(event: KeyboardEvent) {
    if (event.isTrusted && event.code === 'F11') {
      event.stopImmediatePropagation()
      return
    }
    const key = getKeyNameFromCode(event.code)
    const index = key ? keys.get(key) : undefined
    const down = event.type === 'keydown'
    if (index !== undefined) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (down) {
        mapped.add(index)
      } else {
        mapped.delete(index)
      }
      sync()
    } else if (down) {
      heldKeys.add(event.code)
    } else {
      heldKeys.delete(event.code)
    }
  }

  function dispatchKey(code: string, down: boolean) {
    canvas.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { bubbles: true, code, key: code }))
  }

  function release() {
    hardware.clear()
    virtual.clear()
    mapped.clear()
    sync()
    for (const code of heldKeys) {
      dispatchKey(code, false)
    }
    resetFrame = undefined
  }

  function poll() {
    if (emulator.getStatus() === 'running') {
      const pad = navigator.getGamepads?.()[0]
      hardware.clear()
      if (pad?.connected && document.hasFocus()) {
        for (const [index, button] of gamepad.entries()) {
          if (pad.buttons[button]?.pressed) {
            hardware.add(index)
          }
        }
        if (Math.abs(pad.axes[0]) > 0.5) {
          hardware.add(pad.axes[0] < 0 ? 6 : 7)
        }
        if (Math.abs(pad.axes[1]) > 0.5) {
          hardware.add(pad.axes[1] < 0 ? 4 : 5)
        }
      }
      sync()
      if (resetFrame !== undefined && hooks.frame() > resetFrame) {
        dispatchKey('F11', false)
        resetFrame = undefined
      }
    }
    animation = requestAnimationFrame(poll)
  }

  // EJS 4.2.3 accepts simulated pads alongside keyboard events. Re-enabling
  // the keyboard on each event would clear all held RetroPad buttons.
  hooks.keyboard(1)
  for (const type of ['keydown', 'keyup'] as const) {
    canvas.addEventListener(type, handleKey, { capture: true, signal })
  }
  canvas.addEventListener('contextmenu', (event) => event.preventDefault(), { signal })
  canvas.addEventListener('pointerdown', (event) => canvas.setPointerCapture(event.pointerId), { signal })
  globalThis.addEventListener('blur', release, { signal })
  let animation = requestAnimationFrame(poll)
  signal.addEventListener('abort', () => cancelAnimationFrame(animation), { once: true })
  core.pressDown = function pressDown(button) {
    const index = buttons.indexOf(button)
    if (index !== -1 && emulator.getStatus() === 'running') {
      virtual.add(index)
      sync()
    }
  }
  core.pressUp = function pressUp(button) {
    const index = buttons.indexOf(button)
    if (index !== -1 && !signal.aborted) {
      virtual.delete(index)
      sync()
    }
  }
  Object.assign(emulator.getEmscriptenModule(), {
    _cmd_reset() {
      // system_restart hangs the pinned build. PUAE's mapped soft reset
      // (Ctrl-Amiga-Amiga) also keeps the selected floppy in DF0.
      release()
      resetFrame = hooks.frame()
      dispatchKey('F11', true)
    },
    _cmd_toggle_pause() {
      const resume = emulator.getStatus() === 'paused'
      if (!resume) {
        release()
      }
      hooks.keyboard(resume ? 1 : 0)
      hooks.run(resume ? 1 : 0)
    },
  })
}

export function installPuaeControls(emulator: Nostalgist) {
  const hooks = getHooks(emulator)
  const core = emulator.getEmulator()
  const close = core.exit.bind(core)
  const lifecycle = new AbortController()
  core.exit = function exit(code) {
    lifecycle.abort()
    close(code)
  }
  installSnapshots(emulator, hooks, lifecycle.signal)
  installInput(emulator, hooks, lifecycle.signal)
}
