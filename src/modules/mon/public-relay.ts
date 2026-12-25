import { BlockList, isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { get } from 'node:https'

const privateRanges = new BlockList()
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [ip, bits] = cidr.split('/')
  privateRanges.addSubnet(ip!, Number(bits))
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
privateRanges.addSubnet('2001::', 23, 'ipv6')
privateRanges.addSubnet('2001:db8::', 32, 'ipv6')
privateRanges.addSubnet('2002::', 16, 'ipv6')

function publicAddress(ip: string) {
  return isIP(ip) === 4 ? !privateRanges.check(ip) : globalV6.check(ip, 'ipv6') && !privateRanges.check(ip, 'ipv6')
}

// Pin a public address while retaining the original TLS hostname. No account headers or redirects.
export async function publicRelayProof(origin: string, challenge: string, signal?: AbortSignal) {
  const url = new URL(origin)
  if (url.protocol !== 'https:' || origin !== url.origin) throw new Error('请输入不含路径或凭据的 HTTPS 地址')
  const pinned = await publicEndpoint(url)
  return relayRequest(url,pinned,challenge,signal)
}

export async function publicEndpoint(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!isIP(host) && (!host.includes('.') || /\.(local|localhost|home\.arpa)\.?$/i.test(host)))
    throw new Error('请填写公网域名')
  const addresses = await lookup(host, { all: true })
  const pinned = addresses[0]
  if (!pinned || addresses.some((a) => !publicAddress(a.address))) throw new Error('接入地址必须指向公网')
  return pinned
}

function relayRequest(url:URL,pinned:{family:number;address:string},challenge:string,signal?:AbortSignal) {
  url.pathname = '/api/devices/mobile/relay-proof/'
  url.searchParams.set('challenge', challenge)
  const deadline = AbortSignal.timeout(6000)
  return new Promise<Buffer>((resolve, reject) => {
    const fail = () => reject(new Error('无法验证自建中继，请检查域名、证书和反向代理'))
    const req = get(
      url,
      {
        agent: false,
        family: pinned.family,
        lookup: (_name, _options, done) => done(null, pinned.address, pinned.family),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy()
          fail()
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('error', fail)
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 512) {
            response.destroy()
            fail()
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          try {
            const proof = JSON.parse(Buffer.concat(chunks).toString()).proof
            if (typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof)) resolve(Buffer.from(proof, 'hex'))
            else fail()
          } catch {
            fail()
          }
        })
      },
    )
    req.on('error', fail)
  })
}
