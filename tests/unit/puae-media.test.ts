import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { Nostalgist } from 'nostalgist'
import { puaeOptions } from '#@/constants/core-options/puae.ts'
import { platformMap } from '#@/constants/platform.ts'
import { prepareMountedPlaylist } from '#@/pages/library/utils/mounted-playlist.ts'
import { inflatePuaeGzip, readPuaeBytes, readWHDArchive } from '#@/pages/library/utils/puae-archive.ts'
import { getWHDInstall, prepareWHDHelper, puaeConfig, validatePuaeDisk } from '#@/pages/library/utils/puae-media.ts'
import { preparePuaeMedia } from '#@/pages/library/utils/puae.ts'
import { getRomGoodcodes } from '#@/utils/client/library.ts'
import { syntheticAmigaMedia } from '../e2e/fixtures/synthetic-amiga.ts'

function executable() {
  const bytes = Buffer.alloc(32 + 128 + 4)
  for (const [index, word] of [1011, 0, 1, 0, 0, 32, 1001, 32].entries()) {
    bytes.writeUInt32BE(word, index * 4)
  }
  bytes.writeUInt32BE(1010, bytes.length - 4)
  return bytes
}

function slave(directory = '', version = 17) {
  const bytes = executable()
  bytes.write('WHDLOADS', 36)
  bytes.writeUInt16BE(version, 44)
  bytes.writeUInt16BE(52, 56)
  if (directory) {
    bytes.writeUInt16BE(64, 58)
    bytes.write(directory, 96)
  }
  return bytes
}

function whdLoad(version: number) {
  const bytes = executable()
  bytes.write(`$VER: WHDLoad ${version}.0`, 32)
  return bytes
}

async function zip(files: Record<string, Uint8Array>, unixMode?: number, level = 0) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { level, useWebWorkers: false })
  for (const [name, bytes] of Object.entries(files)) {
    await writer.add(name, new Uint8ArrayReader(bytes), { unixMode })
  }
  return await writer.close()
}

function prepareFloppy(fileName: string) {
  const rom = { fileContent: '/disk', fileName }
  return preparePuaeMedia({ core: 'puae' }, { bioses: [], mountedPath: `amiga/${fileName}`, rom }, false)
}

await it('accepts non-DOS raw and extended ADFs and rejects truncated or inconsistent track tables', () => {
  for (const size of [880 * 1024, 1760 * 1024, 166 * 12 * 512, 162 * 22 * 528]) {
    validatePuaeDisk(new Uint8Array(size))
  }
  const old = Buffer.alloc(8 + 160 * 4 + 16)
  old.write('UAE--ADF')
  old.writeUInt16BE(16, 10)
  validatePuaeDisk(old)
  validatePuaeDisk(Buffer.concat([old, Buffer.alloc(513)]))
  const modern = Buffer.alloc(12 + 12 + 16)
  modern.write('UAE-1ADF')
  modern.writeUInt16BE(1, 10)
  modern.writeUInt32BE(16, 16)
  modern.writeUInt32BE(128, 20)
  validatePuaeDisk(modern)
  assert.throws(() => validatePuaeDisk(modern.subarray(0, -1)), { key: 'error.amigaDisk' })
  modern.writeUInt32BE(129, 20)
  for (const invalid of [Buffer.alloc(1024), old.subarray(0, -1), modern, modern.subarray(0, 12)]) {
    assert.throws(() => validatePuaeDisk(invalid), { key: 'error.amigaDisk' })
  }
})

await it('stages only complete ADF tracks from loose, zipped and gzip-repacked disks without changing the source', async (t) => {
  const disk = syntheticAmigaMedia.adf.create()
  const headerDisk = Buffer.alloc(162 * 11 * 528, 0x44)
  const extended = Buffer.alloc(12 + 12 + 16)
  extended.write('UAE-1ADF')
  extended.writeUInt16BE(1, 10)
  extended.writeUInt32BE(16, 16)
  extended.writeUInt32BE(128, 20)
  const padded = Buffer.concat([disk, Buffer.of(0xff)])
  const longTail = Buffer.concat([extended, Buffer.alloc(513, 0xac)])
  const repacked = gzipSync(await zip({ 'Nested/Part.ADF': padded, 'Readme.txt': Buffer.from('notes') }))
  let media: Uint8Array<ArrayBuffer>
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(media)))
  for (const [fileName, source, exact] of [
    ['Disk.adf', padded, disk],
    ['Drive.ADZ', gzipSync(Buffer.concat([headerDisk, Buffer.alloc(511, 0x17)])), headerDisk],
    ['Game.zip', await zip({ 'Game.adf': padded }), disk],
    ['Set.zip', await zip({ 'Set/Part.ADZ': gzipSync(longTail) }), extended],
    ['Repacked.adz', repacked, disk],
  ] as const) {
    media = source
    const original = Uint8Array.from(media)
    const { options } = await prepareFloppy(fileName)
    assert.deepEqual(options.rom, { fileContent: Uint8Array.from(exact), fileName: 'disk.adf' }, fileName)
    assert.deepEqual(Uint8Array.from(media), original)
  }
  for (media of [disk.subarray(0, -1), Buffer.concat([disk, Buffer.alloc(512)])]) {
    await assert.rejects(prepareFloppy('Disk.adf'), { key: 'error.amigaDisk' })
  }
})

await it('validates a single raw member and caps expansion before opening a gzip-wrapped ZIP', async (t) => {
  const disk = syntheticAmigaMedia.adf.create()
  const valid = await zip({ 'Disk.adf': disk })
  const corrupt = Buffer.from(valid)
  const offset = corrupt.indexOf(disk)
  assert.ok(offset > 0)
  corrupt[offset + 12] += 1
  const oversized = await zip(
    { 'Disk.adf': disk, 'notes.txt': Buffer.alloc(11 * 1024 * 1024, 'abcdefghi') },
    undefined,
    1,
  )
  assert.ok(oversized.length < 11 * 1024 * 1024)
  let media: Uint8Array<ArrayBuffer>
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(media)))
  for (const archive of [
    corrupt,
    oversized,
    await zip({ '../Disk.adf': disk }),
    await zip({ 'A.adf': disk, 'Other.HDF': disk }),
    await zip({ 'A.adf': disk, 'B.adf': disk }),
    await zip({ 'A.adf': disk, 'Game.slave': slave() }),
    await zip({ 'Only.hdf': disk }),
    await zip({ 'Nested.adz': gzipSync(disk) }),
    await zip({ 'Inner.zip': valid }),
  ]) {
    media = gzipSync(archive)
    await assert.rejects(prepareFloppy('Disk.adz'), { key: 'error.amigaDisk' })
  }
  media = await zip({ 'Nested.adz': gzipSync(valid) })
  await assert.rejects(prepareFloppy('Wrapped.zip'), { key: 'error.amigaDisk' })
})

await it('selects matching Kickstarts and reports missing or corrupt explicit choices', async (t) => {
  const rom = { fileContent: '/game', fileName: 'Signal.adf' }
  const a500 = 'kick34005.A500'
  const a1200 = 'kick40068.A1200'
  assert.equal(puaeConfig({}, [a500, 'WHDLoad']).puae_kickstart, a500)
  assert.equal(puaeConfig({ puae_model: 'A1200' }, [a500, 'WHDLoad']).puae_kickstart, 'aros')
  assert.equal(puaeConfig({ puae_model: 'A500' }, [a1200, a500]).puae_kickstart, a500)
  assert.throws(() => puaeConfig({ puae_kickstart: a1200, puae_model: 'A500' }, [a1200]), {
    key: 'error.amigaKickstart',
  })
  assert.equal(puaeConfig({ puae_kickstart: 'aros' }, [a1200]).puae_kickstart, 'aros')
  const selected = 'kick39106.A1200'
  assert.equal(puaeConfig({ puae_kickstart: selected }, [a1200, selected]).puae_kickstart, selected)
  const options = { core: 'puae', retroarchCoreConfig: { puae_kickstart: a1200 } }
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', (url) => {
    requests.push(String(url))
    return Promise.resolve(new Response('not a ROM'))
  })
  for (const bioses of [[], [{ fileId: 'mounted/bios/kick', fileName: a1200 }]]) {
    await assert.rejects(preparePuaeMedia(options, { bioses, rom }, false), {
      detail: a1200,
      key: 'error.amigaKickstart',
    })
  }
  assert.equal(requests.length, 1)
  assert.match(requests[0], /\/api\/v1\/files\/mounted%2Fbios%2Fkick$/u)
})

await it('classifies tagged ZIPs before choosing hardware and verified firmware across ES-DE roots', async (t) => {
  const disk = syntheticAmigaMedia.adf.create()
  const name = 'Signal v1.2 (1991)(Studio)[cr Team].ZIP'
  const media = await zip({
    '__MACOSX/._Other.adf': Buffer.from('not a disk'),
    'Readme.txt': Buffer.from('notes'),
    'Set/.hidden.slave': Buffer.from('not a slave'),
    'Set/Signal (1991)(Studio)[cr Team].AdF': disk,
    'Set/Signal.info': Buffer.from('icon'),
  })
  const original = Uint8Array.from(media)
  const a500 = 'kick34005.A500'
  const a600 = 'kick40063.A600'
  const a1200 = 'kick40068.A1200'
  const verified = [a500, a600, a1200]
  const pair = ['kick40060.CD32', 'kick40060.CD32.ext']
  const bioses = [...verified, ...pair, 'WHDLoad.prefs', 'WHDLoad'].map((fileName) => ({
    fileId: `mounted/bios/${fileName}`,
    fileName,
  }))
  for (const requirement of platformMap.amiga.bioses || []) {
    if (verified.includes(requirement.name)) {
      t.mock.property(requirement, 'md5', hash('md5', requirement.name))
    }
  }
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', (url) => {
    const id = decodeURIComponent(String(url)).split('/').at(-1) || ''
    requests.push(id)
    return Promise.resolve(new Response(url === '/game' ? media : id))
  })
  const rom = { fileContent: '/game', fileName: name }
  for (const [root, model, kickstart, settings] of [
    ['amiga', 'A500', a500, {}],
    ['Amiga500', 'A500', a500, { puae_model: 'auto' }],
    ['AMIGA600', 'A600', a600, {}],
    ['amiga1200', 'A1200', a1200, {}],
    ['amigacd32', 'A1200', a1200, {}],
    ['amiga/Extras (AGA)', 'A1200', a1200, {}],
    ['amiga/Other [A1200]', 'A1200', a1200, {}],
    ['amiga1200', 'A500', a500, { puae_model: 'A500' }],
    ['amiga', 'A600', a600, { puae_kickstart: a600 }],
  ] as const) {
    requests.length = 0
    const boot = await preparePuaeMedia(
      { core: 'puae', retroarchCoreConfig: settings, state: '/private' },
      { bioses, mountedPath: `${root}/Nested/${name}`, rom },
      false,
    )
    assert.deepEqual(requests, ['game', ...verified])
    assert.equal(boot.mount, undefined)
    assert.equal(boot.options.state, '/private')
    assert.equal(boot.options.retroarchCoreConfig.puae_model, model, root)
    assert.equal(boot.options.retroarchCoreConfig.puae_kickstart, kickstart, root)
    assert.deepEqual(boot.options.rom, { fileContent: Uint8Array.from(disk), fileName: 'disk.adf' })
  }
  assert.deepEqual(media, original)
  assert.equal(rom.fileName, name)
  const selector = puaeOptions.find((option) => option.name === 'puae_kickstart')
  assert.ok(selector && verified.every((file) => selector.options.includes(file)))
  assert.ok(!pair.some((file) => selector.options.includes(file)))
})

await it('rejects unsafe or ambiguous ZIPs, and never boots an ADF in place of an invalid slave', async (t) => {
  const disk = syntheticAmigaMedia.adf.create()
  const rom = { fileContent: '/game', fileName: 'Signal.zip' }
  let archive: Uint8Array<ArrayBuffer>
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(archive)))
  function prepare() {
    return preparePuaeMedia({ core: 'puae' }, { bioses: [], rom }, false)
  }
  const invalid: Record<string, Uint8Array>[] = [
    { '../out.adf': disk },
    { 'Notes.txt': Buffer.from('not a disk') },
    { 'Unsupported.ipf': disk },
    { 'A.adf': disk, 'B.ADF': disk },
    { 'A.adf': disk, 'Nested/B.HDF': disk },
    { 'A.adf': disk, 'Nested/B.ISO': disk },
  ]
  for (const files of invalid) {
    archive = await zip(files)
    await assert.rejects(prepare(), { key: 'error.amigaZip' })
  }
  archive = await zip({ 'data/Disk.adf': disk, 'Game.slave': Buffer.of(0) })
  await assert.rejects(prepare(), { key: 'error.amigaArchive' })
  archive = await zip({ 'Incomplete.adf': disk.subarray(0, -1) })
  await assert.rejects(prepare(), { key: 'error.amigaDisk' })
})

await it('stages gzip ADZ as validated ADF and rejects unbounded, corrupt or mislabelled images', async (t) => {
  const disk = syntheticAmigaMedia.adf.create()
  const compressed = gzipSync(disk)
  let media: Uint8Array<ArrayBuffer> = compressed
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(media)))
  for (const fileName of ['Test.ADZ', 'Backup.zip']) {
    media = fileName.endsWith('.zip') ? await zip({ 'Set/Test.aDz': compressed }) : compressed
    const { options } = await prepareFloppy(fileName)
    assert.deepEqual(options.rom, { fileContent: Uint8Array.from(disk), fileName: 'disk.adf' })
    assert.equal(options.retroarchCoreConfig.puae_model, 'A500')
    assert.equal(options.retroarchCoreConfig.puae_kickstart, 'aros')
  }
  const crc = Buffer.from(compressed)
  crc[crc.length - 8] += 1
  const tooShort = Buffer.from(compressed)
  tooShort.writeUInt32LE(512, tooShort.length - 4)
  for (media of [crc, tooShort, compressed.subarray(0, -1), disk, gzipSync(disk.subarray(0, -1))]) {
    await assert.rejects(prepareFloppy('Test.adz'), { key: 'error.amigaDisk' })
  }
  media = Buffer.concat([compressed], disk.length)
  await assert.rejects(prepareFloppy('Test.adf'), { key: 'error.amigaDisk' })
  await assert.rejects(inflatePuaeGzip(compressed, disk.length - 1), RangeError)
  const response = new Response(disk, { headers: { 'content-length': '1' } })
  await assert.rejects(readPuaeBytes(response, disk.length - 1), RangeError)
})

await it('keeps DMS native and checks complete tracks, headers and packed data before launching', async (t) => {
  const complete = syntheticAmigaMedia.dms.create()
  let media = complete
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(media)))
  const { options } = await prepareFloppy('Test.DMS')
  assert.deepEqual(options.rom, { fileContent: Uint8Array.from(complete), fileName: 'disk.dms' })
  for (const offset of [54, 56 + 18, 56 + 20 + 42]) {
    media = Buffer.from(complete)
    media[offset] += 1
    await assert.rejects(prepareFloppy('Test.DMS'), { key: 'error.amigaDMS' })
  }
  media = complete.subarray(0, -1)
  await assert.rejects(prepareFloppy('Test.DMS'), { key: 'error.amigaDMS' })
})

await it('stages up to 20 mixed Amiga members in M3U order using revision-bound URLs and verified DF0 selection', async (t) => {
  t.mock.property(process, 'env', { BASE_URL: '/retro/games' })
  const disk = syntheticAmigaMedia.adf.create()
  const dms = syntheticAmigaMedia.dms.create()
  const members = Array.from({ length: 20 }, (_, index) => {
    disk[2048] = index + 1
    return { bytes: Uint8Array.from(gzipSync(disk)), extension: 'ADZ' }
  })
  disk[2048] = 1
  members[0] = { bytes: await zip({ 'Nested/Part.ADF': disk }), extension: 'ZIP' }
  disk[2048] = 3
  members[2] = { bytes: gzipSync(await zip({ 'Part.adf': Buffer.concat([disk, Buffer.of(1)]) })), extension: 'ADZ' }
  disk[2048] = 2
  members[1] = { bytes: disk, extension: 'adf' }
  members[19] = { bytes: await zip({ 'Nested/Last.DMS': dms }), extension: 'zip' }
  const playlist = {
    discs: members.map(({ extension }, index) => ({
      path: `amiga600/Set.m3u/Part ${20 - index}.${extension}`,
      revision: String(index),
    })),
    revision: 'c'.repeat(64),
  }
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    const request = new URL(url, 'https://example.test')
    const disc = Number(request.pathname.split('/').at(-1))
    assert.equal(request.pathname, `/retro/games/api/v1/roms/my%2Fid/discs/${disc}`)
    assert.equal(request.search, `?revision=${playlist.revision}`)
    assert.equal(init.credentials, 'same-origin')
    requests.push(`${init.method} ${disc}`)
    return Promise.resolve(new Response(init.method === 'GET' ? members[disc - 1].bytes : null))
  })
  const files = new Map<string, Uint8Array>()
  const prefix = '/home/web_user/retroarch/userdata/content/'
  const options = { multiDiscIndex: 0 }
  let current = 0
  t.mock.method(Nostalgist, 'prepare', async ({ rom, state, retroarchCoreConfig }) => {
    assert.equal(state, undefined)
    assert.equal(retroarchCoreConfig.puae_floppy_multidrive, 'disabled')
    assert.equal(retroarchCoreConfig.puae_floppy_write_protection, 'enabled')
    files.set(prefix + rom[0].fileName, new Uint8Array(await rom[0].fileContent.arrayBuffer()))
    files.set(prefix + rom[1].fileName, rom[1].fileContent)
    const controls = {
      get_current_disk: () => current,
      get_disk_count: () => members.length,
      set_current_disk(index: number) {
        current = index
      },
    }
    return {
      getEmscripten: () => ({ stackRestore: (stack) => assert.equal(stack, 1), stackSave: () => 1 }),
      getEmscriptenFS: () => ({ writeFile: (path, bytes) => files.set(path, bytes) }),
      getEmscriptenModule: () => ({ cwrap: (name) => controls[name] }),
      getEmulatorOptions: () => options,
      saveState: () => Promise.resolve({ multiDiscIndex: current + 1 }),
      start() {
        assert.equal(files.size, members.length + 1)
      },
    }
  })
  const settings = { core: 'puae', state: '/private' }
  await assert.rejects(
    prepareMountedPlaylist(settings, 'my/id', { ...playlist, discs: [...playlist.discs, playlist.discs[0]] }),
    /number of Amiga playlist disks/u,
  )
  const { playlistPlayback } = await prepareMountedPlaylist(settings, 'my/id', playlist)
  assert.deepEqual(requests, ['GET 1'])
  await playlistPlayback.start()
  const manifest = new TextDecoder().decode(files.get(`${prefix}game.m3u`))
  const expected = Array.from({ length: 19 }, (_, index) => `disk-${index + 1}.adf`)
  assert.equal(manifest, [...expected, 'disk-20.dms', ''].join('\n'))
  for (const [index, name] of expected.entries()) {
    assert.equal(files.get(prefix + name)?.[2048], index + 1)
  }
  assert.deepEqual(files.get(`${prefix}disk-20.dms`), Uint8Array.from(dms))
  await playlistPlayback.select(20)
  assert.equal(requests.at(-1), 'HEAD 20')
  assert.equal(playlistPlayback.getDisc(), 20)
  const saved = await playlistPlayback.saveState()
  assert.equal(saved.multiDiscIndex, 20)
  await assert.rejects(playlistPlayback.loadState('/private', { disc: 20, revision: 'old' }), /revision/u)
  playlistPlayback.close()
  members[0] = { bytes: await zip({ 'A.adf': disk, 'B.adf': disk }), extension: 'zip' }
  await assert.rejects(prepareMountedPlaylist(settings, 'my/id', playlist), {
    detail: '1',
    key: 'error.amigaPlaylistDisk',
  })
})

await it('strips Amiga tags and a single extension without rewriting versions, paths or manual titles', () => {
  const tagged = getRomGoodcodes({ fileName: 'Polar Signal (1992)(Demo Studio)[cr Group].zip', platform: 'amiga' })
  assert.equal(tagged.rom, 'Polar Signal')
  assert.ok(!tagged.codes.version?.demo)
  for (const [fileName, expected] of [
    ['Folder/Example.ADF', 'Example'],
    ['Signal v1.2 (1991)(Studio)[cr Team].ZIP', 'Signal v1.2'],
    ['Game.m3u/Game.m3u', 'Game'],
    ['Amiga - Hardfiles - HDF/Some.Title v1.2.HDZ', 'Some.Title v1.2'],
  ]) {
    const rom = { fileName, platform: 'amiga' }
    assert.equal(getRomGoodcodes(rom).rom, expected)
    assert.equal(rom.fileName, fileName)
    const gameName = 'My edition (custom) v2.3'
    assert.equal(getRomGoodcodes({ ...rom, gameName }).rom, gameName)
  }
})

await it('rejects unsafe names, links, path collisions and CRC failures before mounting ZIP files', async () => {
  const data = Buffer.from('unique payload')
  for (const archive of [
    await zip({ '../escape': data }),
    await zip({ 'DH0:load': data }),
    await zip({ '%2e%2e/payload': data }),
    await zip({ 'Box/data/a': data, 'Box/Data/b': data }),
    await zip({ 'Box/data': data, 'Box/data/file': data }),
    await zip({ link: data }, 0o12_0777),
  ]) {
    await assert.rejects(readWHDArchive(archive))
  }
  const corrupt = Buffer.from(await zip({ nested: data }))
  corrupt[corrupt.indexOf(data)] = 0
  await assert.rejects(readWHDArchive(corrupt), /CRC/u)
})

await it('rejects unusable or ambiguous installs without excluding self-contained WHDLoad slaves', async () => {
  const valid = slave()
  const files = new Map([['Example/Signal.slave', valid]])
  const standalone = getWHDInstall(files)
  assert.equal(standalone.files.get('game.slave'), valid)
  assert.equal(new TextDecoder().decode(standalone.files.get('load')), 'C:WHDLoad game.slave PRELOAD\n')
  for (const archive of [
    await zip({ 'Signal.adf': Buffer.alloc(1024) }),
    await zip({ 'Bad.slave': Buffer.from('not an executable') }),
    await zip({ 'A.slave': valid, 'B.slave': valid }),
    await zip({ 'Game/A.slave': valid, 'Game/Install': Buffer.from('installer'), 'Game/Tool': Buffer.from('helper') }),
    await zip({ 'A.slave': slave('data'), 'data/empty': Buffer.alloc(0), 'data/ReadMe': Buffer.from('docs') }),
  ]) {
    await assert.rejects(async () => getWHDInstall(await readWHDArchive(archive)), /slave|installation|executable/u)
  }
})

function lhaEntry(folder: string, mode = 0o10_0644) {
  const path = Buffer.from(folder.replaceAll('/', '\u00FF'), 'latin1')
  const name = 'Disk.1'
  const data = Buffer.from('123456789')
  const extra = Buffer.alloc(path.length + 8)
  extra[0] = 2
  path.copy(extra, 1)
  extra.writeUInt16LE(5, path.length + 1)
  extra[path.length + 3] = 0x50
  extra.writeUInt16LE(mode, path.length + 4)
  const header = Buffer.alloc(27 + name.length)
  header[0] = header.length - 2
  header.write('-lh0-', 2)
  header.writeUInt32LE(extra.length + data.length, 7)
  header.writeUInt32LE(data.length, 11)
  header[20] = 1
  header[21] = name.length
  header.write(name, 22)
  header.writeUInt16LE(0xbb_3d, 22 + name.length)
  header.write('U', 24 + name.length)
  header.writeUInt16LE(path.length + 3, 25 + name.length)
  for (const byte of header.subarray(2)) {
    header[1] += byte
  }
  return Buffer.concat([header, extra, data, Buffer.alloc(1)])
}

await it('bounds LHA data and validates level-1 directories and modes before decoding', async () => {
  let calls = 0
  function decode(_archive: Uint8Array, output: Uint8Array) {
    calls += 1
    output.set(Buffer.from('123456789'))
    return Promise.resolve()
  }
  const valid = lhaEntry('Outer/Inner/')
  const files = await readWHDArchive(valid, decode)
  assert.deepEqual([...files.keys()], ['Outer/Inner/Disk.1'])
  assert.equal(new TextDecoder().decode(files.get('Outer/Inner/Disk.1')), '123456789')
  const huge = Buffer.from(valid)
  huge.write('-lh6-', 2)
  huge.writeUInt32LE(129 * 1024 * 1024, 11)
  for (const bad of [huge, valid.subarray(0, -2), lhaEntry('../'), lhaEntry('Game/', 0o12_0777)]) {
    await assert.rejects(readWHDArchive(bad, decode))
  }
  assert.equal(calls, 1)
})

await it('checks helper files, the slave’s Kickstart and its required WHDLoad version', async () => {
  const name = 'kick34005.A500'
  const game = slave('', 19)
  game.writeUInt16BE(80, 74)
  game.write(name, 112)
  const install = getWHDInstall(new Map([['Signal.slave', game]]))
  const helper = new Map([
    ['C/WHDLoad', whdLoad(18)],
    [`Devs/Kickstarts/${name}.RTB`, Buffer.of(1)],
    ['S/Startup-Sequence', Buffer.from('Execute DH0:load')],
  ])
  const newer = whdLoad(21)
  const options = { firmware: new Map(), kickstart: 'kick40068.A1200', loadExecutable: () => Promise.resolve(newer) }
  await assert.rejects(prepareWHDHelper(new Map(), install, options), /Invalid WHDLoad helper/u)
  for (const program of [undefined, Buffer.from('not an executable'), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    const loadExecutable = program ? () => Promise.resolve(program) : undefined
    await assert.rejects(prepareWHDHelper(helper, install, { ...options, loadExecutable }), {
      detail: '19',
      key: 'error.amigaWHDLoad',
    })
  }
  await assert.rejects(prepareWHDHelper(helper, install, options), { detail: name, key: 'error.amigaKickstart' })
  const supplied = Buffer.of(2)
  options.firmware.set(name, supplied)
  await prepareWHDHelper(helper, install, options)
  assert.equal(helper.get('C/WHDLoad'), newer)
  assert.equal(helper.get(`Devs/Kickstarts/${name}`), supplied)
})

await it('keeps stock WHDLoad on AROS where possible and blocks incompatible 20+ upgrades', async () => {
  const stock = whdLoad(18)
  const helper = new Map([
    ['C/WHDLoad', stock],
    ['S/Startup-Sequence', Buffer.from('Execute DH0:load')],
  ])
  const options = { firmware: new Map(), kickstart: 'aros', loadExecutable: () => Promise.resolve(whdLoad(21)) }
  await prepareWHDHelper(helper, getWHDInstall(new Map([['Legacy.slave', slave()]])), options)
  assert.equal(helper.get('C/WHDLoad'), stock)
  const install = getWHDInstall(new Map([['New.slave', slave('', 19)]]))
  await assert.rejects(prepareWHDHelper(helper, install, options), { detail: '19', key: 'error.amigaWHDLoadAROS' })
})

await it('uses fixed drives, keeps nested game bytes and ignores launch scripts and uploaded tools', async (t) => {
  const original = slave('data', 19)
  const payload = Buffer.from('signal')
  const disk = syntheticAmigaMedia.adf.create()
  const media = await zip({
    'Other/notes': Buffer.from('not part of the install'),
    'Outer/Inner/Custom name.Slave': original,
    'Outer/Inner/data/Disk.ADF': disk,
    'Outer/Inner/data/Part/1': payload,
    'Outer/Inner/Load': Buffer.from('untrusted'),
    'Outer/Inner/S/Startup-Sequence': Buffer.from('untrusted'),
  })
  const copy = new Uint8Array(media)
  const stock = whdLoad(18)
  const external = whdLoad(19)
  const helper = await zip({ 'C/WHDLoad': stock, 'S/Startup-Sequence': Buffer.from('Execute DH0:load') })
  const rom = { fileContent: '/game', fileName: 'Install.ZIP' }
  const mounted = 'mounted/bios/whd'
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url === rom.fileContent) {
      return Promise.resolve(new Response(media))
    }
    if (String(url).endsWith('/files/mounted%2Fbios%2Fwhd')) {
      return Promise.resolve(new Response(external))
    }
    assert.match(String(url), /\/WHDLoad_files\.zip\.c$/u)
    assert.match(init.integrity, /^sha256-/u)
    return Promise.resolve(new Response([...helper].map((byte) => `0x${byte.toString(16).padStart(2, '0')}`).join(',')))
  })
  function prepare(fileId: string) {
    return preparePuaeMedia({ core: 'puae' }, { bioses: [{ fileId, fileName: 'WHDLoad' }], rom }, false)
  }
  await assert.rejects(prepare('bioses/amiga/upload'), { key: 'error.amigaWHDLoadAROS' })
  const result = await prepare(mounted)
  assert.ok(result.mount)
  const files = new Map<string, Uint8Array>()
  const dirs = new Set<string>()
  result.mount({
    mkdirTree(path) {
      dirs.add(path)
    },
    writeFile(path, bytes) {
      files.set(path, bytes)
    },
  })
  assert.ok(dirs.has('/WHDSaves'))
  assert.ok(dirs.has('/WHDGame/data/Part'))
  const config = result.options.rom
  assert.ok(config && typeof config === 'object' && 'fileContent' in config && config.fileContent instanceof Blob)
  assert.equal(config.fileName, 'WHDInstall.uae')
  const drives = await config.fileContent.text()
  assert.match(drives, /^filesystem2=rw,DH0:Game:"\/WHDGame\/",0$/mu)
  assert.doesNotMatch(drives, /Custom name|Install\.ZIP/u)
  assert.equal(result.options.retroarchCoreConfig.puae_kickstart, 'aros')
  assert.equal(result.options.retroarchCoreConfig.puae_model, 'A1200')
  assert.equal(result.options.retroarchCoreConfig.puae_use_whdload, 'disabled')
  assert.ok(!result.options.bios.length)
  assert.deepEqual(files.get('/WHDLoad/C/WHDLoad'), new Uint8Array(external))
  assert.deepEqual(files.get('/WHDGame/game.slave'), new Uint8Array(original))
  assert.deepEqual(files.get('/WHDGame/data/Part/1'), new Uint8Array(payload))
  assert.deepEqual(files.get('/WHDGame/data/Disk.ADF'), new Uint8Array(disk))
  assert.equal(new TextDecoder().decode(files.get('/WHDGame/load')), 'C:WHDLoad game.slave PRELOAD DATA=data\n')
  assert.ok(!files.has('/WHDGame/Load') && !files.has('/WHDGame/S/Startup-Sequence') && !files.has('/WHDGame/notes'))
  assert.deepEqual(media, copy)
})
