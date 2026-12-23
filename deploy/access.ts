/**
 * Turns the stored B2 key on standard input into the access file for a build: `node deploy/access.ts <file>`.
 * The key ends up in a web page, so this refuses any key that can do more than read one bucket.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import type { Access } from '../src/bucket.ts'

type Login = {
  apiInfo: { storageApi: { s3ApiUrl: string; bucketName: string | null; capabilities: string[] } }
}

const { bucket, keyID, applicationKey } = JSON.parse(readFileSync(0, 'utf8'))
const response = await fetch('https://api.backblazeb2.com/b2api/v3/b2_authorize_account', {
  headers: { authorization: `Basic ${Buffer.from(`${keyID}:${applicationKey}`).toString('base64')}` },
})
if (!response.ok) stop(`B2 refused the key: HTTP ${response.status}`)
const { s3ApiUrl, bucketName, capabilities } = ((await response.json()) as Login).apiInfo.storageApi
if (bucketName !== bucket) stop('This key is not limited to the map bucket')
if (!capabilities.includes('readFiles')) stop('This key cannot read files')
if (capabilities.some(can => /^(write|delete|bypass)/.test(can)))
  stop('This key can change the bucket. Use a read-only key')

const access: Access = {
  endpoint: s3ApiUrl,
  region: new URL(s3ApiUrl).host.split('.')[1]!,
  bucket,
  keyID,
  applicationKey,
}
writeFileSync(process.argv[2]!, JSON.stringify(access), { mode: 0o600 })

function stop(message: string): never {
  console.error(message)
  process.exit(1)
}
