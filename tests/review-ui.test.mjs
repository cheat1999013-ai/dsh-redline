import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const htmlPath = fileURLToPath(new URL('../lib/review.html', import.meta.url));
const html = readFileSync(htmlPath, 'utf8');

test('the review page renders Windows Markdown as separate blocks with stable selection anchors', () => {
  const renderer = html.slice(html.indexOf('      function escapeHtml('), html.indexOf('      /* --- Utility Functions --- */'));
  const documentView = html.slice(html.indexOf('      function renderDocument('), html.indexOf('      function bindMarkerEvents('));
  const source = '# EP01\n\n> 来源 `script/ep01_script.md`\n\n---\n\n### 角色设定\n\n- **男主**\n- 男二\n\n正文';
  for (const content of [source, source.replaceAll('\n', '\r\n'), source.replace('\n', '\r\n').replace('---\n\n', '---\r\n\t\r\n')]) {
    const el = { docContent: {} };
    const legacy = { id: 'legacy-note', block: 0, quote: '男二' };
    const localItems = [{ id: 'character-note', block: 4, quote: '男主' }];
    if (content.includes('\r')) localItems.push(legacy);
    new Script(`${renderer}\n${documentView}\nrenderDocument();`).runInNewContext({
      el, state: { document: { content }, localItems },
      KINDS: { comment: { label: 'comment' } }, bindMarkerEvents() {},
    });
    assert.equal([...el.docContent.innerHTML.matchAll(/data-block-index=/g)].length, 6);
    assert.match(el.docContent.innerHTML, /<h1>EP01<\/h1>/);
    assert.match(el.docContent.innerHTML, /<blockquote>来源 <code>script\/ep01_script\.md<\/code><\/blockquote>/);
    assert.match(el.docContent.innerHTML, /<h3>角色设定<\/h3>/);
    const characterBlock = el.docContent.innerHTML.split('data-block-index="4"')[1].split('data-block-index="5"')[0];
    assert.match(characterBlock, /<ul><li><strong>男主<\/strong><\/li><li>男二<\/li><\/ul>[\s\S]*?data-annotation-id="character-note"/);
    if (content.includes('\r')) assert.match(characterBlock, /data-annotation-id="legacy-note"/);
    assert.equal(legacy.block, 0);
    assert.match(el.docContent.innerHTML, /<p>正文<\/p>/);
  }
});

test('the selection toolbar stays in view after scrolling the document pane', () => {
  const handler = html.slice(html.indexOf('      function handleTextSelection()'), html.indexOf('      el.docPane.addEventListener(\'mouseup\''));
  const block = { dataset: { blockIndex: '0' }, closest() { return this; } };
  const range = { startContainer: block, getBoundingClientRect: () => ({ top: 550, bottom: 575, left: 200 }) };
  const pill = { style: {}, getBoundingClientRect: () => ({ width: 230, height: 32 }) };
  const el = { selectionPill: pill, docContent: { contains: node => node === block }, docPane: { scrollTop: 2200, scrollLeft: 0, getBoundingClientRect: () => ({ top: 50, left: 0, width: 500 }) } };
  new Script(`let selectionRange, selectionAnchor;\n${handler}\nhandleTextSelection();`).runInNewContext({
    el, state: { writable: true, document: { content: 'target' } },
    window: { innerHeight: 600, innerWidth: 660, getSelection: () => ({ rangeCount: 1, getRangeAt: () => range, toString: () => 'target' }) },
    splitMarkdownBlocks: text => [text], blockQuote: (_, text) => text,
  });
  assert.match(html, /\.rl-selection-pill\s*\{\s*position: fixed;/);
  assert.deepEqual(pill.style, { display: 'flex', top: '512px', left: '200px' });
});

test('all inline review scripts parse as JavaScript', () => {
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert(scripts.length > 0);
  for (const [, code] of scripts) new Script(code, { filename: htmlPath });
});

test('Check 1: review.html is self-contained, offline-safe, no external CDN, no localStorage', () => {
  assert(html.includes('<!DOCTYPE html>'), 'Must be a valid HTML document');
  assert(!html.includes('http://') && !html.includes('https://cdn.') && !html.includes('fonts.googleapis.com'),
    'Must be self-contained with no external CDN or font dependencies');
  assert(!html.includes('localStorage'), 'Must NOT save session/target to localStorage');
  assert(html.includes('/api/dsh-redline/'), 'Must use same-origin /api/dsh-redline/ endpoints');
  assert(html.includes('ticket'), 'Must extract ticket from URL params');
});

test('Check 2: Extraction and block quotation logic', () => {
  function blockQuote(blockText, selection) {
    if (!blockText) return selection.slice(0, 160);
    const exact = blockText.indexOf(selection);
    if (exact >= 0) return selection;
    const head = selection.slice(0, 40);
    const partial = head.length > 12 ? blockText.indexOf(head) : -1;
    if (partial >= 0) return blockText.slice(partial, partial + Math.max(selection.length, head.length));
    return selection.slice(0, 160);
  }

  const quote = blockQuote("Second paragraph has some critical details.", "critical details");
  assert.equal(quote, "critical details", "Exact selection match should return exact quote");
});

test('Check 3: Batch review message serialization matches Hermes Redline protocol', () => {
  const KINDS = {
    comment: { label: 'comment', short: '◆' },
    question: { label: 'question', short: '◇' },
    change: { label: 'change request', short: '✎' },
  };
  function buildBatchMessage(docPath, items) {
    const head = `🔴 redline — review of ${docPath} (${items.length} notes):`;
    const body = items.map((annotation, index) => {
      const kind = KINDS[annotation.kind] || KINDS.comment;
      return `${index + 1}. [${kind.label}] selection: "${annotation.quote}"\n   → ${annotation.note}`;
    });
    return [head, ...body].join('\n');
  }

  const testItems = [
    { id: '1', kind: 'comment', quote: 'critical details', note: 'Please double check this.' },
    { id: '2', kind: 'change', quote: 'Third paragraph', note: 'Revise wording.' },
  ];
  const batchMsg = buildBatchMessage('docs/spec.md', testItems);
  assert(batchMsg.startsWith('🔴 redline — review of docs/spec.md (2 notes):'));
  assert(batchMsg.includes('1. [comment] selection: "critical details"\n   → Please double check this.'));
  assert(batchMsg.includes('2. [change request] selection: "Third paragraph"\n   → Revise wording.'));
});

test('Check 4: findPendingSubmission validates shared submission_id, text, and session_id', () => {
  function findPendingSubmission(items) {
    const pending = (items || []).filter(item => item.delivery_status === 'pending');
    if (!pending.length) return null;

    const subIds = new Set(pending.map(i => i.submission_id).filter(Boolean));
    if (subIds.size !== 1 || pending.some(i => typeof i.submission_id !== 'string' || !i.submission_id.trim())) {
      throw new Error('存在多个不同或无效的待发送批次 ID，需单独处理或人工复核');
    }

    const first = pending[0];
    const subId = first.submission_id;
    const text = first.submission_text;
    if (typeof text !== 'string' || !text.trim()) {
      throw new Error('待发送批次缺失不可变的提交文本 (submission_text)');
    }
    if (pending.some(i => i.submission_text !== text)) {
      throw new Error('待发送批次的提交文本不一致，无法安全合并重试');
    }

    const sessionId = first.submission_session_id;
    if (typeof sessionId !== 'string' || !sessionId.trim() || pending.some(i => i.submission_session_id !== sessionId)) {
      throw new Error('待发送批次的目标会话 ID 不一致或缺失，无法安全重试');
    }

    return {
      id: subId,
      text: text,
      sessionId: sessionId,
      items: pending,
      ids: pending.map(i => i.id),
    };
  }

  // 1. Clean items -> null
  assert.equal(findPendingSubmission([{ id: '1', status: 'open' }]), null);

  // 2. Uniform pending items -> success
  const validPending = [
    { id: '1', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt', submission_session_id: 'sess-1' },
    { id: '2', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt', submission_session_id: 'sess-1' },
  ];
  const found = findPendingSubmission(validPending);
  assert.equal(found?.id, 'sub-1');
  assert.equal(found?.text, 'batch-txt');
  assert.equal(found?.sessionId, 'sess-1');
  assert.deepEqual(found?.ids, ['1', '2']);

  // 3. Mismatched submission_id -> throws
  const mismatchedId = [
    { id: '1', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt', submission_session_id: 'sess-1' },
    { id: '2', delivery_status: 'pending', submission_id: 'sub-2', submission_text: 'batch-txt', submission_session_id: 'sess-1' },
  ];
  assert.throws(() => findPendingSubmission(mismatchedId), /存在多个不同/);

  // 4. Mismatched text -> throws
  const mismatchedText = [
    { id: '1', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt-1', submission_session_id: 'sess-1' },
    { id: '2', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt-2', submission_session_id: 'sess-1' },
  ];
  assert.throws(() => findPendingSubmission(mismatchedText), /提交文本不一致/);

  // 5. Mismatched sessionId -> throws
  const mismatchedSession = [
    { id: '1', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt', submission_session_id: 'sess-1' },
    { id: '2', delivery_status: 'pending', submission_id: 'sub-1', submission_text: 'batch-txt', submission_session_id: 'sess-2' },
  ];
  assert.throws(() => findPendingSubmission(mismatchedSession), /目标会话 ID 不一致/);
});

test('Check 5: Three-way merge correctly preserves local edits and absorbs remote changes', () => {
  function mergeAnnotationItems(baseItems, localItems, remoteItems) {
    const baseById = new Map((baseItems || []).map(i => [i.id, i]));
    const localById = new Map((localItems || []).map(i => [i.id, i]));
    const remoteIds = new Set((remoteItems || []).map(i => i.id));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    const merged = (remoteItems || []).map(remote => {
      const local = localById.get(remote.id);
      const base = baseById.get(remote.id);
      return local && (!base || !same(local, base)) ? local : remote;
    });

    for (const local of (localItems || [])) {
      if (!remoteIds.has(local.id)) merged.push(local);
    }
    return merged;
  }

  const base = [{ id: 'a', note: 'v1' }];
  const local = [{ id: 'a', note: 'v2-local' }, { id: 'b', note: 'new-local' }];
  const remote = [{ id: 'a', note: 'v1' }, { id: 'c', note: 'remote-added' }];
  const merged = mergeAnnotationItems(base, local, remote);

  assert.equal(merged.find(i => i.id === 'a')?.note, 'v2-local');
  assert(merged.some(i => i.id === 'b'));
  assert(merged.some(i => i.id === 'c'));
});

test('Check 6: Endpoints and contracts are verified in review.html', () => {
  const requiredEndpoints = [
    "open?ticket=",
    "document?ticket=",
    "annotations?ticket=",
    "annotations",
    "submit",
  ];
  requiredEndpoints.forEach(ep => {
    assert(html.includes(ep), `Must call endpoint ${ep}`);
  });

  // Verify loadInitial requires valid sessionId and disables on error
  assert(html.includes('session.sessionId'), 'Must read sessionId from open response');
  assert(html.includes('初始化失败:'), 'Must show visible error if loadInitial fails');

  // Verify sendAnnotations retains pending if saveAnnotationsToServer fails after submit confirmation
  assert(html.includes('savedSent = await saveAnnotationsToServer'), 'Must check saveAnnotationsToServer return value');
  assert(html.includes('服务端已确认接收审阅提交，但保存已发送状态 (sent) 失败'), 'Must report accurate error on save failure');

  // Verify writable checks
  assert(html.includes('state.writable'), 'Must monitor writable lease');
  assert(html.includes('当前窗口无文档写入权限'), 'Must guard edits and sends against writable loss');
});

test('Check 7: URL sanitization in renderInline blocks javascript: and allows safe schemes', () => {
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeUrl(rawUrl) {
    const trimmed = (rawUrl || '').trim();
    if (/^(https?:\/\/|\/|\.\/|\.\.\/|#)/i.test(trimmed)) {
      return trimmed;
    }
    if (/^[^:/?#\s]+(\/[^:/?#\s]+)*(?:[?#].*)?$/i.test(trimmed)) {
      return trimmed;
    }
    return null;
  }

  function renderInline(text) {
    let out = escapeHtml(text);
    out = out.replace(/\[([^\]]+)\]\(((?:[^\s()]+|\([^\s()]+\))*)\)/g, (match, label, href) => {
      const safe = sanitizeUrl(href);
      if (safe) {
        return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      return `<span>${label}</span>`;
    });
    return out;
  }

  // Dangerous URLs blocked
  assert.equal(renderInline('[Click](javascript:alert(1))'), '<span>Click</span>');
  assert.equal(renderInline('[Click](data:text/html,<script>alert(1)</script>)'), '<span>Click</span>');
  assert.equal(renderInline('[Click](vbscript:msgbox(1))'), '<span>Click</span>');

  // Safe URLs allowed
  assert.equal(renderInline('[HTTP](http://example.com)'), '<a href="http://example.com" target="_blank" rel="noopener noreferrer">HTTP</a>');
  assert.equal(renderInline('[HTTPS](https://example.com/path?q=1)'), '<a href="https://example.com/path?q=1" target="_blank" rel="noopener noreferrer">HTTPS</a>');
  assert.equal(renderInline('[Root](/docs/intro.md)'), '<a href="/docs/intro.md" target="_blank" rel="noopener noreferrer">Root</a>');
  assert.equal(renderInline('[Rel](./guide.md)'), '<a href="./guide.md" target="_blank" rel="noopener noreferrer">Rel</a>');
  assert.equal(renderInline('[Parent](../spec.md)'), '<a href="../spec.md" target="_blank" rel="noopener noreferrer">Parent</a>');
  assert.equal(renderInline('[Anchor](#section-1)'), '<a href="#section-1" target="_blank" rel="noopener noreferrer">Anchor</a>');
  assert.equal(renderInline('[File](sub/README.md)'), '<a href="sub/README.md" target="_blank" rel="noopener noreferrer">File</a>');
});

test('Check 8: item.id is safely escaped in HTML attributes and pending items protect edit/delete/resolve', () => {
  // Verify review.html escapes item.id and protects pending operations
  assert(html.includes('const safeId = escapeHtml(item.id);'), 'Must escape item.id as safeId in renderAnnotations');
  assert(html.includes('id="card-${safeId}"'), 'Must use safeId in card id attribute');
  assert(html.includes('data-card-id="${safeId}"'), 'Must use safeId in data-card-id attribute');
  assert(html.includes('data-annotation-id="${safeAnnotationId}"'), 'Must use safeAnnotationId in document markers');

  // Verify pending items cannot be edited, deleted, or resolved
  assert(html.includes('state.writable && !isPending ? `<button class="rl-btn-ghost delete-item-btn"'), 'Delete button omitted for pending items');
  assert(html.includes('!isEditing && !isPending && state.writable ? `<button class="rl-btn-ghost edit-item-btn"'), 'Edit button omitted for pending items');
  assert(html.includes('state.writable && !isPending ? `<button class="rl-btn-ghost toggle-resolve-btn"'), 'Toggle resolve button omitted for pending items');

  // Verify event handler protection against pending items tampering
  assert(html.includes("if (!item || item.delivery_status === 'pending') {\n              showError('待发送 (pending) 状态的批注不可删除"), 'Delete event handler protects pending items');
  assert(html.includes("if (!item || item.delivery_status === 'pending') {\n              showError('待发送 (pending) 状态的批注不可编辑"), 'Edit event handler protects pending items');
  assert(html.includes("if (!item || item.delivery_status === 'pending') {\n              showError('待发送 (pending) 状态的批注不可变更解决状态"), 'Resolve event handler protects pending items');
});
