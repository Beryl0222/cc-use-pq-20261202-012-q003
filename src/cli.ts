import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Analyzer } from './analyzer.js';
import { parseCaption, parseCatalog, parseGlossary } from './glossary.js';
import { DomainError, fail } from './model.js';
import { Store } from './store.js';
import { Workflow } from './workflow.js';
import { reviewView, pairLookup, inventory, publicationIndex, exportPublications } from './review-view.js';

function read(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8'));
}

function loadAnalyzer(directory: string): Analyzer {
  const glossary = parseGlossary(read(join(directory, 'glossary.json')));
  const catalog = parseCatalog(read(join(directory, 'catalog.json')), glossary);
  return new Analyzer(glossary, catalog);
}

interface Arguments {
  command: string;
  options: Map<string, string>;
}

function parseArgs(raw: string[]): Arguments {
  const [command = 'help', ...others] = raw;
  const options = new Map<string, string>();
  for (let i = 0; i < others.length; i += 2) {
    const name = others[i];
    const value = others[i + 1];
    if (!name.startsWith('--') || value === undefined || value.startsWith('--') ||
        options.has(name.slice(2))) {
      fail('INVALID_ARGUMENT', '参数需用 --名称 值 格式且不可重复');
    }
    options.set(name.slice(2), value);
  }
  return { command, options };
}

function take(args: Arguments, name: string, fallback?: string): string {
  const value = args.options.get(name) ?? fallback;
  if (value === undefined) {
    fail('INVALID_ARGUMENT', '缺少参数 --' + name);
  }
  args.options.delete(name);
  return value;
}

function numberArg(args: Arguments, name: string): number {
  const value = take(args, name);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是正整数');
  }
  return number;
}

function indexListArg(args: Arguments, name: string): number[] {
  const value = take(args, name);
  const parts = value.split(',').map(item => item.trim());
  if (!parts.length || parts.some(item => !/^\d+$/.test(item))) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是逗号分隔的非负整数序号');
  }
  const indices = parts.map(Number);
  if (indices.some(number => !Number.isSafeInteger(number))) {
    fail('INVALID_ARGUMENT', '--' + name + ' 序号超出安全整数范围');
  }
  return indices;
}

function sentenceIndexArg(args: Arguments, name: string): number {
  const value = take(args, name);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是非负整数句段序号');
  }
  return Number(value);
}

function checked<T>(args: Arguments, operation: () => T): T {
  if (args.options.size) {
    fail('INVALID_ARGUMENT', '未知参数: ' + [...args.options.keys()].join(', '));
  }
  return operation();
}

function help(): string {
  return [
    'market-lingo 多语种商品文案校对',
    '通用参数: --corpus samples --state work/state.json',
    'analyze --input 样例或文案 JSON',
    'create --id 编号 --input 文案 JSON',
    'show --id 编号',
    'revise --id 编号 --version 当前版本 --input 文案 JSON',
    'review --id 编号 --version 当前版本 --fingerprint 报告指纹',
    'confirm-alignment --id 编号 --version 当前版本 --fingerprint 报告指纹 --source 原句序号(逗号分隔) --target 译句序号(逗号分隔) --reviewer 姓名 --reason 理由',
    'withdraw-alignment --id 编号 --version 当前版本 --fingerprint 报告指纹 --source 原句序号 --target 译句序号 --reviewer 姓名 --reason 理由',
    'find-pair --id 编号 [--source 原句序号] [--target 译句序号]',
    'revision --id 编号 --version 历史版本',
    'accept-warning --id 编号 --version 当前版本 --fingerprint 报告指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'publish --id 编号 --version 当前版本 --fingerprint 报告指纹 --reviewer 姓名',
    'published --id 编号 [--version 历史版本]',
    'compare --id 编号 --from 旧版本 --to 新版本',
    'audit [--id 编号]',
    'inventory',
    'export [--product 商品编号] [--format json|csv]',
    'recover-lock',
    'demo',
  ].join('\n');
}

function demo(corpus: string): object {
  const root = mkdtempSync(join(tmpdir(), 'market-lingo-'));
  try {
    const analyzer = loadAnalyzer(corpus);
    const statePath = join(root, 'state.json');
    const service = new Workflow(new Store(statePath), analyzer);
    const broken = parseCaption(read(join(corpus, 'incorrect.json')));
    const corrected = parseCaption(read(join(corpus, 'correct.json')));
    const reordered = parseCaption(read(join(corpus, 'reordered.json')));
    const created = service.create('sample', broken);
    const bad = created.revision.report.findings;
    assert.ok(bad.some(finding => finding.code === 'quantity-changed'));
    assert.ok(bad.some(finding => finding.code === 'missing-term'));
    service.requestReview('sample', 1, created.revision.report.fingerprint);
    assert.throws(
      () => service.publish('sample', {
        version: 1,
        fingerprint: created.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'UNRESOLVED_FINDINGS',
    );
    const current = service.revise('sample', 1, corrected);
    const fingerprint = current.revision.report.fingerprint;
    service.requestReview('sample', 2, fingerprint);
    for (const finding of current.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      service.acceptWarning('sample', {
        version: 2,
        fingerprint,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '已核对译文与商品语义',
      });
    }
    const publication = service.publish('sample', {
      version: 2,
      fingerprint,
      reviewer: '示例复核人',
    });

    // 排版重排文案：运输说明整体前移，产品规格后置，自动对齐必须跨越位置。
    const moved = service.create('moved', reordered);
    const movedPairs = moved.revision.report.alignment.pairs;
    assert.ok(movedPairs.some(pair => pair.reordered && pair.source[0] === 2 && pair.target[0] === 0));
    assert.equal(moved.revision.report.findings.filter(f => f.severity === 'blocking').length, 0);
    const movedFp = moved.revision.report.fingerprint;
    service.requestReview('moved', 1, movedFp);
    const target = movedPairs.find(pair => pair.reordered && pair.source[0] === 2)!;
    const confirmed = service.confirmAlignment('moved', {
      version: 1,
      fingerprint: movedFp,
      source: target.source,
      target: target.target,
      reviewer: '示例复核人',
      reason: '运输说明虽前移，语义仍对应原文末句',
    });
    const locked = confirmed.revision.report.alignment.pairs.find(pair => pair.status === 'confirmed');
    assert.ok(locked && locked.source[0] === 2 && locked.target[0] === 0);
    // 争用同一句段的第二次确认必须被拒绝，位置不能被重复消费。
    assert.throws(
      () => service.confirmAlignment('moved', {
        version: 1,
        fingerprint: confirmed.revision.report.fingerprint,
        source: [0],
        target: target.target,
        reviewer: '示例复核人',
        reason: '尝试重复消费',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'ALIGNMENT_CONFLICT',
    );
    const withdrawn = service.withdrawAlignment('moved', {
      version: 1,
      fingerprint: confirmed.revision.report.fingerprint,
      source: locked.source,
      target: locked.target,
      reviewer: '示例复核人',
      reason: '撤回后重新判断',
    });
    assert.equal(
      withdrawn.revision.report.alignment.pairs.some(pair => pair.status === 'confirmed'),
      false,
    );
    service.confirmAlignment('moved', {
      version: 1,
      fingerprint: withdrawn.revision.report.fingerprint,
      source: target.source,
      target: target.target,
      reviewer: '示例复核人',
      reason: '重新确认运输说明对应',
    });
    for (const warning of withdrawn.revision.report.findings.filter(f => f.severity === 'warning')) {
      service.acceptWarning('moved', {
        version: 1,
        fingerprint: service.get('moved').revision.report.fingerprint,
        findingId: warning.id,
        reviewer: '示例复核人',
        reason: '重排后语义一致',
      });
    }
    service.publish('moved', {
      version: 1,
      fingerprint: service.get('moved').revision.report.fingerprint,
      reviewer: '示例复核人',
    });
    // 新版本不继承旧确认；旧版本确认仍可按历史版本查询。
    const republished = service.revise('moved', 1, reordered);
    assert.equal(republished.revision.alignments.length, 0);
    const historical = service.revision('moved', 1);
    assert.equal(historical.alignments.length, 1);
    assert.equal(historical.alignments[0].source[0], 2);

    const restored = new Workflow(new Store(statePath), analyzer);
    assert.deepEqual(restored.published('sample'), publication);
    assert.equal(restored.get('sample').history[0].caption.targetText, broken.targetText);
    assert.equal(restored.get('sample').status, 'published');
    const comparison = restored.compare('sample', 1, 2);
    assert.ok(comparison.removed.some(finding => finding.code === 'quantity-changed'));
    const csv = exportPublications(publicationIndex(restored.list()));
    assert.ok(csv.includes(corrected.targetText));
    return {
      blockedBeforeCorrection: bad.map(item => item.code),
      published: publication,
      reorderedAlignment: movedPairs.map(pair => ({
        source: pair.source,
        target: pair.target,
        reordered: pair.reordered,
        status: pair.status,
      })),
      historicalVersion: comparison.before.version,
      removedFindings: comparison.removed.map(item => item.code),
      export: csv,
      restoredInventory: inventory(restored.list()),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function run(raw: string[]): unknown {
  const args = parseArgs(raw);
  if (args.command === 'help') {
    return checked(args, help);
  }
  const corpus = take(args, 'corpus', 'samples');
  const state = take(args, 'state', 'work/state.json');
  if (args.command === 'demo') {
    return checked(args, () => demo(corpus));
  }
  const analyzer = loadAnalyzer(corpus);
  if (args.command === 'analyze') {
    const input = take(args, 'input');
    return checked(args, () => analyzer.analyze(parseCaption(read(input))));
  }
  const store = new Store(state);
  const workflow = new Workflow(store, analyzer);
  switch (args.command) {
    case 'create': {
      const id = take(args, 'id');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.create(id, read(input))));
    }
    case 'show': {
      const id = take(args, 'id');
      return checked(args, () => reviewView(workflow.get(id)));
    }
    case 'revise': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.revise(id, version, read(input))));
    }
    case 'review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () => reviewView(workflow.requestReview(id, version, fingerprint)));
    }
    case 'accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      })));
    }
    case 'confirm-alignment': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const source = indexListArg(args, 'source');
      const target = indexListArg(args, 'target');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.confirmAlignment(id, {
        version, fingerprint, source, target, reviewer, reason,
      })));
    }
    case 'withdraw-alignment': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const source = indexListArg(args, 'source');
      const target = indexListArg(args, 'target');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.withdrawAlignment(id, {
        version, fingerprint, source, target, reviewer, reason,
      })));
    }
    case 'find-pair': {
      const id = take(args, 'id');
      const hasSource = args.options.has('source');
      const hasTarget = args.options.has('target');
      const source = hasSource ? sentenceIndexArg(args, 'source') : undefined;
      const target = hasTarget ? sentenceIndexArg(args, 'target') : undefined;
      return checked(args, () => {
        const lookup = pairLookup(workflow.get(id));
        const pairIdValue = source !== undefined
          ? lookup.bySource[source]
          : target !== undefined ? lookup.byTarget[target] : undefined;
        if (pairIdValue === undefined) {
          fail('NOT_FOUND', '该句段没有对应组（请检查序号与侧别）');
        }
        return lookup.pairs.find(pair => pair.id === pairIdValue);
      });
    }
    case 'revision': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      return checked(args, () => workflow.revision(id, version));
    }
    case 'publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () => workflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => workflow.published(id, version));
    }    case 'compare': {
      const id = take(args, 'id');
      const before = numberArg(args, 'from');
      const after = numberArg(args, 'to');
      return checked(args, () => workflow.compare(id, before, after));
    }
    case 'audit': {
      const id = take(args, 'id', '');
      return checked(args, () => store.audit(id || undefined));
    }
    case 'inventory':
      return checked(args, () => inventory(workflow.list()));
    case 'export': {
      const product = take(args, 'product', '');
      const format = take(args, 'format', 'json');
      return checked(args, () => {
        const rows = publicationIndex(workflow.list(), product || undefined);
        if (format === 'json') {
          return rows;
        }
        if (format === 'csv') {
          return exportPublications(rows);
        }
        fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
      });
    }
    case 'recover-lock':
      return checked(args, () => ({ recovered: store.recoverLock() }));
    default:
      fail('INVALID_COMMAND', '未知命令: ' + args.command);
  }
}

try {
  const output = run(process.argv.slice(2));
  console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
} catch (error) {
  if (error instanceof DomainError) {
    console.error(error.code + ': ' + error.message);
  } else {
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
}
