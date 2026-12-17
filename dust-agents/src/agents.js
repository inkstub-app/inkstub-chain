// 墨洲 residents on DUST: the same seven LLM-driven agents, playing the DUST voxel world
// (unmodified DUST physics contracts, our terrain; see inkstub-app/mozhou-dust).
// A resident reads its position, energy and inventory from chain, looks at the blocks around
// it (deterministic terrain + on-chain checks) and asks the model (cluster LiteLLM → MiniMax)
// for a short plan. It then does one step every ~2 s, pre-checking each with
// eth_estimateGas. Failed steps are skipped; the next plan is asked for in the background
// before the current one runs out, and meanwhile the resident repeats what last worked.
import { createPublicClient, createWalletClient, defineChain, http, keccak256, concat, toHex, stringToHex, pad, parseAbi, parseEther, encodeAbiParameters, formatEther } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { readFileSync } from 'node:fs'
import nodeHttp from 'node:http'
import nodeHttps from 'node:https'
import { generateRegion, BLOCKS } from './terrain.mjs'

const env = (k, d) => process.env[k] ?? d
const WORLD = env('DUST_WORLD', '0xea78d44c8Fb712c3020545e88681F6c8F7A07a24')
const SEED = (env('WORLD_AGENT_SEED') || '').trim()
const LLM_URL = env('LLM_URL', 'http://litellm.cryptitalk-wallet.svc.cluster.local:4000/v1/chat/completions')
const LLM_KEY = env('LLM_API_KEY')
const MODEL = env('LLM_MODEL', 'MiniMax-M3.1')
const TICK = Number(env('TICK_SECONDS', '150')) * 1000
const ONLY = env('ONLY') // run a subset locally, e.g. "0,1"
const TERRAIN_SEED = Number(env('TERRAIN_SEED', '79111'))
const DRAND_GENESIS = 1727521075
const MAX_ENERGY = 817600000000000000n

const chain = defineChain({
  id: Number(env('CHAIN_ID', '79111')),
  name: 'Inkstub',
  nativeCurrency: { name: 'Inkstub Gas', symbol: 'INKSTUB', decimals: 18 },
  rpcUrls: { default: { http: [env('RPC_URL', 'http://besu:8545')] } },
})
const pub = createPublicClient({ chain, transport: http() })

const abi = parseAbi([
  'function getRecord(bytes32 tableId, bytes32[] keyTuple) view returns (bytes staticData, bytes32 encodedLengths, bytes dynamicData)',
  'function getObjectTypeAt(uint96 coord) view returns (uint16)',
  'function getRandomSpawnCoord(uint256 randomness, address sender) view returns (uint96)',
  'struct DrandData { uint256[2] signature; uint256 roundNumber; }',
  'function randomSpawn(DrandData drand, uint96 spawnCoord) returns (bytes32)',
  'function moveDirections(bytes32 caller, uint8[] directions)',
  'function mineUntilDestroyed(bytes32 caller, uint96 coord, bytes extraData)',
  'function mineUntilDestroyed(bytes32 caller, uint96 coord, uint16 toolSlot, bytes extraData)',
  'function build(bytes32 caller, uint96 coord, uint16 slot, bytes extraData) returns (bytes32)',
  'struct SlotAmount { uint16 slot; uint16 amount; }',
  'function craft(bytes32 caller, bytes32 recipeId, SlotAmount[] inputs)',
  'function craftWithStation(bytes32 caller, bytes32 station, bytes32 recipeId, SlotAmount[] inputs)',
  'function eat(bytes32 caller, SlotAmount slotAmount)',
  'function setPlayerName(bytes32 caller, string name)',
  'function initChunkCommit(bytes32 caller, uint96 chunkCoord)',
  'function fulfillChunkCommit(uint96 chunkCoord, DrandData drand)',
])

// --- DUST objects, names, recipes -------------------------------------------------
const D = JSON.parse(readFileSync(new URL('./dust.json', import.meta.url), 'utf8'))
const ID = D.objects
const NAME = Object.fromEntries(Object.entries(ID).map(([n, i]) => [i, n]))
const cat = (c) => new Set((D.categories[c] || []).map((n) => ID[n]))
const PASS = cat('PassThrough'), LOGS = cat('Log'), LEAVES = cat('Leaf'), PLANKS = cat('Plank'), ORES = cat('Ore')
const PICKS = cat('Pick'), AXES = cat('Axe'), FOOD = cat('Food')
const ZH = {
  Air: '空气', Water: '水', Bedrock: '基岩', Stone: '石头', Deepslate: '深板岩', Granite: '花岗岩', Tuff: '凝灰岩', Andesite: '安山岩', Diorite: '闪长岩',
  Cobblestone: '圆石', Grass: '草方块', Dirt: '泥土', Moss: '苔藓', Podzol: '灰化土', Mud: '泥', UnrevealedOre: '未知矿石', Gravel: '砂砾', Sand: '沙子', RedSand: '红沙',
  Sandstone: '砂岩', Clay: '黏土', Terracotta: '陶瓦', OakLog: '橡木', BirchLog: '白桦木', SakuraLog: '樱花木', AcaciaLog: '金合欢木', SpruceLog: '云杉木', DarkOakLog: '深色橡木',
  OakLeaf: '橡树叶', BirchLeaf: '白桦叶', SakuraLeaf: '樱花叶', SpruceLeaf: '云杉叶', AcaciaLeaf: '金合欢叶', DarkOakLeaf: '深色橡树叶',
  OakPlanks: '橡木板', BirchPlanks: '白桦木板', SakuraPlanks: '樱花木板', AcaciaPlanks: '金合欢木板', SprucePlanks: '云杉木板', DarkOakPlanks: '深色橡木板',
  CoalOre: '煤矿', CopperOre: '铜矿', IronOre: '铁矿', GoldOre: '金矿', DiamondOre: '钻石矿', NeptuniumOre: '海王星矿', IronBar: '铁锭', GoldBar: '金锭', Diamond: '钻石',
  Workbench: '工作台', Furnace: '熔炉', Powerstone: '能量石', Chest: '箱子', Bed: '床', Torch: '火把', Stick: '木棍', Bucket: '水桶', TextSign: '告示牌',
  WoodenPick: '木镐', WoodenAxe: '木斧', WoodenHoe: '木锄', WoodenWhacker: '木锤', CopperPick: '铜镐', CopperAxe: '铜斧', IronPick: '铁镐', IronAxe: '铁斧',
  Pumpkin: '南瓜', Melon: '西瓜', PumpkinSoup: '南瓜汤', MelonSmoothie: '西瓜冰沙', WheatSlop: '麦糊', Wheat: '小麦', Cactus: '仙人掌', Snow: '雪', Ice: '冰',
  FescueGrass: '羊茅草', SwitchGrass: '柳枝稷', RedMushroom: '红蘑菇', StrawberryBush: '草莓丛', RaspberryBush: '树莓丛', SunFlower: '向日葵', RoseFlower: '玫瑰',
  DandelionFlower: '蒲公英', PeonyFlower: '牡丹', AzaleaFlower: '杜鹃', Algae: '海藻', SeaAnemone: '海葵', Brick: '砖', BrickBlock: '砖块', Glass: '玻璃',
}
const zh = (id) => ZH[NAME[id]] || NAME[id] || `#${id}`
const byZh = (s) => {
  s = String(s || '').trim()
  for (const [n, z] of Object.entries(ZH)) if (z === s) return ID[n]
  return ID[s]
}
const anyOf = { AnyPlank: PLANKS, AnyLog: LOGS, AnyLeaf: LEAVES }
const RECIPES = D.recipes.map((r) => {
  const station = r.station ? ID[r.station] : 0
  const inT = r.inputs.map(([n]) => ID[n]), inA = r.inputs.map(([, a]) => a)
  const outT = r.outputs.map(([n]) => ID[n]), outA = r.outputs.map(([, a]) => a)
  const id = keccak256(encodeAbiParameters(
    [{ type: 'uint16' }, { type: 'uint16[]' }, { type: 'uint16[]' }, { type: 'uint16[]' }, { type: 'uint16[]' }],
    [station, inT, inA, outT, outA]))
  const nm = (n) => (n.startsWith('Any') ? `任意${{ AnyPlank: '木板', AnyLog: '原木', AnyLeaf: '树叶' }[n] || n}` : ZH[n] || n)
  return { id, station, inputs: r.inputs, outputs: r.outputs, text: `${r.inputs.map(([n, a]) => `${a}${nm(n)}`).join('+')} → ${r.outputs.map(([n, a]) => `${a}${nm(n)}`).join('+')}${r.station ? `（要在${ZH[r.station]}旁边）` : ''}` }
})

// --- coords, tables ------------------------------------------------------------------
const u32 = (v) => BigInt(v >>> 0)
const pack = (x, y, z) => (u32(x) << 64n) | (u32(y) << 32n) | u32(z)
const tid = (name) => concat([stringToHex('tb', { size: 2 }), pad('0x', { size: 14 }), stringToHex(name, { size: 16 })])
const T = { name: tid('PlayerName'), commit: tid('V2ChunkCommitmen'), pos: tid('EntityPosition'), energy: tid('Energy'), bitmap: tid('InventoryBitmap'), slot: tid('InventorySlot') }
const rec = (table, keys) => pub.readContract({ address: WORLD, abi, functionName: 'getRecord', args: [table, keys] })
const i32 = (hex) => { const v = Number(BigInt(hex)); return v >= 2 ** 31 ? v - 2 ** 32 : v }
const typeAt = async (c) => Number(await pub.readContract({ address: WORLD, abi, functionName: 'getObjectTypeAt', args: [pack(...c)] }))
const blockEntity = (c) => toHex((3n << 248n) | (pack(...c) << 152n), { size: 32 })

async function state(entity) {
  const [ps] = await rec(T.pos, [entity])
  const [es] = await rec(T.energy, [entity])
  if (ps === '0x' || es === '0x') return null
  const pos = [i32('0x' + ps.slice(2, 10)), i32('0x' + ps.slice(10, 18)), i32('0x' + ps.slice(18, 26))]
  const last = BigInt('0x' + es.slice(2, 34)), e0 = BigInt('0x' + es.slice(34, 66)), drain = BigInt('0x' + es.slice(66, 98))
  const now = BigInt(Math.floor(Date.now() / 1000))
  const energy = e0 - drain * (now > last ? now - last : 0n)
  const [, , dyn] = await rec(T.bitmap, [entity])
  const slots = []
  for (let w = 0; w * 64 + 2 < dyn.length; w++) {
    const word = BigInt('0x' + dyn.slice(2 + w * 64, 2 + w * 64 + 64))
    for (let b = 0; b < 256; b++) if ((word >> BigInt(b)) & 1n) slots.push(w * 256 + b)
  }
  const inv = []
  for (const s of slots) {
    const [st] = await rec(T.slot, [entity, pad(toHex(s), { size: 32 })])
    if (st === '0x') continue
    const type = Number('0x' + st.slice(66, 70)), amount = Number('0x' + st.slice(70, 74))
    if (type && amount) inv.push({ slot: s, type, amount })
  }
  return { pos, energy: energy > 0n ? energy : 0n, inv }
}

// --- terrain: deterministic base + what we have seen change -----------------------
console.log('generating terrain…')
const R = generateRegion(TERRAIN_SEED)
const seen = new Map() // "x,y,z" -> type, overrides learned from chain
const k3 = (c) => c.join(',')
const local = (c) => {
  const s = seen.get(k3(c))
  if (s !== undefined) return s
  const [x, y, z] = c
  if (x < 0 || z < 0 || x >= 512 || z >= 512 || y < 0 || y >= 128) return BLOCKS.Air
  return R.get(x, y, z)
}
const solid = (t) => !PASS.has(t)
const standY = (x, z, near) => {
  for (let y = Math.min(126, near + 4); y >= Math.max(1, near - 8); y--) if (solid(local([x, y - 1, z])) && !solid(local([x, y, z])) && !solid(local([x, y + 1, z]))) return y
  return null
}
const DIRS = { e: [1, 0, '东'], w: [-1, 0, '西'], s: [0, 1, '南'], n: [0, -1, '北'], ne: [1, -1, '东北'], nw: [-1, -1, '西北'], se: [1, 1, '东南'], sw: [-1, 1, '西南'] }
// Direction enum indices in DUST (codegen/common.sol)
const DIR = { '1,0,0': 0, '-1,0,0': 1, '0,1,0': 2, '0,-1,0': 3, '0,0,1': 4, '0,0,-1': 5, '1,1,0': 6, '1,-1,0': 7, '-1,1,0': 8, '-1,-1,0': 9, '1,0,1': 10, '1,0,-1': 11, '-1,0,1': 12, '-1,0,-1': 13, '0,1,1': 14, '0,1,-1': 15, '0,-1,1': 16, '0,-1,-1': 17, '1,1,1': 18, '1,1,-1': 19, '1,-1,1': 20, '1,-1,-1': 21, '-1,1,1': 22, '-1,1,-1': 23, '-1,-1,1': 24, '-1,-1,-1': 25 }
const way = (dx, dz) => [dz < 0 ? `北${-dz}` : dz > 0 ? `南${dz}` : '', dx > 0 ? `东${dx}` : dx < 0 ? `西${-dx}` : ''].join('') || '就在旁边'

// a walking path: up to `steps` columns in a direction, climbing at most 1 per step
function path(pos, dir, steps) {
  const [dx, dz] = DIRS[dir]
  let [x, y, z] = pos
  const moves = []
  for (let i = 0; i < steps; i++) {
    const nx = x + dx, nz = z + dz
    const ny = standY(nx, nz, y)
    if (ny === null || ny > y + 1 || ny < y - 3) break
    if (local([nx, ny - 1, nz]) === BLOCKS.Water) break
    if (ny === y + 1) moves.push(DIR['0,1,0'])
    moves.push(DIR[`${dx},0,${dz}`])
    for (let d = ny; d < y; d++) moves.push(DIR['0,-1,0']) // step down explicitly, or it counts as gliding
    x = nx; y = ny; z = nz
  }
  return { moves, to: [x, y, z] }
}

const exposed = (c) => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([a, b, d]) => PASS.has(local([c[0] + a, c[1] + b, c[2] + d])))
const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2

// blocks around: nearest of each kind, within a horizontal radius
// BFS over standing spots (step up 1, drop up to 3), 8 directions; returns one moveDirections path (≤50 dirs)
// to the first spot where goal() holds, or, if none is reachable, to the reachable spot with the smallest score()
const standable = (x, y, z) => solid(local([x, y - 1, z])) && local([x, y - 1, z]) !== BLOCKS.Water && !solid(local([x, y, z])) && !solid(local([x, y + 1, z]))
function route(pos, goal, score, maxR = 48) {
  const start = pos.join(',')
  const prev = new Map([[start, null]])
  const q = [pos]
  let best = null, bestScore = Infinity
  for (let h = 0; h < q.length && q.length < 40000; h++) {
    const [x, y, z] = q[h]
    const k = k3(q[h])
    if (h > 0 && goal(q[h])) { best = q[h]; bestScore = -1; break }
    const sc = score(q[h])
    if (sc < bestScore) { bestScore = sc; best = q[h] }
    for (const [dx, dz] of Object.values(DIRS)) {
      const nx = x + dx, nz = z + dz
      if (Math.abs(nx - pos[0]) > maxR || Math.abs(nz - pos[2]) > maxR) continue
      for (const ny of [y, y + 1, y - 1, y - 2, y - 3]) {
        if (ny === y + 1 && solid(local([x, y + 2, z]))) continue
        if (ny < y && (solid(local([nx, y, nz])) || solid(local([nx, y + 1, nz])))) continue
        if (!standable(nx, ny, nz)) continue
        const nk = `${nx},${ny},${nz}`
        if (!prev.has(nk)) { prev.set(nk, [k, dx, dz, ny - y]); q.push([nx, ny, nz]) }
        break
      }
    }
  }
  if (!best || best.join(',') === start) return { moves: [], to: pos, reached: false }
  const legs = []
  for (let k = best.join(','); prev.get(k); k = prev.get(k)[0]) legs.push(prev.get(k))
  legs.reverse()
  const moves = []
  let to = [...pos]
  for (const [, dx, dz, dy] of legs) {
    const leg = []
    if (dy === 1) leg.push(DIR['0,1,0'])
    leg.push(DIR[`${dx},0,${dz}`])
    for (let d = 0; d < -dy; d++) leg.push(DIR['0,-1,0'])
    if (moves.length + leg.length > 50) break
    moves.push(...leg)
    to = [to[0] + dx, to[1] + dy, to[2] + dz]
  }
  return { moves, to, reached: bestScore === -1 && to.join(',') === best.join(',') }
}
// exposed blocks of a type, nearest first (horizontal radius r)
function findAll(t, pos, r = 48, n = 6) {
  const out = []
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (let dy = -6; dy <= 10; dy++) {
    const c = [pos[0] + dx, pos[1] + dy, pos[2] + dz]
    if (local(c) === t && exposed(c)) out.push({ c, d: dx * dx + dz * dz + dy * dy })
  }
  return out.sort((a, b) => a.d - b.d).slice(0, n)
}
const headOf = (n) => [n[0], n[1] + 1, n[2]]
// walled in: the block to dig next on the way to (gx, gz) — head level first, then feet, or the ceiling to climb
function digWay(s, gx, gz) {
  const dx = Math.sign(gx - s.pos[0]), dz = Math.sign(gz - s.pos[2])
  const opts = dx || dz ? [[dx, dz], [dx, 0], [0, dz]].filter(([a, b]) => a || b) : []
  for (const [ax, az] of opts)
    for (const c of [[s.pos[0] + ax, s.pos[1] + 1, s.pos[2] + az], [s.pos[0] + ax, s.pos[1], s.pos[2] + az], [s.pos[0], s.pos[1] + 2, s.pos[2]]]) {
      const t = local(c)
      if (solid(t) && t !== BLOCKS.Water && t !== BLOCKS.Bedrock) {
        const tool = s.inv.find((i) => (LOGS.has(t) || LEAVES.has(t) ? AXES : PICKS).has(i.type))
        return { cands: [c], tool, t }
      }
    }
  return null
}
// walk (one tx) to within mining reach of the nearest reachable block of type t
function routeToBlock(pos, t) {
  const cs = findAll(t, pos)
  if (!cs.length) return null
  const r = route(pos, (n) => cs.some(({ c }) => dist2(headOf(n), c) <= 16), (n) => Math.min(...cs.map(({ c }) => dist2(headOf(n), c))))
  return r.moves.length ? r : null
}

function surroundings(pos, radius = 12) {
  const best = new Map()
  const head = [pos[0], pos[1] + 1, pos[2]]
  for (let dx = -radius; dx <= radius; dx++)
    for (let dz = -radius; dz <= radius; dz++)
      for (let dy = -4; dy <= 8; dy++) {
        const c = [pos[0] + dx, pos[1] + dy, pos[2] + dz]
        const t = local(c)
        if (t === BLOCKS.Air || t === BLOCKS.Bedrock || (dy < -1 && !ORES.has(t) && t !== BLOCKS.Ore)) continue
        if (!exposed(c)) continue
        const d = dist2(head, c)
        const b = best.get(t)
        if (!b || d < b.d) best.set(t, { c, d })
      }
  return best
}

// --- the model -----------------------------------------------------------------------
let calls = 0
// all residents together: at most LLM_PER_MIN model calls a minute
const LLM_PER_MIN = Number(env('LLM_PER_MIN', '30'))
const llmTimes = []
async function llmSlot() {
  for (;;) {
    const now = Date.now()
    while (llmTimes.length && llmTimes[0] < now - 60_000) llmTimes.shift()
    if (llmTimes.length < LLM_PER_MIN) { llmTimes.push(now); return }
    await new Promise((r) => setTimeout(r, llmTimes[0] + 60_050 - now))
  }
}
async function ask(prompt) {
  const t0 = Date.now()
  // node:http, not fetch: fetch gives up after 300 s without response headers, and M3.1 can think longer
  const body = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: prompt }], max_tokens: Number(env('LLM_MAX_TOKENS', '32000')), temperature: 0.9 })
  const u = new URL(LLM_URL)
  const [status, d] = await new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? nodeHttps : nodeHttp).request(u, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: `Bearer ${LLM_KEY}` } }, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { buf += c })
      res.on('end', () => { try { resolve([res.statusCode, JSON.parse(buf)]) } catch { resolve([res.statusCode, {}]) } })
      res.on('error', reject)
    })
    req.setTimeout(Number(env('LLM_TIMEOUT_SECONDS', '600')) * 1000, () => req.destroy(new Error('llm timeout')))
    req.on('error', reject)
    req.end(body)
  })
  if (status !== 200) throw new Error(`llm ${status}: ${d.error?.message || ''}`.slice(0, 200))
  calls++
  const raw = d.choices?.[0]?.message?.content || ''
  const text = raw.replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
  const meta = `${((Date.now() - t0) / 1000).toFixed(0)}s, ${d.usage?.completion_tokens ?? '?'} tokens, ${d.choices?.[0]?.finish_reason}`
  try {
    return { ...JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)), meta }
  } catch {
    throw new Error(`unreadable answer (${meta}): ${raw.slice(-160)}`)
  }
}

const PERSONAS = [
  { name: '樵夫阿松', tag: 'QiaofuASong', who: '樵夫。砍树拿原木，做成木板，先做一张工作台，再在工作台旁做木斧（砍树快很多），然后做箱子、床，给自己盖一间木屋。' },
  { name: '渔夫老海', tag: 'YufuLaoHai', who: '住在水边的老海。在海边和河边挖沙子、黏土、砂砾，做水桶，在水边用沙子和木板盖一间看海的小屋。' },
  { name: '商人小金', tag: 'ShangrenXiaoJin', who: '商人。到处收集各种花草、蘑菇和稀奇的方块，做染料，想攒出最多种类的东西，最后用它们盖一个五颜六色的铺子。' },
  { name: '矿工石头', tag: 'KuanggongShiTou', who: '矿工。先砍几块木头做工作台和木镐，然后挖石头、往下挖找矿（煤、铜、铁、金、钻石），石头攒够9块做熔炉。' },
  { name: '探险家阿远', tag: 'TanxianjiaAYuan', who: '探险家。走遍墨洲，翻山过河，去没去过的地方，看见有意思的地形（雪山、沙漠、樱花林）就去看看，路上顺手采点东西。' },
  { name: '农夫麦子', tag: 'NongfuMaiZi', who: '农夫。找南瓜和西瓜，采下来做南瓜汤、西瓜冰沙当食物，体力低了就吃。喜欢平原，想在平原上用泥土和木板围一块地。' },
  { name: '铁匠老铁', tag: 'TiejiangLaoTie', who: '铁匠。挖石头做熔炉，再挖煤矿和铁矿，在熔炉旁把铁矿和煤炼成铁锭，用铁锭在工作台做铁镐、铁斧。' },
]

const rules = () => `这是墨洲，一个建在区块链上的方块世界（DUST 物理规则，谁也改不了）。你是里面的一个居民。
坐标：x 向东增大，z 向南增大，y 是高度（海平面 52）。
动作（计划里的每一步是其中一个）：
- move 方向 n/e/s/w/ne/nw/se/sw 步数1-16：沿地面走一整段路，能爬一格高，不能下水。
- mine 方块名 次数1-5：挖离你最近的那种方块（10格以内，要露在外面），东西进背包。徒手挖很费体力；有斧头砍木头快，有镐挖石头和矿快。
- build 东西名：把背包里的一个方块放在你脚边。工作台、熔炉也是这样放下来。
- craft 配方号：做东西，可做的配方会列出来。有些配方要站在工作台或熔炉旁边（10格以内）。
- eat 食物名：吃南瓜汤、西瓜冰沙、麦糊恢复体力。
- 体力：走路很省；徒手挖一次大约花 1% 体力，有工具省很多；做东西、放方块也花一点。体力用完会死，背包清空。
- 食物：南瓜做南瓜汤、西瓜做西瓜冰沙（徒手就能做，各回约 4% 体力），16 小麦做麦糊。体力低于 40% 时，计划里要先去找南瓜或西瓜、做成食物吃掉；身上随时留一两份食物。`

const FOOD_SRC = new Set([ID.Pumpkin, ID.Melon])
function nearestFood(pos, r = 40) {
  let best = null
  for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) for (let dy = -10; dy <= 10; dy++) {
    const c = [pos[0] + dx, pos[1] + dy, pos[2] + dz]
    if (!FOOD_SRC.has(local(c))) continue
    const d = dx * dx + dz * dz
    if (!best || d < best.d) best = { c, d, t: local(c) }
  }
  return best
}
function describe(s, stations) {
  const sur = surroundings(s.pos)
  const kinds = [...sur.entries()].filter(([t]) => t !== BLOCKS.Water)
    .sort((a, b) => a[1].d - b[1].d).slice(0, 18)
    .map(([t, b]) => `${zh(t)}在${way(b.c[0] - s.pos[0], b.c[2] - s.pos[2])}${b.c[1] - s.pos[1] > 1 ? `、高${b.c[1] - s.pos[1]}格` : b.c[1] - s.pos[1] < -1 ? `、低${s.pos[1] - b.c[1]}格` : ''}`)
  const water = sur.get(BLOCKS.Water)
  const dirs = Object.entries(DIRS).map(([k, [, , n]]) => { const p = path(s.pos, k, 16); return `${n}${p.moves.length ? `能走${Math.max(Math.abs(p.to[0] - s.pos[0]), Math.abs(p.to[2] - s.pos[2]))}格` : '走不了'}` })
  const near = stations.filter((st) => dist2(st.c, [s.pos[0], s.pos[1] + 1, s.pos[2]]) <= 100).map((st) => zh(st.type))
  return [
    `附近（最近的）：${kinds.join('；') || '空旷'}${water ? `；水在${way(water.c[0] - s.pos[0], water.c[2] - s.pos[2])}` : ''}`,
    `各方向：${dirs.join('，')}`,
    near.length ? `身边有：${[...new Set(near)].join('、')}` : '身边没有工作台或熔炉',
    (() => { const f = nearestFood(s.pos); return f ? `最近的食物来源：${zh(f.t)}在${way(f.c[0] - s.pos[0], f.c[2] - s.pos[2])}` : '40格内没有南瓜或西瓜，要走远一点找' })(),
  ].join('\n')
}

const bag = (inv) => inv.map((i) => `${zh(i.type)}${i.amount}`).join(' ')
const count = (inv, set) => inv.filter((i) => set.has(i.type)).reduce((a, i) => a + i.amount, 0)
const has = (inv, name, a) => (anyOf[name] ? count(inv, anyOf[name]) : count(inv, new Set([ID[name]]))) >= a
function craftable(s, stations) {
  const head = [s.pos[0], s.pos[1] + 1, s.pos[2]]
  return RECIPES.map((r, i) => ({ ...r, i })).filter((r) =>
    r.inputs.every(([n, a]) => has(s.inv, n, a)) &&
    (!r.station || stations.some((st) => st.type === r.station && dist2(st.c, head) <= 100)))
}
function takeSlots(inv, inputs) {
  const out = []
  for (const [n, a] of inputs) {
    let need = a
    const set = anyOf[n] || new Set([ID[n]])
    for (const it of inv) {
      if (!need || !set.has(it.type)) continue
      const take = Math.min(need, it.amount - (out.find((o) => o.slot === it.slot)?.amount || 0))
      if (take > 0) { out.push({ slot: it.slot, amount: take }); need -= take }
    }
  }
  return out
}

// --- acting --------------------------------------------------------------------------
const key = (label) => keccak256(concat([SEED, toHex(label)]))
const funder = privateKeyToAccount(key('funder'))
const funderWallet = createWalletClient({ chain, transport: http(), account: funder })
let funding = Promise.resolve()
const viaFunder = (f) => (funding = funding.then(f, f))
async function topUp(addr) {
  const bal = await pub.getBalance({ address: addr })
  if (bal >= parseEther('0.5')) return
  await pub.waitForTransactionReceipt({ hash: await funderWallet.sendTransaction({ to: addr, value: parseEther('2') }) })
}
const stations = [] // { c, type } of workbenches/furnaces our residents placed

// build the action as [fn, args, label, after()] or return a reason it can't be done
function plan(a, s, entity) {
  const head = [s.pos[0], s.pos[1] + 1, s.pos[2]]
  switch (a.action) {
    case 'move': {
      const dir = String(a.dir || '').toLowerCase()
      if (!DIRS[dir]) return '方向不对'
      const n = Math.max(1, Math.min(24, Number(a.steps) || 3))
      const goalP = [s.pos[0] + DIRS[dir][0] * n, s.pos[2] + DIRS[dir][1] * n]
      const d2 = (q) => (q[0] - goalP[0]) ** 2 + (q[2] - goalP[1]) ** 2
      const p = route(s.pos, (q) => d2(q) <= 2, d2, n + 8)
      if (!p.moves.length) return digWay(s, goalP[0], goalP[1]) || `${DIRS[dir][2]}边走不过去`
      return ['moveDirections', [entity, p.moves], `往${DIRS[dir][2]}走到 (${p.to.join(',')})`]
    }
    case 'goto': {
      if (a.x !== undefined && a.z !== undefined) {
        const gx = Number(a.x), gz = Number(a.z)
        const d2 = (q) => (q[0] - gx) ** 2 + (q[2] - gz) ** 2
        const p = route(s.pos, (q) => d2(q) <= 4, d2)
        if (!p.moves.length) return digWay(s, gx, gz) || `去不了 (${gx},${gz})`
        return ['moveDirections', [entity, p.moves], `朝 (${gx},${gz}) 走到 (${p.to.join(',')})`]
      }
      const t = a.t ?? byZh(a.block)
      if (t === undefined) return `不认识「${a.block}」`
      const p = routeToBlock(s.pos, t)
      if (!p) {
        const c = findAll(t, s.pos, 48, 1)[0]?.c
        return (c && digWay(s, c[0], c[2])) || `48格内找不到${zh(t)}`
      }
      return ['moveDirections', [entity, p.moves], `去找${zh(t)}，走到 (${p.to.join(',')})`]
    }
    case 'dig': { // filler: clear the block in front so a stuck resident can walk on
      const t = local(a.c)
      if (!solid(t) || t === BLOCKS.Water) return '前面没有要挖的'
      const tool = s.inv.find((i) => (LOGS.has(t) || LEAVES.has(t) ? AXES : PICKS).has(i.type))
      return { cands: [a.c], tool, t }
    }
    case 'mine': {
      const t = byZh(a.block)
      if (t === undefined) return `不认识「${a.block}」`
      const cands = []
      for (let dx = -9; dx <= 9; dx++) for (let dy = -9; dy <= 9; dy++) for (let dz = -9; dz <= 9; dz++) {
        const c = [head[0] + dx, head[1] + dy, head[2] + dz]
        if (dist2(c, head) > 81 || local(c) !== t || !exposed(c)) continue
        if (c[0] === s.pos[0] && c[2] === s.pos[2] && c[1] === s.pos[1] - 1) continue // not the block we stand on
        cands.push(c)
      }
      if (!cands.length) return `10格内没有露在外面的${zh(t)}`
      cands.sort((p, q) => dist2(p, head) - dist2(q, head))
      const tool = s.inv.find((i) => (LOGS.has(t) || LEAVES.has(t) ? AXES : PICKS).has(i.type))
      return { cands, tool, t }
    }
    case 'build': {
      const t = byZh(a.item)
      const it = s.inv.find((i) => i.type === t)
      if (!it) return `背包里没有${a.item}`
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const c = [s.pos[0] + dx, s.pos[1], s.pos[2] + dz]
        if (local(c) === BLOCKS.Air && solid(local([c[0], c[1] - 1, c[2]]))) {
          return ['build', [entity, pack(...c), it.slot, '0x'], `在 (${c.join(',')}) 放了${zh(t)}`, () => { seen.set(k3(c), t); if (['Workbench', 'Furnace'].includes(NAME[t])) stations.push({ c, type: t }) }]
        }
      }
      return '脚边没有能放东西的空地'
    }
    case 'craft': {
      const r = RECIPES[Number(a.recipe)]
      if (!r) return '没有这个配方'
      if (!r.inputs.every(([n, q]) => has(s.inv, n, q))) return `材料不够：${r.text}`
      const inputs = takeSlots(s.inv, r.inputs)
      if (!r.station) return ['craft', [entity, r.id, inputs], `做了 ${r.text}`]
      const st = stations.find((x) => x.type === r.station && dist2(x.c, head) <= 100)
      if (!st) return `身边没有${zh(r.station)}`
      return ['craftWithStation', [entity, blockEntity(st.c), r.id, inputs], `在${zh(r.station)}旁做了 ${r.text}`]
    }
    case 'eat': {
      const t = byZh(a.item)
      const it = s.inv.find((i) => i.type === t && FOOD.has(i.type))
      if (!it) return `背包里没有能吃的${a.item}`
      return ['eat', [entity, { slot: it.slot, amount: 1 }], `吃了${zh(t)}`]
    }
  }
  return `不认识这个动作「${a.action}」`
}

async function live(i) {
  const p = PERSONAS[i]
  const account = privateKeyToAccount(key(`dust-${i}`))
  const me = account.address
  const entity = toHex((1n << 248n) | (BigInt(me) << 88n), { size: 32 })
  const wallet = createWalletClient({ chain, transport: http(), account })
  const memory = []
  const tx = async (fn, args) => {
    await viaFunder(() => topUp(me))
    const gas = await pub.estimateContractGas({ address: WORLD, abi, functionName: fn, args, account })
    const hash = await wallet.writeContract({ address: WORLD, abi, functionName: fn, args, gas: gas * 2n + 100_000n })
    const rc = await pub.waitForTransactionReceipt({ hash })
    if (rc.status !== 'success') throw new Error('reverted')
    return hash
  }
  const err = (e) => (e.shortMessage || e.message || '').replace(/\s+/g, ' ').replace(/^.*reverted with the following reason: /, '').slice(0, 120)

  // DUST names are ASCII only; the page maps these tags back to the Chinese names
  async function ensureName() {
    const [st] = await rec(T.name, [pad(me, { size: 32 })])
    if (st !== '0x' && BigInt(st) !== 0n) return
    const hash = await tx('setPlayerName', [entity, p.tag])
    console.log(`${p.name} registered name ${p.tag}: ${hash}`)
  }

  // ores, saplings and other random drops need a chunk commitment revealed by a drand round
  async function ensureCommit(c) {
    const cc = c.map((v) => Math.floor(v / 16))
    const keys = cc.map((v) => pad(toHex(BigInt.asUintN(256, BigInt(v))), { size: 32 }))
    const read = async () => {
      const [st] = await rec(T.commit, keys)
      return st === '0x' ? { ts: 0, rnd: 0n } : { ts: Number(BigInt(st.slice(0, 66))), rnd: BigInt('0x' + st.slice(66, 130)) }
    }
    const blockTs = async () => Number((await pub.getBlock()).timestamp)
    let cm = await read(), now = await blockTs()
    if (cm.rnd && now <= cm.ts + 600) return
    if (!(cm.ts && !cm.rnd && now <= cm.ts + 100)) {
      if (now <= cm.ts + 600) throw new Error('这块地的随机数正被别人占着，过几分钟再挖')
      const hash = await tx('initChunkCommit', [entity, pack(...cc)])
      cm = await read()
      console.log(`${p.name}: chunk ${cc.join(',')} committed ${hash}`)
    }
    const round = Math.ceil((cm.ts - DRAND_GENESIS) / 3)
    const roundTs = DRAND_GENESIS + round * 3
    const wait = roundTs * 1000 + 1500 - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    let r
    for (let k = 0; k < 10 && !r?.signature; k++) {
      r = await (await fetch(`https://api.drand.sh/v2/beacons/evmnet/rounds/${round}`)).json().catch(() => null)
      if (!r?.signature) await new Promise((res) => setTimeout(res, 1500))
    }
    if (!r?.signature) throw new Error('drand round not available')
    const sig = r.signature.replace(/^0x/, '')
    const drand = { signature: [BigInt('0x' + sig.slice(0, 64)), BigInt('0x' + sig.slice(64, 128))], roundNumber: BigInt(r.round) }
    // fulfill needs a block newer than the commit time; the tx itself makes one
    const hash = await tx('fulfillChunkCommit', [pack(...cc), drand])
    console.log(`${p.name}: chunk ${cc.join(',')} revealed ${hash}`)
  }

  async function spawn() {
    await viaFunder(() => topUp(me))
    // the chain idles at one block a minute; make a fresh block so a recent drand round fits
    const rc = await viaFunder(async () => pub.waitForTransactionReceipt({ hash: await funderWallet.sendTransaction({ to: funder.address, value: 0n }) }))
    const ts = Number((await pub.getBlock({ blockNumber: rc.blockNumber })).timestamp)
    const newest = Math.floor((ts - DRAND_GENESIS) / 3) - 1
    // a round picks a random surface chunk; some (sea, cliffs) have no valid spot, so try older rounds (all within 60 s)
    let drand, at
    for (let round = newest; round > newest - 18 && !at; round--) {
      const r = await (await fetch(`https://api.drand.sh/v2/beacons/evmnet/rounds/${round}`)).json()
      const sig = r.signature.replace(/^0x/, '')
      drand = { signature: [BigInt('0x' + sig.slice(0, 64)), BigInt('0x' + sig.slice(64, 128))], roundNumber: BigInt(r.round) }
      const randomness = BigInt(keccak256(encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }],
        [drand.signature[0], drand.signature[1], BigInt(chain.id), drand.roundNumber, me])))
      at = await pub.readContract({ address: WORLD, abi, functionName: 'getRandomSpawnCoord', args: [randomness, me] }).catch(() => null)
    }
    if (!at) throw new Error('no drand round in the last minute gives a valid spawn spot')
    const hash = await tx('randomSpawn', [drand, at])
    console.log(`${p.name} spawned as ${me}: ${hash}`)
  }

  // one step: [fn, args, label, after] or a mine target list; returns a label or throws
  async function step(a, s) {
    const pl = plan(a, s, entity)
    if (typeof pl === 'string') throw new Error(pl)
    if (pl.cands) {
      for (const c of pl.cands.slice(0, 4)) {
        const now = await typeAt(c)
        if (now !== pl.t) { seen.set(k3(c), now); continue }
        const args = pl.tool ? [entity, pack(...c), pl.tool.slot, '0x'] : [entity, pack(...c), '0x']
        let hash
        try {
          hash = await tx('mineUntilDestroyed', args)
        } catch (e) {
          if (!/chunk commitment/i.test(err(e))) throw e
          await ensureCommit(c)
          hash = await tx('mineUntilDestroyed', args)
        }
        seen.set(k3(c), BLOCKS.Air)
        return [`挖了 (${c.join(',')}) 的${zh(pl.t)}${pl.tool ? `（用${zh(pl.tool.type)}）` : ''}`, hash]
      }
      throw new Error(`附近的${zh(pl.t)}都已经被挖走了`)
    }
    const [fn, args, what, after] = pl
    const hash = await tx(fn, args)
    after?.()
    return [what, hash]
  }

  // a plan step from the model; mine ×n becomes n mines, a walk stays one tx with the whole path
  const expand = (a) => {
    const n = Math.max(1, Math.min(8, Number(a.times) || 1))
    if (a.action === 'mine') return Array.from({ length: Math.min(n, 5) }, () => a)
    return [a]
  }

  let queue = [], goal = '', named = false, thinking = null, fails = 0, noFoodSaid = false, foodBackoff = 0
  // ask for the next plan in the background, while the current one (or filler) keeps the resident busy
  const think = (s) => {
    if (thinking) return
    thinking = (async () => {
      await llmSlot()
      const pct = Number((s.energy * 1000n) / MAX_ENERGY) / 10
      const can = craftable(s, stations)
      const ans = await ask(`${rules()}

你是墨洲居民「${p.name}」。${p.who}

你在 (${s.pos.join(',')})，体力 ${pct}%。
背包：${bag(s.inv) || '空的'}
${describe(s, stations)}
现在能做的配方：${can.length ? can.slice(0, 15).map((r) => `\n  配方${r.i}：${r.text}`).join('') : '没有（材料不够）'}
你最近做的事：
${memory.join('\n') || '（刚来）'}

定一个接下来的计划：10到20步具体动作，按顺序执行，每步之间会看一下周围再做；做不成的那一步会跳过，接着做下一步。比如先往东走5格，再挖3次橡木，再做木板，再往北走8格找石头。不要重复刚失败的动作。
只回一个 JSON：{"goal":"这个计划要干成什么（一句话）","plan":[{"action":"goto|move|mine|build|craft|eat","block":"方块名","x":0,"z":0,"dir":"n|e|s|w|ne|nw|se|sw","steps":3,"times":1,"item":"东西名","recipe":0}]}
goto 会自动找路：给 block 就走到最近那种方块旁边，给 x、z 就走到那个坐标。要去远处的东西用 goto，不要用 move 瞎走。`)
      const steps = (Array.isArray(ans.plan) ? ans.plan : []).slice(0, 20).flatMap(expand)
      goal = String(ans.goal || '').slice(0, 60)
      queue.push(...steps)
      const firstMine = steps.find((x) => x.action === 'mine' && byZh(x.block) !== undefined)
      if (firstMine) target = { t: byZh(firstMine.block), block: firstMine.block }
      console.log(`${p.name} @(${s.pos.join(',')}) ${pct}% plans: ${goal} [${steps.length} steps; ${ans.meta}]`)
      if (!steps.length) { memory.push('没想好要做什么'); console.log(`${p.name}: empty plan ${JSON.stringify(ans).slice(0, 300)}`) }
    })().catch((e) => console.log(`${p.name}: plan failed: ${err(e)}`)).finally(() => { thinking = null })
  }
  // while the model thinks: repeat what just worked, or keep walking
  let stuck = 0
  let target = null // { t, block }: what the current plan is after; filler works toward it
  const digToward = (s, d) => {
    const [dx, dz] = DIRS[d]
    for (const dy of [1, 0]) {
      const c = [s.pos[0] + dx, s.pos[1] + dy, s.pos[2] + dz]
      const t = local(c)
      if (solid(t) && t !== BLOCKS.Water && t !== BLOCKS.Bedrock) return { action: 'dig', c }
    }
    return null
  }
  // while the model thinks: keep working on the plan's target, never wander
  const filler = (s) => {
    if (!target) return null
    const near = plan({ action: 'mine', block: target.block }, s, entity)
    if (typeof near !== 'string') return { action: 'mine', block: target.block, times: 1 }
    if (stuck >= 2) { const d = Object.keys(DIRS)[Math.floor(Math.random() * 8)]; return digToward(s, d) }
    return { action: 'goto', t: target.t }
  }

  // a plan's mine step whose block is out of reach becomes a walk toward the nearest one, then the mine again
  const reach = (a, s) => {
    if (a.action !== 'mine') return a
    const pre = plan(a, s, entity)
    if (typeof pre !== 'string' || !pre.startsWith('10格内没有')) return a
    const t = byZh(a.block)
    const left = a.seekLeft ?? 4
    if (t === undefined || left <= 0) return a
    queue.unshift({ ...a, seekLeft: left - 1 })
    target = { t, block: a.block }
    return { action: 'goto', t }
  }


  await new Promise((r) => setTimeout(r, i * 1500))
  for (;;) {
    let pause = 1500 + Math.random() * 1000
    try {
      const s = await state(entity)
      if (!s || s.energy === 0n) {
        await spawn()
        memory.push(s ? '体力耗尽死了，重生了' : '来到墨洲')
        queue = []
        named = false
      } else if (!named) {
        await ensureName().catch((e) => console.log(`${p.name}: name failed: ${err(e)}`))
        named = true
      } else {
        if (queue.length <= 3) think(s)
        const pct = Number((s.energy * 1000n) / MAX_ENERGY) / 10
        // hungry and nothing to eat in the bag: go get food before anything else
        if (pct < 15 && !s.inv.some((x) => FOOD.has(x.type) || FOOD_SRC.has(x.type)) && queue[0]?.food !== true && Date.now() > foodBackoff) {
          const src = [...FOOD_SRC].map((t) => ({ t, f: findAll(t, s.pos, 48, 1)[0] })).filter((x) => x.f).sort((x, y) => x.f.d - y.f.d)[0]
          if (src) {
            queue.unshift({ action: 'goto', t: src.t, food: true }, { action: 'mine', block: zh(src.t), food: true })
            console.log(`${p.name}: 体力 ${pct}%，去吃${zh(src.t)} (${src.f.c.join(',')})`)
          } else if (!noFoodSaid) {
            noFoodSaid = true
            memory.push('48格内没有南瓜或西瓜')
            console.log(`${p.name}: 体力 ${pct}%，48格内没有能吃的东西`)
          }
        }
        let a = queue.shift()
        const isFiller = !a
        if (a) a = reach(a, s)
        else a = filler(s)
        const food = s.inv.find((x) => FOOD.has(x.type))
        const soupable = s.inv.find((x) => FOOD_SRC.has(x.type))
        // energy guard: eat (or cook) before it gets dangerous; don't spend the last energy on bare-hand mining
        if (a && pct < 25 && food && a.action !== 'eat') { if (!isFiller) queue.unshift(a); a = { action: 'eat', item: zh(food.type) } }
        else if (a && pct < 25 && soupable && a.action !== 'craft') { if (!isFiller) queue.unshift(a); a = { action: 'craft', recipe: RECIPES.findIndex((r) => r.inputs.length === 1 && ID[r.inputs[0][0]] === soupable.type && r.inputs[0][1] <= soupable.amount) } }
        if (!a) {
          pause = 3000
        } else {
          try {
            const [what, hash] = await step(a, s)
            memory.push(what)
            console.log(`${p.name} @(${s.pos.join(',')})${isFiller ? ' [等计划时]' : ''}: ${what} ${hash}`)
            if (a.action === 'move' || a.action === 'goto') stuck = 0
            if (a.action === 'dig') stuck = 1
            fails = 0
            if (!isFiller && !queue.length) memory.push(`计划「${goal}」做完了`)
          } catch (e) {
            memory.push(`${a.action} 没做成：${err(e)}`)
            console.log(`${p.name}: ${a.action}${isFiller ? ' [等计划时]' : ''} failed: ${err(e)}`)
            if (a.action === 'move' || a.action === 'goto') stuck++
            if (a.food) { foodBackoff = Date.now() + 60_000; queue = queue.filter((x) => !x.food) }
            if (++fails >= 3 && !isFiller) { queue = []; memory.push('连着失败几次，换个计划') }
            if (fails >= 3) fails = 0
            pause = isFiller ? 300 : 500
          }
        }
        memory.splice(0, Math.max(0, memory.length - 12))
      }
    } catch (e) {
      console.error(`${p.name}: ${(e.shortMessage || e.message || '').slice(0, 200)}`)
      queue = []
      pause = 15000
    }
    await new Promise((r) => setTimeout(r, pause))
  }
}

if (!SEED || !LLM_KEY) throw new Error('WORLD_AGENT_SEED and LLM_API_KEY are required')
console.log(`DUST world ${WORLD}; funder ${funder.address} has ${formatEther(await pub.getBalance({ address: funder.address }))} INKSTUB`)
const which = ONLY ? ONLY.split(',').map(Number) : PERSONAS.map((_, i) => i)
for (const i of which) live(i)
setInterval(() => { console.log(`llm calls in the last hour: ${calls}`); calls = 0 }, 3600_000)
