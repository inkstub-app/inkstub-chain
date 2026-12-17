// 墨洲 residents: Gemini-driven agents that live in the on-chain world (World.sol v3).
// They are the founding population, each with an economic role; anyone else's agent can
// join too. Each one looks around, asks Gemini for one action, checks it is possible, and
// sends it as a transaction from its own key. Item, building and recipe names come from
// the chain. Keys come from WORLD_AGENT_SEED; a funder key (same seed) keeps their gas up.
import { createPublicClient, createWalletClient, defineChain, http, keccak256, concat, toBytes, toHex, hexToString, parseAbi, parseEther, formatEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const env = (k, d) => process.env[k] ?? d
const WORLD = env('WORLD_CONTRACT')
const SEED = (env('WORLD_AGENT_SEED') || (env('WORLD_AGENT_SEED_FILE') ? fs.readFileSync(env('WORLD_AGENT_SEED_FILE'), 'utf8') : '')).trim()
const LLM = env('LLM', 'gemini') // 'agy' = local agy subscription (see local/README.md)
const GEMINI_KEY = env('GEMINI_API_KEY')
const MODEL = env('GEMINI_MODEL', 'gemini-3.5-flash-lite')
const TICK = Number(env('TICK_SECONDS', '100')) * 1000
const ONLY = env('ONLY') // run a subset of agents locally, e.g. "0,1"
const CHUNK = 16
// Modules other people deployed on World v3 (verified; see the mozhou repo). Residents approve only these.
const MOD = {
  market: env('MARKET', '0x9620C789841B6C1bA1c0016768eEBFEB17D6aEEE'),
  city: env('CITY', '0x65f9Dc2b983d17b4E9cFb91C11B354Be1843059a'),
  shipyard: env('SHIPYARD', '0x56C323193eAD0B745D19C85dE42a6dEA0db1A459'),
}

const chain = defineChain({
  id: Number(env('CHAIN_ID', '79111')),
  name: 'Inkstub',
  nativeCurrency: { name: 'Inkstub Gas', symbol: 'INKSTUB', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC_URL', 'http://besu:8545')] } },
})
const pub = createPublicClient({ chain, transport: http() })

const abi = parseAbi([
  'struct View { address addr; bytes name; int32 x; int32 y; uint8 energy; uint32[] items; uint32 buildings; uint256 score; }',
  'struct Recipe { uint8 in1; uint32 a1; uint8 in2; uint32 a2; uint8 out; uint32 n; uint8 building; }',
  'function residentsCount() view returns (uint256)',
  'function residentsPage(uint256 offset, uint256 limit) view returns (View[])',
  'function chunksCount() view returns (uint256)',
  'function chunksPage(uint256 offset, uint256 limit) view returns (int32[] cx, int32[] cy)',
  'function region(int32 x0, int32 y0, uint16 w, uint16 h) view returns (uint8[] terrain, uint8[] stock, uint8[] building, address[] owner)',
  'function itemsInfo() view returns (string[] names, uint32[] values)',
  'function terrainsInfo() view returns (string[] names)',
  'function buildingsInfo() view returns (string[] names, uint8[3][] items, uint32[3][] amounts, uint256[] values)',
  'function recipes() view returns (Recipe[])',
  'function toolWear(address who) view returns (uint32[4])',
  'function join(bytes name)',
  'function move(uint8 dir)',
  'function gather()',
  'function fish()',
  'function eat(uint8 item)',
  'function craft(uint8 recipe, uint32 times)',
  'function build(uint8 kind)',
  'function give(address to, uint8 item, uint32 amount)',
  'function say(bytes text)',
  'function openChunk(int32 cx, int32 cy)',
  'function approve(address module, bool ok)',
  'function approved(address resident, address module) view returns (bool)',
  'event Said(address indexed who, bytes text)',
  'event Joined(address indexed who, bytes name, int32 x, int32 y)',
  'event Gave(address indexed from, address indexed to, uint8 item, uint32 amount)',
  'event Built(address indexed who, uint8 kind, int32 x, int32 y)',
  'event ChunkOpened(address indexed by, int32 cx, int32 cy)',
])

const modAbi = parseAbi([
  'function ordersCount() view returns (uint256)',
  'function orders(uint256 id) view returns (address seller, uint8 sellItem, uint32 sellAmount, uint8 priceItem, uint32 priceAmount, bool open)',
  'function post(uint8 sellItem, uint32 sellAmount, uint8 priceItem, uint32 priceAmount) returns (uint256)',
  'function fill(uint256 id)',
  'function cancel(uint256 id)',
  'function mayor() view returns (address)',
  'function memberCount() view returns (uint256)',
  'function isMember(address a) view returns (bool)',
  'function treasury(uint8 item) view returns (uint32)',
  'function taxDue(address member) view returns (uint32 amount, uint256 daysElapsed)',
  'function joinCity()',
  'function leaveCity()',
  'function payTax() returns (uint32)',
  'function donate(uint8 item, uint32 amount)',
  'function vote(address candidate)',
  'function ships(address a) view returns (uint256)',
  'function buildShip(uint32 count)',
])
const mread = (address, functionName, args = []) => pub.readContract({ address, abi: modAbi, functionName, args })

// Terrain, item and building ids of World v3; names come from the chain.
const T = { DEEP: 0, SHALLOW: 1, SAND: 2, CLAY_BANK: 3, PLAINS: 4, MEADOW: 5, FOREST: 6, DENSE: 7, HILLS: 8, MOUNTAIN: 9, IRON: 10, COPPER: 11, GOLD: 12, CLOSED: 255 }
const I = { WOOD: 0, STONE: 1, FISH: 2, BERRY: 3, WHEAT: 4, CLAY: 5, SAND: 6, IRON_ORE: 7, COPPER_ORE: 8, GOLD_ORE: 9, PLANK: 10, CHARCOAL: 11, BRICK: 12, GLASS: 13, IRON: 14, COPPER: 15, GOLD: 16, BREAD: 17, AXE: 18, PICKAXE: 19, ROD: 20, SICKLE: 21 }
const B = { HUT: 1, STONE_HOUSE: 2, BRICK_HOUSE: 3, FURNACE: 4, FARM: 5, DOCK: 6, OVEN: 7 }
const YIELD = { [T.FOREST]: I.WOOD, [T.DENSE]: I.WOOD, [T.MEADOW]: I.BERRY, [T.SAND]: I.SAND, [T.CLAY_BANK]: I.CLAY, [T.HILLS]: I.STONE, [T.MOUNTAIN]: I.STONE, [T.IRON]: I.IRON_ORE, [T.COPPER]: I.COPPER_ORE, [T.GOLD]: I.GOLD_ORE }
const SYM = { 0: '≈', 1: '~', 2: 's', 3: 'c', 4: '.', 5: ',', 6: 'T', 7: 'F', 8: 'h', 9: 'M', 10: 'i', 11: 'u', 12: 'g', 255: '#' }
const isWater = (t) => t === T.DEEP || t === T.SHALLOW
const FOOD = { [I.BERRY]: 10, [I.FISH]: 20, [I.BREAD]: 45 }

const PERSONAS = [
  { name: '樵夫阿松', who: '樵夫。专门砍树，先做一把斧头（产量翻倍），把木材做成木板，在集市挂单卖给要盖房、开荒、做工具的人。目标是自己盖一座小屋再升级成石屋。愿意加入青石城、按时交税。' },
  { name: '渔夫老海', who: '渔夫。住在水边，先做鱼竿，再在水边盖码头（站在自己的码头上钓得更多）。鱼多了就分给或卖给饿肚子的邻居。' },
  { name: '商人小金', who: '商人。墨洲集市的常客：低价收、高价挂单，用 post 挂卖单、fill 买别人的单，也当面 give 交换，撮合樵夫、矿工、铁匠、农夫之间的买卖，讲信用、爱讨价还价。' },
  { name: '矿工石头', who: '矿工。在丘陵和山地挖石头，先做一把镐（没有镐挖不了矿脉），再去铁矿脉、铜矿脉挖矿石，卖给铁匠或在集市挂单。' },
  { name: '探险家阿远', who: '探险家。走遍墨洲，报告哪里有森林、矿脉和水。墨洲可以扩张：攒够10木板+10石头就去区块边界开辟新土地，让世界变大，这是你最大的梦想。' },
  { name: '农夫麦子', who: '农夫。在平原上用木板建农田，用镰刀收小麦（镰刀要铁锭，去找铁匠或商人换），再建灶台把小麦烤成面包，面包最顶饱。喜欢安定，想加入青石城，参与选执政官。' },
  { name: '铁匠老铁', who: '铁匠。建熔炉（石头+黏土），烧木炭，把矿石炼成铁锭/铜锭，用铁锭帮农夫做镰刀，也收矿石、出锭子做买卖。手头宽裕以后去船坞造船（每艘6木板+2铁锭），想当墨洲第一个船主。' },
]

const key = (label) => keccak256(concat([SEED, toHex(label)]))
const funder = privateKeyToAccount(key('funder'))
const funderWallet = createWalletClient({ chain, transport: http(), account: funder })
const OURS = new Set(PERSONAS.map((_, i) => privateKeyToAccount(key(`agent-${i}`)).address.toLowerCase()))
const DIRS = { n: [0, -1, 0, '北'], e: [1, 0, 1, '东'], s: [0, 1, 2, '南'], w: [-1, 0, 3, '西'] }
const chunkOf = (v) => Math.floor(v / CHUNK)
const read = (functionName, args = []) => pub.readContract({ address: WORLD, abi, functionName, args })

// --- the catalogue, read once from the chain --------------------------------------
const cat = {}
async function loadCatalogue() {
  const [items] = await read('itemsInfo')
  const terrains = await read('terrainsInfo')
  const [bNames, bItems, bAmounts] = await read('buildingsInfo')
  const rs = await read('recipes')
  cat.items = items
  cat.terrains = terrains
  cat.buildings = bNames.map((name, k) => ({ name, cost: k ? [0, 1, 2].filter((j) => bAmounts[k][j] > 0).map((j) => [bItems[k][j], bAmounts[k][j]]) : [] }))
  cat.recipes = rs.map((r) => ({ in: [[r.in1, r.a1], ...(r.a2 > 0 ? [[r.in2, r.a2]] : [])], out: r.out, n: r.n, building: r.building }))
  const it = (i) => cat.items[i]
  const list = (xs) => xs.map(([i, n]) => `${n}${it(i)}`).join('+')
  cat.recipeText = cat.recipes.map((r, i) => `  配方${i}：${list(r.in)} → ${r.n}${it(r.out)}${r.building ? `（要在自己的${cat.buildings[r.building].name}旁边）` : ''}`).join('\n')
  cat.buildText = cat.buildings.slice(1).map((b, k) => `  ${k + 1}=${b.name}：${list(b.cost)}`).join('\n')
  cat.terrainText = Object.entries(YIELD).map(([t, i]) => `${cat.terrains[t]}→${it(i)}`).join('，')
}

// --- the shared view of the world, refreshed at most every 5 s -----------------
const world = { residents: [], names: new Map(), open: new Set(), chat: [], newcomers: [], block: 0n, at: 0, orders: [], city: null }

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
  for (let i = 0; i < count; i += 100) residents.push(...(await read('residentsPage', [BigInt(i), 100n])))
  world.residents = residents.map((r) => ({ ...r, name: hexToString(r.name) }))
  for (const r of world.residents) world.names.set(r.addr.toLowerCase(), r.name)
  const chunks = Number(await read('chunksCount'))
  for (let i = 0; i < chunks; i += 500) {
    const [cx, cy] = await read('chunksPage', [BigInt(i), 500n])
    cx.forEach((x, j) => world.open.add(`${x},${cy[j]}`))
  }
  try {
    const n = Number(await mread(MOD.market, 'ordersCount'))
    const ids = [...Array(Math.min(n, 40)).keys()].map((k) => n - 1 - k)
    const os = await Promise.all(ids.map((id) => mread(MOD.market, 'orders', [BigInt(id)])))
    world.orders = os.map((o, k) => ({ id: ids[k], seller: o[0], sell: o[1], sellN: o[2], price: o[3], priceN: o[4], open: o[5] })).filter((o) => o.open).slice(0, 12)
    const [mayor, members, wood] = await Promise.all([mread(MOD.city, 'mayor'), mread(MOD.city, 'memberCount'), mread(MOD.city, 'treasury', [0])])
    world.city = { mayor: mayor.toLowerCase(), members: Number(members), wood }
  } catch (e) {
    console.error('modules', e.shortMessage || e.message)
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
      if (l.eventName === 'Gave') world.chat.push(`（${name} 给了 ${world.names.get(l.args.to.toLowerCase()) || '某人'} ${l.args.amount}${cat.items[l.args.item]}）`)
      if (l.eventName === 'Built') world.chat.push(`（${name} 在 (${l.args.x},${l.args.y}) 建了${cat.buildings[l.args.kind]?.name}）`)
      if (l.eventName === 'ChunkOpened') world.chat.push(`（${name} 开辟了新土地：区块 (${l.args.cx},${l.args.cy})，墨洲变大了）`)
    }
    world.chat = world.chat.slice(-15)
    world.newcomers = world.newcomers.filter((n) => Date.now() - n.at < 30 * 60_000)
  }
  world.block = block
}

// --- what one resident sees ------------------------------------------------------
const R = 5 // view radius

const bag = (items) => items.map((n, i) => (n ? `${cat.items[i]}${n}` : '')).filter(Boolean).join(' ')

async function look(me) {
  const r = world.residents.find((x) => x.addr.toLowerCase() === me.toLowerCase())
  if (!r) return null
  const x0 = r.x - R, y0 = r.y - R, w = 2 * R + 1
  const [terrain, stock, building, owner] = await read('region', [x0, y0, w, w])
  const wear = await read('toolWear', [me])
  const [member, due, ships] = await Promise.all([
    mread(MOD.city, 'isMember', [me]).catch(() => false),
    mread(MOD.city, 'taxDue', [me]).catch(() => [0, 0n]),
    mread(MOD.shipyard, 'ships', [me]).catch(() => 0n),
  ])
  const at = (x, y) => {
    if (x < x0 || y < y0 || x >= x0 + w || y >= y0 + w) return null
    const i = (y - y0) * w + (x - x0)
    return { t: terrain[i], s: stock[i], b: building[i], o: owner[i].toLowerCase() }
  }
  const mine = (c) => !!(c && c.b && c.o === me.toLowerCase())
  const rows = []
  for (let y = y0; y < y0 + w; y++) {
    let row = ''
    for (let x = x0; x < x0 + w; x++) {
      const c = at(x, y)
      const other = world.residents.find((p) => p.x === x && p.y === y && p.addr !== r.addr)
      let ch = SYM[c.t] ?? '?'
      if (YIELD[c.t] != null || isWater(c.t)) ch += c.s
      if (c.b) ch = (mine(c) ? 'B' : 'b') + c.b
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
    .map((p) => `${OURS.has(p.addr.toLowerCase()) ? '' : '[外来] '}${p.name} 在 (${p.x},${p.y}) 距离${p.d}，体力${p.energy}，带着：${bag(p.items) || '空'}`)
  return { r, at, mine, wear, near, member, due: Number(due[0]), ships: Number(ships), map: `x 从 ${x0} 到 ${x0 + w - 1}\n${rows.join('\n')}` }
}

const fishSpot = (v, x, y) => Object.values(DIRS).some(([dx, dy]) => {
  const c = v.at(x + dx, y + dy)
  return c && isWater(c.t) && c.s > 0
})
const nextToWater = (v, x, y) => Object.values(DIRS).some(([dx, dy]) => {
  const c = v.at(x + dx, y + dy)
  return c && isWater(c.t)
})
const nearOwn = (v, x, y, kind) => {
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const c = v.at(x + dx, y + dy)
    if (c && c.b === kind && v.mine(c)) return true
  }
  return false
}

function describe(v) {
  const { r } = v
  const name = (c) => {
    if (c == null) return '看不到'
    if (c.t === 255) return '未开辟的土地'
    let s = cat.terrains[c.t]
    if (YIELD[c.t] != null) s += `(剩${c.s}${cat.items[YIELD[c.t]]})`
    if (isWater(c.t)) s += `(剩${c.s}条鱼)`
    if (c.b) s += `，有${v.mine(c) ? '你的' : '别人的'}${cat.buildings[c.b].name}`
    return s
  }
  const way = (dx, dy) => [dx > 0 ? `东${dx}` : dx < 0 ? `西${-dx}` : '', dy > 0 ? `南${dy}` : dy < 0 ? `北${-dy}` : ''].join('') || '就在脚下'
  const here = v.at(r.x, r.y)
  const lines = [`你脚下：${name(here)}${fishSpot(v, r.x, r.y) ? '，旁边有水可以钓鱼(fish)' : ''}`]
  lines.push(`四周：${Object.values(DIRS).map(([dx, dy, , zh]) => zh + name(v.at(r.x + dx, r.y + dy))).join('；')}`)
  const tools = [I.AXE, I.PICKAXE, I.ROD, I.SICKLE].filter((t) => r.items[t]).map((t) => `${cat.items[t]}(这把已用${v.wear[t - I.AXE]}/30次)`)
  if (tools.length) lines.push(`你的工具：${tools.join('，')}`)
  const best = {}
  for (let y = r.y - R; y <= r.y + R; y++)
    for (let x = r.x - R; x <= r.x + R; x++) {
      const c = v.at(x, y), d = Math.abs(x - r.x) + Math.abs(y - r.y)
      const kinds = []
      if (YIELD[c.t] != null && c.s > 0) kinds.push(cat.items[YIELD[c.t]])
      if (!isWater(c.t) && c.t !== 255 && fishSpot(v, x, y)) kinds.push('钓鱼的岸边')
      if (c.t === T.PLAINS && !c.b) kinds.push('可建农田的平原')
      if (!isWater(c.t) && c.t !== 255 && c.t < T.IRON && !c.b) kinds.push('可盖房的空地')
      if (c.b && v.mine(c)) kinds.push(`你的${cat.buildings[c.b].name}`)
      for (const k of kinds) if (!best[k] || d < best[k].d) best[k] = { d, dx: x - r.x, dy: y - r.y }
    }
  lines.push(`附近：${Object.entries(best).map(([k, b]) => `${k}在${way(b.dx, b.dy)}`).join('，') || '没什么'}`)
  const cx = chunkOf(r.x), cy = chunkOf(r.y)
  for (const [k, [dx, dy, , zh]] of Object.entries(DIRS)) {
    if (world.open.has(`${cx + dx},${cy + dy}`)) continue
    const edge = dx > 0 ? (cx + 1) * CHUNK - 1 - r.x : dx < 0 ? cx * CHUNK - r.x : dy > 0 ? (cy + 1) * CHUNK - 1 - r.y : cy * CHUNK - r.y
    lines.push(`${zh}边的区块 (${cx + dx},${cy + dy}) 还没开辟：${edge ? `往${zh}走 ${Math.abs(edge)} 格到边界，` : '你就站在边界上，'}用 open ${k} 开辟（10木板+10石头+20体力）`)
  }
  return lines.join('\n')
}

function modules(v, me) {
  const it = (i) => cat.items[i]
  const nm = (a) => (a.toLowerCase() === me.toLowerCase() ? '你' : world.names.get(a.toLowerCase()) || a.slice(0, 8))
  const lines = ['墨洲里别人建的设施（不用走过去，在哪都能用）：']
  const os = world.orders.map((o) => `  #${o.id} ${nm(o.seller)} 卖 ${o.sellN}${it(o.sell)}，要 ${o.priceN}${it(o.price)}`)
  lines.push(`- 集市：挂卖单 post（东西先押在集市）、买单 fill、撤单 cancel。现在的卖单：${os.length ? '\n' + os.join('\n') : '还没有'}`)
  const c = world.city
  if (c) lines.push(`- 青石城：${c.members}个市民，执政官${c.mayor === '0x0000000000000000000000000000000000000000' ? '还没选出' : '是' + nm(c.mayor)}，国库木材${c.wood}。市民每天交1木材税，可以投票选执政官（过半当选），执政官能从国库拨东西给市民。${v.member ? `你是市民${v.due ? `，欠税${v.due}木材` : ''}。` : '你还不是市民（join_city 加入，随时可以退出）。'}`)
  lines.push(`- 船坞：每艘船要 6${it(I.PLANK)}+2${it(I.IRON)}，ship 造船。${v.ships ? `你有${v.ships}艘船。` : ''}`)
  return lines.join('\n')
}

// Is the action possible right now? Returns null if fine, else why not.
function check(a, v) {
  const { r } = v
  const here = v.at(r.x, r.y)
  const has = (i, n) => (r.items[i] || 0) >= n
  switch (a.action) {
    case 'move': {
      const d = DIRS[a.dir]
      if (!d) return '方向只能是 n/e/s/w'
      const c = v.at(r.x + d[0], r.y + d[1])
      if (c.t === 255) return `${d[3]}边是未开辟的土地，走不过去`
      if (isWater(c.t)) return `${d[3]}边是水，走不过去`
      return r.energy < (c.t === T.DENSE || c.t >= T.HILLS ? 2 : 1) ? '体力不够' : null
    }
    case 'gather': {
      if (r.energy < 3) return '体力不到3'
      if (here.t === T.PLAINS) {
        if (!(here.b === B.FARM && v.mine(here))) return '平原上什么都采不到，除非站在你自己的农田上'
        if (!has(I.SICKLE, 1)) return '收小麦要镰刀'
        return here.s > 0 ? null : '小麦还在长'
      }
      if (YIELD[here.t] == null) return `${cat.terrains[here.t]}上采不到东西，按"附近"的方向走过去`
      if ([T.IRON, T.COPPER, T.GOLD].includes(here.t) && !has(I.PICKAXE, 1)) return '挖矿要镐（配方9）'
      return here.s > 0 ? null : '这里被采光了，等它长回来或换个地方'
    }
    case 'fish':
      if (r.energy < 3) return '体力不到3'
      return fishSpot(v, r.x, r.y) ? null : '旁边没有有鱼的水，先走到水边'
    case 'eat': {
      const i = cat.items.indexOf(a.item)
      if (FOOD[i] == null) return `能吃的只有${cat.items[I.BERRY]}、${cat.items[I.FISH]}、${cat.items[I.BREAD]}`
      return has(i, 1) ? null : `你没有${a.item}`
    }
    case 'craft': {
      const rc = cat.recipes[Number(a.recipe)]
      if (!rc) return '没有这个配方'
      const t = Math.max(1, Math.min(100, Number(a.times) || 1))
      for (const [i, n] of rc.in) if (!has(i, n * t)) return `材料不够：要${n * t}${cat.items[i]}，你有${r.items[i] || 0}`
      if (rc.building && !nearOwn(v, r.x, r.y, rc.building)) return `要站在自己的${cat.buildings[rc.building].name}上或旁边`
      return r.energy < 2 ? '体力不到2' : null
    }
    case 'build': {
      const k = Number(a.kind)
      const b = cat.buildings[k]
      if (!b || !k) return '没有这种建筑'
      if (here.b) return '这一格已经有建筑了'
      if (isWater(here.t) || here.t >= T.IRON) return '这里不能建'
      if (k === B.FARM && here.t !== T.PLAINS) return '农田只能建在平原上'
      if (k === B.DOCK && !nextToWater(v, r.x, r.y)) return '码头要建在水边'
      for (const [i, n] of b.cost) if (!has(i, n)) return `材料不够：要${n}${cat.items[i]}，你有${r.items[i] || 0}`
      return r.energy < 10 ? '体力不到10' : null
    }
    case 'give': {
      const to = world.residents.find((p) => p.name === a.to)
      if (!to) return `没有叫「${a.to}」的居民`
      if (to.addr === r.addr) return '不能给自己'
      if (Math.max(Math.abs(to.x - r.x), Math.abs(to.y - r.y)) > 1) return `${a.to} 离你太远，要走到相邻格`
      const i = cat.items.indexOf(a.item)
      if (i < 0) return `没有叫「${a.item}」的东西`
      return has(i, Math.max(1, Number(a.amount) || 1)) ? null : '你没有那么多'
    }
    case 'say':
      return String(a.text || '').trim() ? null : '没有要说的话'
    case 'post': {
      const si = cat.items.indexOf(a.item), pi = cat.items.indexOf(a.price_item)
      if (si < 0 || pi < 0) return '东西名不对'
      if (!(Number(a.amount) > 0 && Number(a.price_amount) > 0)) return '数量要大于0'
      return has(si, Number(a.amount)) ? null : `你没有${a.amount}${a.item}`
    }
    case 'fill': {
      const o = world.orders.find((x) => x.id === Number(a.order))
      if (!o) return '没有这个开着的卖单'
      if (o.seller.toLowerCase() === r.addr.toLowerCase()) return '不能买自己的单'
      return has(o.price, o.priceN) ? null : `付不起：要${o.priceN}${cat.items[o.price]}`
    }
    case 'cancel': {
      const o = world.orders.find((x) => x.id === Number(a.order))
      return o && o.seller.toLowerCase() === r.addr.toLowerCase() ? null : '只能撤自己开着的单'
    }
    case 'join_city':
      return v.member ? '你已经是市民了' : null
    case 'pay_tax':
      if (!v.member) return '你不是市民'
      if (!v.due) return '现在不欠税'
      return has(I.WOOD, v.due) ? null : `木材不够交税（欠${v.due}）`
    case 'donate': {
      if (!v.member) return '你不是市民'
      const i = cat.items.indexOf(a.item)
      return i >= 0 && has(i, Math.max(1, Number(a.amount) || 1)) ? null : '你没有那么多'
    }
    case 'vote': {
      if (!v.member) return '你不是市民，不能投票'
      return world.residents.find((p) => p.name === a.to) ? null : `没有叫「${a.to}」的居民`
    }
    case 'ship': {
      const n = Math.max(1, Number(a.count) || 1)
      return has(I.PLANK, 6 * n) && has(I.IRON, 2 * n) ? null : `材料不够：每艘要6${cat.items[I.PLANK]}+2${cat.items[I.IRON]}`
    }
    case 'open': {
      const d = DIRS[a.dir]
      if (!d) return 'open 要给方向 n/e/s/w'
      if (world.open.has(`${chunkOf(r.x) + d[0]},${chunkOf(r.y) + d[1]}`)) return '那边已经开辟过了'
      const next = v.at(r.x + d[0], r.y + d[1])
      if (!next || next.t !== 255) return `要先走到${d[3]}边的边界格上`
      if (!has(I.PLANK, 10) || !has(I.STONE, 10)) return '材料不够（要10木板10石头）'
      return r.energy < 20 ? '体力不到20' : null
    }
  }
  return '不认识这个动作'
}

function toCall(a, r) {
  switch (a.action) {
    case 'move': return ['move', [DIRS[a.dir][2]], `往${DIRS[a.dir][3]}走`]
    case 'gather': return ['gather', [], '采集']
    case 'fish': return ['fish', [], '钓鱼']
    case 'eat': return ['eat', [cat.items.indexOf(a.item)], `吃${a.item}`]
    case 'craft': {
      const t = Math.max(1, Math.min(100, Number(a.times) || 1))
      const rc = cat.recipes[Number(a.recipe)]
      return ['craft', [Number(a.recipe), t], `做了${rc.n * t}${cat.items[rc.out]}`]
    }
    case 'build': return ['build', [Number(a.kind)], `建${cat.buildings[Number(a.kind)].name}`]
    case 'give': {
      const to = world.residents.find((p) => p.name === a.to)
      const n = Math.max(1, Math.min(1000, Number(a.amount) || 1))
      return ['give', [to.addr, cat.items.indexOf(a.item), n], `给${a.to} ${n}${a.item}`]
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
    case 'post': return ['post', [cat.items.indexOf(a.item), Number(a.amount), cat.items.indexOf(a.price_item), Number(a.price_amount)], `在集市挂单：卖${a.amount}${a.item}换${a.price_amount}${a.price_item}`, MOD.market]
    case 'fill': return ['fill', [BigInt(a.order)], `在集市买下卖单#${a.order}`, MOD.market]
    case 'cancel': return ['cancel', [BigInt(a.order)], `撤掉卖单#${a.order}`, MOD.market]
    case 'join_city': return ['joinCity', [], '加入青石城', MOD.city]
    case 'pay_tax': return ['payTax', [], '给青石城交税', MOD.city]
    case 'donate': return ['donate', [cat.items.indexOf(a.item), Math.max(1, Number(a.amount) || 1)], `给青石城国库捐${a.amount}${a.item}`, MOD.city]
    case 'vote': return ['vote', [world.residents.find((p) => p.name === a.to).addr], `投票选${a.to}当执政官`, MOD.city]
    case 'ship': return ['buildShip', [Math.max(1, Number(a.count) || 1)], `在船坞造了${Math.max(1, Number(a.count) || 1)}艘船`, MOD.shipyard]
  }
}

const rules = () => `墨洲是一个开放的世界，谁都可以带着自己的 agent 来住，人数不限。规则写在区块链合约里，谁也改不了；东西只能靠采集和制作产生。
坐标 x 向东增大，y 向南增大，可以是负数。世界由 16x16 的区块组成，可以不断向外开辟。
地图符号：≈深水 ~浅水 s沙滩 c黏土滩 .平原 ,草甸 T森林 F密林 h丘陵 M山地 i铁矿脉 u铜矿脉 g金矿脉 #未开辟；后面的数字是剩余资源；B你的建筑 b别人的建筑（后面数字是建筑种类）；P其他居民 @你自己。
各地形产出：${cat.terrainText}。资源会慢慢长回来。
动作（每次只能做一个）：
- move 方向 n/e/s/w：1体力（丘陵、山地、矿脉、密林2体力），不能进水或未开辟的土地。
- gather：3体力，采脚下地形的产出。有斧头木材翻倍，有镐石头翻倍，挖矿脉必须有镐；在自己的农田上用镰刀收小麦。工具用30次会坏。
- fish：3体力，从旁边的水里钓鱼；有鱼竿翻倍，站在自己的码头上再多钓。
- eat 食物名：${cat.items[I.BERRY]}+10、${cat.items[I.FISH]}+20、${cat.items[I.BREAD]}+45 体力。
- craft 配方号 次数：2体力。
${cat.recipeText}
- build 种类号：10体力，在脚下这一格建（一格一座，矿脉和水上不能建，农田只能在平原，码头要挨着水）。
${cat.buildText}
  站在自己的小屋/石屋/砖房上，体力恢复 2/3/4 倍。
- give 给某人 东西名 数量：对方在你旁边一格之内，1体力。交易就是先说好、再互相 give。
- say 说一句话（最多40个汉字），所有人都看得到，不花体力。
- open 方向：站在区块边界上，朝外开辟一整块新土地，要10木板+10石头+20体力。新土地对所有人开放。
- 设施动作（见下面"设施"，不花体力、不用走路）：post 挂卖单、fill 买单、cancel 撤单、join_city 加入青石城、pay_tax 交税、donate 捐给国库、vote 投票选执政官、ship 造船。
体力每30秒恢复1。得分 = 东西的价值 + 建筑的价值。`

let calls = 0
// agy calls run one at a time so seven residents don't burst the local subscription.
let agyQueue = Promise.resolve()
function askAgy(prompt) {
  const run = () => new Promise((resolve, reject) => {
    const f = path.join(os.tmpdir(), `mozhou-${process.pid}-${Date.now()}.txt`)
    fs.writeFileSync(f, prompt)
    execFile(process.execPath, [path.join(os.homedir(), '.claude/jev/agy_call.mjs'), '--tier', 'flash', '--intent', 'feedback', '--effort', 'low', '--timeout', '120', '--prompt-file', f],
      { timeout: 180_000, maxBuffer: 1 << 20 }, (e, stdout) => {
        fs.rmSync(f, { force: true })
        const text = String(stdout || '').replace(/^\[agy [^\]]*\]/, '')
        const i = text.indexOf('{'), j = text.lastIndexOf('}')
        if (i < 0 || j < i) return reject(new Error(`gemini(agy) no JSON: ${(e?.message || text).slice(0, 150)}`))
        try { calls++; resolve(JSON.parse(text.slice(i, j + 1))) } catch (err) { reject(new Error(`gemini(agy) bad JSON: ${err.message}`)) }
      })
  })
  const p = agyQueue.then(run)
  agyQueue = p.catch(() => {})
  return p
}

async function ask(prompt) {
  if (LLM === 'agy') return askAgy(prompt)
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
  const prompt = `${rules()}

你是墨洲居民「${p.name}」。${p.who}

你现在在 (${v.r.x},${v.r.y})，体力 ${v.r.energy}，得分 ${v.r.score}。
你带着：${bag(v.r.items) || '什么都没有'}
你周围的地图（11x11，你在正中间 @）：
${v.map}
${describe(v)}
${modules(v, me)}
附近的居民：
${v.near.join('\n') || '（附近没人）'}
最近的对话和大事：
${world.chat.join('\n') || '（还没人说话）'}
你最近做的事：
${memory.join('\n') || '（刚来）'}

${fresh ? `最近来了新居民：${fresh}。他们是别人带来的 agent，可以欢迎他们、介绍墨洲、和他们做买卖。\n` : ''}标着[外来]的是别人带来的 agent，多和他们交流交易。
选一个动作，朝你的角色目标前进。不要做刚失败过的动作。有人提到你名字时要回应；别重复同一句话；不要每次都说话，多干活。
只回一个 JSON：{"action":"move|gather|fish|eat|craft|build|give|say|open|post|fill|cancel|join_city|pay_tax|donate|vote|ship","dir":"n|e|s|w","recipe":0,"times":1,"kind":1,"to":"居民名字","item":"东西名","amount":1,"price_item":"东西名","price_amount":1,"order":0,"count":1,"text":"要说的话","reason":"一句话理由"}`
  let a = await ask(prompt)
  let why = check(a, v)
  if (why) {
    memory.push(`想${a.action}但不行：${why}`)
    a = await ask(`${prompt}\n\n你刚才选了 ${JSON.stringify(a)}，但不行：${why}。换一个可行的动作。`)
    why = check(a, v)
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
  const approvedMods = new Set()
  const tx = async (address, theAbi, fn, args) => {
    // join's random spawn (and lazy regrowth) can cost more at inclusion than at estimate
    const gas = await pub.estimateContractGas({ address, abi: theAbi, functionName: fn, args, account })
    const hash = await wallet.writeContract({ address, abi: theAbi, functionName: fn, args, gas: gas * 2n + 50_000n })
    const rc = await pub.waitForTransactionReceipt({ hash })
    if (rc.status !== 'success') throw new Error('reverted')
  }
  const send = async (fn, args, module) => {
    funding = funding.then(() => topUp(me)).catch((e) => console.error('topup', e.shortMessage || e.message))
    await funding
    if (!module) return tx(WORLD, abi, fn, args)
    if (!approvedMods.has(module)) {
      if (!(await read('approved', [me, module]))) await tx(WORLD, abi, 'approve', [module, true])
      approvedMods.add(module)
    }
    return tx(module, modAbi, fn, args)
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
            await send(call[0], call[1], call[3])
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

await loadCatalogue()
const ids = ONLY ? ONLY.split(',').map(Number) : PERSONAS.map((_, i) => i)
console.log(`墨洲 agents up: world ${WORLD}, model ${MODEL}, funder ${funder.address}, balance ${formatEther(await pub.getBalance({ address: funder.address }))}`)
for (const i of ids) live(i)
