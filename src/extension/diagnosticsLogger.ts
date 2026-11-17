/** Diagnostics-only logging for the extension host. */

import * as fs from 'fs';

export function logDiagnostics(message: string): void {
  if (!__MARKDOWN_SOURCE_PREVIEW_LAB__ || process.env.MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS !== '1') return;
  console.log(message);
  const logPath = process.env.MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_LOG;
  if (logPath) fs.appendFileSync(logPath, `${message}\n`, 'utf8');
}

interface ActiveEditLogInfo {
  blockId: string;
  baseDocumentVersion: number;
  baseSourceHash: string;
  originalSource: string;
}

export interface EditSaveLogEntry {
  activeEdit: ActiveEditLogInfo;
  range: { startOffset: number; endOffset: number };
  replacement: string;
  applyEditMs: number;
  commitMs: number;
  documentVersion: number;
  outsideEqual: boolean;
  beforeBytes: number;
  afterBytes: number;
  noOp: boolean;
}

export function logEditSave(entry: EditSaveLogEntry): void {
  const { activeEdit } = entry;
  logDiagnostics(`[MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_EDIT_SAVE] ${JSON.stringify({
    blockId: activeEdit.blockId,
    baseVersion: activeEdit.baseDocumentVersion,
    documentVersion: entry.documentVersion,
    startOffset: entry.range.startOffset,
    endOffset: entry.range.endOffset,
    baseSourceHash: activeEdit.baseSourceHash,
    originalBytes: Buffer.byteLength(activeEdit.originalSource, 'utf8'),
    replacementBytes: Buffer.byteLength(entry.replacement, 'utf8'),
    beforeBytes: entry.beforeBytes,
    afterBytes: entry.afterBytes,
    applyEditMs: +entry.applyEditMs.toFixed(3),
    commitMs: +entry.commitMs.toFixed(3),
    outsideRangeEqual: entry.outsideEqual,
    noOp: entry.noOp,
  })}`);
}

export function logEditMode(mode: 'read' | 'edit', ms: number): void {
  logDiagnostics(`[MARKDOWN_SOURCE_PREVIEW_DIAGNOSTICS_EDIT_MODE] ${JSON.stringify({
    mode,
    ms: +ms.toFixed(3),
  })}`);
}
