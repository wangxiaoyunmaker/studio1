/* Choose and render one coherent semantic span without changing the answer text. */
(() => {
  const commonWords = new Set(`的 了 和 与 及 以及 在 是 为 通过 对 将 把 从 来 也 还 而 或 并 但 因此 所以 同时 此外 首先 然后 最后 这个 这些 那些 一个 可以 可能 进行 使用 有 无 其 它 我们 你们 用户 需要 如果 当 例如 比如 the a an of and or to in for is are was were be been by on this that these those with as at from it its can may also then so however example`.split(/\s+/));
  const genericFragments = new Set('表示 意味着 说明 包括 影响 理解 分析 比较 判断 帮助 查看 考虑 检查 处理 获得 获取 推荐 建议 注意 关键 重要 推算 计算 测试 执行 设置 修改 选择 provide use help show describe include check process consider get make important relevant'.split(/\s+/));
  const qualifiers = new Set(['不', '不能', '不要', '不可', '仅', '只', '必须', '至少', '至多', '除非', '否则', 'not', 'never', 'only', 'unless', 'without', 'must']);
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
  const painted = new WeakMap();

  function wordRanges(text) {
    const words = segmenter
      ? Array.from(segmenter.segment(text)).filter(s => s.isWordLike).map(s => ({ start: s.index, end: s.index + s.segment.length, text: s.segment }))
      : [...text.matchAll(/\p{Script=Han}|[\p{L}\p{N}_]+/gu)].map(m => ({ start: m.index, end: m.index + m[0].length, text: m[0] }));
    if (words.length) return words;
    return [...text.matchAll(/[^\s]/gu)].map(m => ({ start: m.index, end: m.index + m[0].length, text: m[0] }));
  }

  function trimRange(text, start, end) {
    while (start < end && /[\s，,；;：:。！？!?]/u.test(text[start])) start++;
    while (end > start && /[\s，,；;：:。！？!?]/u.test(text[end - 1])) end--;
    return start < end ? { start, end } : null;
  }

  function contains(outer, inner) {
    return outer.start <= inner.start && outer.end >= inner.end;
  }

  function phraseRanges(text, items) {
    return items.flatMap(phrase => {
      if (typeof phrase !== 'string' || !phrase.trim()) return [];
      const value = phrase.trim();
      let at = text.indexOf(value);
      const found = [];
      while (at >= 0) {
        const end = at + value.length;
        // Do not highlight a substring cut from the middle of a Latin word.
        const leftCut = /[a-z0-9]/i.test(text[at - 1] || '') && /[a-z0-9]/i.test(value[0]);
        const rightCut = /[a-z0-9]/i.test(text[end] || '') && /[a-z0-9]/i.test(value.at(-1));
        if (!leftCut && !rightCut) {
          const range = trimRange(text, at, end);
          if (range) found.push(range);
        }
        at = text.indexOf(value, end);
      }
      return found;
    });
  }

  function clauseRanges(text) {
    const ranges = [];
    let start = 0;
    for (const match of text.matchAll(/[，,；;：:\n]/g)) {
      const at = match.index;
      // Keep decimals, times and URLs within their original expression.
      if (/\d/.test(text[at - 1] || '') && /\d/.test(text[at + 1] || '')) continue;
      if (match[0] === ':' && text.slice(at + 1, at + 3) === '//') continue;
      const range = trimRange(text, start, at);
      if (range) ranges.push(range);
      start = at + 1;
    }
    const tail = trimRange(text, start, text.length);
    if (tail) ranges.push(tail);
    return ranges.length ? ranges : [{ start: 0, end: text.length }];
  }

  function isMeaningful(text, range, authored = false) {
    const value = text.slice(range.start, range.end).trim().toLowerCase();
    if (!value || commonWords.has(value) || genericFragments.has(value) || qualifiers.has(value)) return false;
    // Avoid isolated Chinese characters or connective-only fragments.
    if (/^\p{Script=Han}$/u.test(value) || !authored && /^\p{Script=Han}{2}$/u.test(value)) return false;
    return wordRanges(value).some(word => !commonWords.has(word.text.toLowerCase()) && !qualifiers.has(word.text.toLowerCase()));
  }

  function clauseScore(text, range, question) {
    const terms = new Set(wordRanges(question.toLowerCase()).map(w => w.text).filter(w => !commonWords.has(w)));
    const content = wordRanges(text.slice(range.start, range.end).toLowerCase()).filter(w => !commonWords.has(w.text));
    const matches = content.filter(w => terms.has(w.text)).length;
    const context = text.slice(range.start, range.end);
    const isConditional = /^(?:如果|若|当|除非|假如|由于|因为|if\b|when\b|unless\b|because\b)/i.test(context);
    return matches * 2 + Math.min(content.length, 8) * 0.25 - (isConditional ? 1 : 0);
  }

  function preferWholeQualifier(text, core, clause) {
    const before = text.slice(clause.start, core.start);
    const zh = before.match(/(?:不要|不能|不得|不可|不应|不建议|不需要|不允许|不超过|不支持|不适合|不会|避免|只有|仅限|仅|必须|至少|至多|并非|没有|无法)[^，,；;：:。！？!?\s]{0,16}$/u);
    const en = before.match(/\b(?:do not|does not|not|never|only|unless|without|must)(?:\s+[a-z0-9]+){0,6}\s*$/i);
    const qualifier = zh || en;
    return qualifier ? { start: clause.start + qualifier.index, end: core.end } : core;
  }

  function rangeFor(text, { phrases = [], hints = [], question = '' } = {}) {
    if (!text.trim()) return null;
    const clauses = clauseRanges(text);
    const rawModel = phraseRanges(text, phrases);
    const model = rawModel.filter(range => isMeaningful(text, range));
    const authored = phraseRanges(text, hints).filter(range => isMeaningful(text, range, true));
    const isCompact = range => range.end - range.start <= Math.max(8, text.length * 0.45);
    const modelAnchor = rawModel.find(range => !commonWords.has(text.slice(range.start, range.end).toLowerCase()));
    let core;
    if (modelAnchor) {
      // Old isolated words are useful as locations, but must expand into their own coherent phrase or clause.
      core = model.find(range => contains(range, modelAnchor) && isCompact(range))
        || authored.find(range => contains(range, modelAnchor) && isCompact(range));
      if (!core) {
        const overlapping = clauses.filter(range => range.start < modelAnchor.end && range.end > modelAnchor.start);
        core = overlapping.length ? { start: overlapping[0].start, end: overlapping.at(-1).end } : modelAnchor;
      }
    } else {
      core = authored.find(isCompact);
    }
    if (core) {
      const enclosing = authored.find(range => contains(range, core) && isCompact(range));
      if (enclosing) core = enclosing;
    } else {
      // Without a reliable phrase, preserve a complete meaningful clause instead of guessing disconnected words.
      core = [...clauses].sort((a, b) => clauseScore(text, b, question) - clauseScore(text, a, question) || a.start - b.start)[0];
    }
    const first = clauses.findIndex(range => range.end > core.start);
    const last = clauses.findLastIndex(range => range.start < core.end);
    const left = Math.max(0, first), right = Math.max(left, last);
    const clause = { start: Math.min(core.start, clauses[left].start), end: Math.max(core.end, clauses[right].end) };
    core = preferWholeQualifier(text, core, clause);
    // Prefer a complete model quote which contains the anchored words. Existing two-part annotations are supported.
    const detail = model.filter(range => contains(range, core) && contains(clause, range))
      .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    if (detail && wordRanges(text.slice(detail.start, detail.end)).filter(word => !commonWords.has(word.text.toLowerCase())).length >= 3) return detail;
    // A standalone label before a colon is not enough to communicate the actual point.
    if (left === right && right + 1 < clauses.length && /^[：:]/.test(text.slice(clause.end, clauses[right + 1].start))) {
      return { start: clause.start, end: clauses[right + 1].end };
    }
    return clause;
  }

  function clearFragments(span) {
    const parents = new Set();
    span.querySelectorAll('mark.reading-fragment').forEach(mark => {
      parents.add(mark.parentNode);
      mark.replaceWith(document.createTextNode(mark.textContent));
    });
    parents.forEach(parent => parent.normalize());
  }

  function paint(span, range) {
    const key = JSON.stringify([span.textContent, range]);
    if (painted.get(span) === key) return;
    clearFragments(span);
    delete span.dataset.readingFull;
    if (range && range.start < range.end) {
      // Split only text nodes. Inline Markdown elements, selection offsets and sentence IDs stay intact.
      const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      let offset = 0;
      for (const node of nodes) {
        const value = node.textContent;
        const start = offset;
        offset += value.length;
        const from = Math.max(0, range.start - start);
        const to = Math.min(value.length, range.end - start);
        if (from >= to) continue;
        const fragment = document.createDocumentFragment();
        if (from > 0) fragment.append(document.createTextNode(value.slice(0, from)));
        const mark = document.createElement('mark');
        mark.className = 'reading-fragment';
        mark.textContent = value.slice(from, to);
        fragment.append(mark);
        if (to < value.length) fragment.append(document.createTextNode(value.slice(to)));
        node.replaceWith(fragment);
      }
    }
    painted.set(span, key);
  }

  window.GazeReadingCoverage = { rangeFor, paint };
})();
