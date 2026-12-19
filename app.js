/* 注视荧光笔 Gaze Highlighter — 前端主程序（无需构建，纯 JS） */
'use strict';

// ======================= 固定类别与交互目的 =======================
const CATS = {
  conclusion: { name: '结论', color: '#facc15', desc: '直接回答问题的句子' },
  reason:     { name: '依据', color: '#60a5fa', desc: '原因、证据、推理' },
  steps:      { name: '步骤', color: '#4ade80', desc: '可执行的做法、命令、代码' },
  example:    { name: '例子', color: '#f472b6', desc: '示例、类比' },
  caution:    { name: '注意', color: '#f87171', desc: '风险、限制、例外' },
  options:    { name: '选项', color: '#a78bfa', desc: '可替代的方案、对比' },
  background: { name: '背景', color: '#fb923c', desc: '定义、前提知识' },
};
const CAT_KEYS = Object.keys(CATS);
const INTENTS = {
  howto:   { name: '怎么做',      cats: ['steps', 'caution', 'conclusion'] },
  why:     { name: '为什么/解释', cats: ['conclusion', 'reason', 'example'] },
  compare: { name: '比较/决定',   cats: ['options', 'reason', 'caution'] },
  learn:   { name: '学概念',      cats: ['background', 'example', 'reason'] },
  other:   { name: '其他',        cats: ['conclusion', 'reason', 'caution'] },
};

// 注视判定阈值（比值 = 实际注视时长 / 按长度预期的阅读时长）
// personal 取 2.0：在 IFLLM 数据里，比值 ≥1.3 的句子占 21%，太多会让紫色下划线失去意义；≥2.0 约占 13%
const TH = { read: 0.5, skip: 0.15, personal: 2.0, aiImportant: 0.6, viewedMs: 1500 };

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
  alpha: 50, showDot: false,
  pct: { conclusion: 50, reason: 30, steps: 50, example: 20, caution: 50, options: 40, background: 20 },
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
      if (last && last.type === 'list' && last.ordered === ordered) last.items.push({ ids, depth });
      else blocks.push({ type: 'list', ordered, items: [{ ids, depth }] });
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
      html += `<${tag}>` + b.items.map((it) => `<li class="unit" style="margin-left:${it.depth * 18}px">${joinSents(msg.id, it.ids, sents)}</li>`).join('') + `</${tag}>`;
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
    [...idx].sort((x, y) => ai(y) - ai(x)).slice(0, k).forEach((i) => aiTop.add(i));
    [...idx].sort((x, y) => fs(y) - fs(x)).slice(0, k).forEach((i) => { hl.add(i); res.cat[i] = c; });
    if (fused) idx.forEach((i) => { if (!res.cat[i]) res.cat[i] = c; });
  }
  for (let i = 0; i < n; i++) {
    if (hl.has(i)) res.state[i] = 'hl';
    if (!fused) continue;
    const r = ratioOf(msg, i);
    const sc = msg.scores[i];
    const important = aiTop.has(i) || (sc && sc.cat !== 'none' && sc.score >= TH.aiImportant && (msg.cats || []).includes(sc.cat));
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
  const review = el.querySelector('.chip.review');
  if (review) review.style.display = disp.fused ? 'inline-flex' : 'none';
  if (review) review.hidden = !disp.fused;
  bubble.querySelectorAll('.sent').forEach((s) => {
    const i = +s.dataset.i;
    const st = disp.state[i], c = disp.cat[i];
    s.classList.remove('hl', 'read', 'skipped', 'personal');
    s.style.backgroundColor = '';
    if (st === 'hl' || st === 'read' || st === 'skipped') {
      s.classList.add('hl');
      if (c && CATS[c]) s.style.backgroundColor = hexA(CATS[c].color, st === 'skipped' ? 0.22 : 0.42);
      if (st !== 'hl') s.classList.add(st);
    } else if (st === 'personal') s.classList.add('personal');
    s.title = tooltipFor(msg, i, disp);
  });
}

let activeNote = null;
let activeWaveMarker = null;
let waveProjection;
let noteSignature = '';
let noteTimer;
let summaryController;
const summaryCache = new Map();
let waveReadings = new WeakMap();

// Freeze one reading record so all three rankings use identical observations.
function readingFor(msg) {
  const weight = settings.alpha / 100;
  const reading = msg ? Array.from(document.querySelectorAll('#m-' + msg.id + ' .bubble .sent'), (el,i) => {
    const text = el.textContent.trim();
    const length = Array.from(text.replace(/\s/g,'')).length;
    const dwell = dwellOf(msg.id, i);
    return {i, text, dwell, density: length ? dwell / length : 0, ai: msg.scores?.[i]?.score ?? null};
  }) : [];
  const maxDensity = reading.reduce((v,p) => Math.max(v,p.density),0);

  for (const p of reading) {
    p.fused = maxDensity > 0 && p.ai != null ? (1-weight)*p.ai + weight*p.density/maxDensity : 0;
  }
  return reading;
}
function captureReading(msg) {
  const reading = readingFor(msg);
  const k = Math.ceil(reading.length * .2);
  const fields = [['ai','只看 AI'],['density','只看注视密度'],['fused','两者融合']];
  $('#rankResults').innerHTML = fields.map(([field,label]) => {
    const ranked = reading.filter(p => p[field] > 0).sort((a,b) => b[field]-a[field] || a.i-b.i).slice(0,k);
    return '<section><h3>'+label+'</h3><ol>'+ranked.map(p =>
      `<li data-i="${p.i}"><small>第 ${p.i+1} 句 · ${p[field].toFixed(2)}${field==='density'?' ms/字':''}</small><br>${esc(p.text)}</li>`
    ).join('')+'</ol>'+(!ranked.length?'暂无有效分数':'')+'</section>';
  }).join('');
  $('#rankInfo').textContent = `本次快照共 ${reading.length} 句，每组最多 ${k} 句（前 20%）。注视密度按非空白字符数计算；融合中注视占 ${settings.alpha}%。同分按原文顺序。`;
}

// Keep distinct local peaks on the same curve used by the canvas.
function curvePeaks(curve, points, reading) {
  const maximum = curve.reduce((a,b) => Math.max(a,b),0);
  const floor = Math.max(.10, maximum * .38);
  const candidates = [];
  for (let left = 0; left < curve.length;) {
    let right = left;
    while (right + 1 < curve.length && curve[right + 1] === curve[left]) right++;
    const value = curve[left];
    if (value >= floor && value > (curve[left - 1] ?? 0) && value > (curve[right + 1] ?? 0)) {
      candidates.push({y: Math.floor((left + right) / 2), value});
    }
    left = right + 1;
  }
  const peaks = [];
  for (const peak of candidates.sort((a,b) => b.value - a.value)) {
    const distinct = peaks.every(other => {
      const between = curve.subarray(Math.min(peak.y,other.y), Math.max(peak.y,other.y)+1);
      return between.some(v => v <= peak.value - .045);
    });
    if (!distinct) continue;
    const cutoff = Math.max(floor, peak.value * .75);
    let start = peak.y, end = peak.y;
    while (start > 0 && curve[start-1] >= cutoff && curve[start-1] <= curve[start]) start--;
    while (end+1 < curve.length && curve[end+1] >= cutoff && curve[end+1] <= curve[end]) end++;
    const region = points.filter(p => p.bottom > start && p.top < end+1);
    if (!region.some(p => reading[p.i]?.dwell > 0)) continue;
    const distance = p => Math.max(p.top-peak.y, peak.y-p.bottom, 0);
    const anchor = region.reduce((best,p) =>
      distance(p) < distance(best) || (distance(p) === distance(best) && p.score > best.score) ? p : best);
    if (peaks.some(p => p.i === anchor.i)) continue;
    peaks.push({...peak,i:anchor.i,start:region[0].i,end:region[region.length-1].i});
    if (peaks.length === 8) break;
  }
  return peaks.sort((a,b) => a.y-b.y);
}
function collectNotes(msg, points, curve, reading) {
  const saved = msg?.takeaways || {};
  const peaks = curvePeaks(curve,points,reading).filter(p => !saved['peak-' + p.i]?.deleted);
  const notes = peaks.map(p => {
    const id = 'peak-' + p.i;
    return {...p,...saved[id],id,y:p.y};
  });
  for (const [id,note] of Object.entries(saved)) {
    if (note.deleted || !note.text || notes.some(p => p.id === id)) continue;
    const point = points.find(p => p.i === note.i);
    if (point) notes.push({...note,id,y:(point.top+point.bottom)/2});
  }
  return notes.sort((a,b) => a.i-b.i).map(p => ({
    ...p,msg:msg.id,ref:msg.id+'-'+p.id,excerpt:reading.slice(p.start,p.end+1).map(s=>s.text).join(' ')
  }));
}
function renderConversationNotes(notes) {
  const signature = JSON.stringify([settings.model,settings.base,Boolean(sessionKey),notes.map(p=>[p.ref,p.start,p.end,p.text,p.excerpt])]);
  const list = $('#notesList');
  if (signature !== noteSignature) {
    clearTimeout(noteTimer);
    summaryController?.abort();
    noteSignature = signature;
    const previousScroll = list.scrollTop;
    list.replaceChildren();
    $('#notesStatus').textContent = notes.length ? '' : '当前没有便签。你可以划选原文添加。';
    $('#notesCount').textContent = notes.length ? notes.length + ' 张便签' : '当前回答';
    const missing = [];
    let group;
    for (const [index,p] of notes.entries()) {
      const {excerpt} = p;
      if (notes[index-1]?.msg !== p.msg) {
        const question = conv.messages[conv.messages.findIndex(m=>m.id===p.msg)-1];
        group = document.createElement('section');
        group.className = 'takeaway-group';
        group.dataset.msg = p.msg;
        const heading = document.createElement('h3');
        heading.textContent = question?.role === 'user' ? question.content : '回答';
        group.append(heading);
        list.append(group);
      }
      const key = JSON.stringify([settings.base,settings.model,excerpt]);
      const card = document.createElement('article');
      card.className = 'takeaway';
      Object.assign(card.dataset,{id:p.id,msg:p.msg,ref:p.ref,i:p.i,start:p.start,end:p.end});
      card.innerHTML = `<button class="takeaway-jump" type="button">
        <span class="takeaway-index"></span><span class="takeaway-body"></span><span class="takeaway-source"></span>
        </button><div class="takeaway-actions">
        <button type="button" data-action="edit">编辑</button>
        <button type="button" data-action="delete">删除</button></div>`;
      card.querySelector('.takeaway-index').textContent = index + 1;
      const source = card.querySelector('.takeaway-source');
      const range = p.start === p.end ? `第 ${p.start+1} 句` : `第 ${p.start+1}–${p.end+1} 句`;
      source.textContent = (p.id.startsWith('manual-') ? '手动添加 · ' : '') + range + ' · 跳转原文 ↗';
      const body = card.querySelector('.takeaway-body');
      body.textContent = p.text || summaryCache.get(key) || '正在生成摘要…';
      group.append(card);
      if (!p.text && !summaryCache.has(key)) missing.push({body,key,excerpt});
    }
    list.scrollTop = previousScroll;
    if (!sessionKey && !/localhost|127\.0\.0\.1/.test(settings.base)) {
      for (const {body,excerpt} of missing) body.textContent = excerpt;
      if (missing.length) $('#notesStatus').textContent = '连接模型后可生成摘要。';
    } else if (missing.length) noteTimer = setTimeout(async () => {
      const controller = new AbortController();
      summaryController = controller;
      for (let i = 0; i < missing.length; i += 3) {
        if (controller.signal.aborted) break;
        await Promise.all(missing.slice(i,i+3).map(async ({body,key,excerpt}) => {
          try {
            const out = (await complete('只根据这段原文写一条简短中文便签。优先沿用原词压缩。严格保留原文的主语、否定范围与不确定性。若原文讨论领域里的研究空白，必须保留领域范围，不得改成某一项研究的做法。原文本身已是一句简明陈述时，直接摘录。只输出便签正文。', [
              {role:'user', content:excerpt}
            ], {signal:controller.signal,maxTokens:160})).trim();
            if (!out) throw new Error('空摘要');
            if (noteSignature === signature) {
              body.textContent = out;
              summaryCache.set(key,out);
            }
          } catch (err) {
            if (controller.signal.aborted || noteSignature !== signature) return;
            body.textContent = excerpt;
            $('#notesStatus').textContent = '部分摘要生成失败，暂显原句。';
          }
        }));
      }
    }, 650);
  }
  const paneTop = $('#notesPane').getBoundingClientRect().top;
  const viewport = list.getBoundingClientRect();
  let leaders = '';
  const cards = list.querySelectorAll('.takeaway');
  notes.forEach((p,k) => {
    const card = cards[k];
    const active = p.ref === activeNote;
    card.classList.toggle('active',active);
    card.querySelector('.takeaway-jump').setAttribute('aria-pressed',String(active));
    const rect = card.getBoundingClientRect();
    if (!active || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return;
    const end = clamp(rect.top + rect.height/2,viewport.top,viewport.bottom) - paneTop;
    leaders += `<path class="${active ? 'active' : ''}" d="M0 ${p.y} C8 ${p.y}, 11 ${end}, 23 ${end}"/>`;
  });
  const svg = $('#noteLeaders');
  if (svg.innerHTML !== leaders) svg.innerHTML = leaders;
}
function clearActiveNote() {
  activeNote = null;
  chatEl.querySelectorAll('.takeaway-target').forEach(s => s.classList.remove('takeaway-target'));
}
function findNoteCard(ref) {
  return $('#notesList').querySelector('[data-ref="' + CSS.escape(ref) + '"]');
}
function tooltipFor(msg, i, disp) {
  const sc = msg.scores && msg.scores[i];
  const parts = [];
  if (sc) parts.push(`类别：${sc.cat === 'none' ? '无' : (CATS[sc.cat] ? CATS[sc.cat].name : sc.cat)}  AI 重要度：${sc.score.toFixed(2)}`);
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
  if (m.status === 'streaming') { bubble.classList.add('streaming'); bubble.textContent = m.content; }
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
  if (m.intent && INTENTS[m.intent]) chips.push(`<span class="chip">目的：${INTENTS[m.intent].name}</span>`);
  (m.cats || []).forEach((c) => chips.push(`<span class="chip"><span class="sw" style="background:${CATS[c].color}"></span>${CATS[c].name}</span>`));
  if (m.status === 'streaming') chips.push(`<span class="chip busy">生成中…</span>`);
  if (m.status === 'scoring') chips.push(`<span class="chip busy">正在逐句标注…</span>`);
  if (m.scoreError) chips.push(`<span class="chip busy" title="${esc(m.scoreError)}">${m.scores ? '重新标注失败，保留原标注' : '标注失败，未加高亮'}</span>`);
  if (m.ctxNote) chips.push(`<span class="chip ctx" data-act="ctx">已附加上一轮注视 ▾</span>`);
  if (m.personaNote) chips.push(`<span class="chip ctx" data-act="ctx">已按阅读画像调整 ▾</span>`);
  chips.push('<span class="chip review" hidden>回看：已融合注视</span>');
  if (m.classError) chips.push('<span class="chip">已用默认类别</span>');
  if (m.content && m.status === 'done') chips.push('<button class="rescore">重新标注</button>');
  if (m.content && m.status === 'done') chips.push('<button class="takeaways-open" aria-controls="notesPane">查看 Takeaways</button>');
  meta.innerHTML = chips.join('');
  const det = wrap.querySelector('.ctx-detail');
  det.textContent = [m.personaNote ? '【阅读画像】' + m.personaNote : '', m.ctxNote ? '【上一轮注视】' + m.ctxNote : ''].filter(Boolean).join('\n\n');
  meta.querySelectorAll('[data-act=ctx]').forEach((x) => x.onclick = () => det.classList.toggle('open'));
  const retry = meta.querySelector('.rescore');
  if (retry) retry.onclick = async () => {
    if (busy || m.status !== 'done') return;
    const question = conv.messages[conv.messages.indexOf(m) - 1];
    if (question?.role !== 'user') return;
    m.status = 'scoring';
    fillMeta(m);
    try {
      m.scores = await scoreSentences(m, question.content);
      delete m.scoreError;
    } catch (e) { m.scoreError = e.message; }
    finally { m.status = 'done'; rerenderMsg(m); markDirty(); drawHeatbar(); }
  };
  const entry = meta.querySelector('.takeaways-open');
  if (entry) entry.onclick = () => {
    const group = $('#notesList').querySelector('[data-msg="' + CSS.escape(m.id) + '"]');
    if (group) group.scrollIntoView({block:'start'});
    else $('#notesStatus').textContent = '这条回答暂无便签，可划选原文添加。';
  };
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
    // 分类和逐句评分的输出预算只用于最终结果。
    if (!stream && new URL(url, location.href).origin === 'https://api.deepseek.com') {
      body.thinking = { type: 'disabled' };
    }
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
  if (new URL(endpoint(), location.href).origin === 'https://held-quad-practical-participant.trycloudflare.com') {
    onDelta(await complete(system, messages, { maxTokens: 4096, temperature: 0.7, signal }));
    return;
  }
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
function profileLines() {
  const rows = CAT_KEYS.map((c) => ({ c, p: profile.cats[c] })).filter((x) => x.p && x.p.n >= 10);
  const lowCover = profile.looked && profile.looked.n >= 3 && profile.looked.share < 0.6;
  const coverText = lowCover ? `通常只看回答的约 ${Math.round(profile.looked.share * 100)}%` : '';
  if (!rows.length && !lowCover) return null;
  const close = rows.filter((x) => x.p.rate >= 0.8).sort((a, b) => b.p.rate - a.p.rate).map((x) => CATS[x.c].name);
  const skim = rows.filter((x) => x.p.rate <= 0.3).sort((a, b) => a.p.rate - b.p.rate).map((x) => CATS[x.c].name);
  if (!close.length && !skim.length && !lowCover) return null;
  return { close, skim, lowCover, text: [coverText, close.length ? `通常细读：${close.join('、')}` : '', skim.length ? `通常略过：${skim.join('、')}` : ''].filter(Boolean).join('；') };
}
function finalizeMsg(m) {
  if (!m || m.role !== 'assistant' || m.finalized || !m.scores || !msgViewed(m)) return;
  const n = getSeg(m).sents.length;
  for (const c of m.cats || []) {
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
function renderProfile() {
  const el = $('#profilePanel');
  const rows = CAT_KEYS.filter((c) => profile.cats[c] && profile.cats[c].n > 0);
  if (!rows.length && !(profile.looked && profile.looked.n)) { el.innerHTML = '<div class="hint">还没有数据。读过几轮回答后，这里会显示你在各类内容上读得多还是少。</div>'; return; }
  el.innerHTML = rows.map((c) => {
    const p = profile.cats[c];
    const label = p.n < 10 ? '数据少' : p.rate >= 0.8 ? '细读' : p.rate <= 0.3 ? '略过' : '一般';
    return `<div class="prof-row" title="平均阅读比值 ${p.rate.toFixed(2)}，基于 ${p.n} 句"><span>${CATS[c].name}</span><div class="prof-bar"><div style="width:${clamp(p.rate / 1.5, 0, 1) * 100}%;background:${CATS[c].color}"></div></div><span class="n">${label}</span></div>`;
  }).join('') + `<div class="hint">已统计 ${profile.turns || 0} 轮` +
    (profile.looked && profile.looked.n ? `；平均看过回答的 ${Math.round(profile.looked.share * 100)}%` : '') +
    (profile.speed && profile.speed.n >= 8 ? `；阅读速度约为默认值的 ${(1 / profile.speed.factor).toFixed(2)} 倍` : '') + `</div>`;
}

// 上一轮回答：细读了什么、漏读了什么
function gazeContextFor(prev) {
  if (!prev || !prev.scores || !msgViewed(prev)) return null;
  const seg = getSeg(prev);
  const items = seg.sents.map((s, i) => ({ i, s, r: ratioOf(prev, i), sc: prev.scores[i] })).filter((x) => x.s.type !== 'code');
  const short = (t) => t.replace(/\s+/g, ' ').slice(0, 80) + (t.length > 80 ? '…' : '');
  const close = items.filter((x) => x.r >= 0.8).sort((a, b) => b.r - a.r).slice(0, 3);
  const skipped = items.filter((x) => x.sc && x.sc.cat !== 'none' && x.sc.score >= TH.aiImportant && x.r < TH.skip).sort((a, b) => b.sc.score - a.sc.score).slice(0, 3);
  if (!close.length && !skipped.length) return null;
  const parts = [];
  if (close.length) parts.push('细读了：' + close.map((x) => `「${short(x.s.text)}」`).join(''));
  if (skipped.length) parts.push('跳过了这些重要内容：' + skipped.map((x) => `「${short(x.s.text)}」`).join(''));
  return parts.join('；');
}

// ======================= 一轮对话 =======================
const CAT_LIST_TEXT = CAT_KEYS.map((c) => `${c}（${CATS[c].name}）：${CATS[c].desc}`).join('\n');

async function classify(question, prevAssistant, persona, signal) {
  const sys = `你是对话界面的分析模块。根据用户这一轮的提问，判断交互目的，并从固定类别中选出这一轮回答里最值得用荧光笔标出的 2 到 4 个类别。
交互目的 intent 只能是：howto（怎么做）、why（为什么/解释）、compare（比较/做决定）、learn（学习概念）、other（其他）。
类别只能从下面选（用英文键）：
${CAT_LIST_TEXT}
只输出 JSON，不要解释，例如：{"intent":"howto","categories":["steps","caution","conclusion"]}`;
  let user = `用户提问：${question}`;
  if (prevAssistant) user = `上一条回答的开头（供理解追问）：${prevAssistant.content.slice(0, 300)}\n\n` + user;
  if (persona) user += `\n\n该用户的阅读习惯（同样合适时，优先选用户常细读的类别）：${persona}`;
  const out = await complete(sys, [{ role: 'user', content: user }], { maxTokens: 120, signal });
  const j = extractJSON(out, '{');
  const intent = INTENTS[j.intent] ? j.intent : 'other';
  let cats = (j.categories || []).filter((c) => CATS[c]);
  cats = [...new Set(cats)].slice(0, 4);
  if (cats.length < 2) cats = [...new Set([...cats, ...INTENTS[intent].cats])].slice(0, 3);
  return { intent, cats };
}

async function scoreSentences(msg, question, signal) {
  const seg = getSeg(msg);
  const lines = seg.sents.map((s, i) => `[${i}] ${s.type === 'code' ? '（代码）' : ''}${s.text.replace(/\s+/g, ' ').slice(0, s.type === 'code' ? 200 : 300)}`);
  const catText = msg.cats.map((c) => `${c}（${CATS[c].name}：${CATS[c].desc}）`).join('\n');
  const sys = `你是标注模块。给定用户问题、本轮选定的类别和一条回答的编号句子。对每个句子：
1. 归入一个选定类别；如果不属于任何选定类别，写 none。
2. 给出 0 到 1 的重要度：这句话对于回答用户的问题有多关键（1 = 最关键，0 = 可有可无）。
只输出一个 JSON 数组，每项为 [编号, "类别", 重要度]，覆盖全部句子，不要解释。例如：[[0,"conclusion",0.9],[1,"none",0.2]]`;
  const scores = new Array(lines.length);
  for (let start = 0; start < lines.length; start += 12) {
    let pending = lines.slice(start, start + 12).map((_, offset) => start + offset);
    for (let attempt = 0; pending.length && attempt < 3; attempt++) {
      const user = `用户问题：${question}\n选定类别：\n${catText}\n句子：\n${pending.map(i => lines[i]).join('\n')}`;
      try {
        const out = await complete(sys, [{ role: 'user', content: user }], { maxTokens: 256 + pending.length * 48, signal });
        for (const row of extractJSON(out, '[')) {
          const [id, cat, score] = Array.isArray(row) ? row : [row?.i ?? row?.id ?? row?.index, row?.cat ?? row?.category, row?.score ?? row?.importance];
          if (!pending.includes(Number(id)) || id == null || id === '') continue;
          if (cat !== 'none' && !msg.cats.includes(cat)) continue;
          if (score == null || score === '' || !Number.isFinite(Number(score))) continue;
          scores[Number(id)] = { cat, score: clamp(Number(score), 0, 1) };
        }
      } catch (e) {
        if (e.name === 'AbortError' || attempt === 2) throw e;
      }
      pending = pending.filter(i => !scores[i]);
    }
    if (pending.length) throw new Error(`模型漏标了第 ${pending.map(i => i + 1).join('、')} 句`);
  }
  return scores;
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
  const am = { id: uid(), role: 'assistant', content: '', status: 'streaming', cats: [], personaNote: persona ? persona.text : null, ctxNote: ctx };
  conv.messages.push(am);
  markDirty();
  renderAll();
  scrollToBottom();
  abortCtl = new AbortController();
  const signal = abortCtl.signal;

  // 1) 判断目的、选类别（与生成并行）
  const classP = classify(q, prev, persona ? persona.text : null, signal).catch((e) => {
    if (e.name === 'AbortError') throw e;
    console.warn('分类失败，使用默认类别', e);
    return { intent: 'other', cats: INTENTS.other.cats.slice(), fallback: String(e.message || e) };
  });
  classP.then((r) => { am.intent = r.intent; am.cats = r.cats; fillMeta(am); }).catch(() => {});

  // 2) 生成回答
  let sys = '你是一个乐于助人的助手。用用户使用的语言回答，用清晰的段落、列表或步骤组织内容。';
  if (persona) {
    sys += `\n\n这位用户的阅读习惯（来自眼动统计）：${persona.text}。写回答时：`;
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
          const b = bubble(); if (!b || am.status !== 'streaming') return;
          const atBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 80;
          b.textContent = am.content;
          if (atBottom) scrollToBottom();
        });
      }
    }, signal);
    const r = await classP;
    am.intent = r.intent; am.cats = r.cats;
    if (r.fallback) am.classError = '类别判断失败，已用默认类别：' + r.fallback;
    am.status = 'scoring';
    rerenderMsg(am);
    markDirty();
    // 3) 逐句标注类别和重要度
    if (settings.mode !== 'none' && getSeg(am).sents.length) {
      try { am.scores = await scoreSentences(am, q, signal); }
      catch (e) { if (e.name === 'AbortError') throw e; am.scoreError = String(e.message || e); }
    } else {
      am.scores = getSeg(am).sents.map(() => ({ cat: 'none', score: 0 }));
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
function createWaveProjection(total, height, viewportHeight, scrollTop) {
  const center = clamp(scrollTop + viewportHeight/2,0,total);
  const radius = Math.min(total,Math.max(viewportHeight,total*.12));
  const strength = clamp((total/Math.max(1,viewportHeight)-1)/3,0,1);
  const proximity = offset => (1 + ((offset-center)/radius)**2)**-2;
  // The smooth focus weight has no corners at the center or at the edge of the lens.
  function integral(offset) {
    const relative = (offset-center)/radius;
    return radius/2 * (Math.atan(relative) + relative/(1+relative**2));
  }
  const start = integral(0);
  const weight = offset => offset + 7*strength*(integral(offset)-start);
  const extent = weight(total);
  return {
    project: offset => height*weight(clamp(offset,0,total))/extent,
    locate(y) {
      const target = clamp(y/height,0,1)*extent;
      let low = 0, high = total;
      for (let i = 0; i < 24; i++) {
        const middle = (low+high)/2;
        if (weight(middle) < target) low = middle; else high = middle;
      }
      return (low+high)/2;
    },
    widthAt: offset => 1 - .72*strength*(1-proximity(offset))
  };
}
function smoothWave(rows) {
  let result = rows;
  for (let pass = 0; pass < 2; pass++) {
    const source = result;
    result = new Float32Array(source.length);
    for (let y = 0; y < source.length; y++) {
      const from = Math.max(0,y-3), to = Math.min(source.length-1,y+3);
      let sum = 0;
      for (let k = from; k <= to; k++) sum += source[k];
      result[y] = sum/(to-from+1);
    }
  }
  return result;
}
const waveKernel = Array.from({length:25},(_,i) => Math.exp(-((i-12)**2)/(2*4**2)));
function softenWave(rows) {
  return rows.map((_,y) => {
    let sum = 0, weight = 0;
    for (let i = 0; i < waveKernel.length; i++) {
      const value = rows[y+i-12];
      if (value === undefined) continue;
      sum += value*waveKernel[i];
      weight += waveKernel[i];
    }
    return sum/weight;
  });
}
function traceWaveEdge(ctx, xAt, start, end) {
  const step = Math.sign(end-start)*3;
  let previous = start;
  for (let y = start+step; step && (end-y)*step > 0; y += step) {
    ctx.quadraticCurveTo(xAt(previous),previous,(xAt(previous)+xAt(y))/2,(previous+y)/2);
    previous = y;
  }
  ctx.quadraticCurveTo(xAt(previous),previous,xAt(end),end);
}
function drawHeatbar() {
  const dpr = window.devicePixelRatio || 1;
  const W = heat.clientWidth, H = heat.clientHeight;
  if (!W || !H) return;
  if (heat.width !== Math.round(W * dpr) || heat.height !== Math.round(H * dpr)) { heat.width = Math.round(W * dpr); heat.height = Math.round(H * dpr); }
  const g = heat.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const crect = chatEl.getBoundingClientRect();
  const total = Math.max(chatEl.scrollHeight,1);
  waveProjection = createWaveProjection(total,H,chatEl.clientHeight,chatEl.scrollTop);
  activeWaveMarker = null;
  const sm = new Float32Array(H);
  const notes = [];
  for (const msg of conv.messages) {
    if (msg.role !== 'assistant' || msg.status !== 'done' || !msg.content) continue;
    const container = document.getElementById('m-' + msg.id);
    if (!container) continue;
    const bounds = container.getBoundingClientRect();
    if (!bounds.height) continue;
    const origin = bounds.top-crect.top+chatEl.scrollTop;
    const localScale = H/bounds.height;
    let snapshot = waveReadings.get(msg);
    if (!snapshot || snapshot.scores !== msg.scores || snapshot.alpha !== settings.alpha) {
      snapshot = {scores:msg.scores,alpha:settings.alpha,reading:readingFor(msg)};
      waveReadings.set(msg,snapshot);
    }
    const reading = snapshot.reading;
    const rows = new Float32Array(H);
    const points = [];
    for (const sentence of container.querySelectorAll('.sent')) {
      const i = Number(sentence.dataset.i);
      const score = reading[i]?.fused || 0;
      const r = sentence.getBoundingClientRect();
      const top = (r.top-bounds.top)*localScale;
      const bottom = (r.bottom-bounds.top)*localScale;
      points.push({i,score,top,bottom});
      for (const line of sentence.getClientRects()) {
        const start = Math.max(0,Math.floor((line.top-bounds.top)*localScale));
        const end = Math.min(H,Math.ceil((line.bottom-bounds.top)*localScale));
        for (let y = start; y < end; y++) rows[y] = Math.max(rows[y],score);
      }

    }
    const curve = smoothWave(rows);
    const project = y => waveProjection.project(origin+y/localScale);
    for (let y = 0; y < H; y++) {
      const start = Math.max(0,Math.floor(project(y)));
      const end = Math.min(H,Math.ceil(project(y+1)));
      for (let row = start; row < end; row++) sm[row] = Math.max(sm[row],curve[y]);
    }
    for (const note of collectNotes(msg,points,curve,reading)) {
      const range = points.filter(p => p.i >= note.start && p.i <= note.end);
      notes.push({...note,y:Math.floor(project(note.y)),top:project(range[0]?.top ?? note.y),
        bottom:project(range.at(-1)?.bottom ?? note.y)});
    }
  }
  const right = W-4;
  const widths = Array.from({length:H+1},(_,y) => (W-9)*waveProjection.widthAt(waveProjection.locate(y)));
  const laneWidth = y => widths[clamp(Math.round(y),0,H)];
  const displayWave = softenWave(sm);
  const waveX = y => right-clamp(displayWave[clamp(Math.round(y),0,H-1)]/1.2,0,1)*laneWidth(y);
  g.fillStyle = '#f1e9ea';
  g.beginPath();
  g.moveTo(right,0);
  g.lineTo(right,H);
  g.lineTo(right-laneWidth(H),H);
  traceWaveEdge(g,y=>right-laneWidth(y),H,0);
  g.closePath();
  g.fill();
  const grad = g.createLinearGradient(0,0,W,0);
  grad.addColorStop(0, 'rgba(220,73,125,0.90)');
  grad.addColorStop(1, 'rgba(251,114,153,0.42)');
  g.fillStyle = grad;
  g.beginPath(); g.moveTo(right,0);
  g.lineTo(waveX(0),0);
  traceWaveEdge(g,waveX,0,H);
  g.lineTo(right,H); g.closePath(); g.fill();
  renderConversationNotes(notes);
  for (const note of notes) {
    const y = clamp(note.y,0,H-1);
    if (note.ref !== activeNote) continue;
    activeWaveMarker = {ref:note.ref,y};
    const x = waveX(y);
    g.fillStyle = '#6c395324';
    g.fillRect(0,note.top,W,Math.max(2,note.bottom-note.top));
    g.strokeStyle = '#632143';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(x,y); g.lineTo(W,y); g.stroke();
    g.fillStyle = '#632143';
    g.beginPath(); g.arc(x,y,3,0,Math.PI*2); g.fill();
  }
  // 当前视窗
  const visibleTop = waveProjection.project(chatEl.scrollTop);
  const visibleBottom = waveProjection.project(chatEl.scrollTop + chatEl.clientHeight);
  if (visibleBottom > visibleTop && W > 2) {
    const inset = Math.min(0.75, (visibleBottom - visibleTop) / 2);
    g.strokeStyle = 'rgba(47,91,211,0.8)';
    g.lineWidth = 2 * inset;
    g.lineJoin = 'round';
    const top = visibleTop+inset, bottom = visibleBottom-inset;
    g.beginPath();
    g.moveTo(right-laneWidth(top),top);
    g.lineTo(right,top);
    g.lineTo(right,bottom);
    g.lineTo(right-laneWidth(bottom),bottom);
    traceWaveEdge(g,y=>right-laneWidth(y),bottom,top);
    g.closePath();
    g.stroke();
  }
}
heat.addEventListener('click', (e) => {
  const r = heat.getBoundingClientRect();
  const clickY = e.clientY-r.top;
  if (activeWaveMarker && Math.abs(activeWaveMarker.y-clickY) <= 9) {
    const card = findNoteCard(activeWaveMarker.ref);
    if (card) { focusTakeaway(card); return; }
  }
  if (!waveProjection) return;
  const y = waveProjection.locate(clickY);
  chatEl.scrollTo({ top: y - chatEl.clientHeight / 2, behavior: 'smooth' });
  // 闪一下最近的句子
  setTimeout(() => {
    const target = [...chatEl.querySelectorAll('.sent')].find((s) => { const b = s.getBoundingClientRect(); const cr = chatEl.getBoundingClientRect(); return b.top - cr.top + chatEl.scrollTop >= y - 30 && b.height; });
    if (target) { target.classList.remove('flash'); void target.offsetWidth; target.classList.add('flash'); }
  }, 450);
});
let scrollWaveFrame;
chatEl.addEventListener('scroll', () => {
  if (scrollWaveFrame) return;
  scrollWaveFrame = requestAnimationFrame(() => {
    scrollWaveFrame = null;
    drawHeatbar();
    updateCatPanel();
  });
});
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
      <div class="cat-head"><span class="sw" style="background:${CATS[c].color}"></span><b>${CATS[c].name}</b><span class="val" id="cv-${c}"></span></div>
      <div class="hint cat-desc">${CATS[c].desc}</div>
      <input type="range" min="0" max="100" step="5" value="${settings.pct[c]}" data-c="${c}">
    </div>`).join('');
  $('#catPanel').querySelectorAll('input').forEach((inp) => inp.addEventListener('input', () => {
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
    row.classList.toggle('inactive', !!fm && act.size > 0 && !act.has(c));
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
        role: 'assistant', intent: m.intent, categories: m.cats, personaNote: m.personaNote, gazeContext: m.ctxNote, content: m.content,
        sentences: seg.sents.map((s, i) => ({
          i, type: s.type, text: s.text,
          cat: m.scores && m.scores[i] ? m.scores[i].cat : null, aiScore: m.scores && m.scores[i] ? m.scores[i].score : null,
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
$('#btnGazeToggle').onclick = () => {
  if (!gaze.running) return startGaze();
  stopGaze();
  waveReadings = new WeakMap();
  drawHeatbar();
};
$('#btnCalibrate').onclick = openCalib;
$('#btnCalibDone').onclick = closeCalib;
$('#btnDot').onclick = () => { settings.showDot = !settings.showDot; saveSettings(); updateGazeUI(); };
$('#btnExport').onclick = exportData;
$('#btnNew').onclick = () => {
  if (!confirm('开始新对话？当前对话会清空（阅读画像保留）。建议先导出数据。')) return;
  finalizeMsg(conv.messages.filter((m) => m.role === 'assistant').slice(-1)[0]);
  $('#addSelectionNote').hidden = true;
  conv = { messages: [], dwell: {} }; markDirty(); clearActiveNote(); renderAll();
};
$('#btnResetProfile').onclick = () => { if (confirm('清空阅读画像？')) { profile = { cats: {}, turns: 0, speed: { factor: 1, n: 0 }, looked: { share: null, n: 0 } }; LS.set('gh.profile', profile); renderProfile(); } };
function setNoteManagement(active) {
  $('#notesPane').classList.toggle('managing', active);
  const button = $('#manageNotes');
  button.setAttribute('aria-pressed', String(active));
  button.textContent = active ? '完成管理' : '管理便签';
}
$('#manageNotes').onclick = () => setNoteManagement(!$('#notesPane').classList.contains('managing'));
$('#compareRanks').onclick = () => {
  captureReading(focusMsg());
  $('#rankDialog').showModal();
};
$('#closeRanks').onclick = () => $('#rankDialog').close();
$('#notesList').addEventListener('scroll', drawHeatbar);
let selectedExcerpt;
let editingNote;
const addSelectionNote = $('#addSelectionNote');
chatEl.addEventListener('pointerup', e => {
  addSelectionNote.hidden = true;
  const selection = window.getSelection();
  const text = selection?.toString().trim();
  if (!text || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  const bubble = range.startContainer.parentElement?.closest('.assistant .bubble');
  if (!bubble || !bubble.contains(range.endContainer)) return;
  const msg = conv.messages.find(m => 'm-' + m.id === bubble.parentElement.id && m.status === 'done');
  const sentences = [...bubble.querySelectorAll('.sent')].filter(s => range.intersectsNode(s));
  if (!msg || !sentences.length) return;
  const start = Number(sentences[0].dataset.i);
  const end = Number(sentences.at(-1).dataset.i);
  selectedExcerpt = {msg,note:{i:start,start,end,text}};
  addSelectionNote.hidden = false;
  addSelectionNote.style.left = clamp(e.clientX, 8, Math.max(8,innerWidth-addSelectionNote.offsetWidth-8)) + 'px';
  addSelectionNote.style.top = clamp(e.clientY+10, 8, Math.max(8,innerHeight-addSelectionNote.offsetHeight-8)) + 'px';
});
document.addEventListener('pointerdown', e => {
  if (e.target !== addSelectionNote) addSelectionNote.hidden = true;
});
chatEl.addEventListener('scroll', () => { addSelectionNote.hidden = true; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') addSelectionNote.hidden = true; });
addSelectionNote.onpointerdown = e => e.preventDefault();
addSelectionNote.onclick = () => {
  if (addSelectionNote.hidden || !selectedExcerpt) return;
  const {msg,note} = selectedExcerpt;
  if (!conv.messages.includes(msg)) return;
  const id = 'manual-' + uid();
  (msg.takeaways ||= {})[id] = note;
  markDirty();
  window.getSelection()?.removeAllRanges();
  addSelectionNote.hidden = true;
  drawHeatbar();
  findNoteCard(msg.id+'-'+id)?.scrollIntoView({block:'nearest'});
};
$('#noteEditor').onsubmit = e => {
  e.preventDefault();
  const text = $('#noteText').value.trim();
  if (!text || !editingNote) return;
  const {msg,id,note} = editingNote;
  if (!conv.messages.includes(msg)) return;
  (msg.takeaways ||= {})[id] = {...note,text};
  markDirty();
  $('#noteDialog').close();
  drawHeatbar();
  findNoteCard(msg.id+'-'+id)?.querySelector('[data-action="edit"]')?.focus();
};
$('#cancelNote').onclick = () => $('#noteDialog').close();
$('#noteDialog').onclose = () => { editingNote = null; };

$('#notesList').onclick = e => {
  const card = e.target.closest('.takeaway');
  if (!card) return;
  const msg = conv.messages.find(m => m.id === card.dataset.msg);
  if (!msg) return;
  const {id,i,start,end} = card.dataset;
  const note = {i:Number(i),start:Number(start),end:Number(end)};
  if (e.target.dataset.action === 'edit') {
    editingNote = {msg,id,note};
    $('#noteText').value = card.querySelector('.takeaway-body').textContent;
    $('#noteDialog').showModal();
    return;
  }
  if (e.target.dataset.action === 'delete') {
    if (!confirm('删除这张便签？')) return;
    if (card.dataset.ref === activeNote) clearActiveNote();
    if (id.startsWith('manual-')) delete msg.takeaways[id];
    else (msg.takeaways ||= {})[id] = {deleted:true};
    markDirty();
    drawHeatbar();
    $('#manageNotes').focus({preventScroll:true});
    return;
  }
  if (!e.target.closest('.takeaway-jump') && e.target !== card) return;
  focusTakeaway(card);
};
function focusTakeaway(card) {
  const {ref,msg,i,start,end} = card.dataset;
  const sentence = document.getElementById('m-' + msg)?.querySelector('.sent[data-i="' + i + '"]');
  if (!sentence) return;
  clearActiveNote();
  activeNote = ref;
  const region = Array.from(sentence.closest('.bubble').querySelectorAll('.sent')).slice(Number(start),Number(end)+1);
  region.forEach(s=>s.classList.add('takeaway-target'));
  const list = $('#notesList');
  const viewport = list.getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
    list.scrollTop += rect.top - viewport.top - (list.clientHeight-rect.height)/2;
  }
  sentence.tabIndex = -1;
  sentence.focus({preventScroll:true});
  sentence.scrollIntoView({block:'center'});
  drawHeatbar();
}
$('#alphaSlider').value = settings.alpha;
const alphaText = () => { $('#alphaText').textContent = `融合权重：注视占 ${settings.alpha}%`; };
alphaText();
$('#alphaSlider').oninput = () => { settings.alpha = +$('#alphaSlider').value; alphaText(); saveSettings(); refreshAll(); };

// 中断的生成恢复为完成状态
conv.messages.forEach((m) => { if (m.status === 'streaming' || m.status === 'scoring') { m.status = 'done'; m.error = m.error || '上次生成被中断。'; } });
buildCatPanel();
renderProfile();
renderAll();
updateGazeUI();
if (!settings.model || (!sessionKey && !/localhost|127\.0\.0\.1/.test(settings.base))) setTimeout(openSettings, 300);
window.__gh = { conv, settings, profile, computeDisplay, segment, splitSentences, getConv: () => conv };
