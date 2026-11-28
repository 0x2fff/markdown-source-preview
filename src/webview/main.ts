import { BlockStore } from './blockStore.js';
import { RenderQueue } from './renderQueue.js';
import { HighlightQueue } from './highlightQueue.js';
import { MermaidQueue } from './mermaidQueue.js';
import { disposeInstrumentation, Instrumentation, isInstrumentationDisposed } from './instrumentation.js';
import { editMetrics } from './editMetrics.js';
import { editSave } from './editSaveController.js';
import { InsertEditorController } from './insertEditorController.js';
import { escapeKeySaves, handleTextareaShortcut } from './textareaShortcuts.js';
import { isEditableBlockKind } from '../core/renderModel.js';
import {
  CodeEditorHighlight,
  parseFenceLanguage,
} from './codeEditorHighlight.js';
import { attachDiagramView } from './diagramView.js';
import { buildEditIsland } from './editIslandBuilder.js';
import { startMermaidDraftPreview } from './mermaidDraftPreview.js';
import {
  applyBeginPoint,
  applyTableBeginPoint,
  describeTableClick,
} from './tableCaretResolver.js';
import type { TableBeginTarget } from './tableCaretResolver.js';
import type {
  HostToWebview,
  WebviewToHost,
  WebviewCleanupSnapshot,
  InitPayload,
  PatchPayload,
  DiagnosticPayload,
  ScrollPayload,
} from '../core/renderModel.js';

const _bootMs = performance.now();
Instrumentation.emit('boot', _bootMs, { timeOrigin: performance.timeOrigin });

// acquireVsCodeApi() is available inside the webview
declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHost): void;
  getState(): unknown;
  setState(s: unknown): void;
};

const vscode = acquireVsCodeApi();
const lifecycleController = new AbortController();

function postToHost(msg: WebviewToHost): void {
  vscode.postMessage(msg);
}

function afterTwoFrames(callback: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(callback));
}

const root = document.getElementById('markdown-source-preview-root') as HTMLElement;

const blockStore = new BlockStore(root);
const renderQueue = new RenderQueue(blockStore);
const highlightQueue = new HighlightQueue();
const mermaidQueue = new MermaidQueue();

let _currentGeneration = -1;
let _programmaticScrollLine: number | undefined;
let _programmaticScrollTimer: number | undefined;
let _lastScrollSyncLine = -1;
let _sourceScrollToken: string | undefined;
const _receivedSourceScrollTokens = new Set<string>();
let _editMode: 'read' | 'edit' | 'readonly' = 'read';

function clearProgrammaticScroll(): void {
  _sourceScrollToken = undefined;
  _programmaticScrollLine = undefined;
  if (_programmaticScrollTimer !== undefined) {
    window.clearTimeout(_programmaticScrollTimer);
    _programmaticScrollTimer = undefined;
  }
}

/** Drops the active edit island and its background highlight layer. */
function closeActiveEditor(): void {
  _activeBlockEditor = undefined;
  _activeCodeHighlight?.dispose();
  _activeCodeHighlight = undefined;
}

interface ActiveBlockEditor {
  blockId: string;
  element: HTMLElement;
  originalHtml: string;
  textarea: HTMLTextAreaElement;
  initialSource: string;
  commit: () => void;
}

let _activeBlockEditor: ActiveBlockEditor | undefined;
let _pendingBeginBlockId: string | undefined;
// Click position as normalized coordinates inside the block; applied to
// caret and scroll when edit-started arrives.
let _pendingBeginPoint: { x: number; y: number } | undefined;
// For table blocks the rendered row/cell layout does not map linearly to
// source lines (the separator line has no rendered row), so the click is
// resolved to a source line + cell at click time instead.
let _pendingBeginTable: TableBeginTarget | undefined;
let _activeCodeHighlight: CodeEditorHighlight | undefined;

const insertEditor = new InsertEditorController(
  root,
  blockStore,
  postToHost,
  () => _activeBlockEditor !== undefined,
  lifecycleController.signal,
);

if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
  (window as Window & {
    __MARKDOWN_SOURCE_PREVIEW_EDIT_METRICS__?: {
      reset: () => void;
      snapshot: () => ReturnType<typeof editMetrics.snapshot>;
    };
  }).__MARKDOWN_SOURCE_PREVIEW_EDIT_METRICS__ = {
    reset: () => editMetrics.reset(),
    snapshot: () => editMetrics.snapshot(),
  };

  (window as Window & {
    __MARKDOWN_SOURCE_PREVIEW_RENDER_STATE__?: {
      pending: () => number;
      telemetry: () => typeof renderQueue.telemetry;
    };
  }).__MARKDOWN_SOURCE_PREVIEW_RENDER_STATE__ = {
    pending: () => renderQueue.pending,
    telemetry: () => renderQueue.telemetry,
  };
}

window.addEventListener('message', (event) => {
  const msg = event.data as HostToWebview;
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case 'init':
      handleInit(msg.payload);
      break;
    case 'patch':
      handlePatch(msg.payload);
      break;
    case 'edit-mode':
      setEditMode(msg.payload.mode);
      break;
    case 'query-edit-draft':
      if (_activeBlockEditor?.blockId === msg.payload.blockId) {
        postToHost({
          type: 'edit-draft',
          payload: {
            blockId: msg.payload.blockId,
            markdown: _activeBlockEditor.textarea.value,
            requestId: msg.payload.requestId,
          },
        });
      }
      break;
    case 'edit-started':
      beginBlockEditor(msg.payload.blockId, msg.payload.source);
      break;
    case 'edit-finished':
      finishBlockEditor(msg.payload.blockId, msg.payload.outcome);
      break;
    case 'edit-error':
      showBlockEditError(msg.payload.blockId, msg.payload.message);
      break;
    case 'refresh-block':
      refreshBlock(msg.payload.blockId, msg.payload.html);
      break;
    case 'prepare-dispose': {
      const cleanup = disposeWebview();
      postToHost({
        type: 'dispose-prepared',
        payload: { requestId: msg.payload.requestId, cleanup },
      });
      break;
    }
    case 'scroll':
      if (msg.payload.origin !== 'source'
        || typeof msg.payload.token !== 'string'
        || msg.payload.token.length === 0
        || _receivedSourceScrollTokens.has(msg.payload.token)) break;
      _receivedSourceScrollTokens.add(msg.payload.token);
      if (_receivedSourceScrollTokens.size > 256) {
        const oldest = _receivedSourceScrollTokens.values().next().value;
        if (oldest !== undefined) _receivedSourceScrollTokens.delete(oldest);
      }
      scrollToLine(msg.payload);
      break;
    case 'diagnostic':
      handleDiagnostic(msg.payload);
      break;
  }
}, { signal: lifecycleController.signal });

root.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const anchor = target.closest('a[href]');
  if (!anchor || !root.contains(anchor)) return;
  const href = anchor.getAttribute('href');
  if (!href) return;

  event.preventDefault();
  if (href.startsWith('#')) {
    const id = decodeURIComponent(href.slice(1));
    document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  postToHost({ type: 'open-link', payload: { href } });
}, { signal: lifecycleController.signal });

root.addEventListener('click', event => {
  if (_editMode !== 'edit') return;
  const target = event.target;
  if (!(target instanceof Element) || target.closest('a, button, input, textarea')) return;
  // Do not enter edit mode when the user drag-selected text
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return;
  // Let frontmatter <summary> clicks toggle the disclosure
  if (target.closest('summary')) return;
  const block = target.closest<HTMLElement>('[data-block-id][data-kind]');
  if (!block) return;
  const kind = block.dataset.kind ?? '';
  const editable = isEditableBlockKind(kind);
  if (!editable) return;
  const blockId = block.dataset.blockId!;
  const blockRect = block.getBoundingClientRect();
  _pendingBeginPoint = {
    x: blockRect.width > 0 ? (event.clientX - blockRect.left) / blockRect.width : 0,
    y: blockRect.height > 0 ? (event.clientY - blockRect.top) / blockRect.height : 0,
  };
  _pendingBeginTable = kind === 'table'
    ? describeTableClick(block, event)
    : undefined;
  if (_activeBlockEditor) {
    // Switching blocks: save the current draft, then open the new island after edit-finished.
    if (_activeBlockEditor.blockId === blockId) return;
    event.preventDefault();
    _pendingBeginBlockId = blockId;
    _activeBlockEditor.commit();
    return;
  }
  event.preventDefault();
  if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.markBegin();
  postToHost({ type: 'begin-edit', payload: { blockId } });
}, { signal: lifecycleController.signal });

// Notifies the host of right-clicks on Mermaid blocks so the
// webview/context menu command can identify its target.
// preventDefault is intentionally not called to keep the VS Code
// context menu.
root.addEventListener('contextmenu', event => {
  const target = event.target;
  const block = target instanceof Element
    ? target.closest<HTMLElement>('[data-kind="mermaid"]')
    : null;
  postToHost({
    type: 'mermaid-context',
    payload: { blockId: block?.dataset.blockId },
  });
}, { signal: lifecycleController.signal });

window.addEventListener('focusin', () => postToHost({ type: 'focus' }), {
  signal: lifecycleController.signal,
});

window.addEventListener('scroll', () => {
  const trace = __MARKDOWN_SOURCE_PREVIEW_LAB__
    ? (window as Window & { __MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_SCROLL_TRACE__?: string[] })
      .__MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_SCROLL_TRACE__
    : undefined;
  const now = performance.now();
  if (_sourceScrollToken) {
    if (_programmaticScrollTimer !== undefined) window.clearTimeout(_programmaticScrollTimer);
    _programmaticScrollTimer = window.setTimeout(clearProgrammaticScroll, 1000);
    trace?.push(`suppressed token=${_sourceScrollToken} now=${now}`);
    return;
  }
  const firstVisibleBlock = [...root.querySelectorAll<HTMLElement>('[data-line]')]
    .find(block => {
      const rect = block.getBoundingClientRect();
      return rect.bottom > 0 && rect.top < window.innerHeight;
    });
  if (!firstVisibleBlock) {
    trace?.push('no-visible-block');
    return;
  }

  const line = Number(firstVisibleBlock.dataset.line);
  if (!Number.isInteger(line) || line === _programmaticScrollLine || line === _lastScrollSyncLine) {
    trace?.push(`ignored line=${line} programmatic=${_programmaticScrollLine} last=${_lastScrollSyncLine}`);
    return;
  }
  _lastScrollSyncLine = line;
  trace?.push(`sent line=${line}`);
  postToHost({
    type: 'scroll-sync',
    payload: { line, origin: 'preview', token: crypto.randomUUID() },
  });
}, { passive: true, signal: lifecycleController.signal });

window.addEventListener('wheel', clearProgrammaticScroll, {
  passive: true,
  signal: lifecycleController.signal,
});

attachDiagramView(root, lifecycleController.signal);

postToHost({ type: 'ready' });

function setEditMode(mode: 'read' | 'edit' | 'readonly'): void {
  _editMode = mode;
  insertEditor.setMode(mode);
  root.dataset.editMode = String(mode === 'edit');
  // Toggling data-editable on every block makes style recalculation
  // expensive on ~1 MiB documents, so hover is driven by a body
  // attribute plus CSS instead.
  document.body.dataset.editMode = String(mode === 'edit');
}

function beginBlockEditor(blockId: string, source: string): void {
  if (_editMode !== 'edit' || _activeBlockEditor) {
    return;
  }
  const element = blockStore.get(blockId);
  if (!element || !isEditableBlockKind(element.dataset.kind ?? '')) {
    return;
  }

  const beginAt = __MARKDOWN_SOURCE_PREVIEW_LAB__ ? editMetrics.consumeBegin() : undefined;
  // Fix the rendered height as the outer size. Long Markdown scrolls
  // inside the textarea so surrounding layout does not move while editing.
  const rect = element.getBoundingClientRect();
  // The split-pane Mermaid editor needs room for two panes; the minimum
  // depends on whether the block will lay out side-by-side or stacked.
  const lockedHeight = element.dataset.kind === 'mermaid'
    ? Math.max(Math.ceil(rect.height), rect.width <= 620 ? 260 : 220)
    : Math.ceil(rect.height);
  const beforeTop = rect.top;
  const originalHtml = element.innerHTML;
  element.replaceChildren();
  element.classList.add('markdown-source-preview-block--editing');
  element.style.height = `${lockedHeight}px`;
  element.style.minHeight = `${lockedHeight}px`;
  element.style.maxHeight = `${lockedHeight}px`;
  element.dataset.editLockedHeight = String(lockedHeight);

  const blockKind = element.dataset.kind ?? '';
  const {
    island,
    textarea,
    codeEditorWrap,
    codePre,
    codeEl,
    mermaidPreview,
  } = buildEditIsland(blockKind, source);
  if (codeEl && codePre) {
    _activeCodeHighlight = new CodeEditorHighlight(
      codeEl,
      codePre,
      blockKind === 'fence' ? parseFenceLanguage(source) : undefined,
    );
  }
  element.append(island);

  const editor: ActiveBlockEditor = {
    blockId,
    element,
    originalHtml,
    textarea,
    initialSource: source,
    commit: () => {
      if (_activeBlockEditor !== editor || editSave.hasPendingSave()) return;
      const noOp = textarea.value === source;
      editSave.beginSave(blockId, noOp);
      if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.beginSave(blockId, noOp);
      postToHost({
        type: 'commit-edit',
        payload: { blockId, markdown: textarea.value },
      });
    },
  };
  _activeBlockEditor = editor;
  if (mermaidPreview) {
    startMermaidDraftPreview({
      island,
      canvas: mermaidPreview.canvas,
      status: mermaidPreview.status,
      textarea,
      initialSource: source,
      mermaidQueue,
      signal: lifecycleController.signal,
    });
  }
  const updateDraft = () => postToHost({
    type: 'edit-draft',
    payload: { blockId, markdown: textarea.value },
  });
  const cancel = () => {
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.markCancel();
    postToHost({ type: 'cancel-edit', payload: { blockId } });
  };

  textarea.addEventListener('input', event => {
    const inputEvent = event as InputEvent;
    if (!inputEvent.isComposing && __MARKDOWN_SOURCE_PREVIEW_LAB__) {
      const inputMetric = editMetrics.consumeInput();
      afterTwoFrames(() => {
        editMetrics.record(inputMetric.ime ? 'imeCommitMs' : 'asciiInputMs', performance.now() - inputMetric.startedAt);
      });
    }
    updateDraft();
    _activeCodeHighlight?.schedule(textarea.value);
  }, { signal: lifecycleController.signal });
  if (codePre) {
    // Keep the background highlight layer scroll synced to the textarea
    textarea.addEventListener('scroll', () => {
      codePre!.scrollTop = textarea.scrollTop;
      codePre!.scrollLeft = textarea.scrollLeft;
    }, { signal: lifecycleController.signal });
  }
  textarea.addEventListener('keydown', event => {
    const shortcut = handleTextareaShortcut(event);
    if (shortcut === 'native') return;
    if (shortcut === 'save') {
      editor.commit();
      return;
    }
    if (shortcut === 'cancel') {
      if (escapeKeySaves()) editor.commit();
      else cancel();
      return;
    }
    if (event.key === 'Tab'
      && (element.dataset.kind === 'bullet_list'
        || element.dataset.kind === 'ordered_list'
        || element.dataset.kind === 'mermaid')) {
      // For lists and Mermaid, Tab indents the item by two spaces and
      // Shift+Tab dedents one level without moving focus.
      event.preventDefault();
      handleListTab(textarea, event.shiftKey);
    } else if (event.key === 'Tab'
      && (element.dataset.kind === 'fence'
        || element.dataset.kind === 'code_block'
        || element.dataset.kind === 'table')) {
      // For code/table blocks Tab inserts indentation instead of
      // moving focus.
      event.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      textarea.setRangeText('    ', start, end, 'end');
      textarea.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: '    ',
      }));
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) {
      if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.markKeyInput();
    }
  }, { capture: true, signal: lifecycleController.signal });
  textarea.addEventListener('blur', () => {
    // Auto-save on blur; block-switch clicks keep a pending begin on the click side.
    if (_activeBlockEditor === editor) editor.commit();
  }, { signal: lifecycleController.signal });
  textarea.addEventListener('compositionstart', () => {
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.compositionStart();
    if (codeEditorWrap) codeEditorWrap.dataset.composing = 'true';
  }, { signal: lifecycleController.signal });
  textarea.addEventListener('compositionend', () => {
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.compositionEnd();
    if (codeEditorWrap) delete codeEditorWrap.dataset.composing;
    _activeCodeHighlight?.schedule(textarea.value);
  }, { signal: lifecycleController.signal });
  textarea.focus();
  textarea.setSelectionRange(0, 0);
  textarea.scrollTop = 0;
  textarea.scrollLeft = 0;

  const beginPoint = _pendingBeginPoint;
  const beginTable = _pendingBeginTable;
  _pendingBeginPoint = undefined;
  _pendingBeginTable = undefined;
  if (beginTable) {
    applyTableBeginPoint(textarea, source, beginTable);
  } else if (beginPoint) {
    applyBeginPoint(textarea, source, beginPoint);
  }
  _activeCodeHighlight?.schedule(source);

  // Compensates 1-2 px border/padding drift to keep the document scroll
  // position stable (usually zero because heights match).
  const scrollDelta = element.getBoundingClientRect().top - beforeTop;
  if (scrollDelta !== 0) {
    window.scrollBy({ top: scrollDelta, behavior: 'auto' });
  }

  if (beginAt !== undefined && __MARKDOWN_SOURCE_PREVIEW_LAB__) {
    afterTwoFrames(() => {
      editMetrics.record('islandStartMs', performance.now() - beginAt);
    });
  }
}

function finishBlockEditor(blockId: string, outcome: 'saved' | 'discarded'): void {
  const editor = _activeBlockEditor;
  if (!editor || editor.blockId !== blockId) return;
  closeActiveEditor();
  const pendingBegin = outcome === 'saved' ? _pendingBeginBlockId : undefined;
  _pendingBeginBlockId = undefined;
  const noOpSave = outcome === 'saved' && editSave.isNoOpSave(blockId);
  if (editor.element.isConnected) {
    editor.element.innerHTML = editor.originalHtml;
  }
  // Keep the fixed outer height until the patch lands. blockStore.upsert
  // replaces outerHTML so the fixed height releases naturally on patch
  // arrival; a fallback timer covers no-op saves and lost patches.
  if (outcome === 'saved' && !noOpSave) {
    const locked = editor.element;
    window.setTimeout(() => releaseBlockEditHeight(locked), 1500);
  } else {
    releaseBlockEditHeight(editor.element);
  }

  if (outcome === 'saved') {
    editSave.consumeSave(blockId);
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.finishSave(blockId);
  } else {
    editSave.clearSave();
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.finishCancel();
  }

  if (pendingBegin !== undefined) {
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) editMetrics.markBegin();
    postToHost({ type: 'begin-edit', payload: { blockId: pendingBegin } });
  }
}

function handleListTab(textarea: HTMLTextAreaElement, dedent: boolean): void {
  const start = textarea.selectionStart;
  const lineStart = textarea.value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  if (dedent) {
    const removable = textarea.value.slice(lineStart).match(/^( {1,2}|\t)/)?.[0];
    if (!removable) return;
    textarea.setRangeText('', lineStart, lineStart + removable.length, 'preserve');
  } else {
    textarea.setRangeText('  ', lineStart, lineStart, 'preserve');
  }
  textarea.dispatchEvent(new InputEvent('input', {
    bubbles: true,
    inputType: 'insertText',
  }));
}

function releaseBlockEditHeight(element: HTMLElement): void {
  element.classList.remove('markdown-source-preview-block--editing');
  element.style.removeProperty('height');
  element.style.removeProperty('min-height');
  element.style.removeProperty('max-height');
  delete element.dataset.editLockedHeight;
}

function refreshBlock(blockId: string, html: string): void {
  const editor = _activeBlockEditor;
  if (editor?.blockId === blockId) {
    closeActiveEditor();
    if (editor.element.isConnected) {
      editor.element.innerHTML = editor.originalHtml;
    }
    releaseBlockEditHeight(editor.element);
  }
  blockStore.upsert(blockId, html);
  insertEditor.hideMarker();
}

function showBlockEditError(blockId: string, message: string): void {
  const editor = _activeBlockEditor;
  if (!editor || editor.blockId !== blockId) return;
  // Allow the next Cmd/Ctrl+S after a rejected save.
  editSave.clearSave();
  // Drop the pending block switch tied to a failed save and keep editing.
  _pendingBeginBlockId = undefined;
  const error = editor.element.querySelector<HTMLElement>('.markdown-source-preview-block-editor__error');
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }
}

function handleInit(payload: InitPayload): void {
  _currentGeneration = payload.generation;
  // Kick off the Mermaid module import before anything else so it overlaps
  // initial layout, the rest-block stream, and highlighting.
  if (payload.hasMermaid) {
    mermaidQueue.preload();
  }
  if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
    (window as Window & { __MARKDOWN_SOURCE_PREVIEW_INIT__?: unknown }).__MARKDOWN_SOURCE_PREVIEW_INIT__ = {
      parseMs: payload.parseMs,
      renderMs: payload.renderMs,
      initialBlockCount: payload.initialBlockCount,
      totalBlockCount: payload.totalBlockCount,
    };
  }

  // Initial HTML may already be embedded in body or arrive via
  // postMessage; measure the initial-display milestone here
  afterTwoFrames(() => {
    const ms = performance.now() - _bootMs;
    Instrumentation.emit('first-paint-2raf', ms, {
      generation: payload.generation,
      initialBlocks: payload.initialBlockCount,
      totalBlocks: payload.totalBlockCount,
      parseMs: payload.parseMs,
      renderMs: payload.renderMs,
    });
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
      postToHost({ type: 'diagnostic', payload: { event: 'first-paint-2raf', ms } });
    }
  });

  highlightQueue.attach(root);
  mermaidQueue.attach(root);
  insertEditor.syncEmptyEditor();
}

function handlePatch(payload: PatchPayload): void {
  // Diagnostics-only captures; the LAB constant folds these away in
  // production builds.
  const isLab = __MARKDOWN_SOURCE_PREVIEW_LAB__;
  const receivedAt = isLab ? performance.now() : 0;
  const webviewReceivedEpochMs = isLab ? performance.timeOrigin + receivedAt : 0;
  const queueAtReceive = isLab ? renderQueue.telemetry : null;
  // Drop patches from older generations
  if (payload.generation < _currentGeneration) {
    console.warn(`[Markdown Source Preview] stale patch dropped gen=${payload.generation} current=${_currentGeneration}`);
    return;
  }
  _currentGeneration = payload.generation;

  const activeBlockId = _activeBlockEditor?.blockId;
  const activeDeleted = activeBlockId !== undefined
    && payload.patches.some(patch => patch.blockId === activeBlockId && patch.op === 'delete');
  if (activeDeleted) {
    // Close the island only when the block itself disappears. For other
    // external changes keep the draft; the host re-verifies version/hash
    // on save.
    closeActiveEditor();
    _pendingBeginBlockId = undefined;
  }

  const domApplyStarted = isLab ? performance.now() : 0;
  const domApplyStartedEpochMs = isLab ? performance.timeOrigin + domApplyStarted : 0;
  let applied = 0;
  const changedBlockIds: string[] = [];

  for (const patch of payload.patches) {
    changedBlockIds.push(patch.blockId);
    if (!activeDeleted && patch.blockId === activeBlockId && patch.op !== 'delete') {
      // The editing block's DOM is owned by the textarea island; applying
      // the patch here would drop the draft, so only keep ack correlation.
      applied++;
      continue;
    }
    switch (patch.op) {
      case 'insert':
        renderQueue.enqueueInsert(patch.blockId, patch.html ?? '', patch.beforeId, payload.generation, patch.contentHash);
        applied++;
        break;
      case 'update':
        renderQueue.enqueueUpdate(patch.blockId, patch.html ?? '', payload.generation, patch.contentHash);
        applied++;
        break;
      case 'delete':
        renderQueue.dequeue(patch.blockId);
        blockStore.remove(patch.blockId);
        applied++;
        break;
    }
  }

  // flush applies only CHUNK_SIZE items to the DOM synchronously
  renderQueue.flush();

  if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
    editMetrics.patchApplied(changedBlockIds.length > 0);
  }

  // domApplyMs: synchronous time from message receipt to flush
  // completion. Remaining rest blocks continue on later rAFs, but
  // changed blocks (including the sentinel) are always in the first
  // flush.
  const domApplyEnded = isLab ? performance.now() : 0;
  const domApplyEndedEpochMs = isLab ? performance.timeOrigin + domApplyEnded : 0;
  const domApplyMs = isLab ? +(domApplyEnded - domApplyStarted).toFixed(1) : 0;
  const webviewQueueWaitMs = isLab ? +(domApplyStarted - receivedAt).toFixed(3) : 0;

  // Emit performance marks for patched blocks
  for (const blockId of changedBlockIds) {
    try {
      performance.mark(`markdown-source-preview:block-applied:${payload.generation}:${blockId}`);
    } catch {}
  }

  if (applied > 0) {
    if (isLab && queueAtReceive) {
      const appliedAt = domApplyEnded;
      Instrumentation.emit('patch-applied', domApplyMs, { gen: payload.generation, patches: applied });
      // Report back to the host including DOM apply time
      const ackSentEpochMs = performance.timeOrigin + performance.now();
      const queueAfterFlush = renderQueue.telemetry;
      const record = {
        generation: payload.generation,
        blockIds: changedBlockIds,
        appliedAt,
        diagnostics: {
          domApplyMs,
          webviewReceivedEpochMs,
          domApplyStartedEpochMs,
          domApplyEndedEpochMs,
          ackSentEpochMs,
          webviewQueueWaitMs,
          queueLengthAtReceive: queueAtReceive.queueLength,
          urgentQueueLengthAtReceive: queueAtReceive.urgentLength,
          urgentStartWaitMs: renderQueue.telemetry.urgentStartWaitMs,
          backgroundChunkLastMs: queueAfterFlush.backgroundChunkLastMs,
          backgroundChunkMaxMs: queueAfterFlush.backgroundChunkMaxMs,
          backgroundChunkCount: queueAfterFlush.backgroundChunkCount,
        },
      };
      postToHost({
        type: 'patch-applied',
        payload: record,
      });

      // Record on window so diagnostics can read it via frame.evaluate()
      (window as any).__MARKDOWN_SOURCE_PREVIEW_LAST_PATCH__ = record;
    }
  }

  insertEditor.hideMarker();
  insertEditor.syncEmptyEditor();
}

// Diagnostics message handler (ack record echoed back by the host)

function handleDiagnostic(payload: DiagnosticPayload): void {
  if (!__MARKDOWN_SOURCE_PREVIEW_LAB__) return;
  if (payload.event === 'ack-record' && payload.extra) {
    // Write host-computed patchAckMs / hostPrepareMs to window;
    // diagnostics read this via frame.evaluate().
    const ack = { ...payload.extra };
    (window as any).__MARKDOWN_SOURCE_PREVIEW_ACKS__ ??= {};
    (window as any).__MARKDOWN_SOURCE_PREVIEW_ACKS__[String(ack.generation)] = ack;
    (window as any).__MARKDOWN_SOURCE_PREVIEW_LAST_ACK__ = ack;
    Instrumentation.emit('ack-record', payload.ms, payload.extra);
  }
}

function scrollToLine(payload: ScrollPayload): void {
  const { line } = payload;
  const blocks = [...root.querySelectorAll<HTMLElement>('[data-line]')];
  const el = blocks.reduce<HTMLElement | null>((nearest, block) => {
    const blockLine = Number(block.dataset.line);
    return blockLine <= line ? block : nearest;
  }, null) ?? blocks[0] ?? null;
  if (el) {
    if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
      (window as Window & { __MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_SCROLL_TRACE__?: string[] })
        .__MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_SCROLL_TRACE__?.push(`host-scroll line=${line} token=${payload.token}`);
    }
    if (_programmaticScrollTimer !== undefined) {
      window.clearTimeout(_programmaticScrollTimer);
    }
    _sourceScrollToken = payload.token;
    _programmaticScrollLine = Number(el.dataset.line);
    el.scrollIntoView({ block: 'start', behavior: 'auto' });
    _programmaticScrollTimer = window.setTimeout(clearProgrammaticScroll, 1000);
  }
}

// ---------- LongTask observer ----------

let longTaskObserver: PerformanceObserver | null = null;
if (__MARKDOWN_SOURCE_PREVIEW_LAB__ && typeof PerformanceObserver !== 'undefined') {
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      editMetrics.recordLongTask(entry.duration);
      if (entry.duration >= 1000) {
        Instrumentation.emit('long-task-1s', entry.startTime, { duration: entry.duration });
        postToHost({
          type: 'diagnostic',
          payload: { event: 'long-task-1s', ms: entry.startTime, extra: { duration: entry.duration } },
        });
      }
    }
  });
  try {
    observer.observe({ type: 'longtask', buffered: true });
    longTaskObserver = observer;
  } catch {
    observer.disconnect();
  }
}

let cleanupSnapshot: WebviewCleanupSnapshot | undefined;

function disposeWebview(): WebviewCleanupSnapshot {
  if (cleanupSnapshot) return cleanupSnapshot;
  lifecycleController.abort();
  insertEditor.dispose();
  renderQueue.dispose();
  highlightQueue.dispose();
  mermaidQueue.dispose();
  longTaskObserver?.disconnect();
  longTaskObserver = null;
  disposeInstrumentation();
  clearProgrammaticScroll();
  const renderCleanup = renderQueue.cleanupState;
  const highlightCleanup = highlightQueue.cleanupState;
  const mermaidCleanup = mermaidQueue.cleanupState;
  cleanupSnapshot = {
    renderQueueDisposed: renderCleanup.disposed,
    highlightQueueDisposed: highlightCleanup.disposed,
    mermaidQueueDisposed: mermaidCleanup.disposed,
    highlightObserversDisconnected: highlightCleanup.observersDisconnected,
    mermaidObserversDisconnected: mermaidCleanup.observersDisconnected,
    performanceObserverDisconnected: longTaskObserver === null && isInstrumentationDisposed(),
    listenersRemoved: lifecycleController.signal.aborted,
    pendingAnimationFrames: renderCleanup.pendingAnimationFrames,
    pendingIdleCallbacks: highlightCleanup.pendingIdleCallbacks + mermaidCleanup.pendingIdleCallbacks,
    pendingBlocks: renderCleanup.pendingBlocks,
    pendingMermaidJobs: mermaidCleanup.pendingJobs,
    activeMermaidRenders: mermaidCleanup.activeRenders,
  };
  if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
    (window as Window & { __MARKDOWN_SOURCE_PREVIEW_CLEANUP__?: WebviewCleanupSnapshot }).__MARKDOWN_SOURCE_PREVIEW_CLEANUP__ =
      cleanupSnapshot;
  }
  return cleanupSnapshot;
}

window.addEventListener('pagehide', () => {
  const cleanup = disposeWebview();
  if (__MARKDOWN_SOURCE_PREVIEW_LAB__) {
    try {
      postToHost({ type: 'webview-disposed-best-effort', payload: { cleanup } });
    } catch {
      // The Webview transport may be gone during page teardown.
    }
  }
}, { once: true });
