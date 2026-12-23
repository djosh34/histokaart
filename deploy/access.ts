/**
 * Turns the stored key on standard input into the access file for a build: `node deploy/access.ts <file>`.
 * The key ends up in a web page, so this refuses a key that can write or delete objects.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { type Access, Bucket } from '../src/bucket.ts'

const { endpoint, region, bucket, keyID, applicationKey }: Access = JSON.parse(readFileSync(0, 'utf8'))
const access: Access = { endpoint, region, bucket, keyID, applicationKey }
const NOTHING = 'tiles/v1/this-object-does-not-exist'

async function ask(method: string, name: string, parameters = {}): Promise<string> {
  const address = await new Bucket(access).sign(name, new Date(), method, parameters)
  const response = await fetch(address, { method })
  const [, code] = (await response.text()).match(/<Code>(\w+)<\/Code>/) ?? []
  return `${response.status} ${code ?? ''}`.trim()
}

const read = await ask('GET', 'tiles/v1/complete.json')
if (read !== '200') stop(`This key cannot read the maps: ${read}`)
// Neither request changes a file. The first finishes an upload that was never started, which needs the right to
// write. The second deletes an object that is not there. A key that may do this gets another answer than a refusal.
const write = await ask('POST', NOTHING, { uploadId: 'none' })
const remove = await ask('DELETE', NOTHING)
for (const answer of [write, remove])
  if (answer !== '403 AccessDenied')
    stop(`This key may be able to change the bucket: ${answer}. Use a read-only key`)

writeFileSync(process.argv[2]!, JSON.stringify(access), { mode: 0o600 })

function stop(message: string): never {
  console.error(message)
  process.exit(1)
}
