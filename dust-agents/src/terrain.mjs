// 墨洲 terrain for DUST region (0,0): 512x512 columns, y 0..127, deterministic from a seed.
// generateRegion(seed) -> { vox, biomeOfChunk, surface, vegetation, columns }
// buildTree(region) -> { root, vegProof, chunk(cx,cy,cz) -> { coord, data, proof } }
import { encodeAbiParameters, keccak256, concat, toHex } from "viem";

export const SIZE = 512, HEIGHT = 128, CS = 16, YCH = HEIGHT / CS, SEA = 52;
export const DEFAULT_SEED = 79111;

const B = {
  Air: 1, Water: 2, Bedrock: 3, Stone: 4, Deepslate: 5, Granite: 6, Tuff: 7, Andesite: 11, Diorite: 12,
  Grass: 21, Dirt: 22, Moss: 23, Podzol: 24, Mud: 26, Ore: 30, Gravel: 31, Sand: 32, RedSand: 33, Sandstone: 34,
  Clay: 36, Terracotta: 37, OrangeTerracotta: 39,
  OakLog: 50, BirchLog: 51, SakuraLog: 53, AcaciaLog: 54, SpruceLog: 55, DarkOakLog: 56,
  OakLeaf: 58, BirchLeaf: 59, SakuraLeaf: 61, SpruceLeaf: 62, AcaciaLeaf: 63, DarkOakLeaf: 64, FloweringAzaleaLeaf: 66,
  Azalea: 70, Bell: 71, Dandelion: 72, Daylily: 73, Lilac: 74, Rose: 75, Morningglory: 77, Peony: 78, Sunflower: 80,
  Fescue: 82, Switch: 83, Strawberry: 90, Raspberry: 91, RedMushroom: 88, Pumpkin: 94, Melon: 95, Cactus: 100,
  SeaAnemone: 102, Algae: 103, Snow: 109, Ice: 110,
};
export const BLOCKS = B;

// DUST biome indices (src/utils/BiomesLib.sol) used for ore odds and the chunk biome byte.
export const BIOMES = {
  ocean: { id: 35, name: "海" }, beach: { id: 3, name: "沙滩" }, river: { id: 40, name: "河" },
  plains: { id: 39, name: "平原" }, forest: { id: 21, name: "森林" }, birch: { id: 4, name: "白桦林" },
  sakura: { id: 126, name: "樱花林" }, taiga: { id: 54, name: "针叶林" }, savanna: { id: 41, name: "稀树草原" },
  desert: { id: 14, name: "沙漠" }, hills: { id: 61, name: "山地" }, peaks: { id: 50, name: "石峰" },
};
const BIOME_KEYS = Object.keys(BIOMES);

// ---- noise ----
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function simplex2(seed) {
  const r = rng(seed), p = new Uint8Array(512), perm = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  const G = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
  const F2 = 0.5 * (Math.sqrt(3) - 1), G2 = (3 - Math.sqrt(3)) / 6;
  return (x, y) => {
    const s = (x + y) * F2, i = Math.floor(x + s), j = Math.floor(y + s), t = (i + j) * G2;
    const x0 = x - (i - t), y0 = y - (j - t), i1 = x0 > y0 ? 1 : 0, j1 = 1 - i1;
    const x1 = x0 - i1 + G2, y1 = y0 - j1 + G2, x2 = x0 - 1 + 2 * G2, y2 = y0 - 1 + 2 * G2;
    const ii = i & 255, jj = j & 255;
    let n = 0;
    for (const [dx, dy, gi] of [[x0, y0, p[ii + p[jj]]], [x1, y1, p[ii + i1 + p[jj + j1]]], [x2, y2, p[ii + 1 + p[jj + 1]]]]) {
      let tt = 0.5 - dx * dx - dy * dy;
      if (tt > 0) { const g = G[gi & 7]; tt *= tt; n += tt * tt * (g[0] * dx + g[1] * dy); }
    }
    return 70 * n; // ~[-1,1]
  };
}
const fbm = (n, oct) => (x, z, scale) => {
  let a = 1, f = 1 / scale, s = 0, norm = 0;
  for (let o = 0; o < oct; o++) { s += a * n(x * f, z * f); norm += a; a *= 0.5; f *= 2; }
  return s / norm;
};
const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;
const hash3 = (x, y, z, s) => {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 2246822519) ^ Math.imul(s | 0, 3266489917);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

export function generateRegion(seed = DEFAULT_SEED) {
  const N = (k) => fbm(simplex2(seed * 131 + k), 5);
  const cont = N(1), hills = N(2), mount = N(3), ridge = simplex2(seed * 131 + 4), river = N(5), lake = N(6),
    temp = N(7), wet = N(8), sak = N(9), patch = N(10);

  const vox = new Uint8Array(SIZE * HEIGHT * SIZE).fill(B.Air);
  const I = (x, y, z) => (x * HEIGHT + y) * SIZE + z;
  const inside = (x, y, z) => x >= 0 && x < SIZE && z >= 0 && z < SIZE && y >= 0 && y < HEIGHT;
  const get = (x, y, z) => (inside(x, y, z) ? vox[I(x, y, z)] : 0);
  const set = (x, y, z, v) => { if (inside(x, y, z)) vox[I(x, y, z)] = v; };

  const H = new Int16Array(SIZE * SIZE), BIO = new Uint8Array(SIZE * SIZE);
  for (let x = 0; x < SIZE; x++)
    for (let z = 0; z < SIZE; z++) {
      const d = Math.hypot(x - 256, z - 256) / 256;
      const c = cont(x, z, 260) * 0.7 + 0.62 - d * d * 0.85;
      let h, bio;
      if (c < 0) {
        h = Math.round(SEA - 3 + c * 40 + hills(x, z, 40) * 3);
        bio = "ocean";
      } else {
        const m = smooth(0.05, 0.35, mount(x, z, 180)) * smooth(0.05, 0.25, c);
        const rg = 1 - Math.abs(ridge(x / 70, z / 70));
        h = SEA + 1 + c * 16 + hills(x, z, 70) * 7 + m * (18 + rg * rg * 52);
        const rv = Math.abs(river(x, z, 230));
        const rw = 0.018 + 0.01 * (1 - m);
        let isRiver = false;
        if (m < 0.35 && rv < rw * 2.2) {
          const t = smooth(rw, rw * 2.2, rv);
          h = lerp(SEA - 3, h, t);
          isRiver = t < 0.35;
        }
        const lk = lake(x, z, 70);
        if (m < 0.2 && lk < -0.42) h = lerp(h, SEA - 4, smooth(-0.42, -0.55, lk));
        h = Math.round(Math.min(HEIGHT - 8, h));
        const t = temp(x, z, 340), w = wet(x, z, 260);
        if (h <= SEA - 1) bio = isRiver ? "river" : "ocean";
        else if (h >= SEA + 48) bio = "peaks";
        else if (m > 0.45) bio = "hills";
        else if (h <= SEA + 1) bio = "beach";
        else if (t > 0.18 && w < -0.05) bio = "desert";
        else if (t > 0.1 && w < 0.12) bio = "savanna";
        else if (t < -0.22) bio = "taiga";
        else if (sak(x, z, 120) > 0.38 && t > -0.1) bio = "sakura";
        else if (w > 0.16 && t < 0) bio = "birch";
        else if (w > 0.1) bio = "forest";
        else bio = "plains";
      }
      H[x * SIZE + z] = h;
      BIO[x * SIZE + z] = BIOME_KEYS.indexOf(bio);
    }

  // columns
  for (let x = 0; x < SIZE; x++)
    for (let z = 0; z < SIZE; z++) {
      const h = H[x * SIZE + z], bio = BIOME_KEYS[BIO[x * SIZE + z]];
      const steep = Math.max(...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => {
        const xx = Math.min(SIZE - 1, Math.max(0, x + dx)), zz = Math.min(SIZE - 1, Math.max(0, z + dz));
        return Math.abs(H[xx * SIZE + zz] - h);
      }));
      const pt = patch(x, z, 18);
      for (let y = 0; y <= h; y++) {
        let v;
        const depth = h - y;
        if (y === 0 || (y <= 2 && hash3(x, y, z, seed) < 0.5)) v = B.Bedrock;
        else if (y < 18 + hash3(x, 0, z, seed) * 4) v = B.Deepslate;
        else if (depth >= 4) v = B.Stone;
        else if (h < SEA) {
          // sea / river / lake floor
          v = depth === 0 ? (h > SEA - 5 ? (bio === "river" ? (pt > 0.2 ? B.Clay : B.Gravel) : B.Sand) : (pt > 0.3 ? B.Gravel : pt < -0.4 ? B.Clay : B.Sand)) : depth < 3 ? B.Sand : B.Stone;
        } else if (bio === "desert") v = depth < 3 ? (pt > 0.45 ? B.RedSand : B.Sand) : B.Sandstone;
        else if (bio === "beach") v = depth < 3 ? B.Sand : B.Sandstone;
        else if (bio === "peaks") v = depth === 0 && h >= SEA + 56 ? B.Snow : depth === 0 && steep < 2 && pt > 0.3 ? B.Gravel : B.Stone;
        else if (bio === "hills") v = steep >= 3 ? (pt > 0.35 ? B.Andesite : B.Stone) : depth === 0 ? (h >= SEA + 40 ? B.Snow : pt > 0.4 ? B.Gravel : B.Grass) : B.Dirt;
        else if (steep >= 4) v = B.Stone;
        else if (bio === "taiga") v = depth === 0 ? (pt > 0.1 ? B.Podzol : B.Grass) : B.Dirt;
        else if (bio === "savanna") v = depth === 0 ? (pt > 0.5 ? B.Dirt : B.Grass) : depth < 3 ? B.Dirt : B.Terracotta;
        else v = depth === 0 ? (bio === "forest" && pt > 0.45 ? B.Moss : B.Grass) : B.Dirt;
        vox[I(x, y, z)] = v;
      }
      for (let y = h + 1; y <= SEA - 1; y++) vox[I(x, y, z)] = B.Water;
      if (h < SEA - 1 && h > SEA - 9 && bio === "ocean" && hash3(x, 1, z, seed) < 0.04) vox[I(x, h + 1, z)] = hash3(x, 2, z, seed) < 0.6 ? B.Algae : B.SeaAnemone;
      if (h < SEA - 2 && bio === "river" && hash3(x, 1, z, seed) < 0.05) vox[I(x, h + 1, z)] = B.Algae;
    }

  // stone variety, ore and gravel pockets
  const r = rng(seed * 7 + 3);
  const blob = (cx, cy, cz, rad, v, only) => {
    for (let dx = -rad; dx <= rad; dx++) for (let dy = -rad; dy <= rad; dy++) for (let dz = -rad; dz <= rad; dz++) {
      if (dx * dx + dy * dy + dz * dz > rad * rad + r() * 2) continue;
      const cur = get(cx + dx, cy + dy, cz + dz);
      if (only.includes(cur)) set(cx + dx, cy + dy, cz + dz, v);
    }
  };
  const ROCK = [B.Stone, B.Deepslate];
  for (let i = 0; i < 9000; i++) {
    const x = Math.floor(r() * SIZE), z = Math.floor(r() * SIZE), h = H[x * SIZE + z];
    const y = 2 + Math.floor(r() * Math.max(1, h - 6));
    const k = r();
    if (k < 0.5) blob(x, y, z, 1 + Math.floor(r() * 2), B.Ore, ROCK);
    else if (k < 0.62) blob(x, y, z, 2 + Math.floor(r() * 2), B.Granite, ROCK);
    else if (k < 0.74) blob(x, y, z, 2 + Math.floor(r() * 2), B.Andesite, ROCK);
    else if (k < 0.86) blob(x, y, z, 2 + Math.floor(r() * 2), B.Diorite, ROCK);
    else if (k < 0.93) blob(x, y, z, 2, B.Gravel, [B.Stone]);
    else if (y < 24) blob(x, y, z, 2, B.Tuff, [B.Deepslate]);
    else blob(x, y, z, 2, B.Dirt, [B.Stone]);
  }
  // exposed ore on cliffs and peaks
  for (let i = 0; i < 2500; i++) {
    const x = Math.floor(r() * SIZE), z = Math.floor(r() * SIZE), h = H[x * SIZE + z];
    const bio = BIOME_KEYS[BIO[x * SIZE + z]];
    if ((bio === "peaks" || bio === "hills") && get(x, h, z) === B.Stone) blob(x, h - 1, z, 1, B.Ore, [B.Stone, B.Andesite]);
  }

  // trees and plants
  let vegetation = 0;
  const air = (x, y, z) => get(x, y, z) === B.Air;
  const leaf = (x, y, z, v) => { if (air(x, y, z)) set(x, y, z, v); };
  const canopy = (x, y, z, rad, v, flat = 1) => {
    for (let dx = -rad; dx <= rad; dx++) for (let dz = -rad; dz <= rad; dz++) for (let dy = -1; dy <= 1; dy++) {
      const dd = dx * dx + dz * dz + (dy * dy) / flat;
      if (dd <= rad * rad + 0.5 && !(dd > rad * rad - 1 && r() < 0.35)) leaf(x + dx, y + dy, z + dz, v);
    }
  };
  const trunk = (x, y, z, n, v) => { for (let i = 0; i < n; i++) set(x, y + i, z, v); };
  const TREES = {
    oak(x, y, z) { const n = 4 + Math.floor(r() * 3); trunk(x, y, z, n, B.OakLog); canopy(x, y + n - 1, z, 2, B.OakLeaf, 1.5); leaf(x, y + n + 1, z, B.OakLeaf); },
    birch(x, y, z) { const n = 5 + Math.floor(r() * 3); trunk(x, y, z, n, B.BirchLog); canopy(x, y + n - 2, z, 1, B.BirchLeaf, 3); canopy(x, y + n - 1, z, 2, B.BirchLeaf, 1); leaf(x, y + n, z, B.BirchLeaf); },
    spruce(x, y, z) {
      const n = 7 + Math.floor(r() * 5); trunk(x, y, z, n, B.SpruceLog);
      for (let k = 2; k <= n; k++) { const rad = Math.max(0, Math.round((n - k) / 3)) + (k % 2 ? 0 : 1) * (k < n - 1 ? 1 : 0); for (let dx = -rad; dx <= rad; dx++) for (let dz = -rad; dz <= rad; dz++) if (Math.abs(dx) + Math.abs(dz) <= rad + 0.5) leaf(x + dx, y + k, z + dz, B.SpruceLeaf); }
      leaf(x, y + n, z, B.SpruceLeaf); leaf(x, y + n + 1, z, B.SpruceLeaf);
    },
    acacia(x, y, z) {
      const n = 4 + Math.floor(r() * 2), dx = r() < 0.5 ? 1 : -1, dz = r() < 0.5 ? 1 : 0;
      trunk(x, y, z, n - 1, B.AcaciaLog); set(x + dx, y + n - 1, z + dz, B.AcaciaLog); set(x + 2 * dx, y + n, z + 2 * dz, B.AcaciaLog);
      const cx = x + 2 * dx, cz = z + 2 * dz;
      for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) if (Math.abs(a) + Math.abs(b) <= 4) leaf(cx + a, y + n + 1, cz + b, B.AcaciaLeaf);
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) leaf(cx + a, y + n + 2, cz + b, B.AcaciaLeaf);
    },
    sakura(x, y, z) { const n = 5 + Math.floor(r() * 2); trunk(x, y, z, n, B.SakuraLog); canopy(x, y + n, z, 3, B.SakuraLeaf, 1.2); canopy(x, y + n + 1, z, 2, B.SakuraLeaf, 1); },
    darkoak(x, y, z) { const n = 5 + Math.floor(r() * 2); for (const [a, b] of [[0, 0], [1, 0], [0, 1], [1, 1]]) trunk(x + a, y, z + b, n, B.DarkOakLog); canopy(x, y + n, z, 3, B.DarkOakLeaf, 1.5); },
  };
  const FLOWERS = [B.Dandelion, B.Rose, B.Daylily, B.Lilac, B.Peony, B.Azalea, B.Bell, B.Morningglory];
  const PLAN = {
    plains: { trees: [[0.004, "oak"], [0.001, "birch"]], plants: () => (r() < 0.16 ? B.Fescue : r() < 0.06 ? FLOWERS[Math.floor(r() * FLOWERS.length)] : r() < 0.004 ? (r() < 0.5 ? B.Pumpkin : B.Melon) : r() < 0.004 ? B.Sunflower : 0) },
    forest: { trees: [[0.045, "oak"], [0.012, "birch"], [0.006, "darkoak"]], plants: () => (r() < 0.08 ? B.Fescue : r() < 0.025 ? FLOWERS[Math.floor(r() * 4)] : r() < 0.01 ? (r() < 0.5 ? B.Strawberry : B.Raspberry) : 0) },
    birch: { trees: [[0.04, "birch"], [0.006, "oak"]], plants: () => (r() < 0.1 ? B.Fescue : r() < 0.03 ? B.Lilac : r() < 0.02 ? B.Bell : 0) },
    sakura: { trees: [[0.02, "sakura"]], plants: () => (r() < 0.07 ? B.Peony : r() < 0.06 ? B.Azalea : r() < 0.1 ? B.Fescue : 0) },
    taiga: { trees: [[0.04, "spruce"]], plants: () => (r() < 0.08 ? B.Fescue : r() < 0.012 ? B.RedMushroom : r() < 0.01 ? B.Raspberry : 0) },
    savanna: { trees: [[0.004, "acacia"]], plants: () => (r() < 0.25 ? B.Switch : r() < 0.01 ? B.Sunflower : 0) },
    desert: { trees: [], plants: () => (r() < 0.006 ? -B.Cactus : r() < 0.004 ? B.Switch : 0) },
    hills: { trees: [[0.008, "spruce"], [0.003, "oak"]], plants: () => (r() < 0.06 ? B.Fescue : 0) },
  };
  for (let x = 2; x < SIZE - 2; x++)
    for (let z = 2; z < SIZE - 2; z++) {
      const bio = BIOME_KEYS[BIO[x * SIZE + z]], plan = PLAN[bio];
      if (!plan) continue;
      const h = H[x * SIZE + z], top = get(x, h, z);
      if (![B.Grass, B.Podzol, B.Moss, B.Dirt, B.Sand, B.RedSand].includes(top) || !air(x, h + 1, z)) continue;
      const soil = top !== B.Sand && top !== B.RedSand;
      let placed = false;
      if (soil) for (const [p, kind] of plan.trees) {
        if (r() < p && x > 4 && z > 4 && x < SIZE - 5 && z < SIZE - 5) { TREES[kind](x, h + 1, z); vegetation++; placed = true; break; }
      }
      if (placed) continue;
      const pl = plan.plants();
      if (pl > 0 && soil) { set(x, h + 1, z, pl); vegetation++; }
      if (pl < 0 && !soil) { const n = 1 + Math.floor(r() * 3); for (let k = 1; k <= n; k++) set(x, h + k, z, -pl); vegetation++; }
    }

  // chunk biome = most common column biome
  const biomeOfChunk = new Uint8Array((SIZE / CS) ** 2);
  for (let cx = 0; cx < SIZE / CS; cx++)
    for (let cz = 0; cz < SIZE / CS; cz++) {
      const cnt = new Array(BIOME_KEYS.length).fill(0);
      for (let x = 0; x < CS; x++) for (let z = 0; z < CS; z++) cnt[BIO[(cx * CS + x) * SIZE + cz * CS + z]]++;
      biomeOfChunk[cx * (SIZE / CS) + cz] = cnt.indexOf(Math.max(...cnt));
    }
  return { seed, vox, H, BIO, biomeOfChunk, vegetation, get };
}

export function chunkBytes(R, cx, cy, cz) {
  const b = new Uint8Array(3 + CS ** 3);
  b[0] = 0;
  b[1] = BIOMES[BIOME_KEYS[R.biomeOfChunk[cx * (SIZE / CS) + cz]]].id;
  let land = 0;
  for (let x = 0; x < CS; x++)
    for (let z = 0; z < CS; z++) {
      const h = R.H[(cx * CS + x) * SIZE + cz * CS + z];
      if (h >= SEA && h + 1 >= cy * CS && h + 1 < cy * CS + CS) land++;
    }
  b[2] = land >= 32 ? 1 : 0;
  for (let x = 0; x < CS; x++) for (let y = 0; y < CS; y++) for (let z = 0; z < CS; z++)
    b[3 + x * CS * CS + y * CS + z] = R.get(cx * CS + x, cy * CS + y, cz * CS + z);
  return b;
}

export const pack = (x, y, z) => (BigInt(x >>> 0) << 64n) | (BigInt(y >>> 0) << 32n) | BigInt(z >>> 0);
const leafOf = (enc) => keccak256(concat([keccak256(enc)]));

export function buildTree(R) {
  const coords = [];
  for (let cx = 0; cx < SIZE / CS; cx++) for (let cy = 0; cy < YCH; cy++) for (let cz = 0; cz < SIZE / CS; cz++) coords.push([cx, cy, cz]);
  const leaves = coords.map(([cx, cy, cz]) =>
    leafOf(encodeAbiParameters([{ type: "uint96" }, { type: "bytes" }], [pack(cx, cy, cz), toHex(chunkBytes(R, cx, cy, cz))])));
  const VKEY = keccak256(encodeAbiParameters([{ type: "string" }], ["region.vegetation"]));
  leaves.push(leafOf(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [VKEY, R.vegetation])));
  const hp = (a, b) => keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const cur = levels.at(-1), nxt = [];
    for (let i = 0; i < cur.length; i += 2) nxt.push(i + 1 < cur.length ? hp(cur[i], cur[i + 1]) : cur[i]);
    levels.push(nxt);
  }
  const proof = (idx) => {
    const p = [];
    for (let l = 0; l < levels.length - 1; l++) { const sib = idx ^ 1; if (sib < levels[l].length) p.push(levels[l][sib]); idx >>= 1; }
    return p;
  };
  const indexOf = (cx, cy, cz) => (cx * YCH + cy) * (SIZE / CS) + cz;
  return {
    root: levels.at(-1)[0],
    vegProof: proof(leaves.length - 1),
    chunk: (cx, cy, cz) => ({ coord: [cx, cy, cz], data: toHex(chunkBytes(R, cx, cy, cz)), proof: proof(indexOf(cx, cy, cz)) }),
  };
}
