// Face engine. Runs entirely on the visitor's device: detects the face in a selfie,
// turns it into a 512-number face print, and compares it with the album's encrypted index.
import * as ort from './vendor/ort.wasm.bundle.min.mjs';

const ARC = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
let det, rec, index;

const at = (p) => new URL(p, import.meta.url).href;

async function get(url) {
  for (let n = 0; ; n++) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 404 || n === 3) return res;
    } catch (e) { if (n === 3) throw e; }
    await new Promise((r) => setTimeout(r, 700 * 2 ** n));
  }
}

async function grab(url, onBytes) {
  let parts, n;
  for (let turn = 0; ; turn++) { // big files: start over if the connection drops or stalls midway
    const stall = new AbortController();
    let timer;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), 30000); };
    parts = [];
    n = 0;
    try {
      alive();
      const res = await fetch(url, { signal: stall.signal });
      if (!res.ok) throw new Error(`${res.status} for ${url}`);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        alive();
        parts.push(value);
        n += value.length;
        onBytes(value.length);
      }
      break;
    } catch (e) {
      onBytes(-n);
      if (turn === 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** turn));
    } finally { clearTimeout(timer); }
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function init() {
  const files = ['vendor/ort-wasm-simd-threaded.wasm', 'models/det_500m.onnx', 'models/w600k_mbf.onnx'];
  const total = 14849000 + 2524817 + 13616099;
  let got = 0;
  const bump = (n) => { got += n; postMessage({ type: 'progress', value: Math.min(0.97, got / total) }); };
  const [wasm, d, r] = await Promise.all(files.map((f) => grab(at(f), bump)));
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = wasm.buffer;
  ort.env.logLevel = 'error';
  const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  det = await ort.InferenceSession.create(d, opt);
  rec = await ort.InferenceSession.create(r, opt);
  postMessage({ type: 'progress', value: 1 });
}

/* ---------- image helpers (RGBA Uint8 in, plain arrays out) ---------- */

function halve({ data, width, height }) {
  const w = width >> 1, h = height >> 1, out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = (y * 2 * width + x * 2) * 4, b = a + width * 4, o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (data[a + c] + data[a + 4 + c] + data[b + c] + data[b + 4 + c] + 2) >> 2;
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

// dst pixel -> src position through [a, b, tx, ty]: sx = a*x - b*y + tx, sy = b*x + a*y + ty
function sample(img, W, H, [a, b, tx, ty], mean, std, flip) {
  const { data, width, height } = img, out = new Float32Array(3 * W * H), n = W * H;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = a * x - b * y + tx, sy = b * x + a * y + ty;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      const o = y * W + (flip ? W - 1 - x : x);
      for (let c = 0; c < 3; c++) {
        let v = 0;
        for (let j = 0; j < 2; j++) {
          for (let i = 0; i < 2; i++) {
            const px = x0 + i, py = y0 + j;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            v += data[(py * width + px) * 4 + c] * (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
          }
        }
        out[c * n + o] = (v - mean) / std;
      }
    }
  }
  return out;
}

/* ---------- detection ---------- */

async function detect(img, fit) {
  const S = 640;
  let im = img;
  while (Math.max(im.width, im.height) >= fit * 2) im = halve(im);
  const r = Math.min(fit / Math.max(im.width, im.height), 4);
  const ox = (S - im.width * r) / 2, oy = (S - im.height * r) / 2;
  const blob = sample(im, S, S, [1 / r, 0, -ox / r, -oy / r], 127.5, 128);
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', blob, [1, 3, S, S]) });
  const o = det.outputNames.map((n) => out[n].data);
  const k = img.width / im.width, found = [];
  [8, 16, 32].forEach((st, l) => {
    const g = S / st;
    for (let i = 0; i < g * g * 2; i++) {
      const s = o[l][i];
      if (s < 0.5) continue;
      const cell = i >> 1, cx = (cell % g) * st, cy = Math.floor(cell / g) * st, d = o[l + 3], p = o[l + 6];
      const X = (v) => ((v - ox) / r) * k, Y = (v) => ((v - oy) / r) * k;
      found.push({
        score: s,
        box: [X(cx - d[i * 4] * st), Y(cy - d[i * 4 + 1] * st), X(cx + d[i * 4 + 2] * st), Y(cy + d[i * 4 + 3] * st)],
        kps: [0, 1, 2, 3, 4].map((j) => [X(cx + p[i * 10 + j * 2] * st), Y(cy + p[i * 10 + j * 2 + 1] * st)]),
      });
    }
  });
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
  for (const f of found) {
    const hit = keep.some((q) => {
      const w = Math.min(f.box[2], q.box[2]) - Math.max(f.box[0], q.box[0]);
      const h = Math.min(f.box[3], q.box[3]) - Math.max(f.box[1], q.box[1]);
      const i = Math.max(0, w) * Math.max(0, h);
      return i / (area(f.box) + area(q.box) - i) > 0.4;
    });
    if (!hit) keep.push(f);
  }
  return keep;
}

/* ---------- face print ---------- */

function alignTo(kps) { // least-squares similarity: template -> photo
  const mean = (p) => [p.reduce((s, v) => s + v[0], 0) / 5, p.reduce((s, v) => s + v[1], 0) / 5];
  const ms = mean(kps), md = mean(ARC);
  let a = 0, b = 0, v = 0;
  for (let i = 0; i < 5; i++) {
    const x = kps[i][0] - ms[0], y = kps[i][1] - ms[1], u = ARC[i][0] - md[0], w = ARC[i][1] - md[1];
    a += x * u + y * w; b += x * w - y * u; v += x * x + y * y;
  }
  a /= v; b /= v; // photo -> template: [a -b; b a]
  const q = a * a + b * b, ia = a / q, ib = -b / q;
  return [ia, ib, ms[0] - (ia * md[0] - ib * md[1]), ms[1] - (ib * md[0] + ia * md[1])];
}

async function faceprint(img, kps) {
  let m = alignTo(kps), im = img;
  const scale = Math.hypot(m[0], m[1]);
  for (let s = scale; s >= 2 && im.width > 64; s /= 2) { im = halve(im); m = m.map((v) => v / 2); }
  const sum = new Float32Array(512);
  for (const flip of [false, true]) {
    const x = sample(im, 112, 112, m, 127.5, 127.5, flip);
    const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, 112, 112]) });
    const e = out[rec.outputNames[0]].data, n = Math.hypot(...e);
    for (let i = 0; i < 512; i++) sum[i] += e[i] / n;
  }
  const n = Math.hypot(...sum);
  return sum.map((v) => v / n);
}

async function analyse(img) {
  let faces = [];
  for (const fit of [480, 640, 256]) { // close-up selfies fill the frame, so try smaller too
    faces = await detect(img, fit);
    if (faces.length) break;
  }
  const big = Math.max(0, ...faces.map((f) => f.box[2] - f.box[0]));
  faces = faces.filter((f) => f.box[2] - f.box[0] > Math.max(40, big * 0.35)).slice(0, 8);
  faces.sort((a, b) => a.box[0] - b.box[0]);
  for (const f of faces) f.print = await faceprint(img, f.kps);
  return faces;
}

/* ---------- album index ---------- */

async function openIndex(key, url) {
  const res = await get(url);
  if (!res.ok) throw new Error(` for index`);
  const buf = await res.arrayBuffer();
  const u8 = new Uint8Array(buf);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: u8.subarray(0, 12), additionalData: new TextEncoder().encode('index') }, key, u8.subarray(12));
  const len = new DataView(plain).getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(plain, 4, len)));
  let o = 4 + len;
  o += (4 - (o % 4)) % 4;
  const n = meta.faces, dim = meta.dim;
  const take = (T, count) => { const a = new T(plain, o, count); o += count * T.BYTES_PER_ELEMENT; o += (4 - (o % 4)) % 4; return a; };
  index = {
    meta, n, dim,
    photo: take(Uint16Array, n),
    person: take(Int16Array, n), // -1 = not grouped
    box: take(Uint16Array, n * 4), // left, top, width, height as 1/65535 of the photo
    scale: take(Float32Array, n), // int8 -> unit length
    vec: take(Int8Array, n * dim),
    basis: meta.pca ? take(Float32Array, 512 * dim) : null,
  };
  return { photos: meta.photos, days: meta.days, faces: n };
}

function project(p) {
  if (!index.basis) return p;
  const { dim, basis } = index, out = new Float32Array(dim);
  for (let d = 0; d < dim; d++) { let s = 0; for (let i = 0; i < 512; i++) s += p[i] * basis[d * 512 + i]; out[d] = s; }
  const n = Math.hypot(...out);
  return out.map((v) => v / n);
}

// yes / no: people (or single faces) the visitor has already ruled in or out
function match(prints, yes, no) {
  const { n, dim, vec, scale, person, photo, box, meta } = index, T = meta.t;
  const best = new Float32Array(n).fill(-1);
  for (const raw of prints) {
    const q = project(raw);
    for (let i = 0, o = 0; i < n; i++, o += dim) {
      let s = 0;
      for (let d = 0; d < dim; d++) s += q[d] * vec[o + d];
      s *= scale[i];
      if (s > best[i]) best[i] = s;
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const g = person[i] >= 0 ? `p${person[i]}` : `f${i}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(i);
  }
  const scored = [];
  for (const [id, faces] of groups) {
    // the best half of a person's faces (5 at most), so a blurred one can't sink a guest with few photos
    const top = faces.map((i) => best[i]).sort((a, b) => b - a).slice(0, Math.min(meta.topk, Math.ceil(faces.length / 2)));
    const single = id[0] === 'f';
    scored.push({ id, faces, single, score: top.reduce((a, b) => a + b, 0) / top.length });
  }
  scored.sort((a, b) => b.score - a.score);
  // capped: a selfie that is itself one of the album photos scores 0.99 and would hide everything else
  const lead = Math.min(T.cap, scored.length ? scored[0].score : 0);
  const spots = (g) => new Set(g.faces.map((i) => photo[i]));
  const clash = (g) => { // the same person can't stand next to themselves
    const mine = spots(g);
    return sure.some((s) => {
      const theirs = spots(s);
      let both = 0;
      for (const p of mine) both += theirs.has(p);
      return both > Math.max(1, 0.02 * Math.min(mine.size, theirs.size)) || (both && Math.min(mine.size, theirs.size) === 1);
    });
  };
  const sure = [], maybe = [], twins = [];
  // A middling best match only counts if it is clearly ahead of the next different person.
  const first = scored.find((g) => !no.includes(g.id));
  const kin = new Set(first && !first.single ? meta.links[first.id.slice(1)] || [] : []);
  const rival = scored.find((g) => g !== first && !kin.has(g.id) && !no.includes(g.id));
  const clear = !!first && (first.score >= T.firm || (first.score >= (first.single ? T.soloSure : T.low) && first.score - (rival?.score ?? 0) >= T.margin));
  for (const g of scored) {
    if (no.includes(g.id)) continue;
    const ok = yes.includes(g.id) || (clear && (g === first || (g.score >= (g.single ? T.soloSure : T.sure) && g.score >= lead - T.gap)));
    if (ok && (yes.includes(g.id) || !clash(g))) sure.push(g);
    else if (ok && !g.single && g.score >= sure[0].score - T.twin) twins.push(g); // in the same photos, nearly the same face
    else if (g.score >= (g.single ? T.soloMaybe : T.maybe)) maybe.push(g);
  }
  // Once we know who you are, only suggest look-alikes the stronger offline model flagged for you.
  if (sure.length) {
    const have = new Set(sure.map((g) => g.id));
    const flagged = new Set(sure.flatMap((g) => (g.single ? [] : meta.links[g.id.slice(1)] || [])));
    // someone we know from only a photo or two may have more under another group: offer a few close ones
    const few = new Set(sure.flatMap((g) => [...spots(g)])).size < 3 ? maybe.filter((g) => !clash(g)).slice(0, 3) : [];
    for (const g of [...few, ...twins]) flagged.add(g.id);
    maybe.length = 0;
    maybe.push(...scored.filter((g) => flagged.has(g.id) && g.score >= T.maybe && !have.has(g.id) && !no.includes(g.id)));
  } else maybe.length = 0; // no certain match: ask for a better selfie, never show strangers
  const hit = (i) => ({ photo: photo[i], face: i, box: [...box.subarray(i * 4, i * 4 + 4)].map((v) => v / 65535), s: best[i] });
  const mine = new Map();
  for (const g of sure) for (const i of g.faces) {
    const h = hit(i), old = mine.get(h.photo);
    if (!old || old.s < h.s) mine.set(h.photo, h);
  }
  // how many people are really "in" each photo with you, ignoring far-background faces
  const width = new Map();
  for (const h of mine.values()) width.set(h.photo, h.box[2]);
  const crowd = new Map();
  for (let i = 0; i < n; i++) {
    const w = width.get(photo[i]);
    if (w && box[i * 4 + 2] / 65535 >= w * 0.45) crowd.set(photo[i], (crowd.get(photo[i]) || 0) + 1);
  }
  return {
    mine: [...mine.values()].map((h) => ({ ...h, people: crowd.get(h.photo) || 1 })),
    maybe: maybe.slice(0, 6).map((g) => {
      const i = g.faces.reduce((a, b) => (best[b] > best[a] ? b : a));
      return { id: g.id, count: new Set(g.faces.map((f) => photo[f])).size, ...hit(i) };
    }).filter((g) => !(g.id[0] === 'f' && mine.has(g.photo))),
    debug: { lead, groups: scored.slice(0, 6).map((g) => [g.id, +g.score.toFixed(3), g.faces.length]) },
  };
}

let ready;
const jobs = {
  init: () => (ready ??= init()),
  analyse: async ({ img }) => { await ready; return analyse(img); },
  open: ({ key, url }) => openIndex(key, url),
  match: ({ prints, yes, no }) => match(prints, yes, no),
};

onmessage = async ({ data: { id, job, args } }) => {
  try {
    postMessage({ id, result: await jobs[job](args || {}) });
  } catch (e) {
    if (job === 'init') ready = undefined;
    postMessage({ id, error: String(e?.message || e) });
  }
};
