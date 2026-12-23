/** Starts the private host: `node host/main.ts <folder with the built app> <port>`. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { B2Archive } from './b2.ts'
import { createHost } from './host.ts'

const [folder, port] = process.argv.slice(2)
const credentials = process.env.CREDENTIALS_DIRECTORY
if (!folder || !port || !credentials) {
  console.error('usage: node host/main.ts <folder> <port>, with the histokaart-read credential from systemd')
  process.exit(1)
}
const key = JSON.parse(readFileSync(join(credentials, 'histokaart-read'), 'utf8'))
createHost(new B2Archive(key), folder).listen(Number(port), '127.0.0.1')
