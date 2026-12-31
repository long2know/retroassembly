import { getMountedCatalogPlatform } from '#@/constants/mounted-library.ts'
import { amigaCD32Bioses, amigaCDTVBioses, platformMap } from '#@/constants/platform.ts'

type BootErrorKey =
  | 'error.amigaArchive'
  | 'error.amigaCD32'
  | 'error.amigaCD32Firmware'
  | 'error.amigaCDTV'
  | 'error.amigaCDTVFirmware'
  | 'error.amigaDisk'
  | 'error.amigaDMS'
  | 'error.amigaHardfile'
  | 'error.amigaKickstart'
  | 'error.amigaPlaylistDisk'
  | 'error.amigaWHDLoad'
  | 'error.amigaWHDLoadAROS'
  | 'error.amigaZip'

export class PuaeBootError extends Error {
  readonly key: BootErrorKey
  readonly detail: string

  constructor(key: BootErrorKey, detail = '') {
    super(key)
    this.name = 'PuaeBootError'
    this.key = key
    this.detail = detail
  }
}

const kickstarts = new Map([
  ['A500', ['kick34005.A500', 'kick33180.A500', 'kick37175.A500', 'kick40063.A600']],
  ['A500PLUS', ['kick37175.A500', 'kick40063.A600']],
  ['A600', ['kick37350.A600', 'kick40063.A600']],
  ['A1200', ['kick40068.A1200', 'kick39106.A1200']],
  ['A4030', ['kick40068.A4000']],
])

const opticalProfiles = {
  amigacd32: {
    bioses: amigaCD32Bioses,
    firmwareError: 'error.amigaCD32Firmware',
    imageError: 'error.amigaCD32',
    model: 'CD32',
  },
  cdtv: {
    bioses: amigaCDTVBioses,
    firmwareError: 'error.amigaCDTVFirmware',
    imageError: 'error.amigaCDTV',
    model: 'CDTV',
  },
} as const

export function getPuaeDiscProfile(mountedPath?: string) {
  const system = getMountedCatalogPlatform('amiga', mountedPath)
  if (system !== 'amigacd32' && system !== 'cdtv') {
    throw new PuaeBootError('error.amigaCD32')
  }
  return opticalProfiles[system]
}

interface PuaeProfile {
  kind: 'cd' | 'floppy' | 'hardfile' | 'whd'
  mountedPath?: string
  name: string
}

const defaultProfile: PuaeProfile = { kind: 'floppy', name: '' }

function automaticModel({ kind, mountedPath = '', name }: PuaeProfile, selected: string) {
  if (selected === 'kick37175.A500') {
    return 'A500PLUS'
  }
  if (selected.endsWith('.A4000')) {
    return 'A4030'
  }
  if (selected !== 'auto' && selected !== 'aros') {
    return selected.split('.')[1]
  }
  const system = mountedPath.split('/', 1)[0].toLowerCase()
  if (system === 'amigacd32' || system === 'amiga1200') {
    return 'A1200'
  }
  if (system === 'amiga600') {
    return 'A600'
  }
  // The core sees only fixed virtual filenames, not ES-DE roots or original model tags.
  const tags = `${mountedPath} ${name}`
  if (/(?:^|[^\da-z])(?:aga|a(?:miga)?[ _-]?1200)(?:$|[^\da-z])/iu.test(tags)) {
    return 'A1200'
  }
  if (/(?:^|[^\da-z])a(?:miga)?[ _-]?600(?:$|[^\da-z])/iu.test(tags)) {
    return 'A600'
  }
  return kind === 'floppy' ? 'A500' : 'A1200'
}

export function puaeConfig(
  settings: Record<string, string> = {},
  available: string[] = [],
  profile: PuaeProfile = defaultProfile,
) {
  const selected = settings.puae_kickstart || 'auto'
  const requested = settings.puae_model || 'auto'
  const disc = profile.kind === 'cd' ? getPuaeDiscProfile(profile.mountedPath) : undefined
  if (
    disc &&
    (selected !== 'auto' ||
      (requested !== 'auto' && requested !== disc.model) ||
      disc.bioses.some(({ name }) => !available.includes(name)))
  ) {
    throw new PuaeBootError(disc.firmwareError)
  }
  const model = disc?.model ?? (requested === 'auto' ? automaticModel(profile, selected) : requested)
  const compatible = kickstarts.get(model) ?? []
  const candidates = compatible.filter(
    (name) => available.includes(name) && (profile.kind === 'floppy' || !/^kick3[34]/u.test(name)),
  )
  if (selected !== 'auto' && selected !== 'aros' && !candidates.includes(selected)) {
    throw new PuaeBootError('error.amigaKickstart', selected)
  }
  return {
    puae_autoloadfastforward: 'enabled',
    puae_joyport: 'mouse',
    puae_physical_keyboard_pass_through: 'enabled',
    puae_physicalmouse: 'enabled',
    ...settings,
    puae_kickstart: selected === 'auto' && !disc ? candidates[0] || 'aros' : selected,
    puae_mapper_reset: 'RETROK_F11',
    puae_model: model,
    puae_use_whdload: 'disabled',
  }
}

export function validatePuaeDisk(bytes: Uint8Array) {
  const invalid = new PuaeBootError('error.amigaDisk')
  const magic = new TextDecoder().decode(bytes.subarray(0, 8))
  const modern = magic === 'UAE-1ADF'
  if (!modern && magic !== 'UAE--ADF') {
    if (
      /^(?:DMS!|MComprHD|RDSK)/u.test(magic) ||
      magic.startsWith('PK\u0003\u0004') ||
      (bytes[0] === 0x1f && bytes[1] === 0x8b)
    ) {
      throw invalid
    }
    // PUAE uses exact lengths to distinguish DD, HD, DiskSpare and sector headers.
    for (const size of [11 * 512, 22 * 512, 12 * 512, 24 * 512, 11 * 528, 22 * 528]) {
      const tracks = Math.floor(bytes.length / size)
      if (bytes.length % size < 512 && [160, 162, 164, 166].includes(tracks)) {
        return tracks * size
      }
    }
    throw invalid
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 12) {
    throw invalid
  }
  const tracks = modern ? view.getUint16(10) : 160
  const start = modern ? 12 : 8
  const stride = modern ? 12 : 4
  const end = start + tracks * stride
  if (!tracks || tracks > 166 || end > bytes.length) {
    throw invalid
  }
  let length = 0
  for (let offset = start; offset < end; offset += stride) {
    const size = modern ? view.getUint32(offset + 4) : view.getUint16(offset + 2)
    if (modern && (size > 65_535 || size % 2 || view.getUint32(offset + 8) > size * 8)) {
      throw invalid
    }
    length += size
  }
  if (!length || end + length > bytes.length) {
    throw invalid
  }
  return end + length
}

function executableCode(bytes: Uint8Array, singleHunk: boolean) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const hunks = bytes.length >= 12 ? view.getUint32(8) : 0
  const offset = 20 + 4 * hunks
  const length = offset + 8 <= bytes.length ? view.getUint32(offset + 4) * 4 : 0
  if (
    !length ||
    offset + 8 + length + 4 > bytes.length ||
    view.getUint32(0) !== 1011 ||
    view.getUint32(4) !== 0 ||
    !hunks ||
    (singleHunk && hunks !== 1) ||
    view.getUint32(12) !== 0 ||
    view.getUint32(16) !== hunks - 1 ||
    view.getUint32(offset) !== 1001
  ) {
    throw new Error('Invalid AmigaDOS executable')
  }
  return bytes.subarray(offset + 8, offset + 8 + length)
}

function slaveHeader(bytes: Uint8Array) {
  const code = executableCode(bytes, true)
  const view = new DataView(code.buffer, code.byteOffset, code.byteLength)
  const text = new TextDecoder('latin1')
  const version = view.getUint16(12)
  const loader = view.getUint16(24)
  if (
    !version ||
    text.decode(code.subarray(4, 12)) !== 'WHDLOADS' ||
    loader < 30 ||
    loader % 2 ||
    loader >= code.length
  ) {
    throw new Error('Invalid WHDLoad slave')
  }
  function stringAt(offset: number) {
    const end = code.indexOf(0, offset)
    if (offset < 30 || end < offset || end - offset > 512) {
      throw new Error('Invalid WHDLoad slave string')
    }
    return text.decode(code.subarray(offset, end))
  }
  const currentDir = view.getUint16(26)
  const directory = currentDir ? stringAt(currentDir).toLowerCase().replace(/\/$/u, '') : ''
  const kick = version >= 16 ? view.getUint16(42) : 0
  const required: string[] = []
  if (kick) {
    // A CRC of -1 selects a list of alternative (CRC, name offset) pairs.
    if (view.getUint16(48) === 0xff_ff) {
      for (let offset = kick; view.getUint16(offset); offset += 4) {
        if (required.length >= 16) {
          throw new Error('Invalid WHDLoad Kickstart table')
        }
        required.push(stringAt(view.getUint16(offset + 2)))
      }
    } else {
      required.push(stringAt(kick))
    }
    if (!required.length || required.some((name) => !/^kick\d{5}\.A\d{3,4}$/iu.test(name))) {
      throw new Error('Invalid WHDLoad Kickstart name')
    }
  }
  return { directory, required, version }
}

export function puaeArchiveNames(archive: Map<string, Uint8Array>) {
  return [...archive.keys()].filter((name) => !/(?:^|\/)(?:\.|__MACOSX\/)/iu.test(name))
}

export function getWHDInstall(archive: Map<string, Uint8Array>) {
  const names = puaeArchiveNames(archive)
  const slaves = names.filter((name) => /\.slave$/iu.test(name))
  const slave = archive.get(slaves[0])
  if (slaves.length !== 1 || !slave) {
    throw new Error('Expected one installed WHDLoad slave')
  }
  const { directory, required, version } = slaveHeader(slave)
  const folder = slaves[0].slice(0, slaves[0].lastIndexOf('/') + 1)
  const files = new Map<string, Uint8Array>()
  let data = false
  let payload = false
  let disk = false
  for (const name of names) {
    const bytes = archive.get(name)
    if (!bytes || !name.startsWith(folder) || name === slaves[0]) {
      continue
    }
    const path = name.slice(folder.length)
    // The helper executes these before its picker. Never run an archive's launch script.
    if (/^(?:load|s\/startup-sequence|game\.slave)(?:\/|$)/iu.test(path)) {
      continue
    }
    files.set(path, bytes)
    if (
      !bytes.length ||
      /(?:^|\/)(?:install|read[ ._-]?me|manual|history)|\.(?:info|txt|doc|guide|islave|imager|nfo)$/iu.test(path)
    ) {
      continue
    }
    data ||= /^data\//iu.test(path)
    disk ||= /^disk[._ -]?\d+(?:\/|$)/iu.test(path)
    payload ||= path.toLowerCase().startsWith(`${directory}/`)
  }
  const installer = names.some((path) => /(?:^|\/)install[^/]*$/iu.test(path))
  if ((directory && !payload) || (installer && !data && !disk && !payload)) {
    throw new Error('Incomplete WHDLoad installation')
  }
  files.set('game.slave', slave)
  const load =
    data && (!directory || directory === 'data')
      ? 'C:WHDLoad game.slave PRELOAD DATA=data\n'
      : 'C:WHDLoad game.slave PRELOAD\n'
  files.set('load', new TextEncoder().encode(load))
  return { files, required, version }
}

export const maxWHDExecutableSize = 2 * 1024 * 1024

function whdLoadVersion(program: Uint8Array) {
  if (program.length > maxWHDExecutableSize) {
    throw new Error('Oversized WHDLoad executable')
  }
  executableCode(program, false)
  const version = /\$VER: WHDLoad (?<major>\d{1,3})\./u.exec(new TextDecoder('latin1').decode(program))?.groups?.major
  if (!version) {
    throw new Error('Missing WHDLoad version')
  }
  return Number(version)
}

export async function prepareWHDHelper(
  helper: Map<string, Uint8Array>,
  install: ReturnType<typeof getWHDInstall>,
  {
    firmware,
    kickstart,
    loadExecutable,
  }: { firmware: Map<string, Uint8Array>; kickstart: string; loadExecutable?: () => Promise<Uint8Array> },
) {
  const stock = helper.get('C/WHDLoad')
  const startup = helper.get('S/Startup-Sequence')
  if (!stock?.length || !startup?.length || !new TextDecoder().decode(startup).includes('Execute DH0:load')) {
    throw new Error('Invalid WHDLoad helper')
  }
  const aros = kickstart === 'aros'
  let program = stock
  let version = whdLoadVersion(stock)
  try {
    // The pinned AROS predates the WHDLoad 20+ display fix (aros-development-team/AROS#1174).
    if (loadExecutable && (!aros || install.version > version)) {
      program = await loadExecutable()
      version = whdLoadVersion(program)
    }
    if (version < install.version || (aros && version >= 20)) {
      throw new Error('Incompatible WHDLoad version')
    }
  } catch {
    throw new PuaeBootError(aros ? 'error.amigaWHDLoadAROS' : 'error.amigaWHDLoad', String(install.version))
  }
  const ready = new Set<string>()
  for (const { name, md5 } of platformMap.amiga.bioses || []) {
    const rom = firmware.get(name)
    const path = `Devs/Kickstarts/${name}`
    if (md5 && rom && helper.get(`${path}.RTB`)?.length) {
      helper.set(path, rom)
      ready.add(name.toLowerCase())
    }
  }
  if (install.required.length && !install.required.some((name) => ready.has(name.toLowerCase()))) {
    throw new PuaeBootError('error.amigaKickstart', install.required.join(' / '))
  }
  helper.set('C/WHDLoad', program)
}
