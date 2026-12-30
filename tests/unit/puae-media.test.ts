import assert from 'node:assert/strict'
import { it } from 'node:test'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'
import { readWHDArchive } from '#@/pages/library/utils/puae-archive.ts'
import { getWHDInstall, prepareWHDHelper, puaeConfig, validatePuaeDisk } from '#@/pages/library/utils/puae-media.ts'
import { preparePuaeMedia } from '#@/pages/library/utils/puae.ts'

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

async function zip(files: Record<string, Uint8Array>, unixMode?: number) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { level: 0, useWebWorkers: false })
  for (const [name, bytes] of Object.entries(files)) {
    await writer.add(name, new Uint8ArrayReader(bytes), { unixMode })
  }
  return await writer.close()
}

await it('accepts non-DOS raw and extended ADFs and rejects truncated or inconsistent track tables', () => {
  for (const size of [880 * 1024, 1760 * 1024, 166 * 12 * 512, 162 * 22 * 528]) {
    validatePuaeDisk(new Uint8Array(size))
  }
  const old = Buffer.alloc(8 + 160 * 4 + 16)
  old.write('UAE--ADF')
  old.writeUInt16BE(16, 10)
  validatePuaeDisk(old)
  const modern = Buffer.alloc(12 + 12 + 16)
  modern.write('UAE-1ADF')
  modern.writeUInt16BE(1, 10)
  modern.writeUInt32BE(16, 16)
  modern.writeUInt32BE(128, 20)
  validatePuaeDisk(modern)
  modern.writeUInt32BE(129, 20)
  for (const invalid of [Buffer.alloc(1024), old.subarray(0, -1), modern, modern.subarray(0, 12)]) {
    assert.throws(() => validatePuaeDisk(invalid), { key: 'error.amigaDisk' })
  }
})

await it('selects matching Kickstarts and reports missing or corrupt explicit choices', async (t) => {
  const rom = { fileContent: '/game', fileName: 'Signal.adf' }
  const a500 = 'kick34005.A500'
  const a1200 = 'kick40068.A1200'
  assert.equal(puaeConfig({}, [a500, 'WHDLoad']).puae_kickstart, 'aros')
  assert.equal(puaeConfig({ puae_model: 'A500' }, [a1200, a500]).puae_kickstart, a500)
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
  const media = await zip({
    'Other/notes': Buffer.from('not part of the install'),
    'Outer/Inner/Custom name.Slave': original,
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
  assert.equal(result.options.retroarchCoreConfig.puae_use_whdload, 'disabled')
  assert.ok(!result.options.bios.length)
  assert.deepEqual(files.get('/WHDLoad/C/WHDLoad'), new Uint8Array(external))
  assert.deepEqual(files.get('/WHDGame/game.slave'), new Uint8Array(original))
  assert.deepEqual(files.get('/WHDGame/data/Part/1'), new Uint8Array(payload))
  assert.equal(new TextDecoder().decode(files.get('/WHDGame/load')), 'C:WHDLoad game.slave PRELOAD DATA=data\n')
  assert.ok(!files.has('/WHDGame/Load') && !files.has('/WHDGame/S/Startup-Sequence') && !files.has('/WHDGame/notes'))
  assert.deepEqual(media, copy)
})
