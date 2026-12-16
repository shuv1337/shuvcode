export function stripPeSignature(buffer: Buffer) {
  const pe = certificateTable(buffer)
  if (pe.offset === 0 && pe.size === 0) return buffer
  if (pe.offset === 0 || pe.size === 0 || pe.offset + pe.size !== buffer.length) {
    throw new Error("PE certificate table must occupy the end of the file")
  }

  if (pe.offset < Math.max(pe.sectionTableEnd, buffer.readUInt32LE(pe.optionalHeader + 60))) {
    throw new Error("PE certificate table overlaps the headers")
  }
  for (let section = pe.sectionTable; section < pe.sectionTableEnd; section += 40) {
    const rawSize = buffer.readUInt32LE(section + 16)
    const rawOffset = buffer.readUInt32LE(section + 20)
    if (pe.offset < rawOffset + rawSize) throw new Error("PE certificate table overlaps section data")
  }

  buffer.fill(0, pe.directory, pe.directory + 8)
  buffer.writeUInt32LE(0, pe.optionalHeader + 64)
  return buffer.subarray(0, pe.offset)
}

export function assertUnsignedPe(buffer: Buffer, output: string) {
  const pe = certificateTable(buffer)
  if (pe.offset !== 0 || pe.size !== 0) throw new Error(`${output}: PE certificate table must be empty before signing`)
}

function certificateTable(buffer: Buffer) {
  if (buffer.length < 64 || buffer.readUInt16LE(0) !== 0x5a4d) throw new Error("Invalid PE DOS header")
  const signature = buffer.readUInt32LE(0x3c)
  const optionalHeader = signature + 24
  if (signature < 64 || optionalHeader > buffer.length || buffer.readUInt32LE(signature) !== 0x4550) {
    throw new Error("Invalid PE signature or COFF header")
  }

  const sectionCount = buffer.readUInt16LE(signature + 6)
  const optionalSize = buffer.readUInt16LE(signature + 20)
  const sectionTable = optionalHeader + optionalSize
  const sectionTableEnd = sectionTable + sectionCount * 40
  if (optionalSize < 2 || sectionTableEnd > buffer.length) throw new Error("Truncated PE headers")

  const magic = buffer.readUInt16LE(optionalHeader)
  const directories = magic === 0x10b ? 96 : magic === 0x20b ? 112 : undefined
  if (directories === undefined) throw new Error("Unsupported PE optional header magic")
  // Unlike other data directories, the Security Directory stores a file offset.
  const security = directories + 4 * 8
  if (optionalSize < security + 8) throw new Error("Missing PE Security Directory")
  const directoryCount = buffer.readUInt32LE(optionalHeader + directories - 4)
  if (directoryCount <= 4 || directories + directoryCount * 8 > optionalSize) {
    throw new Error("Invalid PE data directory count")
  }

  const directory = optionalHeader + security
  return {
    optionalHeader,
    sectionTable,
    sectionTableEnd,
    directory,
    offset: buffer.readUInt32LE(directory),
    size: buffer.readUInt32LE(directory + 4),
  }
}
