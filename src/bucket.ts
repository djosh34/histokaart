/** Reads objects from the private bucket. The page signs its own requests, so no server is involved. */

/** The deploy puts this in the page. The key can read objects, and cannot write or delete them. */
export type Access = {
  endpoint: string
  region: string
  bucket: string
  keyID: string
  applicationKey: string
}

/** How long a signed address works, in seconds. Each one is used at once. */
const VALID = 3600

export class Bucket {
  private access: Access
  private signer?: { day: string; key: Promise<ArrayBuffer> }

  constructor(access: Access) {
    this.access = access
  }

  /** Bytes `first` through `last` of an object, or all of it. Undefined when it does not exist. */
  async read(
    name: string,
    signal?: AbortSignal,
    first?: number,
    last?: number,
  ): Promise<ArrayBuffer | undefined> {
    const headers = first === undefined ? undefined : { range: `bytes=${first}-${last}` }
    // The address is different every time, so the browser's own cache could never find it again.
    const response = await fetch(await this.sign(name, new Date()), { headers, signal, cache: 'no-store' })
    if (response.status === 404) return
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.arrayBuffer()
  }

  /** An address that carries its own permission: AWS signature version 4 in the query, as every S3 service wants. */
  async sign(name: string, now: Date, method = 'GET', parameters = {}): Promise<string> {
    const { endpoint, region, bucket, keyID } = this.access
    const time = now.toISOString().replace(/[-:]|\.\d+/g, '')
    const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`
    const path = `/${bucket}/${name}`
    const query = new URLSearchParams({
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${keyID}/${scope}`,
      'X-Amz-Date': time,
      'X-Amz-Expires': String(VALID),
      'X-Amz-SignedHeaders': 'host',
      ...parameters,
    })
    const host = new URL(endpoint).host
    const request = [method, path, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n')
    const digest = hex(await crypto.subtle.digest('SHA-256', bytes(request)))
    const signature = await hmac(
      await this.keyFor(time.slice(0, 8)),
      ['AWS4-HMAC-SHA256', time, scope, digest].join('\n'),
    )
    return `${endpoint}${path}?${query}&X-Amz-Signature=${hex(signature)}`
  }

  /** The signing key holds for one day. */
  private keyFor(day: string): Promise<ArrayBuffer> {
    if (this.signer?.day !== day) {
      const { applicationKey, region } = this.access
      const key = [day, region, 's3', 'aws4_request'].reduce(
        async (key, part) => hmac(await key, part),
        Promise.resolve(bytes(`AWS4${applicationKey}`).buffer),
      )
      this.signer = { day, key }
    }
    return this.signer.key
  }
}

const bytes = (text: string) => new TextEncoder().encode(text)
const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('')

async function hmac(key: ArrayBuffer, text: string): Promise<ArrayBuffer> {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' }
  return crypto.subtle.sign(
    'HMAC',
    await crypto.subtle.importKey('raw', key, algorithm, false, ['sign']),
    bytes(text),
  )
}
