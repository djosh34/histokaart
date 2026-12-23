/** The HTTP side of the private host: the built app, map lookups and map images. Read only. */
import { readFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import type { Block } from '../src/tiles.ts'

export type Archive = {
  /** What 8 by 8 tiles show in all years. `row` and `column` count blocks. */
  block(level: number, row: number, column: number): Promise<Block>
  /** An image from that block, by its number in the lookup. */
  image(level: number, row: number, column: number, index: number): Promise<Buffer | undefined>
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}
const FOREVER = 'private, max-age=31536000, immutable'

export function createHost(archive: Archive, folder: string): Server {
  return createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405)
      await answer(new URL(request.url ?? '/', 'http://host').pathname.slice(1), response)
    } catch (error) {
      console.error(`${request.url}: ${error instanceof Error ? error.message : 'failed'}`)
      send(response, 502)
    }
  })

  async function answer(path: string, response: ServerResponse) {
    const [, kind, ...numbers] = path.match(/^([ki])\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})(?:\/(\d{1,5}))?$/) ?? []
    const [level, row, column, index] = numbers.filter(Boolean).map(Number)
    if (kind === 'k' && index === undefined) {
      const block = await archive.block(level!, row!, column!)
      const lasting =
        block.tiles && block.sheets ? { 'x-complete': '1', 'cache-control': 'private, max-age=604800' } : {}
      return send(response, 200, JSON.stringify(block), { 'content-type': 'application/json', ...lasting })
    }
    if (kind === 'i' && index !== undefined) {
      const image = await archive.image(level!, row!, column!, index)
      if (!image) return send(response, 404)
      const type = image[0] === 0x89 ? 'image/png' : 'image/jpeg'
      return send(response, 200, image, { 'content-type': type, 'cache-control': FOREVER })
    }
    // Only plain names, so that a path cannot leave the folder.
    const name = path || 'index.html'
    if (!/^(assets\/)?\w[\w.-]*$/.test(name)) return send(response, 404)
    const file = await readFile(join(folder, name)).catch(() => undefined)
    if (!file) return send(response, 404)
    send(response, 200, file, {
      'content-type': TYPES[extname(name)] ?? 'application/octet-stream',
      'cache-control': name.startsWith('assets/') ? FOREVER : 'no-cache',
    })
  }
}

function send(response: ServerResponse, status: number, body: string | Buffer = '', headers = {}) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  response.end(body)
}
