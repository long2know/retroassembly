import { PuaeBootError } from './puae-media.ts'

function check(valid: boolean) {
  if (!valid) {
    throw new PuaeBootError('error.amigaDMS')
  }
}

function hasFlag(value: number, flag: number) {
  return Math.trunc(value / flag) % 2 === 1
}

function crc16(bytes: Uint8Array) {
  let value = 0
  for (const byte of bytes) {
    // CRC-16/ARC, least-significant bit first: feedback toggles bits 15, 13 and 0.
    for (let bit = 1; bit < 256; bit *= 2) {
      const feedback = hasFlag(value, 1) !== hasFlag(byte, bit)
      value = Math.trunc(value / 2)
      if (feedback) {
        value += 0x80_00
        value += hasFlag(value, 0x20_00) ? -0x20_00 : 0x20_00
        value += value % 2 ? -1 : 1
      }
    }
  }
  return value
}

export function validatePuaeDms(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // PUAE's native DMS reader tolerates partial images and bad track CRCs.
  // Only hand it a complete, unencrypted disk within its 32,000-byte track buffers.
  check(
    bytes.length >= 56 && view.getUint32(0) === 0x44_4d_53_21 && crc16(bytes.subarray(4, 54)) === view.getUint16(54),
  )
  const flags = view.getUint16(10)
  const trackSize = 22 * 512 * (hasFlag(flags, 16) ? 2 : 1)
  check(!hasFlag(flags, 2) && !hasFlag(flags, 32) && !hasFlag(flags, 64))
  check(view.getUint16(50) <= 6 && view.getUint16(52) <= 6)
  check(view.getUint16(16) === 0 && view.getUint16(18) === 79 && view.getUint32(24) === trackSize * 80)
  let offset = 56
  let cylinder = 0
  const extras = new Set<number>()
  while (offset < bytes.length) {
    const start = offset + 20
    check(start <= bytes.length && view.getUint16(offset) === 0x54_52)
    check(crc16(bytes.subarray(offset, offset + 18)) === view.getUint16(offset + 18))
    const number = view.getUint16(offset + 2)
    const packed = view.getUint16(offset + 6)
    const intermediate = view.getUint16(offset + 8)
    const expanded = view.getUint16(offset + 10)
    const method = view.getUint8(offset + 13)
    const end = start + packed
    check(method <= 6 && packed > 0 && packed <= 32_000 && intermediate <= 32_000 && end <= bytes.length)
    check(expanded > 0 && expanded <= 32_000 && (method < 2 || intermediate > 0))
    if (number === 80 || number === 0xff_ff || (number === 0 && expanded === 1024)) {
      // Optional FILE_ID.DIZ, banner, and dummy boot block, never disk cylinders.
      check(!extras.has(number))
      extras.add(number)
    } else {
      check(number === cylinder && cylinder < 80 && expanded === trackSize)
      cylinder += 1
    }
    const data = bytes.subarray(start, end)
    check(crc16(data) === view.getUint16(offset + 16))
    if (method === 0) {
      let sum = 0
      for (const byte of data) {
        sum += byte
      }
      check(packed === expanded && sum % 65_536 === view.getUint16(offset + 14))
    }
    offset = end
  }
  check(cylinder === 80)
}
