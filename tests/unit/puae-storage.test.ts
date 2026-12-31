import assert from 'node:assert/strict'
import { it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { PuaeBootError, puaeConfig } from '#@/pages/library/utils/puae-media.ts'
import { maxPuaeHardfileSize, preparePuaeStorage } from '#@/pages/library/utils/puae-storage.ts'
import { preparePuaeMedia } from '#@/pages/library/utils/puae.ts'
import {
  installedHardfile,
  syntheticAmigaHardfile,
  syntheticAmigaHardfileMedia,
  syntheticAmigaRdb,
} from '../e2e/fixtures/synthetic-amiga-hardfile.ts'
import { syntheticAmigaMedia, whdSlave } from '../e2e/fixtures/synthetic-amiga.ts'
import { createSyntheticPsxChd } from '../e2e/fixtures/synthetic-psx.ts'

const firmware = new Map<string, Uint8Array<ArrayBuffer>>()
const hardfileError = { key: 'error.amigaHardfile' }

await it('boots original OFS and FFS startup files from tagged ZIP, RDB and HDZ without fetching a helper', async (t) => {
  const source = new Map<string, Uint8Array<ArrayBuffer>>()
  t.mock.method(globalThis, 'fetch', (url) => {
    const bytes = source.get(url)
    assert.ok(bytes, `Unexpected download: ${url}`)
    return Promise.resolve(new Response(bytes))
  })
  for (const { color, create, fileName } of syntheticAmigaHardfileMedia) {
    if (create === installedHardfile) {
      continue
    }
    const bytes = await create()
    const original = Uint8Array.from(bytes)
    const fileContent = `/mounted/${color}`
    source.set(fileContent, bytes)
    const boot = await preparePuaeMedia(
      { core: 'puae', state: '/private-state' },
      { bioses: [], mountedPath: `amiga/${fileName}`, rom: { fileContent, fileName } },
      false,
    )
    const { rom, retroarchCoreConfig } = boot.options
    assert.equal(boot.options.state, '/private-state')
    assert.equal(retroarchCoreConfig.puae_use_whdload, 'disabled')
    assert.equal(retroarchCoreConfig.puae_model, 'A1200')
    assert.ok(rom && typeof rom === 'object' && 'fileContent' in rom && rom.fileContent instanceof Blob)
    assert.equal(rom.fileName, 'Hardfile.uae')
    assert.equal(await rom.fileContent.text(), 'filesystem2=rw,DH0:Hardfile:"/Hardfile/",0\n')
    assert.ok(boot.mount)
    const files = new Map<string, Buffer>()
    const directories = new Set<string>()
    boot.mount({
      mkdirTree(path) {
        directories.add(path)
      },
      writeFile(path, data) {
        assert.ok(directories.has(path.slice(0, path.lastIndexOf('/'))))
        files.set(path, Buffer.from(data))
      },
    })
    assert.equal(files.has('/Hardfile/Unused.slave'), fileName.endsWith('.hdz'))
    assert.equal(files.get('/Hardfile/S/Startup-Sequence')?.toString(), 'SYS:Beacon\n')
    const program = files.get('/Hardfile/Beacon')
    assert.ok(program)
    assert.equal(program.readUInt32BE(0), 1011)
    assert.equal(program.readUInt16BE(58), Number.parseInt(color, 16))
    assert.equal(program.readUInt32BE(program.length - 4), 1010)
    assert.deepEqual(Uint8Array.from(bytes), original)
  }
})

function prepareDisk(bytes: Uint8Array<ArrayBuffer>, extension: '.hdf' | '.hdz' = '.hdf') {
  return preparePuaeStorage({ core: 'puae' }, { bytes, extension, firmware })
}

await it('uses complete OFS, FFS and RDB sectors despite partial tails but never pads missing sectors', async () => {
  const flat = syntheticAmigaHardfile('abc')
  const odd = syntheticAmigaHardfile('abc', true).subarray(0, -512)
  // The shorter volume has the same root, but no longer advertises block 2047 as free.
  const bitmap = odd.subarray(1025 * 512)
  bitmap.writeUInt32BE(0x1f_ff_ff_ff, 256)
  bitmap.writeUInt32BE((bitmap.readUInt32BE(0) + 0x20_00_00_00) % 2 ** 32, 0)
  const rdb = syntheticAmigaRdb()
  for (const [image, tail] of [
    [flat, 1],
    [odd, 13],
    [rdb, 511],
  ] as const) {
    const bytes = Buffer.concat([image, Buffer.alloc(tail, 0x6a)])
    const copy = Buffer.from(bytes)
    for (const disk of [await prepareDisk(bytes), await prepareDisk(gzipSync(bytes), '.hdz')]) {
      const files = new Map<string, Uint8Array>()
      assert.ok(disk.mount)
      disk.mount({
        mkdirTree: (path) => assert.ok(path.startsWith('/Hardfile')),
        writeFile: (path, data) => files.set(path, data),
      })
      assert.equal(new TextDecoder().decode(files.get('/Hardfile/S/Startup-Sequence')), 'SYS:Beacon\n')
    }
    assert.deepEqual(bytes, copy)
  }
  // Move Startup-Sequence to the last block so a missing byte there is lost
  // file data, not an indistinguishable tail in unreferenced space.
  const last = flat.length / 512 - 1
  flat.copyWithin(last * 512, 1028 * 512, 1029 * 512)
  editBlock(flat, 1027, (file) => {
    file.writeUInt32BE(last, 16)
    file.writeUInt32BE(last, 308)
  })
  const complete = await prepareDisk(flat)
  assert.ok(complete.mount)
  for (const image of [flat, rdb]) {
    const truncated = image.subarray(0, -1)
    await assert.rejects(prepareDisk(truncated), hardfileError)
    await assert.rejects(prepareDisk(gzipSync(truncated), '.hdz'), hardfileError)
  }
})

// Keep the checksum valid so mutations exercise traversal, not just the checksum guard.
function editBlock(disk: Buffer<ArrayBuffer>, id: number, edit: (block: Buffer) => void) {
  const block = disk.subarray(id * 512, (id + 1) * 512)
  edit(block)
  const checksum = id === 1 ? 8 : 20
  block.writeUInt32BE(0, checksum)
  let sum = 0
  for (let offset = 0; offset < block.length; offset += 4) {
    sum += block.readUInt32BE(offset)
  }
  block.writeUInt32BE((2 ** 32 - (sum % 2 ** 32)) % 2 ** 32, checksum)
  return disk
}

await it('rejects broken geometry, bad checksums, loops, unsafe names, links and unbootable data disks', async () => {
  const raw = syntheticAmigaHardfile('e75')
  const corrupt = Buffer.from(raw)
  corrupt[1028 * 512 + 24] = 0
  for (const bytes of [
    Buffer.alloc(raw.length),
    raw.subarray(0, -1024),
    corrupt,
    editBlock(syntheticAmigaRdb(), 1, (part) => part.writeUInt32BE(66, 168)),
    editBlock(syntheticAmigaRdb(), 1, (part) => part.writeUInt32BE(0, 20)),
    editBlock(syntheticAmigaRdb(), 1, (part) => part.writeUInt32BE(1, 16)),
    editBlock(Buffer.from(raw), 1026, (dir) => dir.write('X', 433)),
    editBlock(Buffer.from(raw), 1029, (file) => file.writeUInt32BE(1029, 496)),
    editBlock(Buffer.from(raw), 1029, (file) => file.writeUInt32BE(1029, 504)),
    editBlock(Buffer.from(raw), 1029, (file) => file.writeUInt32BE(0xff_ff_ff_ff, 324)),
    editBlock(Buffer.from(raw), 1029, (file) => file.writeUInt32BE(3, 508)),
    editBlock(Buffer.from(raw), 1029, (file) => file.write('../out', 433)),
    editBlock(Buffer.from(raw), 1029, (file) => file.write('DH0:on', 433)),
    editBlock(Buffer.from(raw), 1029, (file) => file.write(String.raw`a\path`, 433)),
    editBlock(syntheticAmigaHardfile('6ae', true), 1029, (file) => file.writeUInt32BE(1030, 304)),
  ]) {
    await assert.rejects(prepareDisk(bytes), hardfileError)
  }
})

await it('routes only a complete installed game through the verified WHDLoad path and preserves helper errors', async () => {
  const bytes = await installedHardfile()
  const problem = new PuaeBootError('error.amigaKickstart', 'kick34005.A500')
  await assert.rejects(
    preparePuaeStorage(
      { core: 'puae' },
      {
        bytes,
        extension: '.hdf',
        firmware,
        prepareInstall(install) {
          assert.equal(install.version, 17)
          assert.deepEqual(install.files.get('game.slave'), Uint8Array.from(whdSlave()))
          assert.deepEqual(install.files.get('data/hue.bin'), Uint8Array.of(0x09, 0xd2))
          assert.equal(new TextDecoder().decode(install.files.get('load')), 'C:WHDLoad game.slave PRELOAD DATA=data\n')
          throw problem
        },
      },
    ),
    problem,
  )
  const incomplete = editBlock(bytes, 1026, (dir) => dir.write('else', 433))
  await assert.rejects(
    preparePuaeStorage(
      { core: 'puae' },
      {
        bytes: incomplete,
        extension: '.hdf',
        firmware,
        prepareInstall() {
          assert.fail('Incomplete install reached the WHDLoad helper')
        },
      },
    ),
    hardfileError,
  )
})

await it('rejects oversized downloads and corrupt, truncated or falsely sized HDZ streams', async (t) => {
  const disk = syntheticAmigaHardfile('abc')
  const compressed = gzipSync(disk)
  const badCrc = Buffer.from(compressed)
  badCrc[badCrc.length - 8] += 1
  const oversized = Buffer.from(compressed)
  oversized.writeUInt32LE(maxPuaeHardfileSize + 1, oversized.length - 4)
  const short = Buffer.from(compressed)
  short.writeUInt32LE(512, short.length - 4)
  for (const bytes of [disk, badCrc, oversized, short, compressed.subarray(0, -5)]) {
    await assert.rejects(prepareDisk(bytes, '.hdz'), hardfileError)
  }
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(new Response(disk, { headers: { 'content-length': String(maxPuaeHardfileSize + 1) } })),
  )
  const rom = { fileContent: '/mounted', fileName: 'Game.hdf' }
  await assert.rejects(preparePuaeMedia({ core: 'puae' }, { bioses: [], rom }, false), hardfileError)
})

await it('prepares a standalone ISO or CHD only after both CD32 firmware records are verified', async () => {
  // Stand-ins at the already-verified boundary. No firmware or assertion of guest CD32 boot.
  const pair = new Map([
    ['kick40060.CD32', Uint8Array.of(1)],
    ['kick40060.CD32.ext', Uint8Array.of(2)],
  ])
  const mountedPath = 'amigacd32/Disc'
  const options = {
    bios: [...pair].map(([fileName, fileContent]) => ({ fileContent, fileName })),
    core: 'puae',
    retroarchCoreConfig: puaeConfig({}, [...pair.keys()], { kind: 'cd', mountedPath, name: 'Disc' }),
  }
  const iso = syntheticAmigaMedia.cd32.create()
  const chd = createSyntheticPsxChd(1)
  // CHD metadata is byte-addressed, not padded to the logical CD sector size.
  const metadata = chd.readBigUInt64BE(48)
  const oddChd = Buffer.concat([chd, Buffer.alloc(21)])
  oddChd.writeBigUInt64BE(BigInt(chd.length), Number(metadata) + 8)
  oddChd.write('TEST', chd.length)
  oddChd.writeUInt32BE(5, chd.length + 4)
  oddChd.write('note', chd.length + 16)
  for (const [extension, bytes] of [
    ['.iso', iso],
    ['.chd', chd],
    ['.chd', oddChd],
  ] as const) {
    const source = { bytes, extension, firmware: pair, mountedPath }
    const { options: ready, mount } = await preparePuaeStorage(options, source)
    assert.equal(mount, undefined)
    assert.equal(ready.rom.fileName, `Disc${extension}`)
    assert.equal(ready.rom.fileContent, bytes)
    assert.equal(ready.retroarchCoreConfig.puae_model, 'CD32')
    assert.equal(ready.retroarchCoreConfig.puae_kickstart, 'auto')
    assert.deepEqual(
      ready.bios.map(({ fileName }) => fileName),
      ['kick40060.CD32', 'kick40060.CD32.ext'],
    )
    for (const entry of pair) {
      await assert.rejects(preparePuaeStorage(options, { ...source, firmware: new Map([entry]) }), {
        key: 'error.amigaCD32Firmware',
      })
    }
  }
  const child = Buffer.from(chd)
  child[104] = 1
  const unknown = Buffer.from(chd)
  unknown.write('cdzs', 16)
  const loop = Buffer.from(chd)
  loop.writeBigUInt64BE(metadata, Number(metadata) + 8)
  for (const [extension, bytes] of [
    ['.iso', Buffer.from('FILE "external.bin" BINARY')],
    ['.iso', iso.subarray(0, -2048)],
    ['.chd', chd.subarray(0, -1)],
    ['.chd', oddChd.subarray(0, -1)],
    ['.chd', child],
    ['.chd', loop],
    ['.chd', unknown],
    ['.chd', iso],
  ] as const) {
    await assert.rejects(preparePuaeStorage(options, { bytes, extension, firmware: pair, mountedPath }), {
      key: 'error.amigaCD32',
    })
  }
})

await it('keeps CDTV optical firmware and hardware separate from CD32, even for the same disc name', async (t) => {
  const mountedPath = 'CDTV/Beacon.chd'
  const profile = { kind: 'cd', mountedPath, name: 'Beacon.chd' } as const
  const pair = new Map([
    ['kick34005.A500', Uint8Array.of(1)],
    ['kick34005.CDTV', Uint8Array.of(2)],
  ])
  const names = [...pair.keys()]
  const cd32 = ['kick40060.CD32', 'kick40060.CD32.ext']
  for (const invalid of [[], [names[0]], [names[1]], cd32]) {
    assert.throws(() => puaeConfig({}, invalid, profile), { key: 'error.amigaCDTVFirmware' })
  }
  assert.throws(() => puaeConfig({ puae_kickstart: 'aros' }, names, profile), { key: 'error.amigaCDTVFirmware' })
  assert.throws(() => puaeConfig({}, names, { ...profile, mountedPath: 'amigacd32/Beacon.chd' }), {
    key: 'error.amigaCD32Firmware',
  })
  const options = { core: 'puae', retroarchCoreConfig: puaeConfig({}, names, profile) }
  for (const [extension, bytes] of [
    ['.iso', syntheticAmigaMedia.cd32.create()],
    ['.chd', createSyntheticPsxChd(1)],
  ] as const) {
    const ready = await preparePuaeStorage(options, { bytes, extension, firmware: pair, mountedPath })
    assert.equal(ready.options.retroarchCoreConfig.puae_model, 'CDTV')
    assert.equal(ready.options.retroarchCoreConfig.puae_kickstart, 'auto')
    assert.equal(ready.options.rom.fileContent, bytes)
  }
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('No disc fetch without CDTV firmware'))
  await assert.rejects(
    preparePuaeMedia(
      { core: 'puae' },
      { bioses: [], mountedPath, rom: { fileContent: '/disc', fileName: profile.name } },
      false,
    ),
    { key: 'error.amigaCDTVFirmware' },
  )
  assert.equal(fetch.mock.callCount(), 0)
})

for (const fileName of ['Disc.iso', 'Phase Signal (1994)(Demo Studio)(CD32) [!].CHD']) {
  await it(`rejects missing or corrupt CD32 firmware before downloading ${fileName}`, async (t) => {
    const rom = { fileContent: '/optical', fileName }
    const mountedPath = `AmigaCD32/Homebrew/Discs/${fileName}`
    const pair = ['kick40060.CD32', 'kick40060.CD32.ext'].map((name) => ({
      fileId: `mounted/bios/${name}`,
      fileName: name,
    }))
    const requests: string[] = []
    t.mock.method(globalThis, 'fetch', (url) => {
      requests.push(String(url))
      return Promise.resolve(new Response('not firmware'))
    })
    for (const bioses of [[], pair]) {
      await assert.rejects(preparePuaeMedia({ core: 'puae' }, { bioses, mountedPath, rom }, false), {
        key: 'error.amigaCD32Firmware',
      })
      assert.equal(requests.length, bioses.length)
      for (const { fileId } of bioses) {
        assert.ok(requests.some((url) => url.endsWith(`/files/${encodeURIComponent(fileId)}`)))
      }
    }
  })
}
