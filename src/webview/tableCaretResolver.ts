/** Maps click positions in rendered blocks to textarea caret positions. */

export interface TableBeginTarget {
  lineIndex: number;
  cellIndex: number;
  cellX: number;
  rowX: number;
}

let _measureCanvas: HTMLCanvasElement | undefined;

function measureTextWidth(text: string, el: HTMLElement): number {
  const cs = getComputedStyle(el);
  _measureCanvas ??= document.createElement('canvas');
  const ctx = _measureCanvas.getContext('2d');
  if (!ctx) return 0;
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  return ctx.measureText(text).width;
}

/**
 * Resolves a source line inside the textarea, places the caret through
 * `placeCaret`, then centers the textarea on that line.
 */
function positionTextareaAtLine(
  textarea: HTMLTextAreaElement,
  source: string,
  requestedLine: number,
  placeCaret: (line: string, lineStart: number) => void,
): void {
  const lines = source.split('\n');
  const lineIndex = Math.min(lines.length - 1, Math.max(0, requestedLine));
  let lineStart = 0;
  for (let i = 0; i < lineIndex; i++) lineStart += lines[i].length + 1;
  placeCaret(lines[lineIndex] ?? '', lineStart);
  const cs = getComputedStyle(textarea);
  const lineHeight = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2 || 20;
  textarea.scrollTop = Math.max(0, lineIndex * lineHeight - textarea.clientHeight / 2);
}

/**
 * Maps a click position (normalized block coordinates) to a textarea
 * caret position and scroll offset. Line/column are render approximations.
 */
export function applyBeginPoint(
  textarea: HTMLTextAreaElement,
  source: string,
  point: { x: number; y: number },
): void {
  const lineCount = source.split('\n').length;
  positionTextareaAtLine(
    textarea,
    source,
    Math.floor(point.y * lineCount),
    (line, lineStart) => {
      // Approximate average glyph width from the first 400 chars of very long lines
      const sample = line.slice(0, 400);
      const sampleWidth = measureTextWidth(sample, textarea);
      const charWidth = sampleWidth > 0 ? sampleWidth / Math.max(1, sample.length) : 0;
      const column = charWidth > 0
        ? Math.round((point.x * textarea.clientWidth) / charWidth)
        : 0;
      const caret = lineStart + Math.min(Math.max(column, 0), line.length);
      textarea.setSelectionRange(caret, caret);
    },
  );
}

/**
 * Resolves a click inside a rendered table to a source line and cell.
 * Rendered rows map to source lines as: thead row -> line 0 (header),
 * tbody row i -> line i + 2 (line 1 is the separator, which has no row).
 */
export function describeTableClick(
  block: HTMLElement,
  event: MouseEvent,
): TableBeginTarget | undefined {
  const table = block.querySelector('table');
  if (!table) return undefined;
  const rows = Array.from(table.querySelectorAll('tr'));
  if (rows.length === 0) return undefined;

  let row = event.target instanceof Element
    ? event.target.closest('tr')
    : null;
  if (!row || !table.contains(row)) {
    row = rows.find(r => {
      const rect = r.getBoundingClientRect();
      return event.clientY >= rect.top && event.clientY < rect.bottom;
    }) ?? null;
  }
  if (!row) return undefined;

  const rowIndex = rows.indexOf(row);
  const headerRows = table.querySelector('thead')?.querySelectorAll('tr').length ?? 0;
  const inHeader = rowIndex < headerRows;
  const lineIndex = inHeader ? 0 : rowIndex - headerRows + 2;

  const cell = event.target instanceof Element
    ? event.target.closest('td,th')
    : null;
  const validCell = cell && row.contains(cell) ? cell : null;
  const cellIndex = validCell
    ? Array.from(row.children).indexOf(validCell)
    : -1;

  const rowRect = row.getBoundingClientRect();
  const rowX = rowRect.width > 0
    ? Math.min(1, Math.max(0, (event.clientX - rowRect.left) / rowRect.width))
    : 0.5;

  let cellX = rowX;
  if (validCell) {
    const cellRect = validCell.getBoundingClientRect();
    // Exclude cell padding so the fraction maps onto the text area.
    const cs = getComputedStyle(validCell);
    const padLeft = parseFloat(cs.paddingLeft) || 0;
    const padRight = parseFloat(cs.paddingRight) || 0;
    const innerWidth = cellRect.width - padLeft - padRight;
    if (innerWidth > 0) {
      cellX = Math.min(1, Math.max(0, (event.clientX - cellRect.left - padLeft) / innerWidth));
    } else if (cellRect.width > 0) {
      cellX = Math.min(1, Math.max(0, (event.clientX - cellRect.left) / cellRect.width));
    }
  }

  return { lineIndex, cellIndex, cellX, rowX };
}

/**
 * Content ranges (between unescaped `|` delimiters) of a table source line.
 * Handles the canonical `| a | b |` form; lines without a leading pipe
 * fall back to proportional placement.
 */
function tableLineCellRanges(line: string): { start: number; end: number }[] {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') pipes.push(i);
  }
  if (pipes.length < 2) return [];
  const leadingPipe = /^\s*\|/.test(line);
  if (!leadingPipe) return [];
  const ranges: { start: number; end: number }[] = [];
  for (let i = 0; i + 1 < pipes.length; i++) {
    ranges.push({ start: pipes[i] + 1, end: pipes[i + 1] });
  }
  return ranges;
}

function tableCellCaretColumn(
  line: string,
  cellIndex: number,
  cellX: number,
  rowX: number,
): number {
  const ranges = tableLineCellRanges(line);
  if (cellIndex >= 0 && cellIndex < ranges.length) {
    const { start, end } = ranges[cellIndex];
    // Trim surrounding padding spaces so the fraction maps to content.
    let s = start;
    let e = end;
    while (s < e && /\s/.test(line[s])) s++;
    while (e > s && /\s/.test(line[e - 1])) e--;
    if (e <= s) return s;
    return Math.min(e, s + Math.round(cellX * (e - s)));
  }
  return Math.min(line.length, Math.round(rowX * line.length));
}

/** Applies a table click target to caret position and scroll. */
export function applyTableBeginPoint(
  textarea: HTMLTextAreaElement,
  source: string,
  target: TableBeginTarget,
): void {
  positionTextareaAtLine(textarea, source, target.lineIndex, (line, lineStart) => {
    const caret = lineStart + tableCellCaretColumn(
      line, target.cellIndex, target.cellX, target.rowX,
    );
    textarea.setSelectionRange(caret, caret);
  });
}
