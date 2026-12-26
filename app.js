// ============================================================================
// Catalog Creator — full app
// Vanilla JS. State + render + interactions + persistence + vector PDF export.
// ============================================================================

if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// CSS pixels at 96 DPI
const PAGE_SIZES = {
  A4:     { w: 794,  h: 1123 },
  Letter: { w: 816,  h: 1056 },
  A3:     { w: 1123, h: 1587 },
  A5:     { w: 559,  h: 794 },
};
const PT_PER_PX = 72 / 96; // jsPDF unit conversion
const MAX_IMAGE_PX = 1800;
const ITEMS_PER_PAGE = 12;

const DEFAULTS = {
  showCaption: true,
  captionPos: 'bottom',
  bg: '#ffffff',
  border: { width: 0, color: '#222222', style: 'solid' },
  radius: 0,
  shadow: { x: 0, y: 0, blur: 0, color: 'rgba(0,0,0,0.25)' },
  fontSize: 14,
  fontFamily: 'helvetica',
  fontWeight: 'normal',
  color: '#222222',
  align: 'left',
};

const state = {
  pages: [],
  activePageId: null,
  selectedItemIds: new Set(),
  nextItemId: 1,
  nextPageId: 1,
  snap: { enabled: true, size: 8 },
  guidesEnabled: true,
};

const history = { stack: [], index: -1, max: 80, suspended: false };
let clipboard = [];
let multiSelectMode = false;
let lastPointerType = 'mouse';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// ============================================================================
// Page / item model
// ============================================================================
function pageDimensions(page) {
  const base = PAGE_SIZES[page.size] || PAGE_SIZES.A4;
  return page.orientation === 'landscape' ? { w: base.h, h: base.w } : { w: base.w, h: base.h };
}

function createPage(size = 'A4', orientation = 'portrait') {
  const page = {
    id: 'p' + (state.nextPageId++),
    size, orientation,
    items: [],
    header: { show: false, text: '', fontSize: 12 },
    footer: { show: false, text: '{page} / {total}', fontSize: 12 },
  };
  state.pages.push(page);
  state.activePageId = page.id;
  return page;
}

function getActivePage() { return state.pages.find(p => p.id === state.activePageId); }
function getSelectedItems() {
  const page = getActivePage();
  if (!page) return [];
  return page.items.filter(i => state.selectedItemIds.has(i.id));
}
function makeItem(overrides = {}) {
  return {
    id: 'i' + (state.nextItemId++),
    type: 'image',
    x: 40, y: 40, w: 240, h: 200,
    name: '', number: '',
    showCaption: DEFAULTS.showCaption,
    captionPos: DEFAULTS.captionPos,
    src: null, naturalW: 0, naturalH: 0,
    text: '',
    fontSize: DEFAULTS.fontSize,
    fontFamily: DEFAULTS.fontFamily,
    fontWeight: DEFAULTS.fontWeight,
    color: DEFAULTS.color,
    align: DEFAULTS.align,
    bg: 'transparent',
    border: { ...DEFAULTS.border },
    radius: 0,
    shadow: { ...DEFAULTS.shadow },
    ...overrides,
  };
}

function addItemToActivePage(item) {
  const page = getActivePage() || createPage();
  const dims = pageDimensions(page);
  while (page.items.some(i => i.x === item.x && i.y === item.y) &&
         item.x + item.w + 24 <= dims.w && item.y + item.h + 24 <= dims.h) {
    item.x += 24; item.y += 24;
  }
  page.items.push(item);
  state.selectedItemIds = new Set([item.id]);
  commit(); render();
}

// Fills empty template slots on the active page first, then lays the rest out in grids.
function placeItems(items, { perPage = ITEMS_PER_PAGE, fillSlots = true } = {}) {
  const page = getActivePage() || createPage();
  const rest = items.slice();
  if (fillSlots) {
    for (const slot of page.items.filter(i => i.type === 'image' && !i.src)) {
      const it = rest.shift();
      if (!it) break;
      Object.assign(slot, {
        src: it.src, naturalW: it.naturalW, naturalH: it.naturalH,
        name: it.name, number: it.number || slot.number,
      });
    }
  }
  let target = page.items.length === 0 ? page : null;
  while (rest.length) {
    if (!target) target = createPage(page.size, page.orientation);
    target.items.push(...rest.splice(0, perPage));
    arrangeItems(target);
    target = null;
  }
  state.selectedItemIds = new Set();
  commit(); render();
}

// ============================================================================
// Undo / redo
// ============================================================================
// Copies objects but shares strings, so undo steps don't duplicate image data.
function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  }
  return v;
}

function snapshot() {
  return {
    pages: clone(state.pages),
    nextItemId: state.nextItemId,
    nextPageId: state.nextPageId,
    activePageId: state.activePageId,
  };
}
function restore(snap) {
  state.pages = clone(snap.pages);
  state.nextItemId = snap.nextItemId;
  state.nextPageId = snap.nextPageId;
  state.activePageId = state.pages.find(p => p.id === snap.activePageId)?.id || state.pages[0]?.id || null;
  state.selectedItemIds = new Set();
}
function commit() {
  if (history.suspended) return;
  history.stack.length = history.index + 1;
  history.stack.push(snapshot());
  if (history.stack.length > history.max) history.stack.shift();
  history.index = history.stack.length - 1;
  updateHistoryButtons();
  scheduleAutosave();
}
function updateHistoryButtons() {
  $('#undoBtn').disabled = history.index <= 0;
  $('#redoBtn').disabled = history.index >= history.stack.length - 1;
}
function undo() {
  if (history.index <= 0) return;
  history.index--;
  restore(history.stack[history.index]);
  render(); scheduleAutosave();
}
function redo() {
  if (history.index >= history.stack.length - 1) return;
  history.index++;
  restore(history.stack[history.index]);
  render(); scheduleAutosave();
}

// ============================================================================
// IndexedDB autosave
// ============================================================================
const DB_NAME = 'catalogDB';
const DB_STORE = 'state';
let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function dbPut(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function dbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbDel(key) {
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => resolve();
  });
}

let autosaveTimer = null;
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    try {
      await dbPut('current', snapshot());
      setStatus('Auto-saved ' + new Date().toLocaleTimeString());
    } catch (e) {
      console.warn('Autosave failed:', e);
      setStatus('Auto-save is unavailable here. Use Save to keep a copy.');
    }
  }, 600);
}

// ============================================================================
// File loaders
// ============================================================================
function readAsArrayBuffer(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload=()=>res(r.result); r.onerror=rej; r.readAsArrayBuffer(file); });
}
function readAsText(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload=()=>res(r.result); r.onerror=rej; r.readAsText(file); });
}
// Re-encodes to JPEG/PNG at a bounded size: keeps memory low, applies EXIF rotation,
// and turns WebP/HEIC into something jsPDF can embed.
async function readImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error(`${file.name} is not a readable image`));
      img.src = url;
    });
    const nw = img.naturalWidth || 800, nh = img.naturalHeight || 800;
    const scale = Math.min(1, MAX_IMAGE_PX / Math.max(nw, nh));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(nw * scale));
    c.height = Math.max(1, Math.round(nh * scale));
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const mayBeTransparent = !/jpe?g|hei[cf]/i.test(file.type);
    const src = mayBeTransparent && hasAlpha(ctx, c) ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.88);
    return { src, w: c.width, h: c.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}
function hasAlpha(ctx, c) {
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

async function imageItemFromFile(file) {
  const { src, w: nw, h: nh } = await readImage(file);
  const w = Math.min(360, nw);
  return makeItem({
    type: 'image', src,
    w, h: w * nh / nw + 24,
    naturalW: nw, naturalH: nh,
    name: file.name.replace(/\.[^.]+$/, ''),
  });
}

async function readImageItems(files) {
  const items = [], failed = [];
  for (const f of files) {
    try { items.push({ file: f, item: await imageItemFromFile(f) }); }
    catch (e) { console.warn(e); failed.push(f.name); }
    setStatus(`Reading images… ${items.length + failed.length} of ${files.length}`);
  }
  if (failed.length) notify(`Could not read: ${failed.join(', ')}`);
  return items;
}

async function loadImageFiles(files) {
  const read = await readImageItems(Array.from(files));
  if (!read.length) return;
  const page = getActivePage();
  const hasSlot = page?.items.some(i => i.type === 'image' && !i.src);
  if (read.length === 1 && page?.items.length && !hasSlot) addItemToActivePage(read[0].item);
  else placeItems(read.map(r => r.item));
  setStatus(`Added ${read.length} image${read.length === 1 ? '' : 's'}`);
}

async function loadPdfFile(file) {
  if (!window.pdfjsLib) { notify('The PDF reader could not load. Check your connection and reload.'); return; }
  try {
    const buf = await readAsArrayBuffer(file);
    const pdf = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
    const items = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      setStatus(`Reading PDF… page ${n} of ${pdf.numPages}`);
      const p = await pdf.getPage(n);
      const base = p.getViewport({ scale: 1 });
      const vp = p.getViewport({ scale: Math.min(2, MAX_IMAGE_PX / Math.max(base.width, base.height)) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await p.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      items.push(makeItem({
        type: 'image', src: c.toDataURL('image/jpeg', 0.9),
        w: 360, h: 360 * c.height / c.width + 24,
        naturalW: c.width, naturalH: c.height,
        name: `${file.name.replace(/\.pdf$/i, '')} - p${n}`,
        number: String(n),
      }));
    }
    placeItems(items);
    setStatus(`Added ${items.length} PDF page${items.length === 1 ? '' : 's'}`);
  } catch (e) {
    console.error(e);
    notify(`Could not open ${file.name}: ${e.message}`);
  }
}

// ============================================================================
// Rendering
// ============================================================================
function render() {
  const page = getActivePage();
  if (page) {
    const o = $('#orientation'), s = $('#pageSize');
    if (o) o.value = page.orientation;
    if (s) s.value = page.size;
  }
  $('#snapEnabled').checked = state.snap.enabled;
  $('#snapSize').value = state.snap.size;
  $('#guidesEnabled').checked = state.guidesEnabled;
  updateHistoryButtons();
  renderPageList();
  renderPages();
  renderProps();
}

function renderPageList() {
  const list = $('#pageList');
  list.innerHTML = '';
  state.pages.forEach((p, idx) => {
    const div = document.createElement('div');
    div.className = 'page-item' + (p.id === state.activePageId ? ' active' : '');
    const lab = document.createElement('span');
    lab.textContent = `Page ${idx + 1} (${p.size} ${p.orientation[0].toUpperCase()})`;
    const acts = document.createElement('div');
    acts.className = 'actions';
    const up = mkBtn('▲', 'Move up', () => {
      if (idx === 0) return;
      [state.pages[idx-1], state.pages[idx]] = [state.pages[idx], state.pages[idx-1]];
      commit(); render();
    });
    const down = mkBtn('▼', 'Move down', () => {
      if (idx === state.pages.length - 1) return;
      [state.pages[idx+1], state.pages[idx]] = [state.pages[idx], state.pages[idx+1]];
      commit(); render();
    });
    const dup = mkBtn('⎘', 'Duplicate', () => {
      const copy = clone(p);
      copy.id = 'p' + (state.nextPageId++);
      copy.items.forEach(it => { it.id = 'i' + (state.nextItemId++); });
      state.pages.splice(idx + 1, 0, copy);
      state.activePageId = copy.id;
      commit(); render();
    });
    const del = mkBtn('✕', 'Delete', () => {
      askConfirm('Delete this page?', 'Delete page', () => {
        state.pages = state.pages.filter(x => x.id !== p.id);
        if (state.activePageId === p.id) state.activePageId = state.pages[idx]?.id || state.pages[0]?.id || null;
        commit(); render();
      });
    });
    [up, down, dup, del].forEach(b => acts.appendChild(b));
    div.appendChild(lab);
    div.appendChild(acts);
    div.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      state.activePageId = p.id;
      state.selectedItemIds = new Set();
      renderSelection();
      document.querySelector(`.page[data-page-id="${p.id}"]`).scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    list.appendChild(div);
  });
}
function mkBtn(text, title, onClick) {
  const b = document.createElement('button');
  b.textContent = text; b.title = title;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

// Pages wider than the canvas are drawn scaled down; item coordinates stay unscaled.
function pageScale(page) {
  const area = $('#canvasArea');
  const cs = getComputedStyle(area);
  const avail = area.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return Math.min(1, avail / pageDimensions(page).w);
}

// Updates selection without rebuilding the DOM, so an in-progress touch keeps its target.
function renderSelection() {
  const multi = state.selectedItemIds.size > 1;
  $$('.page').forEach(el => el.classList.toggle('active', el.dataset.pageId === state.activePageId));
  $$('.item').forEach(el => {
    const on = state.selectedItemIds.has(el.dataset.itemId);
    el.classList.toggle('selected', on);
    el.classList.toggle('multi', on && multi);
  });
  const page = getActivePage();
  if (page) { $('#orientation').value = page.orientation; $('#pageSize').value = page.size; }
  renderPageList();
  renderProps();
}

function renderPages() {
  const root = $('#pages');
  root.innerHTML = '';
  state.pages.forEach((p, idx) => {
    const dims = pageDimensions(p);
    const pageEl = document.createElement('div');
    pageEl.className = 'page' + (p.id === state.activePageId ? ' active' : '');
    pageEl.style.width = dims.w + 'px';
    pageEl.style.height = dims.h + 'px';
    pageEl.dataset.pageId = p.id;
    const scale = pageScale(p);
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    wrap.style.width = dims.w * scale + 'px';
    wrap.style.height = dims.h * scale + 'px';
    pageEl.style.transform = `scale(${scale})`;
    pageEl.style.setProperty('--inv', 1 / scale);

    const label = document.createElement('div');
    label.className = 'page-label';
    label.textContent = `Page ${idx + 1}`;
    wrap.appendChild(label);

    if (p.header.show) {
      const h = document.createElement('div');
      h.className = 'page-hf header';
      h.textContent = renderHfText(p.header.text, idx + 1, state.pages.length);
      h.style.fontSize = (p.header.fontSize || 12) + 'px';
      pageEl.appendChild(h);
    }
    if (p.footer.show) {
      const f = document.createElement('div');
      f.className = 'page-hf footer';
      f.textContent = renderHfText(p.footer.text, idx + 1, state.pages.length);
      f.style.fontSize = (p.footer.fontSize || 12) + 'px';
      pageEl.appendChild(f);
    }

    p.items.forEach(item => pageEl.appendChild(buildItemElement(item, p)));

    pageEl.addEventListener('pointerdown', (e) => {
      lastPointerType = e.pointerType;
      if (e.target !== pageEl || e.pointerType === 'touch' || e.button !== 0) return;
      state.activePageId = p.id;
      if (!e.shiftKey) state.selectedItemIds = new Set();
      renderSelection();
      startMarquee(e, pageEl, p);
    });
    pageEl.addEventListener('click', (e) => {
      if (e.target !== pageEl || lastPointerType !== 'touch') return;
      state.activePageId = p.id;
      state.selectedItemIds = new Set();
      renderSelection();
    });

    wrap.appendChild(pageEl);
    root.appendChild(wrap);
  });
}

function renderHfText(template, page, total) {
  return (template || '').replace(/\{page\}/g, page).replace(/\{total\}/g, total);
}

function buildItemElement(item, page) {
  const el = document.createElement('div');
  const isSelected = state.selectedItemIds.has(item.id);
  const multi = state.selectedItemIds.size > 1;
  el.className = 'item' +
    (isSelected ? ' selected' : '') +
    (isSelected && multi ? ' multi' : '') +
    (item.type === 'text' ? ' text-item' : '') +
    (' cap-' + item.captionPos);
  el.style.left = item.x + 'px';
  el.style.top = item.y + 'px';
  el.style.width = item.w + 'px';
  el.style.height = item.h + 'px';
  el.style.background = item.bg || 'transparent';
  el.style.borderRadius = (item.radius || 0) + 'px';
  if (item.border && item.border.width > 0) {
    el.style.outline = `${item.border.width}px ${item.border.style} ${item.border.color}`;
    el.style.outlineOffset = '-' + item.border.width + 'px';
  }
  if (item.shadow && item.shadow.blur > 0) {
    el.style.boxShadow = `${item.shadow.x}px ${item.shadow.y}px ${item.shadow.blur}px ${item.shadow.color}`;
  }
  el.dataset.itemId = item.id;

  const frame = document.createElement('div');
  frame.className = 'item-frame';
  frame.style.borderRadius = (item.radius || 0) + 'px';

  if (item.type === 'image' && item.src) {
    const img = document.createElement('img');
    img.src = item.src; img.draggable = false;
    frame.appendChild(img);
  } else if (item.type === 'text') {
    const t = document.createElement('div');
    t.className = 'text-content';
    t.style.fontSize = (item.fontSize || 14) + 'px';
    t.style.color = item.color || '#222';
    t.style.textAlign = item.align || 'left';
    t.style.fontWeight = item.fontWeight || 'normal';
    t.style.fontFamily = mapFontFamily(item.fontFamily);
    t.textContent = item.text || '';
    frame.appendChild(t);
  } else {
    const placeholder = document.createElement('div');
    placeholder.style.color = '#9ca3af';
    placeholder.style.fontSize = '12px';
    placeholder.textContent = '(empty)';
    frame.appendChild(placeholder);
  }

  el.appendChild(frame);

  if (item.type !== 'text' && item.captionPos !== 'hidden') {
    const cap = document.createElement('div');
    cap.className = 'caption';
    const name = document.createElement('span');
    name.className = 'name'; name.textContent = item.name || '';
    const num = document.createElement('span');
    num.className = 'number'; num.textContent = item.number || '';
    cap.appendChild(name); cap.appendChild(num);
    el.appendChild(cap);
  }

  ['nw','ne','sw','se','n','s','e','w'].forEach(dir => {
    const h = document.createElement('div');
    h.className = 'handle ' + dir; h.dataset.dir = dir;
    el.appendChild(h);
  });

  attachItemInteractions(el, item, page);
  return el;
}

function mapFontFamily(f) {
  if (f === 'times') return 'Times, "Times New Roman", serif';
  if (f === 'courier') return '"Courier New", Courier, monospace';
  return '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
}

// ============================================================================
// Drag, resize, marquee, snap, guides, multi-select
// ============================================================================
function snap(v) {
  if (!state.snap.enabled) return v;
  const s = state.snap.size;
  return Math.round(v / s) * s;
}

function selectItem(item, page, additive) {
  if (additive && state.activePageId === page.id) state.selectedItemIds.add(item.id);
  else state.selectedItemIds = new Set([item.id]);
  state.activePageId = page.id;
  renderSelection();
}

// On touch, an unselected item lets the canvas scroll; tapping selects it, and only then can it be dragged.
function attachItemInteractions(el, item, page) {
  let wasSelected = false, moved = false;
  el.addEventListener('pointerdown', (e) => {
    lastPointerType = e.pointerType;
    if (e.button !== 0 || !e.isPrimary || el.classList.contains('editing')) return;
    wasSelected = state.selectedItemIds.has(item.id);
    moved = false;
    if (e.pointerType === 'touch' && !wasSelected) return;
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    if (e.target.classList.contains('handle')) {
      moved = true;
      startResize(e, item, page, e.target.dataset.dir);
      return;
    }
    if (!wasSelected) selectItem(item, page, e.shiftKey || multiSelectMode);
    startDrag(e, page, () => { moved = true; });
  });
  // Touch selection happens here, not on click: saving a focused field redraws the page and would swallow the click.
  el.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'touch' || !e.isPrimary || state.selectedItemIds.has(item.id)) return;
    document.activeElement?.blur();
    selectItem(item, page, multiSelectMode);
  });
  el.addEventListener('click', (e) => {
    if (moved || el.classList.contains('editing')) return;
    const additive = e.shiftKey || multiSelectMode;
    if (!wasSelected || !state.selectedItemIds.has(item.id)) return;
    if (additive) { state.selectedItemIds.delete(item.id); renderSelection(); }
    else if (state.selectedItemIds.size > 1) selectItem(item, page, false);
    else if (item.type === 'text') editText(el, item);
  });
}

function editText(el, item) {
  const t = el.querySelector('.text-content');
  const before = item.text;
  el.classList.add('editing');
  t.contentEditable = 'plaintext-only';
  t.focus();
  t.oninput = () => { item.text = t.innerText.replace(/\n$/, ''); };
  t.onkeydown = (e) => { if (e.key === 'Escape') t.blur(); };
  t.onblur = () => {
    t.contentEditable = 'false';
    el.classList.remove('editing');
    if (item.text !== before) { commit(); renderProps(); }
  };
}

function trackPointer(e, onMove, onEnd) {
  const id = e.pointerId;
  const move = (ev) => { if (ev.pointerId === id) onMove(ev); };
  const end = (ev) => {
    if (ev.pointerId !== id) return;
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
    onEnd(ev);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
}

function startDrag(e, page, onMoved) {
  e.preventDefault();
  const items = getSelectedItems();
  if (!items.length) return;
  const origs = items.map(i => ({ x: i.x, y: i.y }));
  const dims = pageDimensions(page);
  const scale = pageScale(page);
  const left = Math.min(...items.map(i => i.x)), top = Math.min(...items.map(i => i.y));
  const right = Math.max(...items.map(i => i.x + i.w)), bottom = Math.max(...items.map(i => i.y + i.h));
  let moved = false;

  trackPointer(e, (ev) => {
    const sx = ev.clientX - e.clientX, sy = ev.clientY - e.clientY;
    if (!moved) {
      if (Math.abs(sx) + Math.abs(sy) < 4) return;
      moved = true; onMoved();
    }
    const dx = clamp(snap(left + sx / scale), 0, Math.max(0, dims.w - (right - left))) - left;
    const dy = clamp(snap(top + sy / scale), 0, Math.max(0, dims.h - (bottom - top))) - top;
    items.forEach((it, idx) => { it.x = origs[idx].x + dx; it.y = origs[idx].y + dy; });
    showGuidesForSelection(page);
    updateItemPositions(page);
  }, () => {
    clearGuides();
    if (moved) { commit(); renderProps(); }
  });
}

function startResize(e, item, page, dir) {
  e.preventDefault(); e.stopPropagation();
  const o = { x: item.x, y: item.y, w: item.w, h: item.h };
  const dims = pageDimensions(page);
  const scale = pageScale(page);
  let moved = false;

  trackPointer(e, (ev) => {
    const dx = (ev.clientX - e.clientX) / scale, dy = (ev.clientY - e.clientY) / scale;
    moved = true;
    let l = o.x, t = o.y, r = o.x + o.w, b = o.y + o.h;
    if (dir.includes('e')) r = clamp(snap(r + dx), l + 40, dims.w);
    if (dir.includes('s')) b = clamp(snap(b + dy), t + 40, dims.h);
    if (dir.includes('w')) l = clamp(snap(l + dx), 0, r - 40);
    if (dir.includes('n')) t = clamp(snap(t + dy), 0, b - 40);
    Object.assign(item, { x: l, y: t, w: r - l, h: b - t });
    updateItemPositions(page);
  }, () => {
    if (moved) { commit(); renderProps(); }
  });
}

function updateItemPositions(page) {
  page.items.forEach(it => {
    const el = document.querySelector(`.item[data-item-id="${it.id}"]`);
    if (!el) return;
    el.style.left = it.x + 'px';
    el.style.top = it.y + 'px';
    el.style.width = it.w + 'px';
    el.style.height = it.h + 'px';
  });
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// Marquee selection
function startMarquee(e, pageEl, page) {
  e.preventDefault();
  const rect = pageEl.getBoundingClientRect();
  const startX = e.clientX - rect.left, startY = e.clientY - rect.top;
  const marquee = $('#marquee');
  marquee.hidden = false;
  marquee.style.left = (rect.left + startX) + 'px';
  marquee.style.top = (rect.top + startY) + 'px';
  marquee.style.width = '0px'; marquee.style.height = '0px';
  marquee.style.position = 'fixed';

  trackPointer(e, (ev) => {
    const x = ev.clientX, y = ev.clientY;
    const x1 = Math.min(rect.left + startX, x);
    const y1 = Math.min(rect.top + startY, y);
    const x2 = Math.max(rect.left + startX, x);
    const y2 = Math.max(rect.top + startY, y);
    marquee.style.left = x1 + 'px';
    marquee.style.top = y1 + 'px';
    marquee.style.width = (x2 - x1) + 'px';
    marquee.style.height = (y2 - y1) + 'px';
  }, (ev) => {
    marquee.hidden = true;
    const endX = ev.clientX - rect.left, endY = ev.clientY - rect.top;
    const s = pageScale(page);
    const x1 = Math.min(startX, endX) / s, y1 = Math.min(startY, endY) / s;
    const x2 = Math.max(startX, endX) / s, y2 = Math.max(startY, endY) / s;
    if (x2 - x1 < 3 || y2 - y1 < 3) return;
    if (!ev.shiftKey) state.selectedItemIds = new Set();
    page.items.forEach(it => {
      if (it.x < x2 && it.x + it.w > x1 && it.y < y2 && it.y + it.h > y1) {
        state.selectedItemIds.add(it.id);
      }
    });
    renderSelection();
  });
}

// Alignment guides
function clearGuides() {
  const g = $('#guides');
  g.innerHTML = '';
}
function showGuidesForSelection(page) {
  if (!state.guidesEnabled) return;
  clearGuides();
  const sel = getSelectedItems();
  if (sel.length === 0) return;
  const others = page.items.filter(i => !state.selectedItemIds.has(i.id));
  if (others.length === 0) return;
  const tol = 4;
  const pageEl = document.querySelector(`.page[data-page-id="${page.id}"]`);
  if (!pageEl) return;
  const pr = pageEl.getBoundingClientRect();
  const scale = pageScale(page);
  const guides = $('#guides');

  for (const s of sel) {
    const sx = [s.x, s.x + s.w / 2, s.x + s.w];
    const sy = [s.y, s.y + s.h / 2, s.y + s.h];
    for (const o of others) {
      const ox = [o.x, o.x + o.w / 2, o.x + o.w];
      const oy = [o.y, o.y + o.h / 2, o.y + o.h];
      sx.forEach(a => ox.forEach(b => {
        if (Math.abs(a - b) <= tol) addGuide('v', pr.left + b * scale, pr.top, pr.height, guides);
      }));
      sy.forEach(a => oy.forEach(b => {
        if (Math.abs(a - b) <= tol) addGuide('h', pr.left, pr.top + b * scale, pr.width, guides);
      }));
    }
  }
}
function addGuide(orient, x, y, len, root) {
  const g = document.createElement('div');
  g.className = 'guide ' + orient;
  g.style.position = 'fixed';
  g.style.left = x + 'px';
  g.style.top = y + 'px';
  if (orient === 'v') g.style.height = len + 'px';
  else g.style.width = len + 'px';
  root.appendChild(g);
}

// ============================================================================
// Properties panel
// ============================================================================
function renderProps() {
  const root = $('#props');
  const sel = getSelectedItems();
  if (sel.length === 0) {
    root.innerHTML = '<div class="prop-empty">Select an item to edit its properties.</div>';
    return;
  }
  if (sel.length > 1) {
    root.innerHTML = '';
    const info = document.createElement('div');
    info.style.color = '#6b7280'; info.style.fontSize = '13px'; info.style.marginBottom = '10px';
    info.textContent = `${sel.length} items selected`;
    root.appendChild(info);
    const actions = makeActions(true);
    root.appendChild(actions);
    return;
  }
  const item = sel[0];
  root.innerHTML = '';
  const rows = [];

  if (item.type !== 'text') {
    rows.push(propText('Name', item.name, v => { item.name = v; commit(); render(); }));
    rows.push(propText('Number / Code', item.number, v => { item.number = v; commit(); render(); }));
    rows.push(propSelect('Caption position', item.captionPos, ['bottom','top','overlay','hidden'],
      v => { item.captionPos = v; commit(); render(); }));
  } else {
    rows.push(propTextarea('Text', item.text, v => { item.text = v; commit(); render(); }));
    const grid = document.createElement('div'); grid.className = 'prop-grid';
    grid.appendChild(propNumber('Font size', item.fontSize, v => { item.fontSize = v; commit(); render(); }));
    grid.appendChild(propSelect('Family', item.fontFamily, ['helvetica','times','courier'], v => { item.fontFamily = v; commit(); render(); }));
    grid.appendChild(propSelect('Weight', item.fontWeight, ['normal','bold'], v => { item.fontWeight = v; commit(); render(); }));
    grid.appendChild(propSelect('Align', item.align, ['left','center','right','justify'], v => { item.align = v; commit(); render(); }));
    const wrap = document.createElement('div'); wrap.className = 'prop-row';
    const lab = document.createElement('label'); lab.textContent = 'Typography';
    wrap.appendChild(lab); wrap.appendChild(grid);
    rows.push(wrap);
    rows.push(propColor('Color', item.color, v => { item.color = v; commit(); render(); }));
  }

  // Style block
  const style = document.createElement('div'); style.className = 'prop-row';
  const styleLab = document.createElement('label'); styleLab.textContent = 'Style';
  style.appendChild(styleLab);
  const styleGrid = document.createElement('div'); styleGrid.className = 'prop-grid';
  styleGrid.appendChild(propColor('Background', item.bg === 'transparent' ? '#ffffff' : item.bg,
    v => { item.bg = v; commit(); render(); }));
  styleGrid.appendChild(propNumber('Radius', item.radius || 0, v => { item.radius = v; commit(); render(); }));
  styleGrid.appendChild(propNumber('Border w', item.border?.width || 0, v => { item.border = { ...item.border, width: v }; commit(); render(); }));
  styleGrid.appendChild(propColor('Border', item.border?.color || '#222', v => { item.border = { ...item.border, color: v }; commit(); render(); }));
  styleGrid.appendChild(propNumber('Shadow blur', item.shadow?.blur || 0, v => { item.shadow = { ...item.shadow, blur: v }; commit(); render(); }));
  styleGrid.appendChild(propNumber('Shadow Y', item.shadow?.y || 0, v => { item.shadow = { ...item.shadow, y: v }; commit(); render(); }));
  style.appendChild(styleGrid);
  rows.push(style);

  // Position
  const dimRow = document.createElement('div'); dimRow.className = 'prop-row';
  const dimLab = document.createElement('label'); dimLab.textContent = 'Position & size';
  dimRow.appendChild(dimLab);
  const dimGrid = document.createElement('div'); dimGrid.className = 'prop-grid';
  ['x','y','w','h'].forEach(k => {
    const inp = document.createElement('input'); inp.type = 'number';
    inp.value = Math.round(item[k]); inp.title = k;
    inp.addEventListener('change', () => { item[k] = parseFloat(inp.value) || 0; commit(); render(); });
    dimGrid.appendChild(inp);
  });
  dimRow.appendChild(dimGrid);
  rows.push(dimRow);

  rows.push(makeActions(false));
  rows.forEach(r => root.appendChild(r));
}

function makeActions(multi) {
  const a = document.createElement('div'); a.className = 'prop-actions';
  a.innerHTML = `
    <button class="btn" data-act="autofit">Auto-Fit</button>
    <button class="btn" data-act="front">Bring Front</button>
    <button class="btn" data-act="back">Send Back</button>
    <button class="btn" data-act="dup">Duplicate</button>
    <button class="btn danger" data-act="del">Delete</button>
  `;
  a.addEventListener('click', (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    const page = getActivePage(); if (!page) return;
    const sel = getSelectedItems();
    if (act === 'autofit') sel.forEach(autoFitItem);
    if (act === 'front') {
      const ids = new Set(sel.map(i => i.id));
      page.items = page.items.filter(i => !ids.has(i.id)).concat(sel);
    }
    if (act === 'back') {
      const ids = new Set(sel.map(i => i.id));
      page.items = sel.concat(page.items.filter(i => !ids.has(i.id)));
    }
    if (act === 'dup') duplicateSelection();
    if (act === 'del') {
      const ids = new Set(sel.map(i => i.id));
      page.items = page.items.filter(i => !ids.has(i.id));
      state.selectedItemIds = new Set();
    }
    commit(); render();
  });
  return a;
}

function propText(label, value, on) { return _propInput(label, value, on, 'text'); }
function propColor(label, value, on) { return _propInput(label, value, on, 'color'); }
function propNumber(label, value, on) {
  const r = _propInput(label, value, v => on(parseFloat(v) || 0), 'number');
  return r;
}
function _propInput(label, value, on, type) {
  const r = document.createElement('div'); r.className = 'prop-row';
  const l = document.createElement('label'); l.textContent = label; r.appendChild(l);
  const i = document.createElement('input'); i.type = type; i.value = value ?? '';
  i.addEventListener('change', () => on(i.value));
  r.appendChild(i); return r;
}
function propTextarea(label, value, on) {
  const r = document.createElement('div'); r.className = 'prop-row';
  const l = document.createElement('label'); l.textContent = label; r.appendChild(l);
  const t = document.createElement('textarea'); t.value = value ?? '';
  t.addEventListener('change', () => on(t.value));
  r.appendChild(t); return r;
}
function propSelect(label, value, options, on) {
  const r = document.createElement('div'); r.className = 'prop-row';
  const l = document.createElement('label'); l.textContent = label; r.appendChild(l);
  const s = document.createElement('select');
  options.forEach(o => { const op = document.createElement('option'); op.value = o; op.textContent = o; if (o === value) op.selected = true; s.appendChild(op); });
  s.addEventListener('change', () => on(s.value));
  r.appendChild(s); return r;
}

// ============================================================================
// Auto-fit / Auto-arrange / Templates
// ============================================================================
function autoFitItem(item) {
  if (item.type !== 'image' || !item.naturalW || !item.naturalH) return;
  const captionH = (item.captionPos === 'bottom' || item.captionPos === 'top') ? 24 : 0;
  const innerW = item.w;
  const ratio = item.naturalH / item.naturalW;
  item.h = innerW * ratio + captionH;
}

function autoArrangePage() {
  const page = getActivePage();
  if (!page) return;
  arrangeItems(page);
  commit(); render();
}

// Keeps every item inside the page when its size or orientation changes.
function resizePage(page, size, orientation) {
  const from = pageDimensions(page);
  page.size = size; page.orientation = orientation;
  const to = pageDimensions(page);
  const sx = to.w / from.w, sy = to.h / from.h;
  page.items.forEach(it => {
    it.x *= sx; it.w *= sx; it.y *= sy;
    if (it.type === 'text') it.y = clamp(it.y, 0, Math.max(0, to.h - it.h));
    else it.h *= sy;
  });
  commit(); render();
}

function arrangeItems(page) {
  const dims = pageDimensions(page);
  const items = page.items.filter(i => i.type !== 'text');
  if (items.length === 0) return;
  const margin = 24;
  const gap = 16;
  const top = (page.header.show ? 56 : margin);
  const bottom = (page.footer.show ? 56 : margin);
  const cols = Math.max(1, Math.round(Math.sqrt(items.length * (dims.w / (dims.h - top - bottom + margin)))));
  const rows = Math.ceil(items.length / cols);
  const cellW = (dims.w - margin * 2 - gap * (cols - 1)) / cols;
  const cellH = (dims.h - top - bottom - gap * (rows - 1)) / rows;
  items.forEach((it, idx) => {
    const r = Math.floor(idx / cols), c = idx % cols;
    it.x = margin + c * (cellW + gap);
    it.y = top + r * (cellH + gap);
    it.w = cellW; it.h = cellH;
    fitImageInBox(it, cellW, cellH);
  });
}

function fitImageInBox(item, boxW, boxH) {
  if (item.type !== 'image' || !item.naturalW || !item.naturalH) return;
  const captionH = (item.captionPos === 'bottom' || item.captionPos === 'top') ? 24 : 0;
  const ratio = item.naturalH / item.naturalW;
  let w = boxW, h = boxW * ratio + captionH;
  if (h > boxH) {
    h = boxH;
    w = (boxH - captionH) / ratio;
  }
  item.w = w; item.h = h;
  item.x += (boxW - w) / 2;
  item.y += (boxH - h) / 2;
}

function applyTemplate(name) {
  const active = getActivePage();
  const page = active && active.items.length === 0 ? active : createPage($('#pageSize').value, $('#orientation').value);
  state.selectedItemIds = new Set();
  const dims = pageDimensions(page);
  const margin = 36;

  if (name === 'cover') {
    page.items.push(makeItem({
      type: 'image', x: margin, y: margin,
      w: dims.w - margin * 2, h: dims.h * 0.55,
      bg: '#f3f4f6', captionPos: 'hidden',
      name: 'Cover image',
    }));
    page.items.push(makeItem({
      type: 'text', x: margin, y: dims.h * 0.55 + margin * 1.5,
      w: dims.w - margin * 2, h: 80,
      text: 'Catalog Title', fontSize: 48, fontWeight: 'bold', align: 'center',
    }));
    page.items.push(makeItem({
      type: 'text', x: margin, y: dims.h * 0.55 + margin * 4,
      w: dims.w - margin * 2, h: 40,
      text: 'Subtitle / Edition', fontSize: 18, color: '#6b7280', align: 'center',
    }));
  } else if (name === 'magazine') {
    page.items.push(makeItem({
      type: 'image', x: margin, y: margin,
      w: dims.w * 0.55, h: dims.h - margin * 2,
      captionPos: 'overlay', name: 'Hero', number: '#001',
    }));
    const rightX = dims.w * 0.55 + margin * 2;
    const rightW = dims.w - rightX - margin;
    const slotH = (dims.h - margin * 2 - 32) / 3;
    for (let i = 0; i < 3; i++) {
      page.items.push(makeItem({
        type: 'image',
        x: rightX, y: margin + i * (slotH + 16),
        w: rightW, h: slotH,
        name: `Item ${i + 1}`, number: `#${String(i + 2).padStart(3, '0')}`,
      }));
    }
  } else {
    const m = name.match(/^(\d+)x(\d+)$/);
    const cols = m ? parseInt(m[1]) : 3;
    const rows = m ? parseInt(m[2]) : 4;
    const gap = 16;
    const cellW = (dims.w - margin * 2 - gap * (cols - 1)) / cols;
    const cellH = (dims.h - margin * 2 - gap * (rows - 1)) / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        page.items.push(makeItem({
          type: 'image',
          x: margin + c * (cellW + gap),
          y: margin + r * (cellH + gap),
          w: cellW, h: cellH,
          name: `Item ${r * cols + c + 1}`,
        }));
      }
    }
  }
  commit(); render();
}

// ============================================================================
// Bulk import
// ============================================================================
function parseCsv(text) {
  // Minimal CSV parser supporting quoted fields and commas in quotes.
  const rows = [];
  let i = 0, field = '', row = [], inQuotes = false;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { inQuotes = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { inQuotes = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      row.push(field); field = ''; rows.push(row); row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
      i++; continue;
    }
    field += c; i++;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r.length === 1 && r[0]));
}
function parseCsvToMap(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return {};
  let headers = null;
  const first = rows[0].map(s => s.trim().toLowerCase());
  if (first.some(h => ['filename','file','name','number','sku','code','price','title'].includes(h))) {
    headers = first;
    rows.shift();
  }
  const map = {};
  for (const r of rows) {
    let filename, name, number, price;
    if (headers) {
      filename = r[headers.indexOf('filename')] || r[headers.indexOf('file')] || r[0];
      name = r[headers.indexOf('name')] ?? r[headers.indexOf('title')] ?? '';
      number = r[headers.indexOf('number')] ?? r[headers.indexOf('sku')] ?? r[headers.indexOf('code')] ?? '';
      price = r[headers.indexOf('price')] ?? '';
    } else {
      [filename, name, number, price] = r;
    }
    if (!filename) continue;
    const key = filename.trim().toLowerCase();
    map[key] = { name: (name || '').trim(), number: (number || '').trim(), price: (price || '').trim() };
    const stem = key.replace(/\.[^.]+$/, '');
    map[stem] = map[key];
  }
  return map;
}

async function bulkImport({ files, csv, perPage, autoArrange }) {
  const imageFiles = Array.from(files || [])
    .filter(f => f.type.startsWith('image/'))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (imageFiles.length === 0) { notify('No images were selected.'); return; }
  const csvMap = csv ? parseCsvToMap(await readAsText(csv)) : {};
  const read = await readImageItems(imageFiles);
  if (!read.length) return;
  let matched = 0;
  for (const { file, item } of read) {
    const key = file.name.toLowerCase();
    const meta = csvMap[key] || csvMap[key.replace(/\.[^.]+$/, '')];
    if (!meta) continue;
    matched++;
    item.name = meta.name || item.name;
    item.number = [meta.number, meta.price].filter(Boolean).join(' • ');
  }
  const items = read.map(r => r.item);
  if (autoArrange) {
    placeItems(items, { perPage, fillSlots: false });
  } else {
    (getActivePage() || createPage()).items.push(...items);
    commit(); render();
  }
  setStatus(`Imported ${items.length} images` + (csv ? `, ${matched} matched in the CSV` : ''));
}

// ============================================================================
// Selection helpers / clipboard
// ============================================================================
function duplicateSelection() {
  const page = getActivePage(); if (!page) return;
  const sel = getSelectedItems();
  const newIds = new Set();
  for (const it of sel) {
    const copy = clone(it);
    copy.id = 'i' + (state.nextItemId++);
    copy.x = clamp(it.x + 16, 0, pageDimensions(page).w - copy.w);
    copy.y = clamp(it.y + 16, 0, pageDimensions(page).h - copy.h);
    page.items.push(copy);
    newIds.add(copy.id);
  }
  state.selectedItemIds = newIds;
}

function copySelectionToClipboard() {
  const sel = getSelectedItems();
  if (sel.length === 0) return;
  clipboard = sel.map(i => clone(i));
  setStatus(`Copied ${sel.length} item(s)`);
}
function pasteClipboard() {
  if (clipboard.length === 0) return;
  const page = getActivePage(); if (!page) return;
  const newIds = new Set();
  for (const it of clipboard) {
    const copy = clone(it);
    copy.id = 'i' + (state.nextItemId++);
    copy.x = clamp(copy.x + 16, 0, pageDimensions(page).w - copy.w);
    copy.y = clamp(copy.y + 16, 0, pageDimensions(page).h - copy.h);
    page.items.push(copy);
    newIds.add(copy.id);
  }
  state.selectedItemIds = newIds;
  commit(); render();
}

// ============================================================================
// Save / load JSON
// ============================================================================
function saveJson() {
  saveFile('catalog.json', new Blob([JSON.stringify(snapshot())], { type: 'application/json' }));
}
async function loadJson(file) {
  try {
    const snap = JSON.parse(await file.text());
    if (!Array.isArray(snap.pages)) throw new Error('no pages in this file');
    restore(snap);
    history.stack = []; history.index = -1; commit();
    render();
    setStatus(`Loaded ${file.name}`);
  } catch (e) {
    notify(`Could not load ${file.name}: ${e.message}`);
  }
}

// Inside a published artifact the frame blocks normal downloads, so its own save API is used.
async function saveFile(filename, blob) {
  if (window.claude?.use) {
    const downloads = await window.claude.use('downloads');
    if (!downloads) { notify('Saving files is not available in this view.'); return; }
    try {
      await downloads.save({ filename, data: blob });
      setStatus(`Saved ${filename}`);
    } catch (e) {
      console.warn(e);
      notify(`${filename} was not saved.`);
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ============================================================================
// Vector PDF export (jsPDF)
// ============================================================================
async function exportPdf() {
  if (state.pages.length === 0) { notify('Add a page first.'); return; }
  if (!window.jspdf) { notify('The PDF writer could not load. Check your connection and reload.'); return; }
  const overlay = $('#exportOverlay'); overlay.hidden = false;

  try {
    const { jsPDF } = window.jspdf;
    let pdf = null;
    await new Promise(r => setTimeout(r, 30));
    for (let i = 0; i < state.pages.length; i++) {
      const page = state.pages[i];
      const dims = pageDimensions(page);
      const wPt = dims.w * PT_PER_PX;
      const hPt = dims.h * PT_PER_PX;
      const orientation = page.orientation === 'landscape' ? 'l' : 'p';
      if (i === 0) {
        pdf = new jsPDF({ orientation, unit: 'pt', format: [wPt, hPt] });
      } else {
        pdf.addPage([wPt, hPt], orientation);
      }
      // background
      pdf.setFillColor(255, 255, 255);
      pdf.rect(0, 0, wPt, hPt, 'F');

      // draw items in z-order
      for (const item of page.items) {
        await drawItemPdf(pdf, item);
      }

      // header / footer
      const pageNum = i + 1, total = state.pages.length;
      const hf = { size: 12 * PT_PER_PX, color: '#4b5563' };
      if (page.header.show) {
        pdfText(pdf, renderHfText(page.header.text, pageNum, total), 24 * PT_PER_PX, 32 * PT_PER_PX, hf);
      }
      if (page.footer.show) {
        pdfText(pdf, renderHfText(page.footer.text, pageNum, total), wPt / 2, hPt - 24 * PT_PER_PX, { ...hf, align: 'center' });
      }
    }
    overlay.hidden = true;
    await saveFile('catalog.pdf', pdf.output('blob'));
  } catch (err) {
    console.error(err);
    notify('Export failed: ' + err.message);
  } finally {
    overlay.hidden = true;
  }
}

const CSS_FONTS = { helvetica: 'Helvetica, Arial, sans-serif', times: '"Times New Roman", serif', courier: '"Courier New", monospace' };

// The PDF's built-in fonts only cover Latin-1; anything else (₹, Hindi, Arabic…) is drawn as an image.
function pdfText(pdf, str, x, y, { size, color, font = 'helvetica', weight = 'normal', align = 'left' }) {
  if (!str) return;
  if (/^[\x20-\x7e\xa0-\xff]*$/.test(str)) {
    pdf.setFont(font, weight); pdf.setFontSize(size); pdf.setTextColor(color);
    pdf.text(str, x, y, { align });
    return;
  }
  const k = 4;
  const w = measureText(str, size, font, weight), h = size * 1.6;
  const c = document.createElement('canvas');
  c.width = Math.ceil(w * k); c.height = Math.ceil(h * k);
  const ctx = c.getContext('2d');
  ctx.scale(k, k);
  ctx.font = `${weight} ${size}px ${CSS_FONTS[font]}`;
  ctx.fillStyle = color;
  ctx.fillText(str, 0, size * 1.2);
  const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
  pdf.addImage(c.toDataURL('image/png'), 'PNG', left, y - size * 1.2, w, h, undefined, 'FAST');
}

const measureCtx = document.createElement('canvas').getContext('2d');
function measureText(str, size, font = 'helvetica', weight = 'normal') {
  measureCtx.font = `${weight} ${size}px ${CSS_FONTS[font]}`;
  return Math.max(1, measureCtx.measureText(str).width);
}
function wrapText(text, maxW, size, font, weight) {
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line ? line + ' ' + word : word;
      if (line && measureText(next, size, font, weight) > maxW) { lines.push(line); line = word; }
      else line = next;
    }
    lines.push(line);
  }
  return lines;
}
function truncateText(str, maxW, size) {
  if (measureText(str, size) <= maxW) return str;
  while (str && measureText(str + '...', size) > maxW) str = str.slice(0, -1);
  return str ? str + '...' : '';
}

async function drawItemPdf(pdf, item) {
  const x = item.x * PT_PER_PX, y = item.y * PT_PER_PX;
  const w = item.w * PT_PER_PX, h = item.h * PT_PER_PX;
  const radius = (item.radius || 0) * PT_PER_PX;

  // background
  if (item.bg && item.bg !== 'transparent') {
    pdf.setFillColor(item.bg);
    if (radius > 0) pdf.roundedRect(x, y, w, h, radius, radius, 'F');
    else pdf.rect(x, y, w, h, 'F');
  }

  if (item.type === 'image') {
    const captionH = (item.captionPos === 'bottom' || item.captionPos === 'top') ? 24 * PT_PER_PX : 0;
    let imgX = x, imgY = y, imgW = w, imgH = h - captionH;
    if (item.captionPos === 'top') { imgY = y + captionH; }
    // contain-fit using natural size if available
    if (item.naturalW && item.naturalH) {
      const r = item.naturalH / item.naturalW;
      let dispW = imgW, dispH = imgW * r;
      if (dispH > imgH) { dispH = imgH; dispW = imgH / r; }
      imgX = imgX + (imgW - dispW) / 2;
      imgY = imgY + (imgH - dispH) / 2;
      imgW = dispW; imgH = dispH;
    }
    if (item.src) {
      const fmt = item.src.startsWith('data:image/png') ? 'PNG' : 'JPEG';
      pdf.addImage(item.src, fmt, imgX, imgY, imgW, imgH, undefined, 'FAST');
    }

    if (item.captionPos !== 'hidden') {
      const capY = item.captionPos === 'top' ? y : y + h - captionH;
      const overlay = item.captionPos === 'overlay';
      if (overlay) {
        pdf.setFillColor('#000000');
        pdf.setGState(new pdf.GState({ opacity: 0.55 }));
        pdf.rect(x, y + h - 24 * PT_PER_PX, w, 24 * PT_PER_PX, 'F');
        pdf.setGState(new pdf.GState({ opacity: 1 }));
      } else {
        pdf.setFillColor('#ffffff');
        pdf.rect(x, capY, w, captionH, 'F');
      }
      const size = 12 * PT_PER_PX;
      const padX = 6 * PT_PER_PX;
      const baseY = y + (item.captionPos === 'top' ? 16 * PT_PER_PX : h - 8 * PT_PER_PX);
      const number = truncateText(item.number || '', w - padX * 2, size);
      const room = w - padX * 2 - (number ? measureText(number, size) + 6 : 0);
      pdfText(pdf, truncateText(item.name || '', room, size), x + padX, baseY, { size, color: overlay ? '#ffffff' : '#222222' });
      pdfText(pdf, number, x + w - padX, baseY, { size, color: overlay ? '#d1d5db' : '#6b7280', align: 'right' });
    }
  } else if (item.type === 'text') {
    const size = (item.fontSize || 14) * PT_PER_PX;
    const font = item.fontFamily || 'helvetica', weight = item.fontWeight || 'normal';
    const pad = 6 * PT_PER_PX, lineH = size * 1.2;
    const align = item.align === 'center' || item.align === 'right' ? item.align : 'left';
    const tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w - pad : x + pad;
    let ty = y + pad + size * 0.95;
    for (const line of wrapText(item.text || '', w - pad * 2, size, font, weight)) {
      if (ty > y + h) break;
      pdfText(pdf, line, tx, ty, { size, color: item.color || '#222222', font, weight, align });
      ty += lineH;
    }
  }

  // border
  if (item.border && item.border.width > 0) {
    pdf.setDrawColor(item.border.color || '#222');
    pdf.setLineWidth(item.border.width * PT_PER_PX);
    const lw = item.border.width * PT_PER_PX;
    if (radius > 0) pdf.roundedRect(x + lw / 2, y + lw / 2, w - lw, h - lw, radius, radius, 'D');
    else pdf.rect(x + lw / 2, y + lw / 2, w - lw, h - lw, 'D');
  }
}

// ============================================================================
// UI wiring
// ============================================================================
function setStatus(msg) {
  $('#statusBar').textContent = msg;
}

let toastTimer = null;
function notify(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}
function askConfirm(message, actionLabel, onYes) {
  $('#confirmText').textContent = message;
  $('#confirmYes').textContent = actionLabel;
  $('#confirmYes').onclick = () => { $('#confirmModal').hidden = true; onYes(); };
  $('#confirmModal').hidden = false;
}
$('#confirmNo').addEventListener('click', () => { $('#confirmModal').hidden = true; });

$('#sheetToggle').addEventListener('click', () => {
  const open = $('#sidebar').classList.toggle('open');
  $('#sheetToggle').setAttribute('aria-expanded', open);
});
$('#multiBtn').addEventListener('click', () => {
  multiSelectMode = !multiSelectMode;
  $('#multiBtn').classList.toggle('on', multiSelectMode);
  $('#multiBtn').setAttribute('aria-pressed', multiSelectMode);
});

if (matchMedia('(pointer: coarse)').matches) {
  // Phones have no folder picker, so choose photos directly.
  const inp = $('#bulkImages');
  inp.removeAttribute('webkitdirectory'); inp.removeAttribute('directory');
  inp.accept = 'image/*';
  $('#bulkImagesLabel').textContent = 'Photos (select as many as you like)';
}

let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return;
  lastWidth = window.innerWidth;
  renderPages();
});

$('#addImage').addEventListener('change', async e => { await loadImageFiles(e.target.files); e.target.value = ''; });
$('#addPdf').addEventListener('change', async e => {
  for (const f of e.target.files) await loadPdfFile(f);
  e.target.value = '';
});
$('#addText').addEventListener('click', () => {
  addItemToActivePage(makeItem({ type: 'text', text: 'Heading', w: 320, h: 60, fontSize: 28, fontWeight: 'bold' }));
});
$('#addCard').addEventListener('click', () => {
  addItemToActivePage(makeItem({ type: 'image', src: null, w: 240, h: 200, name: 'Item Name', number: '#001' }));
});
$('#orientation').addEventListener('change', e => { const p = getActivePage(); if (p) { resizePage(p, p.size, e.target.value); } });
$('#pageSize').addEventListener('change', e => { const p = getActivePage(); if (p) { resizePage(p, e.target.value, p.orientation); } });
$('#addPage').addEventListener('click', () => { createPage($('#pageSize').value, $('#orientation').value); commit(); render(); });

$('#templatesBtn').addEventListener('click', e => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  $('#templatesMenu').style.top = r.bottom + 2 + 'px';
  $('#templatesMenu').style.left = Math.min(r.left, window.innerWidth - 170) + 'px';
  document.querySelector('.dropdown').classList.toggle('open');
});
document.addEventListener('click', () => document.querySelector('.dropdown').classList.remove('open'));
$('#templatesMenu').addEventListener('click', e => {
  const tpl = e.target.dataset.tpl;
  if (tpl) { applyTemplate(tpl); document.querySelector('.dropdown').classList.remove('open'); }
});

$('#snapEnabled').addEventListener('change', e => { state.snap.enabled = e.target.checked; });
$('#snapSize').addEventListener('change', e => { state.snap.size = Math.max(1, parseInt(e.target.value) || 8); });
$('#guidesEnabled').addEventListener('change', e => { state.guidesEnabled = e.target.checked; });

$('#autoFit').addEventListener('click', () => {
  const sel = getSelectedItems();
  if (sel.length === 0) { notify('Select an item first.'); return; }
  sel.forEach(autoFitItem); commit(); render();
});
$('#autoArrange').addEventListener('click', () => autoArrangePage());

$('#undoBtn').addEventListener('click', undo);
$('#redoBtn').addEventListener('click', redo);

$('#saveJson').addEventListener('click', saveJson);
$('#loadJson').addEventListener('change', async e => { if (e.target.files[0]) await loadJson(e.target.files[0]); e.target.value = ''; });
$('#clearAll').addEventListener('click', () => {
  askConfirm('Clear the whole catalog? You can still undo this until you close the page.', 'Clear catalog', () => {
    state.pages = []; state.selectedItemIds = new Set();
    createPage('A4', 'portrait'); commit(); render();
  });
});

$('#exportPdf').addEventListener('click', exportPdf);

$('#openBulk').addEventListener('click', () => { $('#bulkModal').hidden = false; });
$('#bulkCancel').addEventListener('click', () => { $('#bulkModal').hidden = true; });
$('#bulkRun').addEventListener('click', async () => {
  $('#bulkModal').hidden = true;
  await bulkImport({
    files: $('#bulkImages').files,
    csv: $('#bulkCsv').files[0],
    perPage: Math.max(1, parseInt($('#bulkPerPage').value) || 6),
    autoArrange: $('#bulkAutoArrange').checked,
  });
});

$('#headerFooterBtn').addEventListener('click', () => {
  const p = getActivePage(); if (!p) return;
  $('#hfHeaderShow').checked = p.header.show;
  $('#hfHeaderText').value = p.header.text || '';
  $('#hfFooterShow').checked = p.footer.show;
  $('#hfFooterText').value = p.footer.text || '';
  $('#hfApplyAll').checked = false;
  $('#hfModal').hidden = false;
});
$('#hfCancel').addEventListener('click', () => { $('#hfModal').hidden = true; });
$('#hfSave').addEventListener('click', () => {
  const headerShow = $('#hfHeaderShow').checked;
  const headerText = $('#hfHeaderText').value;
  const footerShow = $('#hfFooterShow').checked;
  const footerText = $('#hfFooterText').value;
  const all = $('#hfApplyAll').checked;
  const targets = all ? state.pages : [getActivePage()].filter(Boolean);
  targets.forEach(p => {
    p.header.show = headerShow; p.header.text = headerText;
    p.footer.show = footerShow; p.footer.text = footerText;
  });
  $('#hfModal').hidden = true;
  commit(); render();
});

document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  const editing = tag === 'input' || tag === 'textarea' || e.target.isContentEditable;
  if (editing) return;

  const meta = e.ctrlKey || e.metaKey;
  if (meta && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (meta && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) { e.preventDefault(); redo(); return; }
  if (meta && e.key.toLowerCase() === 'c') { copySelectionToClipboard(); return; }
  if (meta && e.key.toLowerCase() === 'v') { pasteClipboard(); return; }
  if (meta && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelection(); commit(); render(); return; }
  if (meta && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    const p = getActivePage(); if (!p) return;
    state.selectedItemIds = new Set(p.items.map(i => i.id));
    render(); return;
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    const sel = getSelectedItems();
    if (sel.length) {
      const page = getActivePage();
      const ids = new Set(sel.map(i => i.id));
      page.items = page.items.filter(i => !ids.has(i.id));
      state.selectedItemIds = new Set();
      commit(); render();
    }
    return;
  }
  if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) {
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    const sel = getSelectedItems();
    if (sel.length) {
      e.preventDefault();
      const page = getActivePage();
      const dims = pageDimensions(page);
      sel.forEach(it => {
        it.x = clamp(it.x + dx, 0, dims.w - it.w);
        it.y = clamp(it.y + dy, 0, dims.h - it.h);
      });
      commit(); render();
    }
  }
});

// ============================================================================
// Bootstrap with autosave restore
// ============================================================================
(async function init() {
  try {
    const saved = await dbGet('current');
    if (saved && saved.pages && saved.pages.length > 0) {
      restore(saved);
      commit();
      render();
      setStatus('Restored from auto-save');
      return;
    }
  } catch (e) { console.warn('Restore failed:', e); }
  createPage('A4', 'portrait');
  commit();
  render();
  setStatus('Ready');
})();
