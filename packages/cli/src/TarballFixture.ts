const block = 512
const encoder = new TextEncoder()

const header = (name: string, size: number, type: string) => {
  const bytes = new Uint8Array(block)
  const put = (text: string, offset: number) => bytes.set(encoder.encode(text), offset)

  put(name, 0)
  put("0000644\0", 100)
  put("0000000\0", 108)
  put("0000000\0", 116)
  put(`${size.toString(8).padStart(11, "0")}\0`, 124)
  put("00000000000\0", 136)
  put("        ", 148)
  put(type, 156)
  put("ustar\0", 257)
  put("00", 263)
  put(`${bytes.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148)

  return bytes
}

const padded = (text: string) => {
  const content = encoder.encode(text)
  const bytes = new Uint8Array(Math.ceil(content.length / block) * block)

  bytes.set(content)

  return bytes
}

export const makeTarball = (comment: string, files: Record<string, string>) => {
  const pax = `52 comment=${comment}\n`

  const parts = [
    header("pax_global_header", pax.length, "g"),
    padded(pax),
    ...Object.entries(files).flatMap(([name, text]) => [header(name, encoder.encode(text).length, "0"), padded(text)]),
    new Uint8Array(2 * block)
  ]

  return Bun.gzipSync(new Uint8Array(Bun.concatArrayBuffers(parts)))
}
