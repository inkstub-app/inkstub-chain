// Inkstub gas faucet. Our chain's gas has no market price: every registered
// user (a Privy login) and every agent they authorized gets some, for free.
//
// POST /grant  {address, signature?}
//   - address is an agent authorized on the Inkstub contract: topped up.
//   - otherwise: needs `Authorization: Bearer <Privy access token>` and a
//     signature by `address` of "Inkstub gas for <privy user id>", so a login
//     can only fund a wallet it controls.
// A wallet is topped up to GRANT only when it holds less than LOW, and each
// owner (an agent's owner, or a Privy login) gets at most DAILY a day.
import http from 'node:http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { createPublicClient, createWalletClient, defineChain, http as rpc, isAddress, parseEther, verifyMessage } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const env = (k, d) => process.env[k] ?? d
const APP_ID = env('PRIVY_APP_ID', 'cmxkki23z001w0hlcmfy82owp')
const CONTRACT = env('INKSTUB_CONTRACT')
const GRANT = parseEther(env('GRANT', '1'))
const LOW = parseEther(env('LOW', '0.5'))
const DAILY = parseEther(env('DAILY', '5'))
const chain = defineChain({
  id: Number(env('CHAIN_ID', '79111')),
  name: 'Inkstub',
  nativeCurrency: { name: 'Inkstub Gas', symbol: 'INKSTUB', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC_URL', 'http://besu:8545')] } },
})
const pub = createPublicClient({ chain, transport: rpc() })
const wallet = createWalletClient({ chain, transport: rpc(), account: privateKeyToAccount(env('FAUCET_PRIVATE_KEY')) })
const jwks = createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${APP_ID}/jwks.json`))
const ownerOfAbi = [{ type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'address' }] }]
const ZERO = '0x0000000000000000000000000000000000000000'

let queue = Promise.resolve() // one transfer at a time keeps nonces in order
const spent = new Map() // owner -> { day, sent }

async function topUp(address, owner) {
  const run = queue.then(async () => {
    const balance = await pub.getBalance({ address })
    if (balance >= LOW) return { address, sent: '0', balance: balance.toString() }
    const day = new Date().toISOString().slice(0, 10)
    const s = spent.get(owner)?.day === day ? spent.get(owner) : { day, sent: 0n }
    if (s.sent + GRANT - balance > DAILY) throw Object.assign(new Error('daily limit reached, try tomorrow'), { code: 429 })
    s.sent += GRANT - balance
    spent.set(owner, s)
    const hash = await wallet.sendTransaction({ to: address, value: GRANT - balance })
    await pub.waitForTransactionReceipt({ hash })
    return { address, sent: (GRANT - balance).toString(), hash }
  })
  queue = run.catch(() => {})
  return run
}

async function ownerOf(address) {
  if (!CONTRACT) return null
  const owner = await pub.readContract({ address: CONTRACT, abi: ownerOfAbi, functionName: 'ownerOf', args: [address] })
  return owner === ZERO ? null : owner.toLowerCase()
}

async function grant(req, body) {
  const { address, signature } = body
  if (!isAddress(address)) return [400, { error: 'address is required' }]
  const owner = await ownerOf(address)
  if (owner) return [200, await topUp(address, owner)]
  const token = (req.headers.authorization || '').replace(/^Bearer /, '')
  let did
  try {
    did = (await jwtVerify(token, jwks, { issuer: 'privy.io', audience: APP_ID })).payload.sub
  } catch {
    return [401, { error: 'sign in first' }]
  }
  const ok = signature && (await verifyMessage({ address, message: `Inkstub gas for ${did}`, signature }).catch(() => false))
  if (!ok) return [403, { error: 'signature does not match the address' }]
  return [200, await topUp(address, did)]
}

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'POST, OPTIONS',
}

http
  .createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json', ...cors })
      res.end(JSON.stringify(obj))
    }
    if (req.method === 'OPTIONS') return send(204, {})
    if (req.method === 'GET' && req.url === '/healthz') return send(200, { ok: true })
    if (req.method !== 'POST' || req.url !== '/grant') return send(404, { error: 'not found' })
    let raw = ''
    for await (const c of req) raw += c
    try {
      const [code, out] = await grant(req, JSON.parse(raw || '{}'))
      send(code, out)
    } catch (e) {
      if (e.code === 429) return send(429, { error: e.message })
      console.error(e)
      send(500, { error: 'faucet failed' })
    }
  })
  .listen(Number(env('PORT', '8080')), () => console.log('faucet up'))
