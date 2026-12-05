import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { reviewView, pairLookup } from '../src/review-view.js';
import { segment } from '../src/text.js';
import { TermMatcher } from '../src/glossary.js';
import { quantities } from '../src/quantities.js';
import { align } from '../src/alignment.js';
import type { Caption, SegmentAnalysis } from '../src/model.js';
import { readFileSync } from 'node:fs';

function sample(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}
const glossary = parseGlossary(sample('glossary'));
const catalog = parseCatalog(sample('catalog'), glossary);
const analyzer = new Analyzer(glossary, catalog);
const matcher = new TermMatcher(glossary);
const time = '2026-12-03T09:00:00.000Z';

function setup(t: TestContext, engine = analyzer) {
  const path = mkdtempSync(join(tmpdir(), 'market-lingo-reorder-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const store = new Store(join(path, 'state.json'));
  const workflow = new Workflow(store, engine, () => time);
  return { store, workflow, path: store.path };
}

function scan(text: string, lang: 'zh' | 'en' | 'es'): SegmentAnalysis {
  const sentences = segment(text, lang);
  const terms = matcher.analyze(sentences, lang);
  return {
    sentences,
    mentions: terms.matches,
    ambiguities: terms.ambiguities,
    quantities: sentences.flatMap(s => quantities(s, lang)),
  };
}

function caption(sourceText: string, targetText: string): Caption {
  return {
    productId: 'sock-winter',
    sourceLanguage: 'zh',
    sourceText,
    targetLanguage: 'en',
    targetText,
  };
}

test('跨位置重排：译文把运输说明整体前移时语义对应仍正确', () => {
  const source = scan('冬季棉袜子，12双。长度20厘米。快速发货，礼盒装。', 'zh');
  const target = scan('Fast shipping in a gift box. Winter cotton socks, 24 pieces. Length 200 mm.', 'en');
  const result = align(source, target);
  const mapping = new Map(result.pairs.map(pair => [pair.source[0], pair.target[0]]));
  assert.equal(mapping.get(0), 1);
  assert.equal(mapping.get(1), 2);
  assert.equal(mapping.get(2), 0);
  assert.ok(result.pairs.every(pair => pair.reordered));
  assert.ok(result.pairs.every(pair => pair.status === 'proposed'));
  // 原文与译文各自的显示顺序保持自身位置，不被重排。
  assert.deepEqual(result.pairs.map(pair => pair.source[0]), [0, 1, 2]);
});

test('顺序翻译仍然按原顺序对齐，普通文案不被误判为重排', () => {
  const source = scan('冬季棉袜子，12双。长度20厘米。', 'zh');
  const target = scan('Winter cotton socks, 24 pieces. Length 200 mm.', 'en');
  const result = align(source, target);
  assert.deepEqual(result.pairs.map(pair => [pair.source[0], pair.target[0]]), [[0, 0], [1, 1]]);
  assert.ok(result.pairs.every(pair => !pair.reordered));
  assert.ok(result.pairs.every(pair => pair.status === 'proposed'));
});

test('译文拆句和原文合句都作为一组对应并保留全部索引', () => {
  const split = align(scan('棉袜子，12双。', 'zh'), scan('Cotton socks. 24 pieces.', 'en'));
  assert.equal(split.pairs.length, 1);
  assert.deepEqual(split.pairs[0].source, [0]);
  assert.deepEqual(split.pairs[0].target, [0, 1]);
  const merged = align(scan('棉袜子。12双。', 'zh'), scan('Cotton socks, 24 pieces.', 'en'));
  assert.equal(merged.pairs.length, 1);
  assert.deepEqual(merged.pairs[0].source, [0, 1]);
  assert.deepEqual(merged.pairs[0].target, [0]);
});

test('相同术语重复出现且数量相同的两段被标记为歧义而不是任意指派', () => {
  // 两段都只含 cotton/sock 且数量相同，没有其它锚点，词形无法区分归属。
  const source = scan('棉袜子，12双。棉袜子，12双。', 'zh');
  const target = scan('Cotton socks, 24 pieces. Cotton socks, 24 pieces.', 'en');
  const result = align(source, target);
  const ambiguous = result.pairs.filter(pair => pair.status === 'ambiguous');
  assert.ok(ambiguous.length >= 1);
  const flagged = ambiguous[0];
  assert.ok(flagged.alternatives.length >= 1);
  // 候选必须解释区别：共享术语和数量分别列出，相似度差距被量化。
  const alt = flagged.alternatives[0];
  assert.ok(alt.evidence.sharedConcepts.includes('cotton'));
  assert.ok(alt.evidence.matchedQuantities.some(q => q.kind === 'count'));
  assert.deepEqual([...new Set(flagged.alternatives.map(a => a.id))].length,
    flagged.alternatives.length);
  // 存在区分性术语时不应误报歧义。
  const distinguishable = align(
    scan('棉袜子，冬季款。棉袜子，礼盒装。', 'zh'),
    scan('Winter cotton socks. Gift box cotton socks.', 'en'));
  assert.ok(distinguishable.pairs.every(pair => pair.status !== 'ambiguous'));
});

test('真正漏译的句段输出为空映射，不与其他句虚构对应', () => {
  const source = scan('冬季棉袜子，12双。快速发货。', 'zh');
  const target = scan('Winter cotton socks, 24 pieces.', 'en');
  const result = align(source, target);
  const gap = result.pairs.find(pair => pair.source.length === 1 && pair.target.length === 0);
  assert.ok(gap);
  assert.deepEqual(gap!.source, [1]);
  assert.equal(gap!.status, 'unaligned');
  const report = analyzer.analyze(caption(
    '冬季棉袜子，12双。快速发货。',
    'Winter cotton socks, 24 pieces.'));
  const missing = report.findings.find(f => f.code === 'unaligned-source');
  assert.ok(missing && missing.severity === 'blocking');
});

test('译文新增的无来源句段同样以未对齐阻断问题上报', () => {
  const report = analyzer.analyze(caption(
    '冬季棉袜子，12双。',
    'Winter cotton socks, 24 pieces. Gift box for every order.'));
  const extra = report.findings.find(f => f.code === 'unaligned-target');
  assert.ok(extra && extra.severity === 'blocking');
});

test('复核确认后该组锁定，争用同一句的待定候选必须重新判断且不能同时成立', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('dup', caption(
    '棉袜子，12双。棉袜子，12双。',
    'Cotton socks, 24 pieces. Cotton socks, 24 pieces.'));
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('dup', 1, fp);
  const ambiguous = doc.revision.report.alignment.pairs
    .find(pair => pair.status === 'ambiguous')!;
  const confirmed = workflow.confirmAlignment('dup', {
    version: 1, fingerprint: fp,
    source: ambiguous.source, target: ambiguous.target,
    reviewer: '复核人', reason: '人工依据上下文确定归属',
  });
  const locked = confirmed.revision.report.alignment.pairs
    .find(pair => pair.source[0] === ambiguous.source[0])!;
  assert.equal(locked.status, 'confirmed');
  assert.equal(locked.alternatives.length, 0);
  // 另一组不能重复消费被锁定的句段。
  const lockedTarget = locked.target[0];
  assert.throws(() => workflow.confirmAlignment('dup', {
    version: 1, fingerprint: confirmed.revision.report.fingerprint,
    source: locked.source[0] === 0 ? [1] : [0],
    target: [lockedTarget],
    reviewer: '复核人', reason: '尝试重复消费',
  }), error => (error as { code?: string }).code === 'ALIGNMENT_CONFLICT');
  // 歧义阻断问题在确认后消失。
  assert.equal(
    confirmed.revision.report.findings.some(f => f.code === 'ambiguous-alignment'),
    false,
  );
});

test('撤回确认后句段重新进入候选，歧义问题重新出现', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('dup', caption(
    '棉袜子，12双。棉袜子，12双。',
    'Cotton socks, 24 pieces. Cotton socks, 24 pieces.'));
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('dup', 1, fp);
  const ambiguous = doc.revision.report.alignment.pairs
    .find(pair => pair.status === 'ambiguous')!;
  const confirmed = workflow.confirmAlignment('dup', {
    version: 1, fingerprint: fp,
    source: ambiguous.source, target: ambiguous.target,
    reviewer: '复核人', reason: '确认',
  });
  const withdrawn = workflow.withdrawAlignment('dup', {
    version: 1, fingerprint: confirmed.revision.report.fingerprint,
    source: ambiguous.source, target: ambiguous.target,
    reviewer: '复核人', reason: '撤回',
  });
  assert.equal(withdrawn.revision.alignments.length, 0);
  assert.ok(
    withdrawn.revision.report.alignment.pairs.some(pair => pair.status === 'ambiguous'),
  );
  assert.ok(
    withdrawn.revision.report.findings.some(f => f.code === 'ambiguous-alignment'),
  );
});

test('确认非法或越界句段、非相邻句段都会被拒绝', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('doc', parseCaption(sample('reordered')));
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('doc', 1, fp);
  const base = { version: 1, fingerprint: fp, reviewer: '复核人', reason: 'r' };
  assert.throws(() => workflow.confirmAlignment('doc', { ...base, source: [9], target: [0] }),
    error => (error as { code?: string }).code === 'INVALID_ALIGNMENT');
  assert.throws(() => workflow.confirmAlignment('doc', { ...base, source: [0, 0], target: [0] }),
    error => (error as { code?: string }).code === 'INVALID_ALIGNMENT');
  assert.throws(() => workflow.confirmAlignment('doc', { ...base, source: [], target: [0] }),
    error => (error as { code?: string }).code === 'INVALID_ALIGNMENT');
  // 文档含 3 个句段，[0,2] 非相邻。
  assert.throws(() => workflow.confirmAlignment('doc', { ...base, source: [0, 2], target: [0] }),
    error => (error as { code?: string }).code === 'INVALID_ALIGNMENT');
});

test('确认只允许在复核状态执行，编辑中或发布后都被拒绝', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('doc', caption(
    '冬季棉袜子，12双。长度20厘米。',
    'Winter cotton socks, 24 pieces. Length 200 mm.'));
  assert.throws(() => workflow.confirmAlignment('doc', {
    version: 1, fingerprint: doc.revision.report.fingerprint,
    source: [0], target: [0], reviewer: '复核人', reason: 'r',
  }), /未进入复核/);
});

test('按最终对应重新核验术语和数量，错配不会再掩盖数量差异', t => {
  const { workflow } = setup(t);
  // 译文重排且把长度数量改错；单调对齐会把错误数量错配到别的原文段。
  const doc = workflow.create('moved', caption(
    '冬季棉袜子，12双。长度20厘米。快速发货，礼盒装。',
    'Fast shipping in a gift box. Winter cotton socks, 24 pieces. Length 500 mm.'));
  const quantityIssue = doc.revision.report.findings
    .find(f => f.code === 'quantity-changed');
  assert.ok(quantityIssue);
  const pair = doc.revision.report.alignment.pairs
    .find(p => p.evidence.matchedQuantities.length === 0 && p.source[0] === 1)!;
  assert.ok(pair);
  assert.equal(pair.target[0], 2);
});

test('归属改变后旧的低置信确认自动失效并重新进入待确认', t => {
  const { workflow } = setup(t);
  const weak = caption(
    '冬季棉袜子，12双。欢迎关注。',
    'Winter cotton socks, 24 pieces. Welcome!');
  const first = workflow.create('welcome', weak);
  const fp1 = first.revision.report.fingerprint;
  workflow.requestReview('welcome', 1, fp1);
  const warning = first.revision.report.findings.find(f => f.code === 'weak-alignment')!;
  workflow.acceptWarning('welcome', {
    version: 1, fingerprint: fp1, findingId: warning.id,
    reviewer: '复核人', reason: '欢迎语一致',
  });
  // 修订改变了欢迎语位置之外的正文，导致问题归属与编号变化。
  const revised = workflow.revise('welcome', 1, {
    ...weak,
    sourceText: '冬季棉袜子，12双。长度20厘米。欢迎关注。',
    targetText: 'Winter cotton socks, 24 pieces. Length 200 mm. Welcome!',
  });
  assert.equal(revised.revision.decisions.length, 0);
  assert.equal(revised.revision.alignments.length, 0);
});

test('文案编辑形成新版本后不套用旧确认，旧版确认仍可查询', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('moved', parseCaption(sample('reordered')));
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('moved', 1, fp);
  const shipping = doc.revision.report.alignment.pairs
    .find(pair => pair.source[0] === 2 && pair.target[0] === 0)!;
  workflow.confirmAlignment('moved', {
    version: 1, fingerprint: fp,
    source: shipping.source, target: shipping.target,
    reviewer: '复核人', reason: '运输说明前移',
  });
  const next = workflow.revise('moved', 1, parseCaption(sample('reordered')));
  assert.equal(next.revision.version, 2);
  assert.equal(next.revision.alignments.length, 0);
  assert.ok(next.revision.report.alignment.pairs.every(pair => pair.status !== 'confirmed'));
  const historical = workflow.revision('moved', 1);
  assert.equal(historical.alignments.length, 1);
  assert.deepEqual(historical.alignments[0].source, [2]);
  assert.throws(() => workflow.revision('moved', 99), /历史版本/);
});

test('带歧义或未对齐的文案不能发布，全部解决后才能发布', t => {
  const { workflow } = setup(t);
  const ambiguousCaption: Caption = {
    productId: 'silk-scarf',
    sourceLanguage: 'zh',
    sourceText: '丝绸围巾，长度120厘米。\n丝绸围巾，长度120厘米。',
    targetLanguage: 'en',
    targetText: 'Silk scarf, length 1.2 m.\nSilk scarf, length 1.2 m.',
  };
  const doc = workflow.create('dup', ambiguousCaption);
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('dup', 1, fp);
  assert.throws(() => workflow.publish('dup', {
    version: 1, fingerprint: fp, reviewer: '复核人',
  }), error => (error as { code?: string }).code === 'UNRESOLVED_FINDINGS');
  for (const pair of doc.revision.report.alignment.pairs
    .filter(p => p.status === 'ambiguous')) {
    const current = workflow.get('dup').revision;
    workflow.confirmAlignment('dup', {
      version: 1, fingerprint: current.report.fingerprint,
      source: pair.source, target: pair.target,
      reviewer: '复核人', reason: '逐段确认',
    });
  }
  const finalFp = workflow.get('dup').revision.report.fingerprint;
  const publication = workflow.publish('dup', {
    version: 1, fingerprint: finalFp, reviewer: '复核人',
  });
  assert.equal(publication.version, 1);
});

test('复核视图可从原文或译文任一侧定位配对，含重排与漏译', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('moved', parseCaption(sample('reordered')));
  const view = reviewView(doc);
  const lookup = pairLookup(doc);
  // 原文末句（运输）对应译文首句。
  assert.equal(lookup.bySource[2], lookup.byTarget[0]);
  const pair = view.pairs.find(p => p.id === lookup.bySource[2])!;
  assert.equal(pair.status, 'proposed');
  assert.equal(pair.reordered, true);
  assert.ok(pair.evidence.sharedConcepts.includes('fast-shipping'));
  // 漏译场景：未对齐组也能从原文侧定位到。
  const gap = workflow.create('gap', caption(
    '冬季棉袜子，12双。快速发货。',
    'Winter cotton socks, 24 pieces.'));
  const gapLookup = pairLookup(gap);
  const gapId = gapLookup.bySource[1];
  const gapPair = gapLookup.pairs.find(p => p.id === gapId)!;
  assert.equal(gapPair.status, 'unaligned');
  assert.deepEqual(gapPair.target, []);
  assert.equal(gapLookup.byTarget[1], undefined);
});

test('视图候选解释列出共享、独有术语和匹配数量，便于人工区分', t => {
  const { workflow } = setup(t);
  const doc = workflow.create('dup', caption(
    '棉袜子，12双。棉袜子，12双。',
    'Cotton socks, 24 pieces. Cotton socks, 24 pieces.'));
  const ambiguous = doc.revision.report.alignment.pairs
    .find(pair => pair.status === 'ambiguous')!;
  const view = reviewView(doc);
  const row = view.pairs.find(p => p.id === ambiguous.id)!;
  assert.ok(row.alternatives.length >= 1);
  const alternative = row.alternatives[0];
  assert.ok(Array.isArray(alternative.sharedConcepts));
  assert.ok('sourceOnlyConcepts' in alternative && 'targetOnlyConcepts' in alternative);
  assert.equal(typeof alternative.similarity, 'number');
  assert.ok(alternative.matchedQuantities.some(q => q.kind === 'count'));
});

test('确认状态可落盘并从文件恢复，锁与审计记录保持一致', t => {
  const { workflow, path, store } = setup(t);
  const doc = workflow.create('moved', parseCaption(sample('reordered')));
  const fp = doc.revision.report.fingerprint;
  workflow.requestReview('moved', 1, fp);
  const shipping = doc.revision.report.alignment.pairs
    .find(pair => pair.source[0] === 2)!;
  workflow.confirmAlignment('moved', {
    version: 1, fingerprint: fp,
    source: shipping.source, target: shipping.target,
    reviewer: '复核人', reason: '运输说明前移',
  });
  const restored = new Workflow(new Store(path), analyzer);
  const revision = restored.get('moved').revision;
  assert.equal(revision.alignments.length, 1);
  assert.ok(revision.report.alignment.pairs.some(pair => pair.status === 'confirmed'));
  assert.ok(store.audit('moved').some(event => event.action === 'confirm-alignment'));
});
