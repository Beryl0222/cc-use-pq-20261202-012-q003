import {
  type Alignment, type SegmentAnalysis, type SegmentPair, type PairAlternative,
  type PairStatus, type AlignmentConfirmation, type AlignmentEvidence,
  type Sentence, type Quantity, type QuantityEvidence, contains, fail,
} from './model.js';
import { nonPunctuationLength } from './text.js';
import { equivalent } from './quantities.js';

interface Features {
  indices: number[];
  terms: Set<string>;
  numbers: Quantity[];
  length: number;
}

interface Edge {
  source: number[];
  target: number[];
  similarity: number;
  mergePenalty: number;
  evidence: AlignmentEvidence;
}

/**
 * 低于该相似度的组合不进入候选，避免仅凭长度凑出虚构对应。
 * 阈值刻意低于 weak 线：结构相近但数量/术语不符的句段仍应成组，
 * 由 quantity-changed / weak-alignment 交复核，而不是被误判为漏译。
 */
const MIN_SIMILARITY = 0.25;
/** 低于该强度的对应视为证据不足，输出 weak-alignment 警告。 */
export const WEAK_SIMILARITY = 0.55;
/** 候选与已选组合的相似度差距不超过该值，且共享同一句段时构成争用歧义。 */
const AMBIGUITY_MARGIN = 0.08;
const AMBIGUITY_FLOOR = 0.45;
/** 单组最多拆/合的连续句段数。 */
const MAX_BLOCK = 2;
/** 每个待确认组保留的争用候选上限，用于复核界面展示区别。 */
const MAX_ALTERNATIVES = 3;

function features(analysis: SegmentAnalysis, offset: number, size: number): Features {
  const sentences = analysis.sentences.slice(offset, offset + size);
  const record: Features = {
    indices: sentences.map(s => s.index),
    terms: new Set<string>(),
    numbers: [],
    length: 0,
  };
  for (const sentence of sentences) {
    record.length += nonPunctuationLength(sentence.tokens);
    for (const item of analysis.mentions) {
      if (contains(sentence, item)) {
        record.terms.add(item.concept);
      }
    }
    for (const item of analysis.quantities) {
      if (contains(sentence, item)) {
        record.numbers.push(item);
      }
    }
  }
  return record;
}

function conceptScore(a: Set<string>, b: Set<string>): number | null {
  const all = new Set([...a, ...b]);
  if (!all.size) {
    return null;
  }
  let common = 0;
  for (const id of a) {
    if (b.has(id)) {
      common++;
    }
  }
  return common / all.size;
}

function matchedQuantities(a: Quantity[], b: Quantity[]): QuantityEvidence[] {
  const used = new Set<number>();
  const result: QuantityEvidence[] = [];
  for (const number of a) {
    const index = b.findIndex((other, i) =>
      !used.has(i) && other.kind === number.kind && equivalent(other.normalized, number.normalized));
    if (index >= 0) {
      used.add(index);
      result.push({ kind: number.kind, sourceText: number.text, targetText: b[index].text });
    }
  }
  return result;
}

function numberScore(a: Quantity[], b: Quantity[]): number | null {
  const count = Math.max(a.length, b.length);
  if (!count) {
    return null;
  }
  return matchedQuantities(a, b).length / count;
}

function lengthScore(a: Features, b: Features, ratio: number): number {
  const relative = (a.length + 1) / (b.length + 1) / ratio;
  return 1 / (1 + Math.abs(Math.log(relative)));
}

function similarityOf(source: Features, target: Features, ratio: number): number {
  if (!source.indices.length || !target.indices.length) {
    return 0;
  }
  const scores: [number | null, number][] = [
    [conceptScore(source.terms, target.terms), 0.65],
    [numberScore(source.numbers, target.numbers), 0.25],
    [lengthScore(source, target, ratio), 0.10],
  ];
  let weight = 0;
  let value = 0;
  for (const [score, factor] of scores) {
    if (score !== null) {
      weight += factor;
      value += factor * score;
    }
  }
  if (!source.terms.size && !target.terms.size && !source.numbers.length && !target.numbers.length) {
    // 长度相近本身只是弱证据，不能直接当成强语义对应。
    return 0.42 * (value / weight);
  }
  return value / weight;
}

function buildEvidence(source: Features, target: Features, score: number): AlignmentEvidence {
  const sharedConcepts: string[] = [];
  const sourceOnlyConcepts: string[] = [];
  const targetOnlyConcepts: string[] = [];
  for (const id of [...source.terms].sort()) {
    if (target.terms.has(id)) {
      sharedConcepts.push(id);
    } else {
      sourceOnlyConcepts.push(id);
    }
  }
  for (const id of [...target.terms].sort()) {
    if (!source.terms.has(id)) {
      targetOnlyConcepts.push(id);
    }
  }
  return {
    sharedConcepts,
    sourceOnlyConcepts,
    targetOnlyConcepts,
    matchedQuantities: matchedQuantities(source.numbers, target.numbers),
    sourceLength: source.length,
    targetLength: target.length,
    similarity: score,
  };
}

function totalWords(sentences: Sentence[]): number {
  return sentences.reduce((total, sentence) => total + nonPunctuationLength(sentence.tokens), 0);
}

export function pairId(source: number[], target: number[]): string {
  return 's' + source.join('-') + '/t' + target.join('-');
}

interface BlockTable {
  table: Map<string, Features>;
  blocks: number[][];
}

function blockTable(analysis: SegmentAnalysis): BlockTable {
  const table = new Map<string, Features>();
  const blocks: number[][] = [];
  const count = analysis.sentences.length;
  for (let offset = 0; offset < count; offset++) {
    const limit = Math.min(MAX_BLOCK, count - offset);
    for (let size = 1; size <= limit; size++) {
      const indices = analysis.sentences.slice(offset, offset + size).map(s => s.index);
      blocks.push(indices);
      table.set(offset + ':' + size, features(analysis, offset, size));
    }
  }
  return { table, blocks };
}

function keyOf(indices: number[]): string {
  return indices[0] + ':' + indices.length;
}

function mergePenalty(indices: number[]): number {
  return indices.length > 1 ? 0.18 : 0;
}

/**
 * 枚举两侧全部连续块（单句或相邻两句）之间的候选边。
 * 边不携带任何顺序假设，因此译文把运输说明整体前移也能被选中。
 */
function candidateEdges(
  left: BlockTable, right: BlockTable, ratio: number,
): Edge[] {
  const edges: Edge[] = [];
  for (const sourceIndices of left.blocks) {
    const sourceFeatures = left.table.get(keyOf(sourceIndices))!;
    for (const targetIndices of right.blocks) {
      const targetFeatures = right.table.get(keyOf(targetIndices))!;
      const score = similarityOf(sourceFeatures, targetFeatures, ratio);
      if (score < MIN_SIMILARITY) {
        continue;
      }
      edges.push({
        source: sourceIndices,
        target: targetIndices,
        similarity: score,
        mergePenalty: mergePenalty(sourceIndices) + mergePenalty(targetIndices),
        evidence: buildEvidence(sourceFeatures, targetFeatures, score),
      });
    }
  }
  return edges;
}

/** 一个具体出现位置只能作为一组对应的证据，争用同一句段的边互斥。 */
function conflicts(edge: Edge, usedSource: Set<number>, usedTarget: Set<number>): boolean {
  return edge.source.some(i => usedSource.has(i)) || edge.target.some(i => usedTarget.has(i));
}

function isReordered(source: number[], target: number[]): boolean {
  // 原文起始位置在前、译文起始位置反而在后（或相反），即发生了跨位置调整。
  return source[0] !== target[0];
}

function isSubset(inner: number[], outer: number[]): boolean {
  return inner.every(value => outer.includes(value));
}

/**
 * 严格包含关系只代表拆/合粒度不同，不代表另一种对应解释。
 * 例如整文 2x2 合并块包含两个 1x1 句对时，不能作为它们的争用候选。
 */
function isStrictlyContained(edge: Edge, chosen: Edge): boolean {
  const sameSource = edge.source.length === chosen.source.length
    && edge.source.every((value, index) => value === chosen.source[index]);
  const sameTarget = edge.target.length === chosen.target.length
    && edge.target.every((value, index) => value === chosen.target[index]);
  if (sameSource && sameTarget) {
    return false;
  }
  const containsChosen = isSubset(chosen.source, edge.source)
    && isSubset(chosen.target, edge.target);
  const containedByChosen = isSubset(edge.source, chosen.source)
    && isSubset(edge.target, chosen.target);
  return containsChosen || containedByChosen;
}

function alternativesFor(
  chosen: Edge, edges: Edge[],
  usedSource: Set<number>, usedTarget: Set<number>,
): PairAlternative[] {
  const alternatives: PairAlternative[] = [];
  for (const edge of edges) {
    if (edge === chosen) {
      continue;
    }
    // 只统计选择当下仍然可行的竞争边：不触碰此前已经锁定的位置。
    // 与 chosen 共享的位置此刻尚未锁定，因此属于真正的争用。
    if (conflicts(edge, usedSource, usedTarget)) {
      continue;
    }
    if (isStrictlyContained(edge, chosen)) {
      continue;
    }
    const sharesPosition =
      edge.source.some(i => chosen.source.includes(i)) ||
      edge.target.some(i => chosen.target.includes(i));
    if (!sharesPosition) {
      continue;
    }
    if (edge.similarity < AMBIGUITY_FLOOR ||
        edge.similarity + AMBIGUITY_MARGIN < chosen.similarity) {
      continue;
    }
    alternatives.push({
      id: pairId(edge.source, edge.target),
      source: [...edge.source],
      target: [...edge.target],
      similarity: edge.similarity,
      evidence: edge.evidence,
    });
  }
  alternatives.sort((a, b) => b.similarity - a.similarity
    || a.id.localeCompare(b.id));
  return alternatives.slice(0, MAX_ALTERNATIVES);
}

function validateConfirmations(
  confirmations: AlignmentConfirmation[],
  sourceCount: number, targetCount: number,
): void {
  const usedSource = new Set<number>();
  const usedTarget = new Set<number>();
  for (const confirmation of confirmations) {
    if (!confirmation.source.length || !confirmation.target.length ||
        !confirmation.source.every(i => Number.isSafeInteger(i) && i >= 0 && i < sourceCount) ||
        !confirmation.target.every(i => Number.isSafeInteger(i) && i >= 0 && i < targetCount)) {
      fail('INVALID_ALIGNMENT', '人工确认引用了不存在的句段');
    }
    for (const i of confirmation.source) {
      if (usedSource.has(i)) {
        fail('ALIGNMENT_CONFLICT', '同一句段不能被两组人工确认重复消费: 原文句段 ' + i);
      }
      usedSource.add(i);
    }
    for (const i of confirmation.target) {
      if (usedTarget.has(i)) {
        fail('ALIGNMENT_CONFLICT', '同一句段不能被两组人工确认重复消费: 译文句段 ' + i);
      }
      usedTarget.add(i);
    }
  }
}

function gapCost(feature: Features | undefined): number {
  if (!feature) {
    return 0;
  }
  return 0.10 * Math.min(5, feature.terms.size + feature.numbers.length);
}

/**
 * 非单调语义对齐：
 * 1. 人工确认的对应先锁定位置，不参与后续自动竞争；
 * 2. 在剩余句段上枚举全部连续块候选，按证据强度贪心选取互斥边；
 * 3. 与已选边争用同一句段、且相似度接近的候选保留为歧义，交给复核；
 * 4. 未被任何候选覆盖的句段按侧别输出为空映射，标记真正的漏译/增译。
 */
export function align(
  source: SegmentAnalysis,
  target: SegmentAnalysis,
  confirmations: AlignmentConfirmation[] = [],
): Alignment {
  const m = source.sentences.length;
  const n = target.sentences.length;
  if (m > 160 || n > 160) {
    fail('TOO_MANY_SENTENCES', '对齐输入超过允许的句段数量');
  }
  validateConfirmations(confirmations, m, n);
  const ratio = (totalWords(source.sentences) + 1) / (totalWords(target.sentences) + 1);
  const left = blockTable(source);
  const right = blockTable(target);
  const allEdges = candidateEdges(left, right, ratio);

  const usedSource = new Set<number>();
  const usedTarget = new Set<number>();
  const pairs: SegmentPair[] = [];
  let score = 0;

  // 人工确认优先：锁定其占用的全部位置，自动候选只能使用剩余位置。
  for (const confirmation of confirmations) {
    const sourceFeatures = features(source, confirmation.source[0], confirmation.source.length);
    const targetFeatures = features(target, confirmation.target[0], confirmation.target.length);
    const confirmedScore = similarityOf(sourceFeatures, targetFeatures, ratio);
    const edge: Edge = {
      source: [...confirmation.source],
      target: [...confirmation.target],
      similarity: confirmedScore,
      mergePenalty: mergePenalty(confirmation.source) + mergePenalty(confirmation.target),
      evidence: buildEvidence(sourceFeatures, targetFeatures, confirmedScore),
    };
    confirmation.source.forEach(i => usedSource.add(i));
    confirmation.target.forEach(i => usedTarget.add(i));
    pairs.push(toPair(edge, 'confirmed', []));
    score += 1 - confirmedScore + edge.mergePenalty;
  }

  const remaining = allEdges
    .filter(edge => !conflicts(edge, usedSource, usedTarget))
    .sort((a, b) =>
      (b.similarity - b.mergePenalty) - (a.similarity - a.mergePenalty)
      || b.similarity - a.similarity
      || a.source[0] - b.source[0]
      || a.target[0] - b.target[0]
      || pairId(a.source, a.target).localeCompare(pairId(b.source, b.target)));

  for (const edge of remaining) {
    if (conflicts(edge, usedSource, usedTarget)) {
      continue;
    }
    // 先记录争用候选，再锁定位置；备选边引用的是当前边尚未锁定的位置。
    const alternatives = alternativesFor(edge, allEdges, usedSource, usedTarget);
    edge.source.forEach(i => usedSource.add(i));
    edge.target.forEach(i => usedTarget.add(i));
    const status: PairStatus = alternatives.length ? 'ambiguous' : 'proposed';
    pairs.push(toPair(edge, status, alternatives));
    score += 1 - edge.similarity + edge.mergePenalty;
  }

  // 未覆盖句段：按侧别形成空映射，不虚构语义对应。
  for (let i = 0; i < m; i++) {
    if (!usedSource.has(i)) {
      usedSource.add(i);
      const feature = features(source, i, 1);
      const cost = 1.1 + gapCost(feature);
      score += cost;
      pairs.push({
        id: pairId([i], []),
        source: [i],
        target: [],
        similarity: 0,
        cost,
        status: 'unaligned',
        reordered: false,
        evidence: buildEvidence(feature, {
          indices: [], terms: new Set(), numbers: [], length: 0,
        }, 0),
        alternatives: [],
      });
    }
  }
  for (let j = 0; j < n; j++) {
    if (!usedTarget.has(j)) {
      usedTarget.add(j);
      const feature = features(target, j, 1);
      const cost = 1.1 + gapCost(feature);
      score += cost;
      pairs.push({
        id: pairId([], [j]),
        source: [],
        target: [j],
        similarity: 0,
        cost,
        status: 'unaligned',
        reordered: false,
        evidence: buildEvidence({
          indices: [], terms: new Set(), numbers: [], length: 0,
        }, feature, 0),
        alternatives: [],
      });
    }
  }

  // 显示顺序：原文侧按原句位置排序；纯译文空映射排在最后，译文内部仍保持自身顺序。
  pairs.sort((a, b) =>
    (a.source[0] ?? Number.MAX_SAFE_INTEGER) - (b.source[0] ?? Number.MAX_SAFE_INTEGER)
    || (a.target[0] ?? Number.MAX_SAFE_INTEGER) - (b.target[0] ?? Number.MAX_SAFE_INTEGER));
  return { pairs, score };
}

function toPair(edge: Edge, status: PairStatus, alternatives: PairAlternative[]): SegmentPair {
  return {
    id: pairId(edge.source, edge.target),
    source: [...edge.source],
    target: [...edge.target],
    similarity: edge.similarity,
    cost: 1 - edge.similarity + edge.mergePenalty,
    status,
    reordered: isReordered(edge.source, edge.target),
    evidence: edge.evidence,
    alternatives,
  };
}
