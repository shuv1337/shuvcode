import { expect, test } from "bun:test"
import { assertUnsignedPe, stripPeSignature } from "../script/pe-signature"

const optionalHeader = 0x98
const sectionOffset = 0x200
const sectionEnd = 0x400
const certificateSize = 0x20
const pe32 = { magic: 0x10b, optionalSize: 0xe0, directoryCount: 0xf4, security: 0x118 }
const pe32Plus = { magic: 0x20b, optionalSize: 0xf0, directoryCount: 0x104, security: 0x128 }

function fixture(layout: typeof pe32, signed: boolean) {
  const buffer = Buffer.alloc(sectionEnd + (signed ? certificateSize : 0))
  buffer.write("MZ", 0)
  buffer.writeUInt32LE(0x80, 0x3c)
  buffer.write("PE\0\0", 0x80)
  buffer.writeUInt16LE(1, 0x86)
  buffer.writeUInt16LE(layout.optionalSize, 0x94)
  buffer.writeUInt16LE(layout.magic, optionalHeader)
  buffer.writeUInt32LE(sectionOffset, optionalHeader + 60)
  buffer.writeUInt32LE(0x1234, optionalHeader + 64)
  buffer.writeUInt32LE(16, layout.directoryCount)
  const section = optionalHeader + layout.optionalSize
  buffer.writeUInt32LE(sectionEnd - sectionOffset, section + 16)
  buffer.writeUInt32LE(sectionOffset, section + 20)
  buffer.fill(0xab, sectionOffset, sectionEnd)
  if (!signed) return buffer
  buffer.writeUInt32LE(sectionEnd, layout.security)
  buffer.writeUInt32LE(certificateSize, layout.security + 4)
  buffer.fill(0xcd, sectionEnd)
  return buffer
}

test.each([pe32, pe32Plus])("PE magic $magic: strips only the trailing certificate and its metadata", (layout) => {
  const buffer = fixture(layout, true)
  const expected = fixture(layout, false)
  expected.writeUInt32LE(0, optionalHeader + 64)

  expect(() => assertUnsignedPe(buffer, "node.exe")).toThrow("certificate table must be empty")
  const stripped = stripPeSignature(buffer)
  expect(stripped).toEqual(expected)
  assertUnsignedPe(stripped, "node.exe")
})

test.each([pe32, pe32Plus])("PE magic $magic: preserves an already unsigned image byte for byte", (layout) => {
  const buffer = fixture(layout, false)
  const original = Buffer.from(buffer)
  expect(stripPeSignature(buffer)).toEqual(original)
})

test("rejects a certificate at EOF that overlaps a second section", () => {
  const buffer = fixture(pe32Plus, true)
  buffer.writeUInt16LE(2, 0x86)
  const resourceSection = optionalHeader + pe32Plus.optionalSize + 40
  buffer.write(".rsrc", resourceSection)
  buffer.writeUInt32LE(8, resourceSection + 16)
  buffer.writeUInt32LE(sectionEnd, resourceSection + 20)
  expect(() => stripPeSignature(buffer)).toThrow("overlaps section data")
})

test("rejects a certificate before EOF", () => {
  const buffer = fixture(pe32Plus, true)
  buffer.writeUInt32LE(certificateSize - 8, pe32Plus.security + 4)
  expect(() => stripPeSignature(buffer)).toThrow("must occupy the end of the file")
})

test("rejects a certificate with only one directory field set", () => {
  const buffer = fixture(pe32Plus, true)
  buffer.writeUInt32LE(0, pe32Plus.security + 4)
  expect(() => stripPeSignature(buffer)).toThrow("must occupy the end of the file")
})

test("rejects invalid and truncated PE headers", () => {
  expect(() => stripPeSignature(Buffer.from("not an executable"))).toThrow("Invalid PE DOS header")
  expect(() => stripPeSignature(fixture(pe32Plus, true).subarray(0, 0x90))).toThrow("Invalid PE signature")
  expect(() => stripPeSignature(fixture(pe32Plus, true).subarray(0, 0x130))).toThrow("Truncated PE headers")
})

test("rejects a PE optional header that does not declare a Security Directory", () => {
  const buffer = fixture(pe32Plus, true)
  buffer.writeUInt32LE(4, pe32Plus.directoryCount)
  expect(() => stripPeSignature(buffer)).toThrow("Invalid PE data directory count")
})
