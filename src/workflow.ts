import {
  type Caption, type CaptionDocument, type DraftRevision,
  type Publication, type State, type Decision, type Finding,
  type AlignmentConfirmation,
  asId, asText, fail,
} from './model.js';
import { parseCaption } from './glossary.js';
import { Analyzer } from './analyzer.js';
import { Store } from './store.js';

type Clock = () => string;

function getDocument(state: State, id: string): CaptionDocument {
  const found = state.documents.find(document => document.id === id);
  if (!found) {
    fail('UNKNOWN_DOCUMENT', '未找到文案 ' + id);
  }
  return found;
}

function checkVersion(doc: CaptionDocument, version: number): void {
  if (!Number.isSafeInteger(version) || version !== doc.revision.version) {
    fail('STALE_VERSION', '文案已经更新，请重新读取当前版本');
  }
}

function checkFingerprint(revision: DraftRevision, fingerprint: string): void {
  if (fingerprint !== revision.report.fingerprint) {
    fail('STALE_ANALYSIS', '复核所依据的分析报告已经变化');
  }
}

function findingById(revision: DraftRevision, id: string): Finding {
  const finding = revision.report.findings.find(item => item.id === id);
  if (!finding) {
    fail('UNKNOWN_FINDING', '报告中不存在该问题');
  }
  return finding;
}

function indexArray(value: unknown, context: string, limit: number): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) {
    fail('INVALID_ALIGNMENT', context + ' 必须包含 1 至 2 个句段序号');
  }
  const indices = value.map(item => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || item >= limit) {
      fail('INVALID_ALIGNMENT', context + ' 引用了不存在的句段');
    }
    return item;
  });
  if (indices.some((item, index) => indices.indexOf(item) !== index)) {
    fail('INVALID_ALIGNMENT', context + ' 存在重复句段');
  }
  const sorted = [...indices].sort((a, b) => a - b);
  if (sorted.some((item, index) => item !== indices[index])) {
    fail('INVALID_ALIGNMENT', context + ' 必须是连续且按顺序的句段');
  }
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index] !== sorted[index - 1] + 1) {
      fail('INVALID_ALIGNMENT', context + ' 只能组合相邻句段');
    }
  }
  return indices;
}

function validateTimestamp(time: string): string {
  if (!Number.isFinite(Date.parse(time))) {
    fail('INVALID_TIME', '操作时间无效');
  }
  return new Date(time).toISOString();
}

function sameIndices(left: number[], right: unknown): boolean {
  return Array.isArray(right) && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

export interface ReviewAction {
  version: number;
  fingerprint: string;
  reviewer: string;
  reason: string;
  findingId: string;
}

export interface AlignmentAction {
  version: number;
  fingerprint: string;
  reviewer: string;
  reason: string;
  source: number[];
  target: number[];
}

export interface PublishAction {
  version: number;
  fingerprint: string;
  reviewer: string;
}

export interface ReviewSummary {
  resolutionRequired: string[];
  accepted: string[];
  ready: boolean;
}

export function summarize(revision: DraftRevision): ReviewSummary {
  const accepted: string[] = [];
  const resolutionRequired: string[] = [];
  for (const finding of revision.report.findings) {
    const decision = revision.decisions.find(d => d.findingId === finding.id);
    if (finding.severity === 'blocking' || !decision || decision.disposition !== 'accepted') {
      resolutionRequired.push(finding.id);
    } else {
      accepted.push(finding.id);
    }
  }
  return {
    resolutionRequired,
    accepted,
    ready: resolutionRequired.length === 0,
  };
}

export class Workflow {
  constructor(
    private readonly store: Store,
    private readonly analyzer: Analyzer,
    private readonly clock: Clock = () => new Date().toISOString(),
  ) {}

  private now(): string {
    return validateTimestamp(this.clock());
  }

  /**
   * 重新分析并生成修订。
   * 旧的低置信问题确认只在新报告仍存在同一问题编号时保留；
   * 归属变化（句段对应被拆开/合并/重排）会产生新的问题编号，
   * 旧确认自动失效并重新进入待确认。
   * 新版本（version 递增）不携带任何人工对齐确认，避免把旧区间套用到新文案。
   */
  private analyze(
    caption: Caption,
    version: number,
    time: string,
    previous?: DraftRevision,
    confirmations: AlignmentConfirmation[] = [],
  ): DraftRevision {
    const report = this.analyzer.analyze(caption, confirmations);
    const valid = new Set(report.findings.map(finding => finding.id));
    const decisions = previous
      ? previous.decisions.filter(decision => valid.has(decision.findingId))
      : [];
    return {
      version,
      caption,
      report,
      createdAt: time,
      decisions,
      alignments: confirmations.map(item => ({ ...item })),
    };
  }

  create(id: string, input: unknown): CaptionDocument {
    const documentId = asId(id, '文案编号');
    const caption = parseCaption(input);
    const time = this.now();
    return this.store.transact(state => {
      if (state.documents.some(doc => doc.id === documentId)) {
        fail('DUPLICATE_DOCUMENT', '文案编号已存在');
      }
      const document: CaptionDocument = {
        id: documentId,
        revision: this.analyze(caption, 1, time),
        history: [],
        publications: [],
        status: 'editing',
        updatedAt: time,
      };
      state.documents.push(document);
      return {
        output: document,
        action: 'create',
        documentId,
        version: 1,
        time,
      };
    });
  }

  get(id: string): CaptionDocument {
    return getDocument(this.store.read(), id);
  }

  list(): CaptionDocument[] {
    return this.store.read().documents;
  }

  revise(id: string, version: number, caption: unknown): CaptionDocument {
    const parsed = parseCaption(caption);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      const previous = doc.revision;
      if (parsed.productId !== previous.caption.productId ||
          parsed.sourceLanguage !== previous.caption.sourceLanguage ||
          parsed.targetLanguage !== previous.caption.targetLanguage) {
        fail('IMMUTABLE_DOCUMENT_IDENTITY', '文案所属商品和语言对不能修改');
      }
      const next = this.analyze(parsed, version + 1, time);
      doc.history.push(previous);
      doc.revision = next;
      doc.status = 'editing';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'revise',
        documentId: id,
        version: next.version,
        time,
      };
    });
  }

  requestReview(id: string, version: number, fingerprint: string): CaptionDocument {
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, version);
      checkFingerprint(doc.revision, fingerprint);
      if (doc.status !== 'editing') {
        fail('INVALID_TRANSITION', '只有编辑中的文案可以进入复核');
      }
      doc.status = 'review';
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'request-review',
        documentId: id,
        version,
        time,
      };
    });
  }

  /**
   * 人工确认一组句段对应。一个具体出现位置只能被一组对应消费：
   * 新确认与既有确认争用同一句段时直接拒绝；与待定自动候选争用时，
   * 受影响的候选在带约束的重新对齐中重新判断，不会同时成立。
   */
  confirmAlignment(id: string, action: AlignmentAction): CaptionDocument {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '当前文案未进入复核状态，无法确认对齐');
      }
      const source = indexArray(action.source, '原文句段',
        doc.revision.report.source.sentences.length);
      const target = indexArray(action.target, '译文句段',
        doc.revision.report.target.sentences.length);
      const occupiedSource = new Set<number>();
      const occupiedTarget = new Set<number>();
      for (const existing of doc.revision.alignments) {
        existing.source.forEach(i => occupiedSource.add(i));
        existing.target.forEach(i => occupiedTarget.add(i));
      }
      if (source.some(i => occupiedSource.has(i)) ||
          target.some(i => occupiedTarget.has(i))) {
        fail('ALIGNMENT_CONFLICT',
          '该句段已经被另一组确认对应占用，请先撤回原确认再重新判断');
      }
      const confirmation: AlignmentConfirmation = {
        source, target, reviewer, reason, at: time,
      };
      // 带约束重新对齐：确认位置被锁定，其余待定候选重新竞争。
      doc.revision = this.analyze(
        doc.revision.caption,
        doc.revision.version,
        time,
        doc.revision,
        [...doc.revision.alignments, confirmation],
      );
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'confirm-alignment',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  /** 撤回一组人工确认，受影响句段重新回到自动候选并重新判断。 */
  withdrawAlignment(id: string, action: AlignmentAction): CaptionDocument {
    asText(action.reviewer, '复核人', 100);
    asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '当前文案未进入复核状态，无法撤回对齐');
      }
      const source = indexArray(action.source, '原文句段',
        doc.revision.report.source.sentences.length);
      const target = indexArray(action.target, '译文句段',
        doc.revision.report.target.sentences.length);
      const remaining = doc.revision.alignments.filter(existing =>
        !(sameIndices(existing.source, source) && sameIndices(existing.target, target)));
      if (remaining.length === doc.revision.alignments.length) {
        fail('UNKNOWN_ALIGNMENT', '不存在这组人工确认对应');
      }
      doc.revision = this.analyze(
        doc.revision.caption,
        doc.revision.version,
        time,
        doc.revision,
        remaining,
      );
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'withdraw-alignment',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  acceptWarning(id: string, action: ReviewAction): CaptionDocument {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '当前文案未进入复核状态');
      }
      const finding = findingById(doc.revision, action.findingId);
      if (finding.severity === 'blocking') {
        fail('BLOCKING_FINDING', '阻断问题必须修正文案后重新分析');
      }
      if (doc.revision.decisions.some(item => item.findingId === finding.id)) {
        fail('DUPLICATE_DECISION', '此问题已经复核');
      }
      const decision: Decision = {
        findingId: finding.id,
        disposition: 'accepted',
        reviewer,
        reason,
        at: time,
      };
      doc.revision.decisions.push(decision);
      doc.updatedAt = time;
      return {
        output: doc,
        action: 'accept-warning',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  publish(id: string, action: PublishAction): Publication {
    const reviewer = asText(action.reviewer, '发布复核人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const doc = getDocument(state, id);
      checkVersion(doc, action.version);
      checkFingerprint(doc.revision, action.fingerprint);
      if (doc.status !== 'review') {
        fail('INVALID_TRANSITION', '只有复核中的文案可发布');
      }
      const current = this.analyzer.analyze(
        doc.revision.caption, doc.revision.alignments);
      if (current.fingerprint !== doc.revision.report.fingerprint) {
        fail('STALE_ANALYSIS', '术语或商品约束已变更，请建立并复核新版本');
      }
      const summary = summarize(doc.revision);
      if (!summary.ready) {
        fail('UNRESOLVED_FINDINGS', '仍有未解决或未接受的校对问题: ' +
          summary.resolutionRequired.join(', '));
      }
      const publication: Publication = {
        documentId: id,
        version: action.version,
        productId: doc.revision.caption.productId,
        language: doc.revision.caption.targetLanguage,
        text: doc.revision.caption.targetText,
        reportFingerprint: current.fingerprint,
        publishedAt: time,
        reviewer,
      };
      doc.publications.push(publication);
      doc.status = 'published';
      doc.updatedAt = time;
      return {
        output: publication,
        action: 'publish',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  published(id: string, version?: number): Publication {
    const doc = this.get(id);
    const result = version === undefined
      ? doc.publications.at(-1)
      : doc.publications.find(p => p.version === version);
    if (!result) {
      fail('NOT_PUBLISHED', '所请求的文案版本尚未发布');
    }
    return result;
  }

  /**
   * 读取指定历史版本。旧版的句段对应与人工确认记录仍可查询，
   * 但它们只属于该版本的文本区间，不会被套用或迁移到新版本。
   */
  revision(id: string, version: number): DraftRevision {
    const doc = this.get(id);
    const found = [...doc.history, doc.revision].find(item => item.version === version);
    if (!found) {
      fail('UNKNOWN_VERSION', '文案不存在该历史版本: ' + version);
    }
    return found;
  }

  compare(id: string, earlier: number, later: number): {
    before: DraftRevision; after: DraftRevision; added: Finding[]; removed: Finding[];
  } {
    const doc = this.get(id);
    const revisions = [...doc.history, doc.revision];
    const before = revisions.find(r => r.version === earlier);
    const after = revisions.find(r => r.version === later);
    if (!before || !after || before.version >= after.version) {
      fail('INVALID_VERSION_RANGE', '需要两个先后存在的文案版本');
    }
    const left = new Set(before.report.findings.map(f => f.id));
    const right = new Set(after.report.findings.map(f => f.id));
    return {
      before,
      after,
      added: after.report.findings.filter(f => !left.has(f.id)),
      removed: before.report.findings.filter(f => !right.has(f.id)),
    };
  }
}
