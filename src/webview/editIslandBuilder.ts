/** DOM construction for the inline block editor island. */

import { isCodeHighlightKind } from './codeEditorHighlight.js';

export interface MermaidPreviewElements {
  canvas: HTMLElement;
  status: HTMLElement;
}

export interface EditIslandElements {
  island: HTMLElement;
  textarea: HTMLTextAreaElement;
  codeEditorWrap?: HTMLElement;
  codePre?: HTMLElement;
  codeEl?: HTMLElement;
  mermaidPreview?: MermaidPreviewElements;
}

export function buildEditIsland(blockKind: string, source: string): EditIslandElements {
  const island = document.createElement('div');
  island.className = 'markdown-source-preview-block-editor';

  const textarea = document.createElement('textarea');
  textarea.className = 'markdown-source-preview-block-editor__input';
  textarea.setAttribute('aria-label', 'Markdown block source');
  textarea.spellcheck = false;
  textarea.value = source;

  const error = document.createElement('div');
  error.className = 'markdown-source-preview-block-editor__error';
  error.setAttribute('aria-live', 'polite');
  error.hidden = true;

  let codeEditorWrap: HTMLElement | undefined;
  let codePre: HTMLElement | undefined;
  let codeEl: HTMLElement | undefined;
  let mermaidPreview: MermaidPreviewElements | undefined;

  // For fence/code_block the textarea text is transparent and overlaid
  // on a background highlight.js layer; caret/IME/undo stay native.
  if (isCodeHighlightKind(blockKind)) {
    codeEditorWrap = document.createElement('div');
    codeEditorWrap.className = 'markdown-source-preview-code-editor';
    codePre = document.createElement('pre');
    codePre.className = 'markdown-source-preview-code-editor__highlight';
    codePre.setAttribute('aria-hidden', 'true');
    codeEl = document.createElement('code');
    codePre.append(codeEl);
    codeEditorWrap.append(codePre, textarea);
    island.append(codeEditorWrap, error);
    textarea.classList.add('markdown-source-preview-code-editor__input');
  } else if (blockKind === 'mermaid') {
    // Split editor: rendered preview beside the source textarea. The two
    // panes scroll independently; errors go to the status strip, never
    // overlaid on the SVG.
    island.classList.add('markdown-source-preview-mermaid-editor');
    const previewPane = document.createElement('div');
    previewPane.className = 'markdown-source-preview-mermaid-editor__preview';
    const canvas = document.createElement('div');
    canvas.className = 'markdown-source-preview-mermaid-editor__canvas';
    previewPane.append(canvas);

    const sourcePane = document.createElement('div');
    sourcePane.className = 'markdown-source-preview-mermaid-editor__source';
    textarea.classList.add('markdown-source-preview-mermaid-editor__input');
    sourcePane.append(textarea);

    const status = document.createElement('div');
    status.className = 'markdown-source-preview-mermaid-editor__status markdown-source-preview-block-editor__error';
    status.setAttribute('aria-live', 'polite');
    status.hidden = true;

    island.append(previewPane, sourcePane, status);
    mermaidPreview = { canvas, status };
  } else {
    island.append(textarea, error);
  }

  return { island, textarea, codeEditorWrap, codePre, codeEl, mermaidPreview };
}
