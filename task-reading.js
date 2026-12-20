/* Select a small, task-relevant set of reading cues for one answer. */
(() => {
  const DENSITIES = {
    brief: { name: '精简', normal: 0.06, focused: 0.16 },
    light: { name: '较少', normal: 0.16, focused: 0.36 },
    standard: { name: '适中', normal: 0.26, focused: 0.56 },
    detailed: { name: '较多', normal: 0.40, focused: 0.78 },
    more: { name: '更多', normal: 0.60, focused: 1 },
  };
  const stopTerms = new Set('如何 怎么 什么 哪些 可以 是否 需要 一个 一下 关于 帮我 我的 请问 以及 然后 因此 这些 那些 the and for with how what why you your can this that'.split(' '));
  const genericHeading = /^(?:总结|结语|结论|简介|概述|建议|注意事项|其他|举例|示例|例子|补充信息|答案|推荐|具体步骤|注意|summary|conclusion|overview|example|recommendations?)$/i;

  function normalizeDensity(value, fallback = 'brief') {
    return Object.hasOwn(DENSITIES, value) ? value : fallback;
  }

  function normalizeFacets(values) {
    if (!Array.isArray(values)) return [];
    return [...new Set(values.filter(value => typeof value === 'string').map(value => value.trim())
      .filter(value => value && value.length <= 24 && !genericHeading.test(value)))].slice(0, 4);
  }

  function visibleText(sentence) {
    if (sentence.type === 'code' || sentence.type === 'table') return sentence.text;
    return sentence.text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1').replace(/\*\*/g, '');
  }
  function authoredHints(sentence) {
    if (sentence.type !== 'text' && sentence.type !== 'heading') return [];
    return [...sentence.text.matchAll(/\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/g)]
      .map(match => match[1] || match[2] || match[3]);
  }
  function terms(text) {
    const result = new Set();
    for (const run of (text || '').toLowerCase().match(/[a-z0-9]{3,}|[\u3400-\u9fff]+/g) || []) {
      if (/[\u3400-\u9fff]/.test(run)) {
        for (let i = 0; i + 1 < run.length; i++) {
          const word = run.slice(i, i + 2);
          if (!stopTerms.has(word)) result.add(word);
        }
      } else if (!stopTerms.has(run)) result.add(run);
    }
    return result;
  }
  function overlap(a, b) {
    let count = 0;
    for (const term of a) if (b.has(term)) count++;
    return count;
  }
  function similar(a, b) {
    if (!a.size || !b.size) return false;
    const common = overlap(a, b);
    return common / (a.size + b.size - common) >= 0.72;
  }
  function cleanHeading(text) {
    return text.trim().replace(/^(?:[一二三四五六七八九十]+、|\d+[.、)）]\s*)/, '')
      .replace(/[:：。！？!?]$/, '').trim();
  }
  function headingTopics(msg, seg) {
    if (msg.intent !== 'compare') return [];
    const labels = [];
    for (const sentence of seg.sents) {
      if (sentence.type === 'heading') labels.push(cleanHeading(visibleText(sentence)));
      else {
        const lead = sentence.text.match(/^\s*(?:\*\*([^*]+)\*\*|__([^_]+)__)[：:]?/);
        if (lead) labels.push(cleanHeading(lead[1] || lead[2]));
      }
    }
    return normalizeFacets(labels.filter(label => label.length <= 16));
  }
  function sequenceHeading(text) {
    const match = text.match(/^(?:第[零一二三四五六七八九十百两\d]+(天|周|月|阶段|步)|(?:day|week|step|phase)\s+\d+)/i);
    if (!match) return null;
    return { label: match[0], kind: (match[1] || match[0].split(/\s/)[0]).toLowerCase() };
  }

  function sectionGroups(seg) {
    const groups = new Map();
    let group = null;
    for (const block of seg.blocks || []) {
      const ids = block.type === 'list' ? block.items.flatMap(item => item.ids) : block.ids;
      if (!ids?.length) continue;
      const first = seg.sents[ids[0]];
      const title = visibleText(first).trim();
      const sequence = sequenceHeading(title);
      const standaloneBold = block.type === 'p' && ids.length === 1 &&
        /^\s*(?:\*\*[^*]+\*\*|__[^_]+__)\s*$/.test(first.text) && title.length <= 60 && !/[。！？.!?]$/.test(title);
      const plainSequence = sequence && /^(?:[\s:：、—–-]|$)/.test(title.slice(sequence.label.length));
      const heading = first.type === 'heading' || standaloneBold || (block.type === 'p' && ids.length === 1 && plainSequence && title.length <= 60);
      if (heading) {
        group = { id: ids[0], sequence };
        groups.set(ids[0], { ...group, heading: true });
      } else if (group) {
        for (const id of ids) groups.set(id, group);
      }
    }
    return groups;
  }

  function prepare(msg, seg, question = '') {
    const goal = typeof msg.taskGoal === 'string' && msg.taskGoal.trim() ? msg.taskGoal.trim() : question;
    const modelFacets = normalizeFacets(msg.taskFacets);
    const facets = modelFacets.length ? modelFacets : headingTopics(msg, seg);
    const queryTerms = terms(question + ' ' + goal);
    const items = [];
    const groups = sectionGroups(seg);
    let sectionFacet = null;
    seg.sents.forEach((sentence, i) => {
      const score = msg.scores?.[i];
      const group = groups.get(i);
      const text = visibleText(sentence);
      const hints = authoredHints(sentence);
      if (sentence.type === 'heading') sectionFacet = facets.find(facet => cleanHeading(text) === facet) || null;
      if (!score || !['answer', 'example', 'supplement'].includes(score.cat) || !text.trim()) return;
      const sentenceTerms = terms(text);
      const match = Math.min(overlap(queryTerms, sentenceTerms) / Math.max(2, Math.min(queryTerms.size, 8)), 1);
      const stated = Number.isFinite(score.taskPriority) ? Math.max(0, Math.min(1, score.taskPriority)) : null;
      const importance = Number.isFinite(score.score) ? score.score : 0;
      const actionable = /优先|推荐|适合|取舍|相比|必须|避免|取决于|差异|只有|除非|不建议|如果|不要|关键|choose|prioriti[sz]e|recommend|trade.off|must|avoid|only if|depends on/i.test(text);
      // Historical replies have no separate task score. Re-use their existing importance with query and action cues.
      const priority = stated != null
        ? 0.72 * stated + 0.20 * importance + 0.08 * match
        : 0.78 * importance + 0.16 * match + (actionable ? 0.06 : 0);
      const assigned = Array.isArray(score.facets) ? score.facets.filter(facet => facets.includes(facet)) : [];
      const literal = facets.filter(facet => text.toLowerCase().includes(facet.toLowerCase()));
      const facetNames = [...new Set([...assigned, ...literal, ...(sectionFacet ? [sectionFacet] : [])])];
      const claim = typeof score.taskKey === 'string' ? score.taskKey.trim().toLowerCase() : '';
      const phrases = Array.isArray(score.phrases) ? score.phrases : [];
      items.push({ i, cat: score.cat, type: sentence.type, text, hints, phrases, facets: facetNames,
        importance, stated, priority, claim, terms: sentenceTerms, group });
    });
    return { goal, facets, items, question };
  }

  // Immediate annotations are available even while the model is still refining its scores.
  function quickScores(msg, seg, question) {
    const query = terms(question + ' ' + (msg.taskGoal || ''));
    const facets = normalizeFacets(msg.taskFacets);
    let section = 'answer';
    let sectionFacet = null;
    let position = 0;
    return seg.sents.map(sentence => {
      const text = visibleText(sentence).trim();
      const matches = overlap(query, terms(text));
      const relevance = Math.min(1, matches / Math.max(2, Math.min(query.size, 6)));
      if (sentence.type === 'heading') {
        const title = cleanHeading(text);
        section = /^(?:例子|示例|实例|案例|举例|example|case study)/i.test(title) ? 'example'
          : /^(?:背景|补充|延伸|拓展|额外|background|further reading)/i.test(title) && !question.includes(title) ? 'supplement' : 'answer';
        sectionFacet = facets.find(facet => title.toLowerCase().includes(facet.toLowerCase())) || null;
        return { cat: 'none', score: 0, taskPriority: 0, phrases: [], facets: [] };
      }
      const index = position++;
      const example = /^(?:例如|比如|举例|假设|For example|For instance|e\.g\.)/i.test(text);
      const additional = /^(?:补充|此外|顺带|延伸阅读|作为背景|另外值得了解|as background|additionally)/i.test(text);
      const actionable = /优先|推荐|适合|取舍|相比|必须|避免|取决于|差异|只有|除非|不建议|至少|不要|关键|应当|建议|choose|recommend|must|avoid|depends on|at least/i.test(text);
      const meaningful = text.length >= 8 && !/^(?:当然|好的|没问题|希望这|如果你还|如果您还|欢迎继续|Sure|Hope this|Let me know)[，,。！!：:\s]/i.test(text);
      const direct = meaningful && !example && !additional && section === 'answer';
      const cat = !meaningful ? 'none' : example ? 'example' : additional && relevance < 0.65 ? 'supplement' : section;
      let priority = meaningful ? 0.45 + 0.28 * relevance + (actionable ? 0.19 : 0) + (index === 0 && direct ? 0.27 : index === 1 && direct ? 0.12 : 0) : 0;
      if (cat === 'answer' && direct) priority += relevance > 0 ? 0.08 : 0.02;
      const tagged = facets.filter(facet => text.toLowerCase().includes(facet.toLowerCase()));
      const facetNames = [...new Set([...tagged, ...(sectionFacet ? [sectionFacet] : [])])];
      return { cat, score: Math.min(1, priority + 0.12), taskPriority: Math.min(0.96, priority), phrases: [], facets: facetNames };
    });
  }

  function sameClaim(a, b) {
    if (a.group?.sequence && b.group?.sequence && a.group.id !== b.group.id &&
        a.group.sequence.kind === b.group.sequence.kind) return false;
    if (a.text === b.text) return true;
    if (a.claim && b.claim) return a.claim === b.claim;
    // Similar wording with different quantitative values can describe different options.
    const numbers = text => (text.match(/\d+(?:[.,]\d+)?/g) || []).join('|');
    return numbers(a.text) === numbers(b.text) && similar(a.terms, b.terms);
  }

  function parallelSequence(candidates, question) {
    const kinds = new Map();
    for (const item of candidates) {
      if (!item.group?.sequence) continue;
      const kind = item.group.sequence.kind;
      if (!kinds.has(kind)) kinds.set(kind, new Set());
      kinds.get(kind).add(item.group.id);
    }
    const repeated = [...kinds].find(([, ids]) => ids.size >= 3);
    if (!repeated) return null;
    const requested = String(question || '').match(/第[零一二三四五六七八九十百两\d]+(?:天|周|月|阶段|步)|(?:day|week|step|phase)\s+\d+/gi) || [];
    // A question targeting a particular day or step should keep its task ranking.
    if (new Set(requested).size === 1) return null;
    return repeated[0];
  }

  function coverageOrder(items, sequence) {
    const remaining = items.slice();
    const counts = new Map();
    const result = [];
    // For a complete parallel plan, reserve one relevant cue per section before
    // returning to any section. This also makes the lowest density cover the plan.
    if (sequence) {
      for (const item of items) {
        if (item.group?.sequence?.kind !== sequence || counts.has(item.group.id)) continue;
        result.push(item);
        counts.set(item.group.id, 1);
      }
      const representatives = new Set(result.map(item => item.i));
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (representatives.has(remaining[i].i)) remaining.splice(i, 1);
      }
    }
    while (remaining.length) {
      let best = 0;
      let bestScore = -Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const item = remaining[i];
        const used = counts.get(item.group?.id) || 0;
        const parallel = sequence && item.group?.sequence?.kind === sequence;
        const score = item.strength - used * (parallel ? 1 : item.group && !item.group.sequence ? 0.16 : 0);
        if (score > bestScore) { best = i; bestScore = score; }
      }
      const [item] = remaining.splice(best, 1);
      result.push(item);
      if (item.group) counts.set(item.group.id, (counts.get(item.group.id) || 0) + 1);
    }
    return result;
  }

  function select(context, { density = 'brief', category = null, facet = null } = {}) {
    const focused = !!(category || facet);
    const level = DENSITIES[normalizeDensity(density)];
    const candidates = context.items.filter(item => {
      if (item.type === 'heading' || item.group?.heading) return false;
      if (category && item.cat !== category) return false;
      if (facet && !item.facets.includes(facet)) return false;
      return focused || (item.cat === 'answer' && item.type === 'text');
    }).map(item => ({
      ...item,
      strength: Math.min(item.priority, (item.stated ?? item.importance) + 0.03),
    })).sort((a, b) => b.strength - a.strength || b.importance - a.importance || a.i - b.i);

    // Build the ranked, deduplicated pool once before applying the density.
    // The relevance floor excludes weak matches; the slider controls coverage even
    // when the model assigns nearly identical scores to many sentences.
    const strongest = candidates[0]?.strength ?? 0;
    const threshold = Math.max(focused ? 0.38 : 0.50, strongest - (focused ? 0.48 : 0.38));
    const sequence = parallelSequence(candidates, context.question);
    const eligible = [];
    for (const item of candidates) {
      const parallel = sequence && item.group?.sequence?.kind === sequence;
      // Each day or step in a full plan can be relevant even if another section
      // received a much higher model score. Keep an absolute quality floor.
      const floor = parallel ? (focused ? 0.38 : 0.43) : threshold;
      if (item.strength < floor) continue;
      if (eligible.some(other => sameClaim(item, other))) continue;
      const range = window.GazeReadingCoverage.rangeFor(item.text, {
        phrases: item.phrases, hints: item.hints, question: context.question,
      });
      const length = range ? range.end - range.start : 0;
      if (!length) continue;
      eligible.push({ ...item, range, length });
    }
    const fraction = focused ? level.focused : level.normal;
    const base = sequence ? new Set(eligible.filter(item => item.group?.sequence?.kind === sequence)
      .map(item => item.group.id)).size : 0;
    const count = eligible.length ? Math.min(eligible.length,
      Math.max(1, base + Math.ceil((eligible.length - base) * fraction))) : 0;
    const chosen = coverageOrder(eligible, sequence).slice(0, count);
    const used = chosen.reduce((sum, item) => sum + item.length, 0);
    return { selected: chosen, used, threshold };
  }

  window.GazeTaskReading = { DENSITIES, normalizeDensity, normalizeFacets, prepare, quickScores, select };
})();
