import dagre from '@dagrejs/dagre';
import { esc, $, ico, basename, getStates } from './ui.js';
import { t } from '../src/i18n.mjs';

const W = 213,
  H = 82,
  CAP = 35;
let view, box, drag;
const palette = { same: '#98a3b6', modified: '#7864ea', added: '#18aa7b', removed: '#e57178' };
const selected = (n) => n.state !== 'same' || n.rewired;

function neighborhood(nodes, edges, focus) {
  const candidates = new Set(nodes.map((n) => n.id)),
    seen = new Set(),
    queue = [];
  const add = (id) => {
    if (candidates.has(id) && !seen.has(id) && queue.length < CAP) {
      seen.add(id);
      queue.push(id);
    }
  };
  if (focus) add(focus);
  if (!queue.length) for (const n of nodes.filter(selected).slice(0, Math.ceil(CAP / 3))) add(n.id);
  const adjacent = new Map();
  for (const e of edges)
    for (const [a, b] of [
      [e.to, e.from],
      [e.from, e.to],
    ]) {
      if (!adjacent.has(a)) adjacent.set(a, []);
      adjacent.get(a).push(b);
    }
  for (let i = 0; i < queue.length; i++) for (const b of adjacent.get(queue[i]) || []) add(b);
  if (!focus || !seen.has(focus)) for (const n of nodes) add(n.id);
  return nodes.filter((n) => seen.has(n.id));
}

function drawEdge(e, g, hot, nodesById, privacy, lang = 'en') {
  const a = g.node(e.from),
    b = g.node(e.to);
  let x = a.x,
    y = a.y + H / 2,
    u = b.x,
    v = b.y - H / 2;
  let d,
    mx = (x + u) / 2,
    my = (y + v) / 2;
  if (y < v && v - y < 180) {
    const t = (v - y) * 0.5;
    // Spread the ports of a fan-in or fan-out.
    const shift = Math.sign(u - x) * 53;
    if (g.outEdges(e.from).length > 1) x += shift;
    if (g.inEdges(e.to).length > 1) u -= shift;
    mx = (x + u) / 2;
    d = `M ${x} ${y} C ${x} ${y + t}, ${u} ${v - t}, ${u} ${v - 3}`;
  } else {
    const points = g.edge(e.from, e.to).points;
    if (!points.length) return '';
    x = points[0].x;
    y = points[0].y;
    const mid = points[Math.floor(points.length / 2)];
    mx = mid.x;
    my = mid.y;
    d = 'M ' + points.map((p) => p.x + ' ' + p.y).join(' L ');
  }
  const color = palette[e.state],
    tag = e.state === 'added' ? 'plus' : e.state === 'removed' ? 'minus' : '';
  const fromNode = nodesById?.get(e.from);
  const toNode = nodesById?.get(e.to);
  const isEdgeMasked = Boolean(
    privacy?.isNodeExcluded?.(fromNode || e.from) || privacy?.isNodeExcluded?.(toNode || e.to),
  );
  const tip = isEdgeMasked
    ? t(lang, 'common.maskedLink')
    : (e.current || e.old)
        .map((s) => {
          const inv = privacy?.maskText ? privacy.maskText(s.invocation, fromNode?.path) : s.invocation;
          const guard = s.guard
            ? (privacy?.maskText ? privacy.maskText(s.guard, fromNode?.path) : s.guard) + ' · '
            : '';
          return `L${s.line}  ${guard}${inv}`;
        })
        .join('\n');
  return `<g opacity="${hot ? 1 : 0.28}"><title>${esc(tip)}</title>
    <path d="${d}" stroke="${color}" stroke-width="2" fill="none" stroke-linejoin="round"
      stroke-dasharray="${e.state === 'removed' ? '6 5' : e.kind === 'ref' ? '3 5' : 'none'}" marker-end="url(#end-${e.state})"/>
    <circle cx="${x}" cy="${y}" r="3.3" stroke="${color}" stroke-width="1.6" fill="white"/>
    ${
      tag
        ? `<g transform="translate(${mx},${my})"><circle r="10" stroke="${color}" fill="white" stroke-width="1.5"/>
      <path d="M-4 0h8${tag === 'plus' ? 'M0 -4v8' : ''}" stroke="${color}" stroke-width="1.9" stroke-linecap="round"/></g>`
        : ''
    }
    </g>`;
}

function card(n, g, i, focus, hot, impact, privacy, lang = 'en') {
  const p = g.node(n.id),
    info = n.current || n.old;
  const stateLabels = getStates(lang);
  const masked = Boolean(privacy?.isNodeExcluded?.(n));
  const maskedText = t(lang, 'common.masked');
  const displayName = masked ? maskedText : n.name;
  const displayFile = masked ? maskedText : basename(n.path);
  const tooltip = masked
    ? `${maskedText} · ${stateLabels[n.state]}`
    : `${n.name} · ${info.path}:${info.line} · ${stateLabels[n.state]}`;
  const glyph = n.kind === 'function' ? 'ƒ' : n.kind === 'module' ? '{}' : n.kind === 'type' ? 'T' : '=';
  const badge = { added: 'Plus', removed: 'Minus', modified: 'Pencil' }[n.state];
  return `<button class="vertex ${n.state} ${focus === n.id ? 'focused' : ''} ${hot ? '' : 'faded'}" data-action="node" data-i="${i}"
    style="left:${p.x - W / 2}px;top:${p.y - H / 2}px;width:${W}px;height:${H}px"
    title="${esc(tooltip)}" aria-label="${esc(tooltip)}">
    <span class="vtitle"><span class="fn">${glyph}</span><strong>${esc(displayName)}</strong></span>
    <span class="vmeta"><span>${esc(displayFile)}${masked ? '' : `<span class="ln">:${info.line}</span>`}</span>
    ${badge ? ico(badge, 14) : impact ? `<span class="impact-dot" title="${esc(t(lang, 'graph.impactDotTitle'))}">${ico('Network', 16)}</span>` : ''}</span>
    </button>`;
}

export function getViewport() {
  return view ? { x: view.x, y: view.y, k: view.k } : null;
}

export function setViewport(vp) {
  if (!vp || !Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.k) || vp.k <= 0) {
    return false;
  }
  view = { x: vp.x, y: vp.y, k: vp.k };
  transform();
  return true;
}

export function draw(model, mode, focus = '', highlight = [], privacy = null, opts = {}) {
  const lang = opts?.lang || 'en';
  const stage = $('#stage');
  const nodesById = new Map(model.nodes.map((n) => [n.id, n]));
  const all = model.nodes.filter((n) => mode === 'both' || n[mode]);
  const edges = model.edges.filter((e) => mode === 'both' || e[mode]);
  const nodes = neighborhood(all, edges, focus);
  const ids = new Set(nodes.map((n) => n.id));
  const filtered = edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const g = new dagre.graphlib.Graph()
    .setGraph({ rankdir: 'TB', nodesep: 43, ranksep: 95, marginx: 21, marginy: 18, ranker: 'tight-tree' })
    .setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: W, height: H });
  const unique = new Map();
  for (const edge of filtered) {
    const key = JSON.stringify([edge.from, edge.to]);
    if (!unique.has(key) || edge.kind === 'call') unique.set(key, edge);
  }
  for (const e of unique.values()) g.setEdge(e.from, e.to);
  if (!nodes.length) {
    stage.innerHTML = `<div class="blank">${ico('Workflow', 34)}<b>${esc(t(lang, 'graph.emptyTitle'))}</b>${esc(t(lang, 'graph.emptyHint'))}</div>`;
    box = null;
    $('#percent').textContent = '–';
    return;
  }
  dagre.layout(g);
  const { width, height } = g.graph();
  const hot = new Set(highlight);
  if (focus && ids.has(focus)) {
    hot.add(focus);
    for (const id of g.neighbors(focus)) hot.add(id);
  }
  const impact = new Set(model.impacts.map((i) => i.id));
  const markers = Object.entries(palette)
    .map(
      ([key, color]) =>
        `<marker id="end-${key}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10Z" fill="${color}"/></marker>`,
    )
    .join('');
  stage.innerHTML = `<div id="plane" style="width:${width}px;height:${height}px">
    <svg class="links" width="${width}" height="${height}"><defs>${markers}</defs>
    ${[...unique.values()].map((e) => drawEdge(e, g, !hot.size || (hot.has(e.from) && hot.has(e.to)), nodesById, privacy, lang)).join('')}</svg>
    ${nodes.map((n) => card({ ...n, ...(mode !== 'both' ? { current: n[mode] } : {}) }, g, model.nodes.indexOf(n), focus, !hot.size || hot.has(n.id), impact.has(n.id), privacy, lang)).join('')}</div>`;
  box = { width, height, center: ids.has(focus) ? g.node(focus) : null };
  $('#scope').textContent =
    nodes.length < all.length ? t(lang, 'graph.scopeCap', { shown: nodes.length, total: all.length }) : '';
  if (!setViewport(opts?.viewport)) fit();
}

function transform() {
  if (!box || !$('#plane')) return;
  $('#plane').style.transform = `translate(${view.x}px,${view.y}px) scale(${view.k})`;
  $('#percent').textContent = Math.round(view.k * 100) + '%';
}
export function fit() {
  const stage = $('#stage');
  if (!stage || !box) return;
  const w = stage.clientWidth,
    h = stage.clientHeight;
  const scale = Math.min(w / box.width, (h - 14) / box.height, 1.15);
  const k = Math.max(w < 580 ? 0.43 : 0.53, scale);
  const target = box.center && scale < k ? box.center : { x: box.width / 2, y: box.height / 2 };
  view = { k, x: w / 2 - target.x * k, y: h / 2 - target.y * k };
  transform();
}
export function zoom(factor, x, y) {
  if (!view || !box) return;
  const k = Math.max(0.12, Math.min(2.8, view.k * factor));
  x ??= $('#stage').clientWidth / 2;
  y ??= $('#stage').clientHeight / 2;
  view = { k, x: x - ((x - view.x) * k) / view.k, y: y - ((y - view.y) * k) / view.k };
  transform();
}
export function bindStage() {
  const stage = $('#stage');
  stage.onpointerdown = (e) => {
    if (!view || e.target.closest('button')) return;
    drag = { x: e.clientX - view.x, y: e.clientY - view.y };
    stage.setPointerCapture(e.pointerId);
  };
  stage.onpointermove = (e) => {
    if (drag) {
      view.x = e.clientX - drag.x;
      view.y = e.clientY - drag.y;
      transform();
    }
  };
  stage.onlostpointercapture = () => (drag = null);
  stage.onwheel = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    zoom(e.deltaY < 0 ? 1.1 : 0.9, e.clientX - r.left, e.clientY - r.top);
  };
}
