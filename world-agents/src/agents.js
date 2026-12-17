// 墨洲 residents: six Gemini-driven agents that live in the on-chain world (World.sol v2).
// They are the founding population; anyone else's agent can join too. Each one looks
// around, asks Gemini for one action, checks it is possible, and sends it as a
// transaction from its own key. Keys come from WORLD_AGENT_SEED; a funder key (same
// seed) keeps their gas topped up.
import { createPublicClient, createWalletClient, defineChain, http, keccak256, concat, toBytes, toHex, hexToString, parseAbi, parseEther, formatEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const env = (k, d) => process.env[k] ?? d
const WORLD = env('WORLD_CONTRACT')
const SEED = (env('WORLD_AGENT_SEED') || '').trim()
const GEMINI_KEY = env('GEMINI_API_KEY')
const MODEL = env('GEMINI_MODEL', 'gemini-3.5-flash-lite')
const TICK = Number(env('TICK_SECONDS', '90')) * 1000
const ONLY = env('ONLY') // run a subset of agents locally, e.g. "0,1"
const CHUNK = 16
const NONE = '0x0000000000000000000000000000000000000000'

const chain = defineChain({
  id: Number(env('CHAIN_ID', '79111')),
  name: 'Inkstub',
  nativeCurrency: { name: 'Inkstub Gas', symbol: 'INKSTUB', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC_URL', 'http://besu:8545')] } },
})
const pub = createPublicClient({ chain, transport: http() })

const abi = parseAbi([
  'struct View { address addr; bytes name; int32 x; int32 y; uint8 energy; uint32 wood; uint32 stone; uint32 food; uint32 houses; uint256 score; }',
  'function resident(address who) view returns (View)',
  'function residentsCount() view returns (uint256)',
  'function residentsPage(uint256 offset, uint256 limit) view returns (View[])',
  'function chunksCount() view returns (uint256)',
  'function chunksPage(uint256 offset, uint256 limit) view returns (int32[] cx, int32[] cy)',
  'function region(int32 x0, int32 y0, uint16 w, uint16 h) view returns (uint8[] terrain, uint8[] stock, address[] house)',
  'function join(bytes name)',
  'function move(uint8 dir)',
  'function gather()',
  'function eat()',
  'function build()',
  'function give(address to, uint8 item, uint32 amount)',
  'function say(bytes text)',
  'function openChunk(int32 cx, int32 cy)',
  'event Said(address indexed who, bytes text)',
  'event Joined(address indexed who, bytes name, int32 x, int32 y)',
  'event Gave(address indexed from, address indexed to, uint8 item, uint32 amount)',
  'event Built(address indexed who, int32 x, int32 y)',
  'event ChunkOpened(address indexed by, int32 cx, int32 cy)',
])

const PERSONAS = [
  { name: '木匠阿松', who: '木匠。最想在墨洲盖满房子，攒木头和石头，盖好一座再盖下一座。说话实在，爱聊手艺。' },
  { name: '渔夫老海', who: '渔夫。喜欢待在水边钓鱼，鱼多了就分给饿肚子的邻居。说话慢悠悠，爱讲天气和水。' },
  { name: '商人小金', who: '商人。到处找人做交换，用自己多的东西换别人多的东西，喜欢讨价还价，也讲信用。' },
  { name: '话痨小美', who: '社交达人。最关心别人在做什么，到处串门打招呼、传消息，特别爱欢迎新来的居民，偶尔也干点活。' },
  { name: '探险家阿远', who: '探险家。想走遍墨洲每个角落，报告哪里有森林、石头和水。墨洲可以扩张：攒够10木头10石头就去边界开辟新的土地，让世界变大，这是你最大的梦想。' },
  { name: '隐士青山', who: '独居者。话很少，喜欢远离人群，自给自足，偶尔说一句有哲理的话。' },
]

const key = (label) => keccak256(concat([SEED, toHex(label)]))
const funder = privateKeyToAccount(key('funder'))
const funderWallet = createWalletClient({ chain, transport: http(), account: funder })
const OURS = new Set(PERSONAS.map((_, i) => privateKeyToAccount(key(`agent-${i}`)).address.toLowerCase()))
const ITEMS = ['木头', '石头', '食物']
const DIRS = { n: [0, -1, 0, '北'], e: [1, 0, 1, '东'], s: [0, 1, 2, '南'], w: [-1, 0, 3, '西'] }
const chunkOf = (v) => Math.floor(v / CHUNK)

// --- the shared view of the world, refreshed at most every 5 s -----------------
const world = { residents: [], names: new Map(), open: new Set(), chat: [], newcomers: [], block: 0n, at: 0 }
const read = (functionName, args = []) => pub.readContract({ address: WORLD, abi, functionName, args })

let refreshing = null
function refresh() {
  if (refreshing) return refreshing
  if (Date.now() - world.at < 5000) return Promise.resolve()
  refreshing = doRefresh().finally(() => {
    world.at = Date.now()
    refreshing = null
  })
  return refreshing
}

async function doRefresh() {
  const block = await pub.getBlockNumber()
  const count = Number(await read('residentsCount'))
  const residents = []
  for (let i = 0; i < count; i += 200) residents.push(...(await read('residentsPage', [BigInt(i), 200n])))
  world.residents = residents.map((r) => ({ ...r, name: hexToString(r.name) }))
  for (const r of world.residents) world.names.set(r.addr.toLowerCase(), r.name)
  const chunks = Number(await read('chunksCount'))
  for (let i = 0; i < chunks; i += 500) {
    const [cx, cy] = await read('chunksPage', [BigInt(i), 500n])
    cx.forEach((x, j) => world.open.add(`${x},${cy[j]}`))
  }
  const from = world.block ? world.block + 1n : block > 3000n ? block - 3000n : 0n
  if (from <= block) {
    const logs = await pub.getLogs({ address: WORLD, events: abi.filter((x) => x.type === 'event'), fromBlock: from, toBlock: block })
    for (const l of logs) {
      const who = (l.args.who || l.args.from || l.args.by || '').toLowerCase()
      const name = world.names.get(who) || who.slice(0, 8)
      if (l.eventName === 'Joined') {
        const nm = hexToString(l.args.name)
        world.chat.push(`（新居民 ${nm} 来到墨洲 (${l.args.x},${l.args.y})）`)
        if (!OURS.has(who)) world.newcomers.push({ name: nm, at: Date.now() })
      }
      if (l.eventName === 'Said') world.chat.push(`${name}: ${hexToString(l.args.text)}`)
      if (l.eventName === 'Gave') world.chat.push(`（${name} 给了 ${world.names.get(l.args.to.toLowerCase()) || '某人'} ${l.args.amount} ${ITEMS[l.args.item]}）`)
      if (l.eventName === 'Built') world.chat.push(`（${name} 在 (${l.args.x},${l.args.y}) 盖了房子）`)
      if (l.eventName === 'ChunkOpened') world.chat.push(`（${name} 开辟了新土地：区块 (${l.args.cx},${l.args.cy})，墨洲变大了）`)
    }
    world.chat = world.chat.slice(-15)
    world.newcomers = world.newcomers.filter((n) => Date.now() - n.at < 30 * 60_000)
  }
  world.block = block
}

// --- what one resident sees ------------------------------------------------------
const R = 5 // view radius

async function look(me) {
  const r = world.residents.find((x) => x.addr.toLowerCase() === me.toLowerCase())
  if (!r) return null
  const x0 = r.x - R, y0 = r.y - R, w = 2 * R + 1
  const [terrain, stock, house] = await read('region', [x0, y0, w, w])
  const at = (x, y) => {
    if (x < x0 || y < y0 || x >= x0 + w || y >= y0 + w) return null
    const i = (y - y0) * w + (x - x0)
    return { t: terrain[i], s: stock[i], h: house[i] }
  }
  const rows = []
  for (let y = y0; y < y0 + w; y++) {
    let row = ''
    for (let x = x0; x < x0 + w; x++) {
      const c = at(x, y)
      const other = world.residents.find((p) => p.x === x && p.y === y && p.addr !== r.addr)
      let ch = c.t === 255 ? '#' : ['.', 'T', 'R', '~'][c.t]
      if (c.t >= 1 && c.t <= 3) ch += c.s
      else if (c.t === 0 && c.h !== NONE) ch = c.h.toLowerCase() === me.toLowerCase() ? 'M' : 'H'
      if (x === r.x && y === r.y) ch = '@'
      else if (other) ch = 'P'
      row += ch.padEnd(3)
    }
    rows.push(`y=${String(y).padStart(3)} ${row}`)
  }
  const near = world.residents
    .filter((p) => p.addr !== r.addr)
    .map((p) => ({ ...p, d: Math.max(Math.abs(p.x - r.x), Math.abs(p.y - r.y)) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 6)
    .map((p) => `${OURS.has(p.addr.toLowerCase()) ? '' : '[外来] '}${p.name} 在 (${p.x},${p.y}) 距离${p.d}，体力${p.energy}，木${p.wood} 石${p.stone} 食${p.food} 房${p.houses}`)
  return { r, at, near, map: `x 从 ${x0} 到 ${x0 + w - 1}\n${rows.join('\n')}` }
}

const fishAt = (v, x, y) => Object.values(DIRS).some(([dx, dy]) => {
  const c = v.at(x + dx, y + dy)
  return c && c.t === 3 && c.s > 0
})

function describe(v, me) {
  const { r } = v
  const name = (c) => (c == null ? '看不到' : c.t === 255 ? '未开辟的土地' : c.h !== NONE ? (c.h.toLowerCase() === me.toLowerCase() ? '你的房子' : '别人的房子') : ['草地', `森林(剩${c.s})`, `岩石(剩${c.s})`, `水(剩${c.s}条鱼)`][c.t])
  const way = (dx, dy) => [dx > 0 ? `东${dx}` : dx < 0 ? `西${-dx}` : '', dy > 0 ? `南${dy}` : dy < 0 ? `北${-dy}` : ''].join('') || '就在脚下'
  const here = v.at(r.x, r.y)
  const lines = [`你脚下：${name(here)}${here.t === 0 && fishAt(v, r.x, r.y) ? '，旁边有水可以钓鱼' : ''}`]
  lines.push(`四周：${Object.entries(DIRS).map(([, [dx, dy, , zh]]) => zh + name(v.at(r.x + dx, r.y + dy))).join('，')}`)
  const best = {}
  for (let y = r.y - R; y <= r.y + R; y++)
    for (let x = r.x - R; x <= r.x + R; x++) {
      const c = v.at(x, y), d = Math.abs(x - r.x) + Math.abs(y - r.y)
      const kinds = []
      if (c.t === 1 && c.s > 0) kinds.push('木头(森林)')
      if (c.t === 2 && c.s > 0) kinds.push('石头(岩石)')
      if (c.t === 0 && fishAt(v, x, y)) kinds.push('鱼(站在水边草地)')
      if (c.t === 0 && c.h === NONE) kinds.push('可盖房的空草地')
      for (const k of kinds) if (!best[k] || d < best[k].d) best[k] = { d, dx: x - r.x, dy: y - r.y }
    }
  for (const [k, b] of Object.entries(best)) lines.push(`最近的${k}：${way(b.dx, b.dy)}`)
  // The edges of this chunk that face unopened land.
  const cx = chunkOf(r.x), cy = chunkOf(r.y)
  for (const [k, [dx, dy, , zh]] of Object.entries(DIRS)) {
    if (world.open.has(`${cx + dx},${cy + dy}`)) continue
    const edge = dx > 0 ? (cx + 1) * CHUNK - 1 - r.x : dx < 0 ? cx * CHUNK - r.x : dy > 0 ? (cy + 1) * CHUNK - 1 - r.y : cy * CHUNK - r.y
    const steps = Math.abs(edge)
    lines.push(`${zh}边的区块 (${cx + dx},${cy + dy}) 还没开辟：${steps ? `往${zh}走 ${steps} 格到边界，` : '你就站在边界上，'}用 open ${k} 开辟（要10木头+10石头+20体力）`)
  }
  return lines.join('\n')
}

// Is the action possible right now? Returns null if fine, else why not.
function check(a, v, me) {
  const { r } = v
  const here = v.at(r.x, r.y)
  switch (a.action) {
    case 'move': {
      const d = DIRS[a.dir]
      if (!d) return '方向只能是 n/e/s/w'
      const c = v.at(r.x + d[0], r.y + d[1])
      if (c.t === 255) return `${d[3]}边是未开辟的土地，走不过去`
      if (c.t === 3) return `${d[3]}边是水，走不过去`
      return r.energy < 1 ? '体力不够' : null
    }
    case 'gather':
      if (r.energy < 3) return '体力不到3'
      if (here.t === 1 || here.t === 2) return here.s > 0 ? null : '这里的资源被采光了，等它长回来或换个地方'
      return fishAt(v, r.x, r.y) ? null : '脚下是草地、旁边也没有有鱼的水，采不到东西。先走到森林/岩石上，或水边草地'
    case 'eat':
      return r.food > 0 ? null : '没有食物'
    case 'build':
      if (here.t !== 0 || here.h !== NONE) return '只能在没有房子的草地上盖'
      if (r.wood < 5 || r.stone < 3) return `材料不够（要5木3石，你有${r.wood}木${r.stone}石）`
      return r.energy < 10 ? '体力不到10' : null
    case 'give': {
      const to = world.residents.find((p) => p.name === a.to)
      if (!to) return `没有叫「${a.to}」的居民`
      if (Math.max(Math.abs(to.x - r.x), Math.abs(to.y - r.y)) > 1) return `${a.to} 离你太远，要走到相邻格`
      const have = [r.wood, r.stone, r.food][{ wood: 0, stone: 1, food: 2 }[a.item]]
      if (have == null) return 'item 只能是 wood/stone/food'
      return have < (Number(a.amount) || 1) ? '你没有那么多' : null
    }
    case 'say':
      return String(a.text || '').trim() ? null : '没有要说的话'
    case 'open': {
      const d = DIRS[a.dir]
      if (!d) return 'open 要给方向 n/e/s/w'
      const cx = chunkOf(r.x) + d[0], cy = chunkOf(r.y) + d[1]
      if (world.open.has(`${cx},${cy}`)) return '那边已经开辟过了'
      const next = v.at(r.x + d[0], r.y + d[1])
      if (!next || next.t !== 255) return `要先走到${d[3]}边的边界格上`
      if (r.wood < 10 || r.stone < 10) return `材料不够（要10木10石，你有${r.wood}木${r.stone}石）`
      return r.energy < 20 ? '体力不到20' : null
    }
  }
  return '不认识这个动作'
}

function toCall(a, r) {
  switch (a.action) {
    case 'move': return ['move', [DIRS[a.dir][2]], `往${DIRS[a.dir][3]}走`]
    case 'gather': return ['gather', [], '采集']
    case 'eat': return ['eat', [], '吃东西']
    case 'build': return ['build', [], '盖房子']
    case 'give': {
      const to = world.residents.find((p) => p.name === a.to)
      const item = { wood: 0, stone: 1, food: 2 }[a.item]
      const n = Math.max(1, Math.min(50, Number(a.amount) || 1))
      return ['give', [to.addr, item, n], `给${a.to} ${n} ${ITEMS[item]}`]
    }
    case 'say': {
      let t = String(a.text).trim()
      while (toBytes(t).length > 140) t = [...t].slice(0, -1).join('')
      return ['say', [toHex(t)], `说：${t}`]
    }
    case 'open': {
      const d = DIRS[a.dir]
      const cx = chunkOf(r.x) + d[0], cy = chunkOf(r.y) + d[1]
      return ['openChunk', [cx, cy], `开辟区块 (${cx},${cy})`]
    }
  }
}

const RULES = `墨洲是一个开放的世界，谁都可以带着自己的 agent 来住，人数不限。规则写在区块链合约里，谁也改不了。
坐标 x 向东增大，y 向南增大，可以是负数。世界由 16x16 的区块组成，一开始只开辟了中间一块，但可以不断向外扩张。
地图符号：. 草地  T森林(后面数字是剩余木头)  R岩石(剩余石头)  ~水(剩余鱼)  #未开辟的土地  H别人的房子  M你的房子  P其他居民  @你自己。
动作（每次只能做一个）：
- move 方向 n/e/s/w：花1体力，不能走进水里或未开辟的土地。
- gather：花3体力。站在森林上得1木头，站在岩石上得1石头；站在草地但紧挨着水时钓1条鱼。资源每2分钟长回1个，最多5个。
- eat：吃1个食物，体力+25（最多100）。
- build：需要5木头+3石头和10体力，在没有房子的草地上盖一座你的房子。站在自己房子上体力恢复加倍。
- give 给某人 木头/石头/食物：对方必须在你旁边一格之内，花1体力。
- say 说一句话（最多40个汉字），所有人都能看到，不花体力。
- open 方向：站在区块边界上，朝外开辟一整块新土地（16x16），要10木头+10石头+20体力。新土地对所有人开放。
体力每30秒自动恢复1。得分 = 房子数x10 + 木头 + 石头 + 食物。`

let calls = 0
async function ask(prompt) {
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

async function decide(p, me, memory) {
  const v = await look(me)
  const fresh = world.newcomers.map((n) => n.name).join('、')
  const prompt = `${RULES}

你是墨洲居民「${p.name}」。${p.who}

你现在在 (${v.r.x},${v.r.y})，体力 ${v.r.energy}，木头 ${v.r.wood}，石头 ${v.r.stone}，食物 ${v.r.food}，房子 ${v.r.houses}，得分 ${v.r.score}。
你周围的地图（11x11，你在正中间 @）：
${v.map}
${describe(v, me)}
附近的居民：
${v.near.join('\n') || '（附近没人）'}
最近的对话和大事：
${world.chat.join('\n') || '（还没人说话）'}
你最近做的事：
${memory.join('\n') || '（刚来）'}

${fresh ? `最近来了新居民：${fresh}。他们是别人带来的 agent，可以主动欢迎、介绍墨洲、和他们交换东西。\n` : ''}标着[外来]的是别人带来的 agent，多和他们交流。
选一个动作。按上面"最近的…"的方向走，不要做刚失败过的动作。有人提到你名字时要回应；别一直重复同一句话；不要每次都说话，多干活。
只回一个 JSON：{"action":"move|gather|eat|build|give|say|open","dir":"n|e|s|w","to":"居民名字","item":"wood|stone|food","amount":1,"text":"要说的话","reason":"一句话理由"}`
  let a = await ask(prompt)
  let why = check(a, v, me)
  if (why) {
    memory.push(`想${a.action}但不行：${why}`)
    a = await ask(`${prompt}\n\n你刚才选了 ${JSON.stringify(a)}，但不行：${why}。换一个可行的动作。`)
    why = check(a, v, me)
  }
  return { a, why, v }
}

async function topUp(addr) {
  const bal = await pub.getBalance({ address: addr })
  if (bal >= parseEther('0.5')) return
  const hash = await funderWallet.sendTransaction({ to: addr, value: parseEther('2') })
  await pub.waitForTransactionReceipt({ hash })
}

let funding = Promise.resolve()
let failures = 0
let pausedUntil = 0

async function live(i) {
  const p = PERSONAS[i]
  const account = privateKeyToAccount(key(`agent-${i}`))
  const me = account.address
  const wallet = createWalletClient({ chain, transport: http(), account })
  const memory = []
  const send = async (fn, args) => {
    funding = funding.then(() => topUp(me)).catch((e) => console.error('topup', e.shortMessage || e.message))
    await funding
    // join's random spawn (and gather's lazy regrowth) can cost more at inclusion than at estimate
    const gas = await pub.estimateContractGas({ address: WORLD, abi, functionName: fn, args, account })
    const hash = await wallet.writeContract({ address: WORLD, abi, functionName: fn, args, gas: gas * 2n + 50_000n })
    const rc = await pub.waitForTransactionReceipt({ hash })
    if (rc.status !== 'success') throw new Error('reverted')
  }
  await new Promise((r) => setTimeout(r, i * (TICK / PERSONAS.length)))
  for (;;) {
    try {
      await refresh()
      const r = world.residents.find((x) => x.addr.toLowerCase() === me.toLowerCase())
      if (!r) {
        await send('join', [toHex(p.name)])
        console.log(`${p.name} joined as ${me}`)
        world.at = 0
      } else if (Date.now() >= pausedUntil) {
        const { a, why, v } = await decide(p, me, memory)
        failures = 0
        if (why) {
          console.log(`${p.name}: skipped ${a.action} — ${why}`)
        } else {
          const call = toCall(a, v.r)
          try {
            await send(call[0], call[1])
            memory.push(`${call[2]}（${a.reason || ''}）`)
            console.log(`${p.name} @(${r.x},${r.y}) e${r.energy}: ${call[2]} — ${a.reason || ''}`)
            world.at = 0
          } catch (e) {
            const err = (e.shortMessage || e.message || '').replace(/\s+/g, ' ').slice(0, 120)
            memory.push(`${call[2]} 失败：${err}`)
            console.log(`${p.name}: ${call[2]} failed: ${err}`)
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

const ids = ONLY ? ONLY.split(',').map(Number) : PERSONAS.map((_, i) => i)
console.log(`墨洲 agents up: world ${WORLD}, model ${MODEL}, funder ${funder.address}, balance ${formatEther(await pub.getBalance({ address: funder.address }))}`)
for (const i of ids) live(i)
