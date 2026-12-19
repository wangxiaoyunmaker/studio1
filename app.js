/* 注视荧光笔 Gaze Highlighter — 前端主程序（无需构建，纯 JS） */
'use strict';

// ======================= 固定类别与交互目的 =======================
// 句子功能角色，依据 Xu, Li & Choi (ACL 2022) 的长回答功能角色：
// 答案 = Answer (Summary) + Answer；例子 = Example；补充信息 = Auxiliary Information。
// 组织句 (Organizational) 和其他 (Miscellaneous) 也会被标注，但不支持高亮。
const CATS = {
  answer:    { name: '答案',     color: '#facc15', desc: '直接回答问题的内容，包括要点和对它的解释' },
  example:   { name: '例子',     color: '#f472b6', desc: '对概念或情形给出的具体实例' },
  auxiliary: { name: '补充信息', color: '#60a5fa', desc: '问题没问到的相关背景或延伸，删掉也不影响回答' },
};
const CAT_KEYS = Object.keys(CATS);
const OTHER_ROLES = { organizational: '组织句', misc: '其他' };
const catName = (c) => (CATS[c] ? CATS[c].name : OTHER_ROLES[c] || (c === 'none' ? '其他' : c));

// 注视判定阈值（比值 = 实际注视时长 / 按长度预期的阅读时长）
// personal 取 2.0：在 IFLLM 数据里，比值 ≥1.3 的句子占 21%，太多会让紫色下划线失去意义；≥2.0 约占 13%
const TH = { read: 0.5, skip: 0.15, personal: 2.0, aiImportant: 0.6, viewedMs: 1500, minScore: 0.4 };

// ======================= 状态与持久化 =======================
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 空间满或被禁用 */ } },
};
const DEFAULT_SETTINGS = {
  provider: 'openai', base: 'http://localhost:8001/v1', model: 'Qwen2.5-32B-Instruct',
  key: '', rememberKey: false, proxy: true,
  gaze: 'mouse', cjkSpeed: 450, latinSpeed: 230,
  mode: 'fused', personalize: true, nextTurn: true, latestFuse: false, autoSpeed: true,
  alpha: 50, fold: false, showDot: false,
  pct: { answer: 60, example: 30, auxiliary: 30 },
};
const settings = Object.assign({}, DEFAULT_SETTINGS, LS.get('gh.settings', {}));
settings.pct = Object.assign({}, DEFAULT_SETTINGS.pct, settings.pct || {});
let sessionKey = settings.key || '';

function saveSettings() {
  const s = Object.assign({}, settings);
  s.key = settings.rememberKey ? sessionKey : '';
  LS.set('gh.settings', s);
}

let conv = LS.get('gh.conv', null) || { messages: [], dwell: {} };
let profile = LS.get('gh.profile', null) || { cats: {}, turns: 0 };
profile.speed = profile.speed || { factor: 1, n: 0 };
profile.looked = profile.looked || { share: null, n: 0 };
profile.edit = profile.edit || { cats: {}, length: 'auto', note: '' };  // 用户手动设置，优先于自动统计
let convDirty = false;
function markDirty() { convDirty = true; }
setInterval(() => { if (convDirty) { LS.set('gh.conv', conv); convDirty = false; } }, 3000);
window.addEventListener('pagehide', () => LS.set('gh.conv', conv));

const $ = (s) => document.querySelector(s);
const chatEl = $('#chat');
let busy = false;
let abortCtl = null;

// ======================= 文本切分与渲染 =======================
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function inlineMd(s) {
  let h = esc(s);
  h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
  h = h.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  h = h.replace(/__([^_]+)__/g, '<b>$1</b>');
  h = h.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1');
  h = h.replace(/\*\*/g, '');
  return h;
}
const isCJK = (s) => /[\u3400-\u9fff\uf900-\ufaff]/.test(s);

function splitSentences(text) {
  const out = [];
  let buf = '', inCode = false;
  const closers = '”’"\')）】」』';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    buf += ch;
    if (ch === '`') inCode = !inCode;
    if (inCode) continue;
    let cut = false;
    if ('。！？!?；'.includes(ch)) cut = true;
    else if (ch === '.') {
      const nx = text[k + 1];
      const prev = text[k - 1] || '';
      if ((nx === undefined || /\s/.test(nx)) && !/\d/.test(prev) && !/\b(e\.g|i\.e|etc|vs|Dr|Mr|Ms|No)$/i.test(buf.slice(0, -1).split(/\s/).pop() + '')) cut = true;
    }
    if (cut) {
      while (k + 1 < text.length && (closers.includes(text[k + 1]) || '。！？!?'.includes(text[k + 1]))) { buf += text[++k]; }
      out.push(buf.trim()); buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  // 合并过短的碎片
  const merged = [];
  for (const s of out) {
    if (!s) continue;
    if (merged.length && s.replace(/[\s\p{P}]/gu, '').length < 3) merged[merged.length - 1] += (isCJK(s) ? '' : ' ') + s;
    else merged.push(s);
  }
  return merged;
}

// 把回答解析成块（段落、列表、标题、代码、表格），并给每个"句子单元"编号
function segment(content) {
  const lines = content.replace(/\r/g, '').split('\n');
  const blocks = [];
  const sents = [];
  const addSent = (text, type) => { sents.push({ text, type }); return sents.length - 1; };
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const joined = para.map((l) => l.trim()).reduce((a, b) => (a ? a + (isCJK(a.slice(-1)) || isCJK(b[0] || '') ? '' : ' ') + b : b), '');
    const ids = splitSentences(joined).map((t) => addSent(t, 'text'));
    if (ids.length) blocks.push({ type: 'p', ids });
    para = [];
  };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const fence = line.match(/^\s*(```|~~~)(.*)$/);
    if (fence) {
      flushPara();
      const code = [];
      n++;
      while (n < lines.length && !/^\s*(```|~~~)\s*$/.test(lines[n])) { code.push(lines[n]); n++; }
      const id = addSent(code.join('\n'), 'code');
      blocks.push({ type: 'code', ids: [id], lang: fence[2].trim() });
      continue;
    }
    if (/^\s*$/.test(line)) { flushPara(); continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara();
      blocks.push({ type: 'h', level: Math.min(h[1].length + 1, 4), ids: [addSent(h[2].replace(/#+\s*$/, ''), 'heading')] });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flushPara();
      const rows = [line];
      while (n + 1 < lines.length && /^\s*\|/.test(lines[n + 1])) rows.push(lines[++n]);
      blocks.push({ type: 'table', ids: [addSent(rows.join('\n'), 'table')] });
      continue;
    }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flushPara();
      let text = li[3];
      while (n + 1 < lines.length && /^\s{2,}\S/.test(lines[n + 1]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[n + 1]) && !/^\s*(```|~~~)/.test(lines[n + 1])) {
        const nxt = lines[++n].trim();
        text += (isCJK(text.slice(-1)) ? '' : ' ') + nxt;
      }
      const ordered = /\d/.test(li[2]);
      const depth = Math.min(Math.floor(li[1].replace(/\t/g, '  ').length / 2), 3);
      const ids = splitSentences(text).map((t) => addSent(t, 'text'));
      const last = blocks[blocks.length - 1];
      const num = ordered ? parseInt(li[2], 10) : 0;
      if (last && last.type === 'list' && last.ordered === ordered) last.items.push({ ids, depth, num });
      else blocks.push({ type: 'list', ordered, items: [{ ids, depth, num }] });
      continue;
    }
    para.push(line.replace(/^\s*>\s?/, ''));
  }
  flushPara();
  return { blocks, sents };
}

function sentHTML(msgId, i, s) {
  return `<span class="sent" data-m="${msgId}" data-i="${i}">${inlineMd(s.text)}</span>`;
}
function joinSents(msgId, ids, sents) {
  return ids.map((i, k) => {
    const prev = k ? sents[ids[k - 1]].text : '';
    const sep = k && !(isCJK(prev.slice(-1)) || isCJK(sents[i].text[0] || '')) ? ' ' : '';
    return sep + sentHTML(msgId, i, sents[i]);
  }).join('');
}
function renderSegmented(msg) {
  const seg = getSeg(msg);
  const { blocks, sents } = seg;
  let html = '';
  for (const b of blocks) {
    if (b.type === 'p') html += `<p class="unit">${joinSents(msg.id, b.ids, sents)}</p>`;
    else if (b.type === 'h') html += `<h${b.level} class="unit">${joinSents(msg.id, b.ids, sents)}</h${b.level}>`;
    else if (b.type === 'code') html += `<pre class="unit"><code class="sent" data-m="${msg.id}" data-i="${b.ids[0]}">${esc(sents[b.ids[0]].text)}</code></pre>`;
    else if (b.type === 'table') html += `<div class="unit table sent" data-m="${msg.id}" data-i="${b.ids[0]}">${esc(sents[b.ids[0]].text)}</div>`;
    else if (b.type === 'list') {
      const tag = b.ordered ? 'ol' : 'ul';
      html += `<${tag}${b.ordered && b.items[0].num > 1 ? ` start="${b.items[0].num}"` : ''}>` + b.items.map((it) => `<li class="unit" style="margin-left:${it.depth * 18}px">${joinSents(msg.id, it.ids, sents)}</li>`).join('') + `</${tag}>`;
    }
  }
  return html;
}
const segCache = new Map();
function getSeg(msg) {
  const c = segCache.get(msg.id);
  if (c && c.content === msg.content) return c.seg;
  const seg = segment(msg.content || '');
  segCache.set(msg.id, { content: msg.content, seg });
  return seg;
}

// ======================= 注视统计 =======================
function expectedMs(text) {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const words = (text.match(/[A-Za-z0-9_]+/g) || []).length;
  return 120 + cjk * 60000 / settings.cjkSpeed + words * 60000 / settings.latinSpeed;
}
function dwellOf(msgId, i) { const d = conv.dwell[msgId]; return d ? (d[i] || 0) : 0; }
// 个人阅读速度：IFLLM 中不同用户的阅读速度相差可达 30 倍，所以默认按本人的速度自动校准
function speedFactor() { return settings.autoSpeed && profile.speed && profile.speed.n >= 8 ? profile.speed.factor : 1; }
function ratioOf(msg, i) {
  const s = getSeg(msg).sents[i];
  return s ? dwellOf(msg.id, i) / (expectedMs(s.text) * speedFactor()) : 0;
}
function msgViewed(msg) {
  const d = conv.dwell[msg.id];
  if (!d) return false;
  let t = 0; for (const k in d) t += d[k];
  return t >= TH.viewedMs;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ======================= 高亮计算 =======================
function latestAssistantId() {
  for (let k = conv.messages.length - 1; k >= 0; k--) if (conv.messages[k].role === 'assistant') return conv.messages[k].id;
  return null;
}
function computeDisplay(msg) {
  const seg = getSeg(msg);
  const n = seg.sents.length;
  const res = { state: new Array(n).fill(null), cat: new Array(n).fill(null), fused: false };
  if (settings.mode === 'none' || !msg.scores) return res;
  const isLatest = msg.id === latestAssistantId();
  const fused = settings.mode === 'fused' && (!isLatest || settings.latestFuse) && msgViewed(msg);
  res.fused = fused;
  const a = settings.alpha / 100;
  const hl = new Set(), aiTop = new Set();
  for (const c of msg.cats || []) {
    const idx = [];
    for (let i = 0; i < n; i++) if (msg.scores[i] && msg.scores[i].cat === c) idx.push(i);
    if (!idx.length) continue;
    const pct = settings.pct[c] ?? 30;
    const k = pct <= 0 ? 0 : Math.max(1, Math.ceil(pct / 100 * idx.length));
    const ai = (i) => msg.scores[i].score;
    const fs = (i) => fused ? (1 - a) * ai(i) + a * clamp(ratioOf(msg, i) / 1.2, 0, 1) : ai(i);
    [...idx].sort((x, y) => ai(y) - ai(x)).slice(0, k).filter((i) => ai(i) >= TH.minScore).forEach((i) => aiTop.add(i));
    [...idx].sort((x, y) => fs(y) - fs(x)).slice(0, k).filter((i) => ai(i) >= TH.minScore || fused).forEach((i) => { hl.add(i); res.cat[i] = c; });
    if (fused) idx.forEach((i) => { if (!res.cat[i]) res.cat[i] = c; });
  }
  for (let i = 0; i < n; i++) {
    if (hl.has(i)) res.state[i] = 'hl';
    if (!fused) continue;
    const r = ratioOf(msg, i);
    const sc = msg.scores[i];
    const important = aiTop.has(i) || (sc && CATS[sc.cat] && sc.score >= TH.aiImportant && (msg.cats || []).includes(sc.cat));
    if (important && r < TH.skip) { res.state[i] = 'skipped'; if (!res.cat[i] && sc) res.cat[i] = sc.cat; }
    else if (hl.has(i) && r >= TH.read) res.state[i] = 'read';
    else if (!hl.has(i) && r >= TH.personal) res.state[i] = 'personal';
  }
  return res;
}
function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}
function applyHighlights(msg) {
  const el = document.getElementById('m-' + msg.id);
  if (!el || msg.status === 'streaming') return;
  const bubble = el.querySelector('.bubble');
  const disp = computeDisplay(msg);
  msg._disp = disp;
  bubble.querySelectorAll('.sent').forEach((s) => {
    const i = +s.dataset.i;
    const st = disp.state[i], c = disp.cat[i];
    s.classList.remove('hl', 'read', 'skipped', 'personal', 'folded');
    s.style.backgroundColor = '';
    if (st === 'hl' || st === 'read' || st === 'skipped') {
      s.classList.add('hl');
      if (c && CATS[c]) s.style.backgroundColor = hexA(CATS[c].color, st === 'skipped' ? 0.22 : 0.42);
      if (st !== 'hl') s.classList.add(st);
    } else if (st === 'personal') s.classList.add('personal');
    if (settings.fold && settings.mode !== 'none' && !msg.unfold && !st) s.classList.add('folded');
    s.title = tooltipFor(msg, i, disp);
    const sc0 = msg.scores && msg.scores[i];
    if (sc0) s.dataset.label = `${catName(sc0.cat)} ${sc0.score.toFixed(1)}`; else delete s.dataset.label;
  });
  // 折叠：整块都被折叠时显示 ⋯，连续的只显示一个
  bubble.querySelectorAll('.unit').forEach((u) => {
    const ss = u.querySelectorAll('.sent');
    const all = ss.length && [...ss].every((x) => x.classList.contains('folded')) || (u.classList.contains('sent') && u.classList.contains('folded'));
    u.classList.toggle('unit-folded', !!all);
  });
  bubble.querySelectorAll('.fold-mark').forEach((x) => x.remove());
  bubble.querySelectorAll('.unit').forEach((u) => {
    u.style.display = u.classList.contains('unit-folded') ? 'none' : '';
    if (u.classList.contains('unit-folded')) {
      const prev = prevUnit(u);
      if (!prev || !prev.classList.contains('unit-folded')) {
        const mk = document.createElement(u.tagName === 'LI' ? 'li' : 'div');
        mk.className = 'fold-mark'; mk.textContent = '⋯ 已折叠（点击展开本条）';
        mk.style.listStyle = 'none';
        mk.onclick = () => { msg.unfold = true; applyHighlights(msg); };
        u.parentNode.insertBefore(mk, u);
      }
    }
  });
  const meta = el.querySelector('.fold-toggle');
  if (meta) meta.style.display = settings.fold && msg.unfold ? '' : 'none';
}
function prevUnit(u) {
  let p = u.previousElementSibling;
  while (p && p.classList.contains('fold-mark')) p = p.previousElementSibling;
  if (p && (p.tagName === 'UL' || p.tagName === 'OL')) p = p.lastElementChild;
  if (!p && u.tagName === 'LI') { const par = u.parentNode.previousElementSibling; p = par && par.classList.contains('unit') ? par : null; }
  return p;
}
function tooltipFor(msg, i, disp) {
  const sc = msg.scores && msg.scores[i];
  const parts = [];
  if (sc) parts.push(`功能角色：${catName(sc.cat)}  AI 重要度：${sc.score.toFixed(2)}`);
  const d = dwellOf(msg.id, i);
  if (d > 0 || disp.fused) parts.push(`注视 ${Math.round(d)} ms，约为预期的 ${ratioOf(msg, i).toFixed(2)} 倍`);
  const st = disp.state[i];
  if (st === 'read') parts.push('状态：读过的重点');
  if (st === 'skipped') parts.push('状态：漏读的重点');
  if (st === 'personal') parts.push('状态：你自己关注的句子');
  return parts.join('\n');
}
function refreshAll() { conv.messages.forEach((m) => { if (m.role === 'assistant') applyHighlights(m); }); drawHeatbar(); }

// ======================= 消息渲染 =======================
function renderAll() {
  chatEl.innerHTML = '';
  if (!conv.messages.length) {
    chatEl.innerHTML = `<div class="empty">在下方提问开始对话。<br>回答生成后会按类别加荧光笔；你读过之后再回看，高亮会融合你的注视。<br>先点右上角"设置"填写模型接口。</div>`;
  }
  conv.messages.forEach((m) => chatEl.appendChild(renderMsg(m)));
  refreshAll();
  updateCatPanel();
}
function renderMsg(m) {
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + m.role;
  wrap.id = 'm-' + m.id;
  if (m.role === 'user') {
    wrap.innerHTML = `<div class="bubble"></div>`;
    wrap.querySelector('.bubble').textContent = m.content;
    return wrap;
  }
  wrap.innerHTML = `<div class="msg-meta"></div><div class="ctx-detail"></div><div class="bubble"></div>`;
  fillMeta(m, wrap);
  const bubble = wrap.querySelector('.bubble');
  if (m.status === 'streaming') { bubble.classList.add('streaming'); bubble.innerHTML = renderSegmented(m); }
  else bubble.innerHTML = renderSegmented(m) || '';
  if (m.error) {
    const e = document.createElement('div'); e.className = 'err'; e.textContent = m.error; wrap.appendChild(e);
  }
  return wrap;
}
function fillMeta(m, wrap) {
  wrap = wrap || document.getElementById('m-' + m.id);
  if (!wrap) return;
  const meta = wrap.querySelector('.msg-meta');
  const chips = [];
  const labelled = m.scores ? CAT_KEYS.filter((c) => m.scores.some((x) => x.cat === c)) : [];
  const counts = {}; (m.scores || []).forEach((x) => { counts[x.cat] = (counts[x.cat] || 0) + 1; });
  const shown = new Set(m.cats || []);
  [...new Set([...(m.cats || []), ...labelled])].forEach((c) => chips.push(
    `<span class="chip cat-chip ${shown.has(c) ? '' : 'off'}" data-cat="${c}" title="点击${shown.has(c) ? '隐藏' : '显示'}这一类的高亮；模型把 ${counts[c] || 0} 句标为此类"><span class="sw" style="background:${CATS[c].color}"></span>${CATS[c].name}${m.scores ? ' ' + (counts[c] || 0) : ''}</span>`));
  if (m.raw && m.raw.score) chips.push(`<span class="chip ctx" data-act="raw">模型原始标注 ▾</span>`);
  if (m.status === 'streaming') chips.push(`<span class="chip busy">生成中…</span>`);
  if (m.status === 'scoring') chips.push(`<span class="chip busy">正在逐句标注…</span>`);
  if (m.scoreError) chips.push(`<span class="chip busy" title="${esc(m.scoreError)}">标注失败，未加高亮</span>`);
  if (m.ctxNote) chips.push(`<span class="chip ctx" data-act="ctx">已附加上一轮注视 ▾</span>`);
  if (m.personaNote) chips.push(`<span class="chip ctx" data-act="ctx">已按阅读画像调整 ▾</span>`);
  if (m.id !== latestAssistantId() && m.status === 'done' && settings.mode === 'fused' && msgViewed(m)) chips.push(`<span class="chip review">回看：已融合注视</span>`);
  chips.push(`<a href="#" class="fold-toggle" style="display:none">收起</a>`);
  meta.innerHTML = chips.join('');
  const det = wrap.querySelector('.ctx-detail');
  const ctxText = [m.personaNote ? '【阅读画像】' + m.personaNote : '', m.ctxNote ? '【上一轮注视】' + m.ctxNote : ''].filter(Boolean).join('\n\n');
  det.textContent = ctxText; det.classList.remove('open');
  meta.querySelectorAll('[data-act=ctx]').forEach((x) => x.onclick = () => { det.textContent = ctxText; det.classList.toggle('open'); });
  meta.querySelectorAll('[data-act=raw]').forEach((x) => x.onclick = () => {
    det.textContent = '【逐句标注的原始输出】\n' + (m.raw.score || '（无）');
    det.classList.toggle('open');
  });
  meta.querySelectorAll('.cat-chip').forEach((x) => x.onclick = () => {
    const c = x.dataset.cat; m.cats = m.cats || [];
    m.cats = m.cats.includes(c) ? m.cats.filter((y) => y !== c) : [...m.cats, c];
    markDirty(); fillMeta(m); applyHighlights(m); updateCatPanel(); drawHeatbar();
  });
  const ft = meta.querySelector('.fold-toggle');
  ft.onclick = (e) => { e.preventDefault(); m.unfold = false; applyHighlights(m); };
}
function rerenderMsg(m) {
  const old = document.getElementById('m-' + m.id);
  const nu = renderMsg(m);
  if (old) old.replaceWith(nu); else chatEl.appendChild(nu);
  applyHighlights(m);
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function scrollToBottom() { chatEl.scrollTop = chatEl.scrollHeight; }

// ======================= 模型接口 =======================
function endpoint() {
  let b = (settings.base || '').trim().replace(/\/+$/, '');
  if (settings.provider === 'anthropic') {
    if (!b) b = 'https://api.anthropic.com';
    if (/\/messages$/.test(b)) return b;
    return /\/v1$/.test(b) ? b + '/messages' : b + '/v1/messages';
  }
  if (/\/chat\/completions$/.test(b)) return b;
  return b + '/chat/completions';
}
function buildRequest(system, messages, { stream, maxTokens, temperature }) {
  const url = endpoint();
  const headers = { 'Content-Type': 'application/json' };
  let body;
  if (settings.provider === 'anthropic') {
    if (sessionKey) headers['x-api-key'] = sessionKey;
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    body = { model: settings.model, system, messages, max_tokens: maxTokens || 4096, stream: !!stream };
    if (temperature != null) body.temperature = temperature;
  } else {
    if (sessionKey) headers['Authorization'] = 'Bearer ' + sessionKey;
    body = { model: settings.model, messages: [{ role: 'system', content: system }, ...messages], stream: !!stream };
    if (maxTokens) body.max_tokens = maxTokens;
    if (temperature != null) body.temperature = temperature;
  }
  return { url, headers, body };
}
async function doFetch(req, signal) {
  const init = { method: 'POST', headers: Object.assign({}, req.headers), body: JSON.stringify(req.body), signal };
  let url = req.url;
  if (settings.proxy) { init.headers['X-Target-URL'] = req.url; url = '/proxy'; delete init.headers['anthropic-dangerous-direct-browser-access']; }
  let resp;
  try { resp = await fetch(url, init); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(settings.proxy ? `无法连接本地服务器（请用 python server.py 启动并从 http://localhost 打开页面）：${e.message}` : `请求失败（可能是跨域限制，可在设置里勾选"通过本地服务器转发"）：${e.message}`);
  }
  if (!resp.ok) {
    let t = await resp.text();
    try { const j = JSON.parse(t); t = (j.error && (j.error.message || JSON.stringify(j.error))) || t; } catch (e) { /* 非 JSON */ }
    throw new Error(`模型接口返回 ${resp.status}：${String(t).slice(0, 600)}`);
  }
  return resp;
}
async function complete(system, messages, opts = {}) {
  const req = buildRequest(system, messages, Object.assign({ stream: false, temperature: 0 }, opts));
  const resp = await doFetch(req, opts.signal);
  const j = await resp.json();
  if (settings.provider === 'anthropic') return (j.content || []).map((c) => c.text || '').join('');
  const ch = j.choices && j.choices[0];
  return (ch && ch.message && (ch.message.content || '')) || '';
}
async function streamChat(system, messages, onDelta, signal) {
  const req = buildRequest(system, messages, { stream: true, maxTokens: 4096, temperature: 0.7 });
  const resp = await doFetch(req, signal);
  const ct = resp.headers.get('content-type') || '';
  if (!ct.includes('event-stream') && !ct.includes('ndjson') && !ct.includes('text/plain')) {
    // 某些服务忽略 stream 参数，直接返回完整 JSON
    const j = await resp.json();
    const t = settings.provider === 'anthropic' ? (j.content || []).map((c) => c.text || '').join('') : ((j.choices && j.choices[0].message.content) || '');
    onDelta(t); return;
  }
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch (e) { continue; }
      if (settings.provider === 'anthropic') {
        if (j.type === 'content_block_delta' && j.delta && j.delta.text) onDelta(j.delta.text);
        if (j.type === 'error') throw new Error('模型接口错误：' + JSON.stringify(j.error));
      } else {
        const d = j.choices && j.choices[0] && j.choices[0].delta;
        if (d && d.content) onDelta(d.content);
        if (j.error) throw new Error('模型接口错误：' + JSON.stringify(j.error));
      }
    }
  }
}
function extractJSON(text, open) {
  const t = text.replace(/```(json)?/gi, '');
  const close = open === '[' ? ']' : '}';
  const a = t.indexOf(open), b = t.lastIndexOf(close);
  if (a < 0 || b <= a) throw new Error('模型没有返回 JSON');
  return JSON.parse(t.slice(a, b + 1));
}

// ======================= 阅读画像（个性化） =======================
function autoLabel(c) {
  const p = profile.cats[c];
  if (!p || p.n < 10) return null;
  return p.rate >= 0.8 ? 'close' : p.rate <= 0.3 ? 'skim' : 'normal';
}
function effLabel(c) { const e = profile.edit.cats[c]; return e && e !== 'auto' ? e : autoLabel(c); }
function autoLowCover() { return !!(profile.looked && profile.looked.n >= 3 && profile.looked.share < 0.6); }
function profileLines() {
  const close = CAT_KEYS.filter((c) => effLabel(c) === 'close').map((c) => CATS[c].name);
  const skim = CAT_KEYS.filter((c) => effLabel(c) === 'skim').map((c) => CATS[c].name);
  const len = profile.edit.length || 'auto';
  const lowCover = len === 'short' || (len === 'auto' && autoLowCover());
  const note = (profile.edit.note || '').trim();
  const parts = [];
  if (len === 'short') parts.push('希望回答简短');
  else if (lowCover) parts.push(`通常只看回答的约 ${Math.round(profile.looked.share * 100)}%`);
  if (close.length) parts.push(`通常细读：${close.join('、')}`);
  if (skim.length) parts.push(`通常略过：${skim.join('、')}`);
  if (note) parts.push(`用户自己补充的偏好：${note}`);
  if (!parts.length) return null;
  return { close, skim, lowCover, text: parts.join('；') };
}
function finalizeMsg(m) {
  if (!m || m.role !== 'assistant' || m.finalized || !m.scores || !msgViewed(m)) return;
  const n = getSeg(m).sents.length;
  for (const c of CAT_KEYS) {  // 画像按模型的逐句标注统计，与当前显示哪些类别无关
    const rs = [];
    for (let i = 0; i < n; i++) if (m.scores[i] && m.scores[i].cat === c) rs.push(clamp(ratioOf(m, i), 0, 2));
    if (!rs.length) continue;
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    const p = profile.cats[c] || { n: 0, rate: 0 };
    p.rate = p.n === 0 ? mean : p.rate * 0.7 + mean * 0.3;
    p.n += rs.length;
    profile.cats[c] = p;
  }
  // 阅读速度：看过的句子上，实际注视总时长 ÷ 按默认速度的预期总时长
  let dsum = 0, esum = 0, nlook = 0, ntext = 0;
  getSeg(m).sents.forEach((s, i) => {
    if (s.type === 'code') return;
    ntext++;
    const d = dwellOf(m.id, i);
    if (d > 0) { dsum += d; esum += expectedMs(s.text); nlook++; }
  });
  if (nlook >= 3 && esum > 0) {
    const f = clamp(dsum / esum, 0.3, 3);
    profile.speed.factor = profile.speed.n === 0 ? f : profile.speed.factor * 0.7 + f * 0.3;
    profile.speed.n += nlook;
  }
  if (ntext >= 3) {
    const sh = nlook / ntext;
    profile.looked.share = profile.looked.n === 0 ? sh : profile.looked.share * 0.7 + sh * 0.3;
    profile.looked.n += 1;
  }
  profile.turns = (profile.turns || 0) + 1;
  m.finalized = true;
  LS.set('gh.profile', profile);
  markDirty();
  renderProfile();
}
const LABEL_TEXT = { close: '细读', normal: '一般', skim: '略过' };
function renderProfile() {
  const el = $('#profilePanel');
  const rows = CAT_KEYS.map((c) => {
    const p = profile.cats[c];
    const auto = autoLabel(c);
    const autoText = !p || !p.n ? '无数据' : auto ? `自动：${LABEL_TEXT[auto]}` : `自动：数据少（${p.n} 句）`;
    const e = profile.edit.cats[c] || 'auto';
    const opt = (v, t) => `<option value="${v}" ${e === v ? 'selected' : ''}>${t}</option>`;
    return `<div class="prof-row" title="${p && p.n ? `平均阅读比值 ${p.rate.toFixed(2)}，基于 ${p.n} 句` : '还没有这一类的注视数据'}">
      <span>${CATS[c].name}</span>
      <div class="prof-bar"><div style="width:${p && p.n ? clamp(p.rate / 1.5, 0, 1) * 100 : 0}%;background:${CATS[c].color}"></div></div>
      <select class="prof-sel" data-c="${c}">${opt('auto', autoText)}${opt('close', '设为：细读')}${opt('normal', '设为：一般')}${opt('skim', '设为：略过')}</select></div>`;
  }).join('');
  const len = profile.edit.length || 'auto';
  const autoCov = profile.looked && profile.looked.n ? `自动：平均看过 ${Math.round(profile.looked.share * 100)}%${autoLowCover() ? '，要求简短' : ''}` : '自动：无数据';
  const lo = (v, t) => `<option value="${v}" ${len === v ? 'selected' : ''}>${t}</option>`;
  const pl = profileLines();
  el.innerHTML = rows +
    `<div class="prof-row2"><span>回答长度</span><select id="profLen">${lo('auto', autoCov)}${lo('short', '设为：简短')}${lo('any', '设为：不限')}</select></div>
     <label class="hint" style="display:block;margin-top:6px">补充偏好（会原样告诉模型）</label>
     <textarea id="profNote" rows="2" placeholder="例如：我是初学者，请少用术语">${esc(profile.edit.note || '')}</textarea>
     <div class="hint">已统计 ${profile.turns || 0} 轮` +
    (profile.speed && profile.speed.n >= 8 ? `；阅读速度约为默认值的 ${(1 / profile.speed.factor).toFixed(2)} 倍` : '') + `</div>
     <details class="prof-preview"><summary>下一轮会告诉模型的内容</summary><div>${pl ? esc(pl.text) : '（无）'}${settings.personalize ? '' : '<br>（设置里已关闭"用阅读画像个性化"，不会发送）'}</div></details>`;
  el.querySelectorAll('.prof-sel').forEach((sel) => sel.onchange = () => {
    if (sel.value === 'auto') delete profile.edit.cats[sel.dataset.c]; else profile.edit.cats[sel.dataset.c] = sel.value;
    LS.set('gh.profile', profile); renderProfile();
  });
  $('#profLen').onchange = () => { profile.edit.length = $('#profLen').value; LS.set('gh.profile', profile); renderProfile(); };
  $('#profNote').onchange = () => { profile.edit.note = $('#profNote').value; LS.set('gh.profile', profile); renderProfile(); };
}

// 上一轮回答：细读了什么、漏读了什么
function gazeContextFor(prev) {
  if (!prev || !prev.scores || !msgViewed(prev)) return null;
  const seg = getSeg(prev);
  const items = seg.sents.map((s, i) => ({ i, s, r: ratioOf(prev, i), sc: prev.scores[i] })).filter((x) => x.s.type !== 'code');
  const short = (t) => t.replace(/\s+/g, ' ').slice(0, 80) + (t.length > 80 ? '…' : '');
  const close = items.filter((x) => x.r >= 0.8).sort((a, b) => b.r - a.r).slice(0, 3);
  const skipped = items.filter((x) => x.sc && CATS[x.sc.cat] && x.sc.score >= TH.aiImportant && x.r < TH.skip).sort((a, b) => b.sc.score - a.sc.score).slice(0, 3);
  if (!close.length && !skipped.length) return null;
  const parts = [];
  if (close.length) parts.push('细读了：' + close.map((x) => `「${short(x.s.text)}」`).join(''));
  if (skipped.length) parts.push('跳过了这些重要内容：' + skipped.map((x) => `「${short(x.s.text)}」`).join(''));
  return parts.join('；');
}

// ======================= 一轮对话 =======================
async function scoreSentences(msg, question, signal) {
  const seg = getSeg(msg);
  const lines = seg.sents.map((s, i) => `[${i}] ${s.type === 'code' ? '（代码）' : ''}${s.text.replace(/\s+/g, ' ').slice(0, s.type === 'code' ? 200 : 300)}`);
  const sys = `你是标注模块。给定用户问题和一条回答的编号句子。对每个句子做两件事：
1. 判断它在回答中的功能角色，只能是以下之一：
answer（答案）：直接回答用户问题的内容，包括核心结论、要点，以及对要点的解释、推理和展开。
example（例子）：对某个概念、情形给出的具体实例或类比。
auxiliary（补充信息）：问题没有直接问到的相关背景、定义或延伸；删掉它，回答依然完整。
organizational（组织句）：说明回答如何组织的句子，例如"有以下几点""下面分析一下"，以及只有名称的标题。
misc（其他）：客套话、说明来源、指向其他资源、表达态度等。
2. 给出 0 到 1 的重要度：这句话对于回答用户的问题有多关键。要拉开差距：通常只有约四分之一的句子在 0.7 以上，组织句和客套话在 0.2 以下。
只输出一个 JSON 数组，每项为 [编号, "角色", 重要度]，覆盖全部句子，不要解释。例如：[[0,"misc",0.1],[1,"answer",0.9]]`;
  const user = `用户问题：${question}\n\n句子：\n${lines.join('\n')}`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await complete(sys, [{ role: 'user', content: user }], { maxTokens: Math.min(8000, 40 + seg.sents.length * 16), signal });
      msg.raw = msg.raw || {}; msg.raw.score = out;
      const arr = extractJSON(out, '[');
      const scores = seg.sents.map(() => ({ cat: 'misc', score: 0 }));
      for (const it of arr) {
        let i, c, s;
        if (Array.isArray(it)) [i, c, s] = it; else if (it && typeof it === 'object') { i = it.i ?? it.id ?? it.index; c = it.cat ?? it.category; s = it.score ?? it.importance; }
        i = +i; s = +s;
        if (!(i >= 0 && i < scores.length)) continue;
        scores[i] = { cat: CATS[c] || OTHER_ROLES[c] ? c : 'misc', score: isFinite(s) ? clamp(s, 0, 1) : 0 };
      }
      return scores;
    } catch (e) { if (e.name === 'AbortError') throw e; lastErr = e; }
  }
  throw lastErr;
}

async function send() {
  const input = $('#input');
  const q = input.value.trim();
  if (!q || busy) return;
  if (!settings.model || !settings.base && settings.provider === 'openai') { openSettings(); return; }
  busy = true; setSendBtn();
  input.value = '';
  const prev = conv.messages.filter((m) => m.role === 'assistant').slice(-1)[0];
  finalizeMsg(prev);
  const userMsg = { id: uid(), role: 'user', content: q };
  conv.messages.push(userMsg);
  const persona = settings.personalize ? profileLines() : null;
  const ctx = settings.nextTurn ? gazeContextFor(prev) : null;
  const am = { id: uid(), role: 'assistant', content: '', status: 'streaming', cats: CAT_KEYS.slice(), personaNote: persona ? persona.text : null, ctxNote: ctx };
  conv.messages.push(am);
  markDirty();
  renderAll();
  scrollToBottom();
  abortCtl = new AbortController();
  const signal = abortCtl.signal;

  am.cats = CAT_KEYS.slice();  // 三类默认都显示；可在侧边栏或回答上方按条开关

  // 2) 生成回答
  let sys = '你是一个乐于助人的助手。用用户使用的语言回答，用清晰的段落、列表或步骤组织内容。';
  if (persona) {
    sys += `\n\n这位用户的阅读习惯和偏好（来自眼动统计和用户自己的设置）：${persona.text}。写回答时：`;
    if (persona.lowCover) sys += '用户通常读不完长回答，请把回答控制得更短，最重要的内容放在最前面；';
    sys += '用户常略过的类别尽量一句带过，除非问题直接需要；用户细读的类别可以写充分。不要在回答中提到阅读习惯、眼动或注视。';
  }
  const history = conv.messages.filter((m) => m !== am && (m.role === 'user' || (m.role === 'assistant' && m.content))).slice(-12)
    .map((m) => ({ role: m.role, content: m.content }));
  if (ctx) {
    const last = history[history.length - 1];
    last.content = `（界面提供的上下文，用户看不到：用户阅读你上一条回答时，${ctx}。这只是参考：如果下面的问题含糊，可以结合这些信息理解它指什么；如果他跳过的重要内容与问题相关，请简要重提。不要提到眼动或注视。）\n\n${last.content}`;
  }
  try {
    const bubble = () => document.querySelector(`#m-${am.id} .bubble`);
    let pending = false;
    await streamChat(sys, history, (d) => {
      am.content += d;
      if (!pending) {
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          const b = bubble(); if (!b) return;
          const atBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 80;
          b.innerHTML = renderSegmented(am);
          if (atBottom) scrollToBottom();
        });
      }
    }, signal);
    am.status = 'scoring';
    rerenderMsg(am);
    markDirty();
    // 3) 逐句标注类别和重要度
    // 逐句标注总是进行，与高亮模式和类别显示设置无关（"无高亮"只是不显示）
    if (getSeg(am).sents.length) {
      try { am.scores = await scoreSentences(am, q, signal); }
      catch (e) { if (e.name === 'AbortError') throw e; am.scoreError = String(e.message || e); }
    } else {
      am.scores = [];
    }
    am.status = 'done';
  } catch (e) {
    am.status = 'done';
    if (e.name === 'AbortError') am.error = am.content ? '已停止。' : '已停止，未生成内容。';
    else am.error = String(e.message || e);
    if (!am.content) am.content = '';
  }
  busy = false; abortCtl = null; setSendBtn();
  markDirty();
  rerenderMsg(am);
  // 旧回答切换为回看模式
  conv.messages.forEach((m) => { if (m.role === 'assistant' && m !== am) { fillMeta(m); applyHighlights(m); } });
  updateCatPanel();
  drawHeatbar();
}
function setSendBtn() {
  const b = $('#btnSend');
  b.textContent = busy ? '停止' : '发送';
  b.classList.toggle('primary', !busy);
}

// ======================= 注视采集 =======================
const gaze = { running: false, x: -1, y: -1, t: 0, src: null, es: null, samples: 0, lastSample: 0, hz: 0, wgLoaded: false };
function setGazePoint(x, y) { gaze.x = x; gaze.y = y; gaze.t = performance.now(); gaze.samples++; }
function onMouseMove(e) { setGazePoint(e.clientX, e.clientY); }
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('无法加载 ' + src)); document.head.appendChild(s); });
}
async function startGaze() {
  stopGaze();
  const src = settings.gaze;
  gaze.src = src;
  try {
    if (src === 'mouse') {
      window.addEventListener('mousemove', onMouseMove);
    } else if (src === 'webgazer') {
      if (!gaze.wgLoaded) { await loadScript('vendor/webgazer/webgazer.js'); gaze.wgLoaded = true; }
      const wg = window.webgazer;
      wg.params.faceMeshSolutionPath = './vendor/webgazer/mediapipe/face_mesh';
      wg.params.saveDataAcrossSessions = true;
      wg.setRegression('ridge').setGazeListener((d) => { if (d) setGazePoint(d.x, d.y); });
      if (gaze.wgStarted) await wg.resume(); else { await wg.begin(); gaze.wgStarted = true; }
      wg.showPredictionPoints(false);
      wg.applyKalmanFilter(true);
      wg.showVideoPreview(false);
    } else if (src === 'external') {
      const es = new EventSource('/gaze-stream');
      es.onmessage = (ev) => {
        let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
        let x, y;
        if (d.space === 'client') { x = d.x; y = d.y; }
        else if (d.nx != null) { x = d.nx * screen.width; y = d.ny * screen.height; }
        else { x = d.x; y = d.y; }
        if (d.space !== 'client') {  // 屏幕坐标 -> 网页坐标（近似：去掉窗口位置和浏览器工具栏高度）
          x -= window.screenX + (window.outerWidth - window.innerWidth) / 2;
          y -= window.screenY + (window.outerHeight - window.innerHeight);
        }
        if (isFinite(x) && isFinite(y)) setGazePoint(x, y);
      };
      es.onerror = () => { $('#gazeStatusText').textContent = '注视：外接眼动仪连接中断（server.py 是否在运行？）'; };
      gaze.es = es;
    }
    gaze.running = true;
  } catch (e) {
    gaze.running = false;
    alert('开启注视失败：' + (e.message || e));
  }
  updateGazeUI();
}
function stopGaze() {
  window.removeEventListener('mousemove', onMouseMove);
  if (gaze.es) { gaze.es.close(); gaze.es = null; }
  if (gaze.src === 'webgazer' && window.webgazer && gaze.wgStarted) { try { window.webgazer.pause(); } catch (e) { /* 忽略 */ } }
  gaze.running = false;
  updateGazeUI();
}
function updateGazeUI() {
  const names = { mouse: '鼠标', webgazer: '摄像头', external: '外接眼动仪' };
  $('#gazeStatus').classList.toggle('live', gaze.running);
  $('#gazeStatusText').textContent = gaze.running ? `注视：${names[gaze.src]} · ${gaze.hz} Hz` : '注视：未开启';
  $('#btnGazeToggle').textContent = gaze.running ? '停止记录' : '开始记录注视';
  $('#btnCalibrate').style.display = settings.gaze === 'webgazer' ? '' : 'none';
  $('#btnDot').classList.toggle('on', settings.showDot);
}
function hitSentence(x, y) {
  for (const dy of [0, -8, 8, -16, 16]) {
    const el = document.elementFromPoint(x, y + dy);
    if (!el) continue;
    if (el.closest('#calibOverlay, .modal')) return null;
    const s = el.closest('.sent');
    if (s && s.closest('#chat')) return s;
  }
  return null;
}
let hzCount = 0, hzT = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(now - (gaze.lastSample || now), 100);
  gaze.lastSample = now;
  const dot = $('#gazeDot');
  const fresh = gaze.running && now - gaze.t < (gaze.src === 'mouse' ? 3000 : 500);
  dot.style.display = settings.showDot && fresh ? 'block' : 'none';
  if (fresh) { dot.style.left = gaze.x + 'px'; dot.style.top = gaze.y + 'px'; }
  if (!fresh || document.visibilityState !== 'visible' || !document.hasFocus()) return;
  if ($('#calibOverlay').classList.contains('open') || $('#settingsModal').classList.contains('open')) return;
  hzCount++;
  const s = hitSentence(gaze.x, gaze.y);
  if (!s) return;
  const m = s.dataset.m, i = s.dataset.i;
  const msg = conv.messages.find((x) => x.id === m);
  if (!msg || msg.status === 'streaming') return;
  conv.dwell[m] = conv.dwell[m] || {};
  conv.dwell[m][i] = (conv.dwell[m][i] || 0) + dt;
  markDirty();
}, 33);
// 每秒：更新采样率、刷新回看高亮与进度条
setInterval(() => {
  const now = performance.now();
  const newHz = Math.round(gaze.samples / ((now - hzT) / 1000));
  gaze.hz = newHz; gaze.samples = 0; hzT = now;
  if (gaze.running) updateGazeUI();
  conv.messages.forEach((m) => {
    if (m.role !== 'assistant' || m.status !== 'done') return;
    const isLatest = m.id === latestAssistantId();
    if (!isLatest || settings.latestFuse) applyHighlights(m);
  });
  drawHeatbar();
}, 1000);

// ======================= 校准（WebGazer） =======================
function openCalib() {
  if (settings.gaze !== 'webgazer') { alert('校准只用于摄像头注视。请先在设置里把注视来源改为"网页摄像头"。'); return; }
  const ov = $('#calibOverlay');
  ov.querySelectorAll('.calib-pt').forEach((p) => p.remove());
  const pos = [10, 50, 90];
  for (const py of pos) for (const px of pos) {
    const p = document.createElement('div');
    p.className = 'calib-pt'; p.style.left = px + '%'; p.style.top = py + '%'; p.dataset.c = '0';
    p.onclick = () => { p.dataset.c = +p.dataset.c + 1; if (+p.dataset.c >= 3) p.classList.add('done'); if (ov.querySelectorAll('.calib-pt.done').length === 9) closeCalib(); };
    ov.appendChild(p);
  }
  ov.classList.add('open');
  const go = gaze.running ? Promise.resolve() : startGaze();
  go.then(() => { if (window.webgazer) window.webgazer.showVideoPreview(true); });
}
function closeCalib() {
  $('#calibOverlay').classList.remove('open');
  if (window.webgazer) window.webgazer.showVideoPreview(false);
}

// ======================= 高能进度条 =======================
const heat = $('#heatbar');
function drawHeatbar() {
  const dpr = window.devicePixelRatio || 1;
  const W = heat.clientWidth, H = heat.clientHeight;
  if (!W || !H) return;
  if (heat.width !== Math.round(W * dpr) || heat.height !== Math.round(H * dpr)) { heat.width = Math.round(W * dpr); heat.height = Math.round(H * dpr); }
  const g = heat.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const total = Math.max(chatEl.scrollHeight, 1);
  const sc = H / total;
  const crect = chatEl.getBoundingClientRect();
  const rows = new Float32Array(H);
  const marks = [];
  chatEl.querySelectorAll('.sent').forEach((s) => {
    const r = s.getBoundingClientRect();
    if (!r.height) return;
    const top = (r.top - crect.top + chatEl.scrollTop) * sc;
    const h = Math.max(1, r.height * sc);
    const msg = conv.messages.find((x) => x.id === s.dataset.m);
    if (!msg) return;
    const i = +s.dataset.i;
    const v = clamp(ratioOf(msg, i), 0, 1.5);
    for (let y = Math.floor(top); y < Math.min(H, top + h); y++) if (y >= 0) rows[y] = Math.max(rows[y], v);
    if (s.classList.contains('hl')) {
      const d = msg._disp, c = d && d.cat[i];
      marks.push({ y: top, h, color: c && CATS[c] ? CATS[c].color : '#999', skipped: s.classList.contains('skipped') });
    }
  });
  // 平滑
  const sm = new Float32Array(H);
  const R = 3;
  for (let pass = 0; pass < 2; pass++) {
    const src = pass ? sm.slice() : rows;
    for (let y = 0; y < H; y++) { let a = 0, n = 0; for (let k = -R; k <= R; k++) { const yy = y + k; if (yy >= 0 && yy < H) { a += src[yy]; n++; } } sm[y] = a / n; }
  }
  const left = 16, w = W - left - 2;
  const grad = g.createLinearGradient(left, 0, W, 0);
  grad.addColorStop(0, 'rgba(251,114,153,0.95)'); grad.addColorStop(1, 'rgba(251,114,153,0.35)');
  g.fillStyle = grad;
  g.beginPath(); g.moveTo(W - 2, 0);
  for (let y = 0; y < H; y++) g.lineTo(W - 2 - clamp(sm[y] / 1.2, 0, 1) * w, y);
  g.lineTo(W - 2, H); g.closePath(); g.fill();
  // 左侧：AI 高亮的类别色刻度，漏读红色三角
  for (const m of marks) {
    g.fillStyle = m.color; g.fillRect(2, m.y, 5, Math.max(2, m.h));
    if (m.skipped) { g.fillStyle = '#d0362b'; g.beginPath(); g.moveTo(8, m.y - 3); g.lineTo(15, m.y + 1); g.lineTo(8, m.y + 5); g.closePath(); g.fill(); }
  }
  // 当前视窗
  g.strokeStyle = 'rgba(47,91,211,0.8)'; g.lineWidth = 1.5;
  g.strokeRect(1, chatEl.scrollTop * sc + 0.5, W - 2, Math.max(4, chatEl.clientHeight * sc - 1));
}
heat.addEventListener('click', (e) => {
  const r = heat.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height * chatEl.scrollHeight;
  chatEl.scrollTo({ top: y - chatEl.clientHeight / 2, behavior: 'smooth' });
  // 闪一下最近的句子
  setTimeout(() => {
    const target = [...chatEl.querySelectorAll('.sent')].find((s) => { const b = s.getBoundingClientRect(); const cr = chatEl.getBoundingClientRect(); return b.top - cr.top + chatEl.scrollTop >= y - 30 && b.height; });
    if (target) { target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash'); }
  }, 450);
});
chatEl.addEventListener('scroll', () => { drawHeatbar(); updateCatPanel(); });
window.addEventListener('resize', drawHeatbar);

// ======================= 侧边栏 =======================
function focusMsg() {
  const cr = chatEl.getBoundingClientRect();
  const mid = cr.top + cr.height / 2;
  let best = null, bd = Infinity;
  conv.messages.forEach((m) => {
    if (m.role !== 'assistant') return;
    const el = document.getElementById('m-' + m.id); if (!el) return;
    const r = el.getBoundingClientRect();
    const d = mid < r.top ? r.top - mid : mid > r.bottom ? mid - r.bottom : 0;
    if (d < bd) { bd = d; best = m; }
  });
  return best;
}
function buildCatPanel() {
  $('#catPanel').innerHTML = CAT_KEYS.map((c) => `
    <div class="cat-row" id="cr-${c}" title="${CATS[c].desc}">
      <div class="cat-head"><label class="cat-on" title="在当前这条回答里显示或隐藏这一类"><input type="checkbox" class="cat-toggle" data-c="${c}"><span class="sw" style="background:${CATS[c].color}"></span><b>${CATS[c].name}</b></label><span class="val" id="cv-${c}"></span></div>
      <div class="hint cat-desc">${CATS[c].desc}<span class="cat-count" id="cn-${c}"></span></div>
      <input type="range" min="0" max="100" step="5" value="${settings.pct[c]}" data-c="${c}">
    </div>`).join('');
  $('#catPanel').querySelectorAll('.cat-toggle').forEach((cb) => cb.addEventListener('change', () => {
    const m = focusMsg(); if (!m) return;
    const c = cb.dataset.c; m.cats = m.cats || [];
    m.cats = cb.checked ? [...new Set([...m.cats, c])] : m.cats.filter((y) => y !== c);
    markDirty(); fillMeta(m); applyHighlights(m); updateCatPanel(); drawHeatbar();
  }));
  $('#catPanel').querySelectorAll('input[type=range]').forEach((inp) => inp.addEventListener('input', () => {
    settings.pct[inp.dataset.c] = +inp.value; saveSettings(); updateCatPanel(); refreshAll();
  }));
  updateCatPanel();
}
function updateCatPanel() {
  const fm = focusMsg();
  const act = new Set(fm ? fm.cats || [] : []);
  CAT_KEYS.forEach((c) => {
    const row = $('#cr-' + c); if (!row) return;
    row.classList.toggle('active', act.has(c));
    row.classList.toggle('inactive', !!fm && !act.has(c));
    const cb = row.querySelector('.cat-toggle');
    cb.checked = act.has(c); cb.disabled = !fm;
    const n = fm && fm.scores ? fm.scores.filter((x) => x.cat === c).length : null;
    $('#cn-' + c).textContent = n == null ? '' : ` · 本条 ${n} 句`;
    $('#cv-' + c).textContent = settings.pct[c] ? `前 ${settings.pct[c]}%` : '关';
  });
}

// ======================= 设置 =======================
function openSettings() {
  $('#sProvider').value = settings.provider; $('#sBase').value = settings.base; $('#sKey').value = sessionKey;
  $('#sRememberKey').checked = settings.rememberKey; $('#sModel').value = settings.model; $('#sProxy').checked = settings.proxy;
  $('#sGaze').value = settings.gaze; $('#sCjk').value = settings.cjkSpeed; $('#sLatin').value = settings.latinSpeed;
  $('#sMode').value = settings.mode; $('#sPersonalize').checked = settings.personalize; $('#sNextTurn').checked = settings.nextTurn;
  $('#sLatestFuse').checked = settings.latestFuse;
  $('#sAutoSpeed').checked = settings.autoSpeed;
  updateBaseHint();
  $('#testResult').textContent = '';
  $('#settingsModal').classList.add('open');
}
function readSettingsForm() {
  const oldGaze = settings.gaze;
  settings.provider = $('#sProvider').value; settings.base = $('#sBase').value.trim(); sessionKey = $('#sKey').value.trim();
  settings.rememberKey = $('#sRememberKey').checked; settings.model = $('#sModel').value.trim(); settings.proxy = $('#sProxy').checked;
  settings.gaze = $('#sGaze').value; settings.cjkSpeed = +$('#sCjk').value || 450; settings.latinSpeed = +$('#sLatin').value || 230;
  settings.mode = $('#sMode').value; settings.personalize = $('#sPersonalize').checked; settings.nextTurn = $('#sNextTurn').checked;
  settings.latestFuse = $('#sLatestFuse').checked;
  settings.autoSpeed = $('#sAutoSpeed').checked;
  saveSettings();
  return oldGaze !== settings.gaze;
}
function updateBaseHint() {
  $('#baseHint').textContent = $('#sProvider').value === 'anthropic' ? '例：https://api.anthropic.com' : '例：http://localhost:8001/v1、https://api.openai.com/v1、https://api.deepseek.com/v1';
}
$('#sProvider').addEventListener('change', () => {
  updateBaseHint();
  if ($('#sProvider').value === 'anthropic' && /localhost|openai|deepseek/.test($('#sBase').value)) { $('#sBase').value = 'https://api.anthropic.com'; $('#sModel').value = 'claude-sonnet-4-5'; }
});
$('#btnSettingsClose').onclick = () => {
  const gazeChanged = readSettingsForm();
  $('#settingsModal').classList.remove('open');
  if (gazeChanged && gaze.running) startGaze(); else updateGazeUI();
  conv.messages.forEach((m) => m.role === 'assistant' && fillMeta(m));
  renderProfile();
  refreshAll();
};
$('#btnTest').onclick = async () => {
  readSettingsForm();
  $('#testResult').textContent = '测试中…';
  try {
    const out = await complete('只回复 OK。', [{ role: 'user', content: 'ping' }], { maxTokens: 10 });
    $('#testResult').textContent = '连接成功，模型回复：' + out.slice(0, 40);
  } catch (e) { $('#testResult').textContent = '失败：' + (e.message || e); }
};

// ======================= 导出 =======================
function exportData() {
  const data = {
    exportedAt: new Date().toISOString(),
    settings: Object.assign({}, settings, { key: undefined }),
    thresholds: TH, speedFactor: speedFactor(),
    profile,
    messages: conv.messages.map((m) => {
      if (m.role === 'user') return { role: 'user', content: m.content };
      const seg = getSeg(m);
      const disp = computeDisplay(m);
      return {
        role: 'assistant', shownCategories: m.cats, personaNote: m.personaNote, gazeContext: m.ctxNote, content: m.content, modelRawOutput: m.raw || null,
        sentences: seg.sents.map((s, i) => ({
          i, type: s.type, text: s.text,
          role: m.scores && m.scores[i] ? m.scores[i].cat : null, aiScore: m.scores && m.scores[i] ? m.scores[i].score : null,
          dwellMs: Math.round(dwellOf(m.id, i)), expectedMs: Math.round(expectedMs(s.text)), ratio: +ratioOf(m, i).toFixed(3), displayState: disp.state[i],
        })),
      };
    }),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gaze-highlighter-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  a.click();
}

// ======================= 事件绑定与启动 =======================
$('#btnSend').onclick = () => { if (busy) { if (abortCtl) abortCtl.abort(); } else send(); };
$('#input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
$('#btnSettings').onclick = openSettings;
$('#btnGazeToggle').onclick = () => (gaze.running ? stopGaze() : startGaze());
$('#btnCalibrate').onclick = openCalib;
$('#btnCalibDone').onclick = closeCalib;
$('#btnDot').onclick = () => { settings.showDot = !settings.showDot; saveSettings(); updateGazeUI(); };
$('#btnExport').onclick = exportData;
$('#btnNew').onclick = () => {
  if (!confirm('开始新对话？当前对话会清空（阅读画像保留）。建议先导出数据。')) return;
  finalizeMsg(conv.messages.filter((m) => m.role === 'assistant').slice(-1)[0]);
  conv = { messages: [], dwell: {} }; markDirty(); renderAll();
};
$('#btnResetProfile').onclick = () => { if (confirm('清空自动统计的阅读画像？（你的手动设置会保留）')) { profile = { cats: {}, turns: 0, speed: { factor: 1, n: 0 }, looked: { share: null, n: 0 }, edit: profile.edit }; LS.set('gh.profile', profile); renderProfile(); } };
$('#btnClearEdit').onclick = () => { if (confirm('清除你对画像的所有手动设置？')) { profile.edit = { cats: {}, length: 'auto', note: '' }; LS.set('gh.profile', profile); renderProfile(); } };
$('#labelToggle').checked = !!settings.showLabels;
document.body.classList.toggle('show-labels', !!settings.showLabels);
$('#labelToggle').onchange = () => { settings.showLabels = $('#labelToggle').checked; document.body.classList.toggle('show-labels', settings.showLabels); saveSettings(); };
$('#foldToggle').checked = settings.fold;
$('#foldToggle').onchange = () => { settings.fold = $('#foldToggle').checked; conv.messages.forEach((m) => { m.unfold = false; }); saveSettings(); refreshAll(); };
$('#alphaSlider').value = settings.alpha;
const alphaText = () => { $('#alphaText').textContent = `融合权重：注视占 ${settings.alpha}%`; };
alphaText();
$('#alphaSlider').oninput = () => { settings.alpha = +$('#alphaSlider').value; alphaText(); saveSettings(); refreshAll(); };

// 旧版本的类别不再支持：只保留三类，旧回答需要重新提问才会按新角色标注
conv.messages.forEach((m) => { if (m.role === 'assistant') m.cats = (m.cats || []).filter((c) => CATS[c]); });
Object.keys(profile.cats || {}).forEach((c) => { if (!CATS[c]) delete profile.cats[c]; });
// 中断的生成恢复为完成状态
conv.messages.forEach((m) => { if (m.status === 'streaming' || m.status === 'scoring') { m.status = 'done'; m.error = m.error || '上次生成被中断。'; } });
buildCatPanel();
renderProfile();
renderAll();
updateGazeUI();
if (!settings.model || (!sessionKey && !/localhost|127\.0\.0\.1/.test(settings.base))) setTimeout(openSettings, 300);
window.__gh = { conv, settings, profile, computeDisplay, segment, splitSentences, getConv: () => conv };
