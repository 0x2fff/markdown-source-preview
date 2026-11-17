/** Live Mermaid preview for the split block editor. */

import type { MermaidQueue } from './mermaidQueue.js';

const MERMAID_DRAFT_DEBOUNCE_MS = 150;

/** Extracts the diagram source from the fenced block markdown in the editor. */
function mermaidDraftSource(markdown: string): string {
  const fenced = markdown.match(/^```[^\n]*\n([\s\S]*?)```/);
  return fenced ? fenced[1].replace(/\n+$/, '') : markdown;
}

export interface MermaidDraftPreviewOptions {
  island: HTMLElement;
  canvas: HTMLElement;
  status: HTMLElement;
  textarea: HTMLTextAreaElement;
  initialSource: string;
  mermaidQueue: MermaidQueue;
  signal: AbortSignal;
}

/**
 * Live preview for the Mermaid split editor. Renders bypass the document
 * FIFO queue; a generation counter plus the canvas's connectedness discard
 * stale results, and the last successful SVG stays visible on errors.
 */
export function startMermaidDraftPreview(options: MermaidDraftPreviewOptions): void {
  const { island, canvas, status, textarea, initialSource, mermaidQueue, signal } = options;
  let generation = 0;
  let timer: number | undefined;
  let composing = false;

  // The dock height must be a px value: percentages inside padding resolve
  // against width, not height. The island height is locked for the session.
  const dockHeight = Math.min(260, Math.max(120, Math.round(island.clientHeight * 0.4)));
  island.style.setProperty('--preview-dock-height', `${dockHeight}px`);

  const render = async (markdown: string): Promise<void> => {
    const gen = ++generation;
    try {
      const { svg } = await mermaidQueue.renderSource(mermaidDraftSource(markdown));
      if (gen !== generation || !canvas.isConnected) return;
      canvas.innerHTML = svg;
      status.textContent = '';
      status.hidden = true;
    } catch (error) {
      if (gen !== generation || !canvas.isConnected) return;
      // Keep the previous SVG; report the parse/render error in the strip.
      status.textContent = `Mermaid error: ${error instanceof Error ? error.message : String(error)}`;
      status.hidden = false;
    }
  };
  const schedule = (): void => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = undefined;
      void render(textarea.value);
    }, MERMAID_DRAFT_DEBOUNCE_MS);
  };

  textarea.addEventListener('input', () => {
    if (!composing) schedule();
  }, { signal });
  textarea.addEventListener('compositionstart', () => {
    composing = true;
  }, { signal });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    schedule();
  }, { signal });

  void render(initialSource);
}
