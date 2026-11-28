import DOMPurify from 'dompurify';

export class BlockStore {
  private readonly _idToEl = new Map<string, HTMLElement>();

  constructor(private readonly _root: HTMLElement) {
    // register blocks already present in the initial HTML
    this._scanExisting();
  }

  private _scanExisting(): void {
    const els = this._root.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const el of els) {
      const id = el.dataset.blockId;
      if (id) this._idToEl.set(id, el);
    }
  }

  get(blockId: string): HTMLElement | undefined {
    return this._idToEl.get(blockId);
  }

  /**
   * Inserts or updates a block. `beforeId` inserts before that element;
   * null/omitted appends at the end.
   */
  upsert(
    blockId: string,
    html: string,
    beforeId?: string | null,
    generation?: number,
    contentHash?: string,
  ): HTMLElement | null {
    // Block HTML originates from the extension host; sanitize before any
    // DOM insertion so untrusted markup cannot reach the webview.
    const safeHtml = DOMPurify.sanitize(html);
    const existing = this._idToEl.get(blockId);
    if (existing) {
      existing.outerHTML = safeHtml;
      // outerHTML replaces the element, so it must be re-fetched
      const newEl = this._root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`);
      if (newEl) {
        this._setMetadata(newEl, generation, contentHash);
        this._idToEl.set(blockId, newEl);
      }
      return newEl;
    }

    const temp = document.createElement('template');
    temp.innerHTML = safeHtml;
    const newEl = temp.content.firstElementChild as HTMLElement | null;
    if (!newEl) return null;

    this._setMetadata(newEl, generation, contentHash);

    if (beforeId) {
      const beforeEl = this._idToEl.get(beforeId);
      if (beforeEl) {
        this._root.insertBefore(newEl, beforeEl);
        this._idToEl.set(blockId, newEl);
        return newEl;
      }
    }

    this._root.appendChild(newEl);
    this._idToEl.set(blockId, newEl);
    return newEl;
  }

  remove(blockId: string): void {
    const el = this._idToEl.get(blockId);
    if (el) {
      el.remove();
      this._idToEl.delete(blockId);
    }
  }

  private _setMetadata(el: HTMLElement, generation?: number, contentHash?: string): void {
    if (generation !== undefined) el.dataset.generation = String(generation);
    if (contentHash) el.dataset.contentHash = contentHash;
  }
}
