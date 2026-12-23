const $ = (id) => document.getElementById(id);
const enc = new TextEncoder();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

const state = {
  key: null, album: null, prints: [], yes: [], no: [], hidden: new Set(), hits: [], shown: [],
  day: null, company: 'all', scroll: 0, selecting: false, picked: new Set(), stream: null, at: 0,
};

/* ---------- views, toasts ---------- */

function view(name) {
  const now = document.body.dataset.view;
  if (now === name) return;
  if (now === 'results') state.scroll = scrollY;
  document.body.dataset.view = name;
  for (const v of ['gate', 'selfie', 'results']) $(v).hidden = v !== name;
  document.querySelector('meta[name=theme-color]').content = name === 'results' ? '#e3ecd9' : '#0d3b2e';
  scrollTo(0, 0);
  $(name).querySelector('h1').focus({ preventScroll: true });
}

// actions: { label, run, stay } - `stay` keeps the message up until it is answered
let toastTimer;
function toast(text, ...actions) {
  const t = $('toast'), span = document.createElement('span');
  span.textContent = text;
  delete t.dataset.kind;
  t.replaceChildren(span, ...actions.map((a) => {
    const b = document.createElement('button');
    b.className = 'text-btn';
    b.textContent = a.label;
    b.onclick = () => { t.hidden = true; a.run?.(); };
    return b;
  }));
  (document.querySelector('dialog[open]') || document.body).append(t);
  t.hidden = !text;
  clearTimeout(toastTimer);
  if (!actions.some((a) => a.stay)) toastTimer = setTimeout(() => { t.hidden = true; }, actions.length ? 10000 : 5000);
}
function progress(text, cancel) { // updates in place so the Cancel button stays tappable
  const t = $('toast');
  if (t.dataset.kind === 'progress' && !t.hidden) { t.firstChild.textContent = text; return; }
  toast(text, { label: 'Cancel', run: cancel, stay: true });
  t.dataset.kind = 'progress';
}

/* ---------- worker ---------- */

// Started through a blob so the engine inherits this page's security policy (GitHub Pages can't set headers).
const boot = URL.createObjectURL(new Blob([`import ${JSON.stringify(new URL('worker.js', location.href).href)};`], { type: 'text/javascript' }));
const waiting = new Map();
let worker, seq = 0, engineProgress = () => {};
function startWorker() {
  worker = new Worker(boot, { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') return engineProgress(data.value);
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    data.error ? w?.reject(new Error(data.error)) : w?.resolve(data.result);
  };
  worker.onerror = () => { // failed to load or crashed: drop it, the next request starts a fresh one
    worker?.terminate();
    worker = null;
    const lost = [...waiting.values()];
    waiting.clear();
    for (const w of lost) w.reject(new Error('engine'));
  };
}
const send = (job, args, move = []) => new Promise((resolve, reject) => {
  waiting.set(++seq, { resolve, reject });
  worker.postMessage({ id: seq, job, args }, move);
});
const indexUrl = () => new URL('index.bin', location.href).href;
async function ask(job, args, move) {
  if (!worker) {
    startWorker();
    if (state.key && job !== 'open') await send('open', { key: state.key, url: indexUrl() });
  }
  return send(job, args, move);
}

/* ---------- encryption ---------- */

// Patchy mobile data and busy servers are normal at a wedding: queue politely and retry.
let slots = 8;
const queue = [];
async function get(path) {
  if (slots > 0) slots--; else await new Promise((r) => queue.push(r));
  try {
    for (let n = 0; ; n++) {
      try {
        const res = await fetch(path);
        if (res.ok) return new Uint8Array(await res.arrayBuffer());
        if (res.status === 404 || n === 4) throw Object.assign(new Error(`${res.status} ${path}`), { final: true });
      } catch (e) { if (e.final || n === 4) throw e; }
      await wait(500 * 2 ** n + Math.random() * 300);
    }
  } finally { const next = queue.pop(); next ? next() : slots++; }
}

async function open(key, path, tag) {
  const b = await get(path);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12), additionalData: enc.encode(tag) }, key, b.subarray(12));
}

const un64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// The private link ends in #<random key>. It is needed as well as the password, and browsers never send it to a server.
const linkKey = /^#([a-z2-7]{26})$/.exec(location.hash.toLowerCase())?.[1];

async function unlock(password) {
  const lock = await (await fetch('lock.json', { cache: 'no-cache' })).json();
  const typed = password.normalize('NFKC').trim();
  const tries = [...new Set([typed.toLowerCase().replace(/[\s_-]+/g, '-'), typed])]; // forgiving about capitals and spaces
  for (const t of tries) {
    const base = await crypto.subtle.importKey('raw', enc.encode(`${linkKey}:${t}`), 'PBKDF2', false, ['deriveKey']);
    const kek = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: un64(lock.salt), iterations: lock.iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    try {
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: un64(lock.iv) }, kek, un64(lock.key));
      return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    } catch { /* wrong password, try the next spelling */ }
  }
  return null;
}

/* ---------- photos ---------- */

const cache = new Map(); // photo index -> Promise<Blob> (full view), newest last
function full(i) {
  const id = state.album.photos[i].id;
  if (!cache.has(i)) {
    const p = open(state.key, `p/${id}.bin`, `p/${id}`).then((b) => new Blob([b], { type: 'image/webp' }));
    p.catch(() => cache.delete(i));
    cache.set(i, p);
    if (cache.size > 12) cache.delete(cache.keys().next().value);
  }
  return cache.get(i);
}

const thumbs = new Map();
function thumb(i) {
  const id = state.album.photos[i].id;
  if (!thumbs.has(i)) {
    const p = open(state.key, `t/${id}.bin`, `t/${id}`).then((b) => URL.createObjectURL(new Blob([b], { type: 'image/webp' })));
    p.catch(() => thumbs.delete(i));
    thumbs.set(i, p);
  }
  return thumbs.get(i);
}

async function asJpeg(i) { // JPEG because chat apps treat WebP files as stickers
  const src = URL.createObjectURL(await full(i));
  const img = new Image();
  img.src = src;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  c.getContext('2d').drawImage(img, 0, 0);
  URL.revokeObjectURL(src);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.93));
  c.width = c.height = 0;
  return blob;
}
const fileName = (i) => `${state.album.photos[i].n}.jpg`;

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

let busy = null;
const ZIP = 60; // photos per zip; phones run out of memory on much bigger ones
async function download(list, agreed) {
  if (busy) return toast('A download is already running. Let it finish or cancel it first.');
  if (!list.length) return;
  const parts = Math.ceil(list.length / ZIP);
  if (parts > 1 && !agreed) {
    return toast(`${plural(list.length, 'photo')}, about ${Math.max(10, Math.round(list.length * 0.08) * 10)} MB, in ${parts} zip files.`,
      { label: 'Start', run: () => download(list, true), stay: true }, { label: 'Cancel', stay: true });
  }
  const job = busy = { stop: false };
  const cancel = () => { job.stop = true; };
  let kept = 0, missed = 0;
  try {
    if (list.length === 1) { saveBlob(await asJpeg(list[0]), fileName(list[0])); return; }
    const { Zip, ZipPassThrough } = await import('./vendor/fflate.mjs');
    for (let p = 0; p < parts && !job.stop; p++) {
      const chunks = [], names = new Set();
      const zip = new Zip((err, data) => { if (err) throw err; chunks.push(data); });
      for (const [k, i] of list.slice(p * ZIP, (p + 1) * ZIP).entries()) {
        progress(`Preparing ${p * ZIP + k + 1} of ${list.length} photos`, cancel);
        let bytes;
        try { bytes = new Uint8Array(await (await asJpeg(i)).arrayBuffer()); } catch { missed++; continue; }
        if (job.stop) break;
        let name = fileName(i);
        while (names.has(name)) name = name.replace(/(\.jpg)$/, '_$1');
        names.add(name);
        const f = new ZipPassThrough(name);
        zip.add(f);
        f.push(bytes, true);
      }
      if (job.stop || !names.size) continue;
      zip.end();
      // Browsers block a second automatic download, so later parts wait for a tap.
      if (p > 0) await new Promise((r) => toast(`Zip ${p + 1} of ${parts} is ready`, { label: 'Save', run: r, stay: true }, { label: 'Stop here', run: () => { cancel(); r(); }, stay: true }));
      if (job.stop) break;
      saveBlob(new Blob(chunks, { type: 'application/zip' }), parts > 1 ? `my-wedding-photos-${p + 1}-of-${parts}.zip` : 'my-wedding-photos.zip');
      kept += names.size;
    }
    if (job.stop) toast(kept ? `Stopped. ${plural(kept, 'photo')} saved.` : 'Download cancelled');
    else if (missed) toast(kept ? `Saved ${plural(kept, 'photo')}. ${missed} didn’t load.` : 'The photos didn’t load. Check your connection and try again.');
    else toast(`Saved ${plural(kept, 'photo')} to your downloads`);
  } catch (e) {
    console.error(e);
    toast('The download stopped. Check your connection and try again.');
  } finally { busy = null; }
}

const canShare = (() => { try { return !!navigator.canShare?.({ files: [new File([new Uint8Array(1)], 'a.jpg', { type: 'image/jpeg' })] }); } catch { return false; } })();
async function share(list) {
  if (busy) return toast('A download is already running. Let it finish or cancel it first.');
  if (!list.length) return;
  if (list.length > 30) return toast('You can share up to 30 photos at once. Download them instead, or pick fewer.');
  busy = { stop: false };
  try {
    const files = [];
    for (const [k, i] of list.entries()) {
      if (busy.stop) return toast('Cancelled');
      if (list.length > 1) progress(`Preparing ${k + 1} of ${list.length} photos`, () => { busy.stop = true; });
      files.push(new File([await asJpeg(i)], fileName(i), { type: 'image/jpeg' }));
    }
    const go = () => navigator.share({ files });
    try { await go(); toast(''); } catch (e) {
      // Phones only allow sharing right after a tap; a slow connection can outlast it.
      if (e.name === 'NotAllowedError') toast(`${plural(files.length, 'photo')} ready`, { label: 'Share', run: () => go().catch(() => {}), stay: true }, { label: 'Cancel' });
      else if (e.name === 'AbortError') toast('');
      else throw e;
    }
  } catch (e) { console.error(e); toast('Sharing didn’t work here. Try Download instead.'); } finally { busy = null; }
}

/* ---------- gate ---------- */

if (!linkKey) {
  $('gate-text').textContent = 'This link is missing its last part. Open the full link you were sent, including everything after the # sign.';
  for (const el of $('gate-form').querySelectorAll('label, .pw-row, #pw-error, #pw-go')) el.hidden = true;
}
addEventListener('hashchange', () => { if (!state.album) location.reload(); }); // full link pasted over an incomplete one
const warmUp = () => ask('init').catch(() => {});
$('pw').addEventListener('input', warmUp, { once: true });
$('pw-show').onclick = () => {
  const show = $('pw').type === 'password';
  $('pw').type = show ? 'text' : 'password';
  $('pw-show').textContent = show ? 'Hide' : 'Show';
  $('pw-show').setAttribute('aria-pressed', show);
};
$('gate-form').onsubmit = async (e) => {
  e.preventDefault();
  if (!linkKey) return;
  $('pw-error').textContent = '';
  $('pw-go').disabled = true;
  $('pw-go').textContent = 'Opening';
  try {
    const key = await unlock($('pw').value);
    if (!key) {
      $('pw-error').textContent = 'That password doesn’t open this album. Check it and try again.';
      $('pw').select();
      return;
    }
    await enter(key);
    $('pw').value = '';
  } catch (err) {
    console.error(err);
    $('pw-error').textContent = 'The album didn’t load. Check your connection and try again.';
  } finally {
    $('pw-go').disabled = false;
    $('pw-go').textContent = 'Open album';
  }
};

async function enter(key) {
  state.album = await ask('open', { key, url: indexUrl() });
  state.key = key;
  document.title = 'Find your wedding photos';
  warmUp();
  startSelfie();
}

for (const b of document.querySelectorAll('[data-lock]')) b.onclick = () => location.reload(); // the key only ever lives in this page's memory

/* ---------- selfie ---------- */

const intro = () => `Take a selfie and we’ll look for your face in ${plural(state.album.photos.length, 'wedding photo')}.`;

function startSelfie(text) {
  stopCam();
  setSelecting(false);
  if (state.album && history.state?.v !== 'selfie') history.pushState({ v: 'selfie' }, '');
  view('selfie');
  $('selfie-title').textContent = state.prints.length ? 'Add another selfie' : 'Find every photo you’re in';
  $('selfie-text').textContent = text || (state.prints.length
    ? 'A different angle, with or without glasses, helps us find photos we missed.' : intro());
  $('still').hidden = true; $('mirror-empty').hidden = false; $('bar').hidden = true;
  clearPicker();
  $('again').hidden = true;
  $('back-results').hidden = !state.hits.length;
  $('actions-start').hidden = false; $('actions-cam').hidden = true;
}
function clearPicker() { $('picker').replaceChildren(); $('mirror').classList.remove('picking'); }
function toResults() {
  stopCam();
  if (history.state?.v !== 'results') history.pushState({ v: 'results' }, '');
  view('results');
  scrollTo(0, state.scroll);
}
$('back-results').onclick = toResults;
$('again').onclick = () => search();

function stopCam() {
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  $('cam').hidden = true;
}

$('cam-open').onclick = async () => {
  const v = $('cam');
  $('cam-open').disabled = true;
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } } });
    v.srcObject = state.stream;
    v.hidden = false;
    await v.play();
  } catch {
    stopCam();
    $('selfie-text').textContent = 'The camera isn’t available. Allow camera access for this page, or choose a photo instead.';
    return;
  } finally { $('cam-open').disabled = false; }
  if (document.body.dataset.view !== 'selfie') return stopCam();
  clearPicker();
  $('still').hidden = $('mirror-empty').hidden = true;
  $('selfie-text').textContent = 'Face the light, look at the camera, and take off sunglasses.';
  $('actions-start').hidden = true; $('actions-cam').hidden = false;
  $('cam-snap').focus();
};
$('cam-close').onclick = () => startSelfie();
$('cam-snap').onclick = () => {
  const v = $('cam');
  if (!v.videoWidth) return;
  drawStill(v, v.videoWidth, v.videoHeight, true);
  stopCam();
  search();
};
$('file').onchange = async () => {
  const f = $('file').files[0];
  $('file').value = '';
  if (!f) return;
  try {
    const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
    drawStill(bmp, bmp.width, bmp.height);
    bmp.close();
  } catch {
    $('selfie-text').textContent = 'That file couldn’t be opened as a photo. Choose a JPG or PNG, or take a selfie.';
    return;
  }
  search();
};

function drawStill(src, w, h, mirror) {
  const k = Math.min(1, 1280 / Math.max(w, h)), c = $('still');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const g = c.getContext('2d', { willReadFrequently: true });
  if (mirror) { g.translate(c.width, 0); g.scale(-1, 1); }
  g.drawImage(src, 0, 0, c.width, c.height);
  c.hidden = false;
  $('mirror-empty').hidden = true;
}

async function search() {
  $('actions-start').hidden = $('actions-cam').hidden = true;
  clearPicker();
  const bar = $('bar'), fill = bar.firstElementChild;
  const say = (t) => { $('selfie-text').textContent = t; };
  bar.hidden = false;
  fill.style.transform = 'scaleX(.04)';
  say('Getting ready. The first search takes a little longer.');
  engineProgress = (v) => { fill.style.transform = `scaleX(${0.04 + v * 0.8})`; };
  try {
    await ask('init');
    say('Finding your face');
    const c = $('still'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    const faces = await ask('analyse', { img: { data: d.data, width: d.width, height: d.height } }, [d.data.buffer]);
    if (!faces.length) return startSelfie('No face found in that picture. Try again in brighter light, with your whole face showing.');
    const me = faces.length === 1 ? faces[0] : await pick(faces);
    say(`Looking through ${plural(state.album.faces, 'face')}`);
    fill.style.transform = 'scaleX(1)';
    const prints = [...state.prints, me.print];
    const [res] = await Promise.all([ask('match', { prints, yes: state.yes, no: state.no }), wait(700)]);
    if (!res.mine.length) {
      return startSelfie('We couldn’t match that selfie with certainty. Try one in even light, facing the camera, without sunglasses.');
    }
    if (!state.prints.length) drawMe(c, me.box);
    state.prints = prints;
    show(res);
  } catch (e) {
    console.error(e);
    // keep the selfie so they don't have to take it again
    bar.hidden = true;
    say('The search didn’t finish. Check your connection and try again.');
    $('again').hidden = $('actions-start').hidden = false;
  }
}

function pick(faces) {
  $('bar').hidden = true;
  $('selfie-text').textContent = 'There’s more than one person here. Tap your face.';
  $('mirror').classList.add('picking'); // whole picture, so nobody is cropped out
  $('again').hidden = true;
  $('actions-start').hidden = false;
  const c = $('still'), W = c.clientWidth, H = c.clientHeight, k = Math.min(W / c.width, H / c.height);
  const ox = (W - c.width * k) / 2, oy = (H - c.height * k) / 2;
  return new Promise((resolve) => {
    faces.forEach((f, n) => {
      const b = document.createElement('button'), [x0, y0, x1, y1] = f.box;
      b.setAttribute('aria-label', `Person ${n + 1} from the left`);
      Object.assign(b.style, { left: `${x0 * k + ox}px`, top: `${y0 * k + oy}px`, width: `${(x1 - x0) * k}px`, height: `${(y1 - y0) * k}px` });
      b.onclick = () => { clearPicker(); $('actions-start').hidden = true; $('bar').hidden = false; resolve(f); };
      $('picker').append(b);
    });
    $('picker').firstChild.focus({ focusVisible: false });
  });
}

function cropFace(ctx, src, [x0, y0, x1, y1], W, H, zoom = 2.1) { // head and shoulders around a face box
  const h = (y1 - y0) * zoom, w = h * (W / H), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2 + (y1 - y0) * 0.12;
  ctx.drawImage(src, cx - w / 2, cy - h / 2, w, h, 0, 0, W, H);
}
function drawMe(c, box) {
  const g = $('me-face').getContext('2d');
  g.fillStyle = '#17513f';
  g.fillRect(0, 0, 240, 280);
  cropFace(g, c, box, 240, 280);
}

/* ---------- results ---------- */

const clock = (t) => new Date(t * 1000).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const dayOf = (i) => state.album.photos[i].d;

function show(res) {
  state.res = res;
  window.__debug = res.debug;
  state.day = null; state.company = 'all';
  setSelecting(false);
  state.scroll = 0;
  toResults();
  refresh();
  drawMaybe(res.maybe);
}

async function rematch(undo) {
  const res = await ask('match', { prints: state.prints, yes: state.yes, no: state.no });
  const before = state.hits.length;
  state.res = res;
  refresh();
  drawMaybe(res.maybe);
  const extra = state.hits.length - before;
  if (undo) toast(extra > 0 ? `Added ${plural(extra, 'photo')}` : 'Those photos were already here', { label: 'Undo', run: undo });
}

function refresh() {
  const ph = state.album.photos;
  state.hits = state.res.mine.filter((h) => !state.hidden.has(h.photo)).sort((a, b) => ph[a.photo].t - ph[b.photo].t);
  const n = state.hits.length;
  if (state.day !== null && !state.hits.some((h) => dayOf(h.photo) === state.day)) state.day = null;
  $('count').textContent = n ? `You’re in ${plural(n, 'photo')}` : 'Nothing certain yet';
  const days = new Set(state.hits.map((h) => dayOf(h.photo))).size;
  $('count-sub').textContent = n ? (days > 1 ? `Across ${days} days of the wedding` : `All from ${state.album.days[dayOf(state.hits[0].photo)].name}`)
    : 'Check the faces below, or add another selfie.';
  drawStrips();
  drawAlbum();
}

function drawStrips() {
  const box = $('strips');
  box.style.setProperty('--cols', state.album.days.map((d) => `minmax(0, ${Math.sqrt(d.end - d.start).toFixed(0)}fr)`).join(' '));
  if (matchMedia('(max-width: 820px)').matches) box.style.removeProperty('--cols');
  box.classList.toggle('filtered', state.day !== null);
  box.replaceChildren(...state.album.days.map((d, i) => {
    const mine = state.hits.filter((h) => dayOf(h.photo) === i);
    const b = document.createElement('button');
    b.className = 'strip';
    b.dataset.day = i;
    b.disabled = !mine.length;
    b.setAttribute('aria-pressed', state.day === i);
    b.setAttribute('aria-label', `${d.name}, ${plural(mine.length, 'photo')} of you. Show only this day`);
    b.innerHTML = '<span class="strip-name"><span></span><b></b></span><span class="strip-track"></span><span class="strip-time"><span></span><span></span></span>';
    b.querySelector('.strip-name span').textContent = d.name;
    b.querySelector('b').textContent = mine.length;
    const [t0, t1] = b.querySelectorAll('.strip-time span');
    t0.textContent = clock(d.start); t1.textContent = clock(d.end);
    const bins = new Map(), slots = 90; // tall mark = many photos of you around that time
    for (const h of mine) {
      const s = Math.round(((state.album.photos[h.photo].t - d.start) / Math.max(1, d.end - d.start)) * slots);
      bins.set(s, (bins.get(s) || 0) + 1);
    }
    const top = Math.max(3, ...bins.values());
    for (const [s, c] of bins) {
      const m = document.createElement('i');
      m.style.cssText = `left:${1.5 + (s / slots) * 97}%;height:${28 + (c / top) * 64}%`;
      b.querySelector('.strip-track').append(m);
    }
    b.onclick = () => { state.day = state.day === i ? null : i; drawStrips(); drawAlbum(); $('strips').children[i].focus(); };
    return b;
  }));
}

const company = { all: () => true, solo: (h) => h.people === 1, few: (h) => h.people >= 2 && h.people <= 4, many: (h) => h.people > 4 };

const eye = new IntersectionObserver((es) => {
  for (const e of es) {
    if (!e.isIntersecting) continue;
    eye.unobserve(e.target);
    const img = e.target.firstChild;
    thumb(+e.target.dataset.i).then((u) => { img.onload = () => img.classList.add('on'); img.src = u; }).catch(() => setTimeout(() => e.target.isConnected && eye.observe(e.target), 8000));
  }
}, { rootMargin: '700px' });

function drawAlbum() {
  const inDay = state.hits.filter((h) => state.day === null || dayOf(h.photo) === state.day);
  for (const b of $('company').children) {
    b.disabled = !inDay.some(company[b.dataset.c]);
    if (b.disabled && state.company === b.dataset.c) state.company = 'all';
  }
  for (const b of $('company').children) b.setAttribute('aria-pressed', b.dataset.c === state.company);
  state.shown = inDay.filter(company[state.company]);
  $('tools').hidden = !state.hits.length;
  $('download').textContent = state.shown.length === state.hits.length ? 'Download all' : `Download these ${state.shown.length}`;
  eye.disconnect();
  $('album').replaceChildren(...state.album.days.flatMap((d, i) => {
    const some = state.shown.filter((h) => dayOf(h.photo) === i);
    if (!some.length) return [];
    const s = document.createElement('section');
    s.className = 'day';
    s.innerHTML = '<div class="day-head"><h2></h2><p></p></div><div class="grid"></div>';
    s.querySelector('h2').textContent = d.name;
    s.querySelector('p').textContent = plural(some.length, 'photo');
    s.querySelector('.grid').append(...some.map(cell));
    return [s];
  }));
}

function cell(h) {
  const p = state.album.photos[h.photo], b = document.createElement('button');
  b.className = 'cell';
  b.dataset.i = h.photo;
  b.style.setProperty('--r', (p.w / p.h).toFixed(3));
  b.setAttribute('aria-label', `Photo from ${state.album.days[p.d].name}, ${clock(p.t)}`);
  if (state.selecting) b.setAttribute('aria-pressed', state.picked.has(h.photo));
  b.innerHTML = '<img alt=""><span class="tick"></span>';
  b.onclick = () => (state.selecting ? toggle(h.photo, b) : openLight(state.shown.indexOf(h)));
  eye.observe(b);
  return b;
}

$('company').onclick = (e) => { const c = e.target.dataset.c; if (c) { state.company = c; drawAlbum(); } };
$('download').onclick = () => download(state.shown.map((h) => h.photo));
$('add-selfie').onclick = () => startSelfie();
$('restart').onclick = () => {
  Object.assign(state, { prints: [], yes: [], no: [], hidden: new Set(), hits: [], shown: [], res: null });
  $('me-face').getContext('2d').clearRect(0, 0, 240, 280);
  $('still').width = $('still').height = 0;
  drawMaybe([]);
  startSelfie();
};

/* choose several */
function setSelecting(on) {
  state.selecting = on;
  state.picked.clear();
  $('album').classList.toggle('selecting', on);
  $('select').textContent = on ? 'Cancel' : 'Select';
  for (const c of document.querySelectorAll('.cell')) on ? c.setAttribute('aria-pressed', false) : c.removeAttribute('aria-pressed');
  tray();
}
function toggle(i, b) {
  state.picked.has(i) ? state.picked.delete(i) : state.picked.add(i);
  b.setAttribute('aria-pressed', state.picked.has(i));
  tray();
}
function tray() {
  $('tray').hidden = !state.picked.size;
  $('tray-count').textContent = `${state.picked.size} selected`;
  $('tray-share').hidden = !canShare;
}
$('select').onclick = () => setSelecting(!state.selecting);
$('tray-clear').onclick = () => setSelecting(false);
$('tray-save').onclick = () => download([...state.picked]);
$('tray-share').onclick = () => share([...state.picked]);

/* is this you? */
function openMaybe(list) {
  $('maybe-open').setAttribute('aria-expanded', true);
  $('maybe-open').hidden = true;
  $('maybe-row').hidden = false;
  $('maybe-text').textContent = 'Say yes and we’ll add those photos.';
  $('maybe-row').replaceChildren(...list.map((g) => {
    const d = document.createElement('div');
    d.className = 'guess';
    d.innerHTML = '<canvas width="336" height="392"></canvas><div><button>Yes</button><button>No</button></div>';
    const [yes, no] = d.querySelectorAll('button');
    const what = `${plural(g.count, 'photo')} from ${state.album.days[dayOf(g.photo)].name}`;
    yes.setAttribute('aria-label', `Yes, that’s me: ${what}`);
    no.setAttribute('aria-label', `No, that’s not me: ${what}`);
    yes.onclick = () => { state.yes.push(g.id); rematch(() => { state.yes = state.yes.filter((x) => x !== g.id); rematch(); }); };
    no.onclick = () => { state.no.push(g.id); d.remove(); $('maybe').hidden = !$('maybe-row').children.length; };
    full(g.photo).then(createImageBitmap).then((bmp) => {
      const [x, y, w, h] = g.box, W = bmp.width, H = bmp.height;
      cropFace(d.firstChild.getContext('2d'), bmp, [x * W, y * H, (x + w) * W, (y + h) * H], 336, 392, 1.5);
      bmp.close();
    }).catch(() => d.remove());
    return d;
  }));
}
// Other people's faces stay hidden until the visitor asks to check them.
function drawMaybe(list) {
  const wasOpen = list.length && !$('maybe-row').hidden && $('maybe-row').children.length;
  $('maybe').hidden = !list.length;
  $('maybe-row').hidden = true;
  $('maybe-row').replaceChildren();
  $('maybe-open').hidden = false;
  $('maybe-open').setAttribute('aria-expanded', false);
  $('maybe-text').textContent = `${plural(list.length, 'face')} looked close, but we couldn’t be sure.`;
  $('maybe-open').onclick = () => openMaybe(list);
  if (list.length && wasOpen) openMaybe(list);
}

/* ---------- single photo ---------- */

let lightUrl, lightSeq = 0;
async function openLight(k) {
  state.at = k;
  const h = state.shown[k], p = state.album.photos[h.photo], mine = ++lightSeq;
  if (!$('light').open) { history.pushState({ v: 'light' }, ''); $('light').showModal(); $('light-close').focus({ focusVisible: false }); }
  $('prev').disabled = k === 0;
  $('next').disabled = k === state.shown.length - 1;
  $('light-info').textContent = `${k + 1} of ${state.shown.length}. ${state.album.days[p.d].name}, ${clock(p.t)}. File ${p.n}`;
  $('light-share').hidden = !canShare;
  $('ring').classList.remove('on');
  $('light-ring').setAttribute('aria-pressed', false);
  const img = $('light-img');
  thumb(h.photo).then((u) => { if (mine === lightSeq && !img.dataset.full) img.src = u; }).catch(() => {});
  delete img.dataset.full;
  img.removeAttribute('src'); // never show the last photo under this one's caption
  try {
    const blob = await full(h.photo);
    if (mine !== lightSeq) return;
    if (lightUrl) URL.revokeObjectURL(lightUrl);
    lightUrl = URL.createObjectURL(blob);
    img.dataset.full = 1;
    img.src = lightUrl;
    for (const n of [k + 1, k - 1]) if (state.shown[n]) full(state.shown[n].photo).catch(() => {});
  } catch { toast('This photo didn’t load. Check your connection.'); }
}
const step = (d) => { const k = state.at + d; if (k >= 0 && k < state.shown.length) openLight(k); };

function placeRing() {
  const h = state.shown[state.at], p = state.album.photos[h.photo], s = $('light-stage').getBoundingClientRect();
  const k = Math.min(s.width / p.w, s.height / p.h), W = p.w * k, H = p.h * k, [x, y, w, hh] = h.box;
  const d = Math.max(w * W, hh * H) * 1.5;
  Object.assign($('ring').style, {
    width: `${d}px`, height: `${d}px`,
    left: `${(s.width - W) / 2 + (x + w / 2) * W - d / 2}px`, top: `${(s.height - H) / 2 + (y + hh / 2) * H - d / 2}px`,
  });
}
$('light-ring').onclick = () => {
  placeRing();
  $('light-ring').setAttribute('aria-pressed', $('ring').classList.toggle('on'));
};
$('light-not').onclick = () => {
  const i = state.shown[state.at].photo;
  state.hidden.add(i);
  refresh();
  if (!state.shown.length) $('light').close(); else openLight(Math.min(state.at, state.shown.length - 1));
  toast('Removed from your photos', { label: 'Undo', run: () => { state.hidden.delete(i); refresh(); if ($('light').open) $('light').close(); } });
};
$('light-save').onclick = () => download([state.shown[state.at].photo]);
$('light-share').onclick = () => share([state.shown[state.at].photo]);
$('light-close').onclick = () => $('light').close();
$('light').onclose = () => {
  const t = $('toast');
  document.body.append(t);
  if (t.children.length < 2) t.hidden = true; // keep Undo within reach
  if (history.state?.v === 'light') history.back();
  lightSeq++; $('light-img').removeAttribute('src'); delete $('light-img').dataset.full; };
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('light').onkeydown = (e) => { if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); };
let x0 = null;
$('light-stage').onpointerdown = (e) => { x0 = e.isPrimary ? e.clientX : null; };
$('light-stage').onpointerup = (e) => { if (x0 !== null && Math.abs(e.clientX - x0) > 50) step(e.clientX < x0 ? 1 : -1); x0 = null; };
addEventListener('resize', () => { if ($('ring').classList.contains('on')) placeRing(); if (document.body.dataset.view === 'results') drawStrips(); });

/* ---------- phone Back button ---------- */

history.replaceState(null, '');
addEventListener('popstate', ({ state: s }) => {
  if (!state.album) return;
  if ($('light').open && s?.v !== 'light') $('light').close();
  if (s?.v === 'results' && state.hits.length) { if (document.body.dataset.view !== 'results') toResults(); }
  else if (s?.v !== 'light' && document.body.dataset.view !== 'selfie') startSelfie();
});

/* ---------- start ---------- */

const modern = (() => { // the engine needs WebAssembly SIMD (2021+ browsers, iOS 16.4+)
  try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch { return false; }
})();
if (!modern) $('pw-error').textContent = 'This browser is too old to search photos. Update it, or open the link on a newer phone or computer.';

if (!crypto.subtle) $('pw-error').textContent = 'This page has to be opened over https.';

