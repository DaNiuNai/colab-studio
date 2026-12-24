import { Resvg } from '@resvg/resvg-js'
import { readFileSync, writeFileSync } from 'node:fs'
const svg = readFileSync('src/renderer/src/assets/brand.svg', 'utf8')
function render(value) {
  return new Resvg(svg, { fitTo: { mode: 'width', value } }).render().asPng()
}
const png = render(1024)
for (const file of ['build/icon.png', 'resources/icon.png']) writeFileSync(file, png)
const chunk = (tag, data) => {
  const header = Buffer.alloc(8)
  header.write(tag)
  header.writeUInt32BE(data.length + 8, 4)
  return Buffer.concat([header, data])
}
const macIcons = ['ic07', 'ic08', 'ic09', 'ic10'].map((tag, i) => chunk(tag, render(128 * 2 ** i)))
writeFileSync('build/icon.icns', chunk('icns', Buffer.concat(macIcons)))
const sizes = [16, 24, 32, 48, 64, 128, 256]
const winIcons = sizes.map(render)
const header = Buffer.alloc(6 + sizes.length * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
let start = header.length
sizes.forEach((size, i) => {
  const offset = 6 + i * 16
  header[offset] = header[offset + 1] = size % 256
  header.writeUInt16LE(1, offset + 4)
  header.writeUInt16LE(32, offset + 6)
  header.writeUInt32LE(winIcons[i].length, offset + 8)
  header.writeUInt32LE(start, offset + 12)
  start += winIcons[i].length
})
writeFileSync('build/icon.ico', Buffer.concat([header, ...winIcons]))
