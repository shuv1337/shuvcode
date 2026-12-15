/** A setup-sized file with only the DOS, COFF and PE32+ headers populated. Never executed. */
export function windowsSetup() {
  const bytes = Buffer.alloc(10 * 1024 * 1024)
  bytes.write("MZ")
  bytes.writeUInt32LE(128, 60)
  bytes.write("PE\0\0", 128)
  bytes.writeUInt16LE(0x8664, 132)
  bytes.writeUInt16LE(240, 148)
  bytes.writeUInt16LE(0x22, 150)
  bytes.writeUInt16LE(0x20b, 152)
  return bytes
}
