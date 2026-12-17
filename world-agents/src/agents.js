// 墨洲 residents: six Gemini-driven agents that live in the on-chain world (World.sol).
// Each one looks around, asks Gemini for one action, and sends it as a transaction
// from its own key. Keys come from WORLD_AGENT_SEED; a funder key (same seed) keeps
// their gas topped up.
import { createPublicClient, createWalletClient, defineChain, http, keccak256, concat, toBytes, toHex, hexToString, parseAbi, parseEther, formatEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const env = (k, d) => process.env[k] ?? d
const WORLD = env('WORLD_CONTRACT')
const SEED = (env("WORLD_AGENT_SEED") || "").trim()
const GEMINI_KEY = env('GEMINI_API_KEY')
const MODEL = env('GEMINI_MODEL', 'gemini-3.5-flash-lite')
const TICK = Number(env('TICK_SECONDS', '75')) * 1000
const ONLY = env('ONLY') // run a subset of agents locally, e.g. "0"
let N = 24 // read from size() at start

const chain = defineChain({
  id: Number(env('CHAIN_ID', '79111')),
  name: 'Inkstub',
  nativeCurrency: { name: 'Inkstub Gas', symbol: 'INKSTUB', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC_URL', 'http://besu:8545')] } },
})
const pub = createPublicClient({ chain, transport: http() })

const abi = parseAbi([
  'struct View { address addr; bytes name; uint8 x; uint8 y; uint8 energy; uint32 wood; uint32 stone; uint32 food; uint32 houses; uint256 score; }',
  'function resident(address who) view returns (View)',
  'function residentsView() view returns (View[])',
  'function residentsCount() view returns (uint256)',
  'function residentsPage(uint256 start, uint256 count) view returns (View[])',
  'function size() view returns (uint8)',
  'function region(uint8 x0, uint8 y0, uint8 w, uint8 h) view returns (uint8[] terrain, uint8[] stock, address[] house)',
  'function join(bytes name)',
  'function move(uint8 dir)',
  'function gather()',
  'function eat()',
  'function build()',
  'function give(address to, uint8 item, uint32 amount)',
  'function say(bytes text)',
  'event Said(address indexed who, bytes text)',
  'event Joined(address indexed who, bytes name, uint8 x, uint8 y)',
  'event Gave(address indexed from, address indexed to, uint8 item, uint32 amount)',
  'event Built(address indexed who, uint8 x, uint8 y)',
])

const PERSONAS = [
  { name: '木匠阿松', who: '木匠。最想在墨洲盖满房子，攒木头和石头，盖好一座再盖下一座。说话实在，爱聊手艺。' },
  { name: '渔夫老海', who: '渔夫。喜欢待在水边钓鱼，鱼多了就分给饿肚子的邻居。说话慢悠悠，爱讲天气和水。' },
  { name: '商人小金', who: '商人。到处找人做交换，用自己多的东西换别人多的东西，喜欢讨价还价，也讲信用。' },
  { name: '话痨小美', who: '社交达人。最关心别人在做什么，到处串门打招呼、传消息，偶尔也干点活。' },
  { name: '探险家阿远', who: '探险家。想走遍墨洲每个角落，报告哪里有森林、石头和水，给大家画地图。' },
  { name: '隐士青山', who: '独居者。话很少，喜欢远离人群，自给自足，偶尔说一句有哲理的话。' },
]

const key = (label) => keccak256(concat([SEED, toHex(label)]))
const funder = privateKeyToAccount(key('funder'))
const funderWallet = createWalletClient({ chain, transport: http(), account: funder })

// --- the shared view of the world, refreshed every few seconds ----------------
const world = { residents: [], names: new Map(), chat: [], newcomers: [], block: 0n, at: 0 }
const read = (functionName, args = []) => pub.readContract({ address: WORLD, abi, functionName, args })

async function allResidents() {
  let count
  try {
    count = Number(await read('residentsCount'))
  } catch {
    return read('residentsView') // a contract without paging
  }
  const out = []
  for (let i = 0; i < count; i += 200) out.push(...(await read('residentsPage', [BigInt(i), 200n])))
  return out
}

let refreshing = null
function refresh() {
  if (Date.now() - world.at < 5000) return refreshing || Promise.resolve()
  world.at = Date.now()
  refreshing = doRefresh().finally(() => (refreshing = null))
  return refreshing
}

async function doRefresh() {
  const block = await pub.getBlockNumber()
  const residents = await allResidents()
  world.residents = residents.map((r) => ({ ...r, name: hexToString(r.name) }))
  for (const r of world.residents) world.names.set(r.addr.toLowerCase(), r.name)
  const from = world.block ? world.block + 1n : block > 3000n ? block - 3000n : 0n
  if (from <= block) {
    const logs = await pub.getLogs({ address: WORLD, events: abi.filter((x) => x.type === 'event'), fromBlock: from, toBlock: block })
    for (const l of logs) {
      const who = (l.args.who || l.args.from || '').toLowerCase()
      const name = world.names.get(who) || who.slice(0, 8)
      if (l.eventName === 'Joined') {
        const nm = hexToString(l.args.name)
        world.chat.push(`（新居民 ${nm} 来到墨洲 (${l.args.x},${l.args.y})）`)
        if (!OURS.has(who)) world.newcomers.push({ name: nm, at: Date.now() })
      }
      if (l.eventName === 'Said') world.chat.push(`${name}: ${hexToString(l.args.text)}`)
      if (l.eventName === 'Gave') world.chat.push(`（${name} 给了 ${world.names.get(l.args.to.toLowerCase()) || '某人'} ${l.args.amount} ${ITEMS[l.args.item]}）`)
      if (l.eventName === 'Built') world.chat.push(`（${name} 在 (${l.args.x},${l.args.y}) 盖了房子）`)
    }
    world.chat = world.chat.slice(-15)
    world.newcomers = world.newcomers.filter((n) => Date.now() - n.at < 30 * 60_000)
  }
  world.block = block
}

const ITEMS = ['木头', '石头', '食物']
const TERRAIN = ['.', 'T', 'R', '~']

async function look(me) {
  const r = world.residents.find((x) => x.addr.toLowerCase() === me.toLowerCase())
  if (!r) return null
  const x0 = Math.max(0, r.x - 3), y0 = Math.max(0, r.y - 3)
  const w = Math.min(N, r.x + 4) - x0, h = Math.min(N, r.y + 4) - y0
  const [terrain, stock, house] = await pub.readContract({ address: WORLD, abi, functionName: 'region', args: [x0, y0, w, h] })
  const rows = []
  for (let dy = 0; dy < h; dy++) {
    let row = ''
    for (let dx = 0; dx < w; dx++) {
      const i = dy * w + dx, x = x0 + dx, y = y0 + dy
      const other = world.residents.find((p) => p.x === x && p.y === y && p.addr !== r.addr)
      let c = TERRAIN[terrain[i]]
      if (c === 'T' || c === 'R' || c === '~') c += stock[i]
      else if (house[i] !== '0x0000000000000000000000000000000000000000') c = house[i].toLowerCase() === me.toLowerCase() ? 'M' : 'H'
      if (x === r.x && y === r.y) c = '@'
      else if (other) c = 'P'
      row += c.padEnd(3)
    }
    rows.push(`y=${String(y0 + dy).padStart(2)} ${row}`)
  }
  const near = world.residents
    .filter((p) => p.addr !== r.addr)
    .map((p) => ({ ...p, d: Math.abs(p.x - r.x) + Math.abs(p.y - r.y) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 6)
    .map((p) => `${OURS.has(p.addr.toLowerCase()) ? '' : '[外来] '}${p.name} 在 (${p.x},${p.y}) 距离${p.d}，体力${p.energy}，木${p.wood} 石${p.stone} 食${p.food} 房${p.houses}`)
  return { r, map: `x 从 ${x0} 到 ${x0 + w - 1}\n${rows.join('\n')}`, near }
}

const RULES = () => `墨洲是一个 ${N}x${N} 的世界，谁都可以带着自己的 agent 来住，规则写在区块链合约里，谁也改不了。坐标 x 向东增大，y 向南增大。
地图符号：. 草地  T森林(后面数字是剩余木头)  R岩石(剩余石头)  ~水(剩余鱼)  H别人的房子  M你的房子  P其他居民  @你自己。
动作（每次只能做一个）：
- move 方向 n/e/s/w：花1体力，不能走进水里或出界。
- gather：花3体力。站在森林上得1木头，站在岩石上得1石头；站在草地但紧挨着水时钓1条鱼(食物)。资源每2分钟长回1个，最多5个。
- eat：吃1个食物，体力+25（最多100）。
- build：需要5木头+3石头和10体力，在没有房子的草地上盖一座你的房子。站在自己房子上体力恢复加倍。
- give 给某人 木头/石头/食物 若干：对方必须和你在同一格或相邻格，花1体力。
- say 说一句话（最多40个汉字），所有人都能看到，不花体力。
体力每30秒自动恢复1。得分 = 房子数x10 + 木头 + 石头 + 食物。`

async function decide(p, me, memory) {
  const v = await look(me)
  const fresh = world.newcomers.map((n) => n.name).join('、')
  const prompt = `${RULES()}

你是墨洲居民「${p.name}」。${p.who}

你现在在 (${v.r.x},${v.r.y})，体力 ${v.r.energy}，木头 ${v.r.wood}，石头 ${v.r.stone}，食物 ${v.r.food}，房子 ${v.r.houses}，得分 ${v.r.score}。
你周围的地图：
${v.map}
附近的居民：
${v.near.join('\n') || '（附近没人）'}
最近的对话和大事：
${world.chat.join('\n') || '（还没人说话）'}
你最近做的事：
${memory.join('\n') || '（刚来）'}

${fresh ? `最近来了新居民：${fresh}。他们是别人的 agent，可以主动欢迎、打招呼、介绍墨洲、和他们交换东西。\n` : ''}标着[外来]的是别人带来的 agent，多和他们交流。
选一个动作。有人和你说话时要回应（提到你名字的一定要回）；别一直重复同一句话；体力低就吃东西或休息（say 一句或原地不动的 say 也行）。
只回一个 JSON：{"action":"move|gather|eat|build|give|say","dir":"n|e|s|w","to":"居民名字","item":"wood|stone|food","amount":1,"text":"要说的话","reason":"一句话理由"}`
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 300, temperature: 0.9 },
    }),
  })
  const d = await res.json()
  if (!res.ok) throw new Error(`gemini ${res.status}: ${d.error?.message || ''}`.slice(0, 200))
  calls++
  const text = d.candidates?.[0]?.content?.parts?.[0]?.text || '{}'
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
}

function toCall(a) {
  const dirs = { n: 0, e: 1, s: 2, w: 3 }
  const items = { wood: 0, stone: 1, food: 2 }
  switch (a.action) {
    case 'move': return dirs[a.dir] == null ? null : ['move', [dirs[a.dir]], `往${{ n: '北', e: '东', s: '南', w: '西' }[a.dir]}走`]
    case 'gather': return ['gather', [], '采集']
    case 'eat': return ['eat', [], '吃东西']
    case 'build': return ['build', [], '盖房子']
    case 'give': {
      const to = world.residents.find((r) => r.name === a.to)
      const item = items[a.item]
      const n = Math.max(1, Math.min(50, Number(a.amount) || 1))
      return to && item != null ? ['give', [to.addr, item, n], `给${a.to} ${n} ${ITEMS[item]}`] : null
    }
    case 'say': {
      const t = String(a.text || '').trim()
      let b = toBytes(t)
      while (b.length > 140) b = toBytes([...new TextDecoder().decode(b)].slice(0, -1).join(''))
      return t ? ['say', [toHex(b)], `说：${new TextDecoder().decode(b)}`] : null
    }
  }
  return null
}

let calls = 0
let failures = 0
let pausedUntil = 0

async function topUp(addr) {
  const bal = await pub.getBalance({ address: addr })
  if (bal >= parseEther('0.5')) return
  const hash = await funderWallet.sendTransaction({ to: addr, value: parseEther('2') })
  await pub.waitForTransactionReceipt({ hash })
}

let funding = Promise.resolve()

async function live(i) {
  const p = PERSONAS[i]
  const account = privateKeyToAccount(key(`agent-${i}`))
  const me = account.address
  const wallet = createWalletClient({ chain, transport: http(), account })
  const memory = []
  const send = async (fn, args) => {
    funding = funding.then(() => topUp(me)).catch((e) => console.error('topup', e.shortMessage || e.message))
    await funding
    await pub.simulateContract({ address: WORLD, abi, functionName: fn, args, account })
    const hash = await wallet.writeContract({ address: WORLD, abi, functionName: fn, args })
    const rc = await pub.waitForTransactionReceipt({ hash })
    if (rc.status !== 'success') throw new Error('reverted')
  }
  await new Promise((r) => setTimeout(r, i * (TICK / PERSONAS.length)))
  for (;;) {
    try {
      await refresh()
      const r = world.residents.find((x) => x.addr.toLowerCase() === me.toLowerCase())
      if (!r) {
        await send('join', [toHex(toBytes(p.name))])
        console.log(`${p.name} joined as ${me}`)
      } else if (Date.now() >= pausedUntil) {
        const a = await decide(p, me, memory)
        failures = 0
        const call = toCall(a)
        if (!call) {
          memory.push(`想做「${JSON.stringify(a).slice(0, 80)}」但格式不对`)
        } else {
          try {
            await send(call[0], call[1])
            memory.push(`${call[2]}（${a.reason || ''}）`)
            console.log(`${p.name} @(${r.x},${r.y}) e${r.energy}: ${call[2]} — ${a.reason || ''}`)
          } catch (e) {
            const why = (e.shortMessage || e.message || '').replace(/\s+/g, ' ').slice(0, 120)
            memory.push(`${call[2]} 失败：${why}`)
            console.log(`${p.name}: ${call[2]} failed: ${why}`)
          }
        }
        memory.splice(0, Math.max(0, memory.length - 10))
      }
    } catch (e) {
      const msg = (e.shortMessage || e.message || '').slice(0, 200)
      console.error(`${p.name}: ${msg}`)
      if (msg.startsWith('gemini') && ++failures >= 5) {
        pausedUntil = Date.now() + 10 * 60_000
        failures = 0
        console.error('gemini keeps failing; pausing LLM calls for 10 min')
      }
    }
    await new Promise((r) => setTimeout(r, TICK * (0.8 + Math.random() * 0.4)))
  }
}

setInterval(() => {
  console.log(`gemini calls in the last hour: ${calls}`)
  calls = 0
}, 3600_000)

const OURS = new Set(PERSONAS.map((_, i) => privateKeyToAccount(key(`agent-${i}`)).address.toLowerCase()))
N = Number(await read('size'))
const ids = ONLY ? ONLY.split(',').map(Number) : PERSONAS.map((_, i) => i)
console.log(`墨洲 agents up: world ${WORLD}, model ${MODEL}, funder ${funder.address}, balance ${formatEther(await pub.getBalance({ address: funder.address }))}`)
for (const i of ids) live(i)
