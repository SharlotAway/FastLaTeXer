import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import PdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker';
import { useText } from '../preferences';

if (!pdfjs.GlobalWorkerOptions.workerPort) {
  pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();
}

export interface PreviewHandle {
  jumpTo: (page: number, x: number, y: number, image?: boolean) => void;
  clearHighlight: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
}

interface Highlight {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  image?: boolean;
}

interface PdfPageData {
  number: number;
  viewport: pdfjs.PageViewport;
}

type Matrix = [number, number, number, number, number, number];
type PdfLink = { id: string; rect: number[]; url?: string; dest?: string | unknown[] };

async function matchingImage(page: pdfjs.PDFPageProxy, x: number, y: number, tolerance = 18) {
  const { fnArray, argsArray } = await page.getOperatorList();
  const viewport = page.getViewport({ scale: 1 });
  const identity: Matrix = [1, 0, 0, 1, 0, 0];
  let matrix = identity;
  const stack: Matrix[] = [];
  let closest: Omit<Highlight, 'page'> | undefined;
  let bestDistance = tolerance;
  let bestCenterDistance = Infinity;
  const consider = (transform: Matrix) => {
    const combined = pdfjs.Util.transform(viewport.transform, transform);
    const points = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) =>
      [combined[0] * u + combined[2] * v + combined[4], combined[1] * u + combined[3] * v + combined[5]]);
    const left = Math.min(...points.map((point) => point[0]));
    const top = Math.min(...points.map((point) => point[1]));
    const right = Math.max(...points.map((point) => point[0]));
    const bottom = Math.max(...points.map((point) => point[1]));
    const distance = Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
    const centerDistance = Math.hypot((left + right) / 2 - x, (top + bottom) / 2 - y);
    if (distance > bestDistance || (distance === bestDistance && centerDistance >= bestCenterDistance)) return;
    bestDistance = distance;
    bestCenterDistance = centerDistance;
    closest = { x: left, y: top, width: right - left, height: bottom - top, image: true };
  };
  const ops = pdfjs.OPS;
  fnArray.forEach((fn, index) => {
    const args = argsArray[index];
    if (fn === ops.save || fn === ops.paintFormXObjectBegin) {
      stack.push(matrix);
      if (fn === ops.paintFormXObjectBegin && args[0]) matrix = pdfjs.Util.transform(matrix, args[0]) as Matrix;
    } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd) {
      matrix = stack.pop() ?? identity;
    } else if (fn === ops.transform) {
      matrix = pdfjs.Util.transform(matrix, args) as Matrix;
    } else if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject) {
      consider(matrix);
    } else if (fn === ops.paintImageXObjectRepeat) {
      const [, scaleX, scaleY, positions] = args;
      for (let i = 0; i < positions.length; i += 2) {
        consider(pdfjs.Util.transform(matrix, [scaleX, 0, 0, scaleY, positions[i], positions[i + 1]]) as Matrix);
      }
    } else if (fn === ops.paintInlineImageXObjectGroup) {
      for (const entry of args[1]) consider(pdfjs.Util.transform(matrix, entry.transform) as Matrix);
    }
  });
  return closest;
}

const zoomBy = (scale: number, direction: number) => Math.max(0.4, Math.min(4, scale + direction * 0.2));

function pdfCaret(x: number, y: number) {
  const caret = document.caretRangeFromPoint(x, y);
  if (!caret || !caret.startContainer.parentElement?.closest('.pdf-text-layer')) return null;
  return { node: caret.startContainer, offset: caret.startOffset };
}

class PdfAssets {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    return new Uint8Array(await window.api.readPdfAsset(kind, filename));
  }
}

interface Props {
  pdfBytes: ArrayBuffer | null;
  documentPath: string | null;
  onDoubleClick: (page: number, x: number, y: number, image?: { x: number; y: number }) => void;
}

function PdfPage({
  pdfDoc,
  pageNumber,
  viewport,
  highlight,
  onDoubleClick,
  registerRef,
  onDestination,
  onTextReady,
}: {
  pdfDoc: pdfjs.PDFDocumentProxy;
  pageNumber: number;
  viewport: PdfPageData['viewport'];
  highlight: Highlight | null;
  onDoubleClick: Props['onDoubleClick'];
  registerRef: (el: HTMLDivElement | null) => void;
  onDestination: (dest: string | unknown[]) => Promise<void>;
  onTextReady: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [links, setLinks] = useState<PdfLink[]>([]);

  useEffect(() => {
    let active = true;
    setLinks([]);
    void pdfDoc.getPage(pageNumber).then((page) => page.getAnnotations({ intent: 'display' })).then((annotations) => {
      if (active) setLinks(annotations.filter((item) => item.subtype === 'Link' &&
        (item.dest || /^(?:https?:|mailto:)/i.test(item.url ?? ''))));
    }).catch(console.error);
    return () => { active = false; };
  }, [pdfDoc, pageNumber]);

  useEffect(() => {
    registerRef(wrapRef.current);
  }, [registerRef]);

  useEffect(() => {
    let cancelled = false;
    let renderTask: ReturnType<pdfjs.PDFPageProxy['render']> | undefined;
    let textLayer: pdfjs.TextLayer | undefined;
    const text = textRef.current;
    (async () => {
      const canvas = canvasRef.current;
      if (!canvas || !text) return;
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      renderTask = page.render({ canvas, viewport, transform: [dpr, 0, 0, dpr, 0, 0] });
      text.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
      textLayer = new pdfjs.TextLayer({ container: text, viewport, textContentSource: page.streamTextContent() });
      await Promise.all([renderTask.promise, textLayer.render()]);
      if (!cancelled) onTextReady();
    })().catch((error) => { if (!cancelled) console.error(error); });
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      text?.replaceChildren();
    };
  }, [pdfDoc, pageNumber, viewport, onTextReady]);

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.altKey || (e.target as Element).closest('.pdf-link')) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = (e.clientX - rect.left) / viewport.scale;
    const y = (e.clientY - rect.top) / viewport.scale;
    if ((e.target as Element).closest('.pdf-text-layer span')) {
      onDoubleClick(pageNumber, x, y);
      return;
    }
    void pdfDoc.getPage(pageNumber).then((page) => matchingImage(page, x, y, 0)).then((image) => {
      // The graphic's TeX box is anchored at its baseline.
      onDoubleClick(pageNumber, x, y, image ? {
        x: image.x + image.width / 2,
        y: image.y + image.height - 0.1,
      } : undefined);
    }, () => onDoubleClick(pageNumber, x, y));
  };

  return (
    <div className="pdf-page" ref={wrapRef} onDoubleClick={handleDoubleClick}>
      <canvas ref={canvasRef} style={{ width: viewport.width, height: viewport.height }} />
      <div className="pdf-text-layer" ref={textRef} />
      {links.map(({ id, rect, url, dest }) => {
        const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
        const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
        return <a key={id} className="pdf-link" href={url ?? '#'} title={url ?? (typeof dest === 'string' ? dest : 'PDF destination')}
          style={{ left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) }}
          onClick={(event) => {
            event.preventDefault();
            if (event.altKey) return;
            if (dest) void onDestination(dest).catch(console.error);
            else if (url) void window.api.openPdfLink?.(url).catch(console.error);
          }} />;
      })}
      {highlight && (
        <div
          className={highlight.image ? 'pdf-highlight pdf-highlight-image' : 'pdf-highlight'}
          style={{
            left: highlight.x * viewport.scale, top: highlight.y * viewport.scale,
            width: highlight.width * viewport.scale, height: highlight.height * viewport.scale,
          }}
        />
      )}
      <div className="pdf-page-num">{pageNumber}</div>
    </div>
  );
}

type PdfPosition = { page: number; x: number; y: number; visiblePage?: number };

function findPdfText(view: HTMLElement, query: string) {
  const matches: Range[] = [];
  if (!query) return matches;
  const pattern = new RegExp(query.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu');
  for (const layer of view.querySelectorAll('.pdf-text-layer')) {
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    const parts: { node: Node; start: number; end: number }[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeName === 'BR') text += ' ';
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent) continue;
      parts.push({ node, start: text.length, end: text.length + node.textContent.length });
      text += node.textContent;
    }
    let partIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      while (partIndex < parts.length && parts[partIndex].end <= start) partIndex++;
      const first = parts[partIndex];
      let lastIndex = partIndex;
      while (lastIndex < parts.length && parts[lastIndex].end < end) lastIndex++;
      const last = parts[lastIndex];
      if (!first || !last) continue;
      const range = new Range();
      range.setStart(first.node, Math.max(0, start - first.start));
      range.setEnd(last.node, end - last.start);
      matches.push(range);
    }
  }
  return matches;
}

const PreviewPane = forwardRef<PreviewHandle, Props>(({ pdfBytes, documentPath, onDoubleClick }, ref) => {
  const t = useText();
  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [pages, setPages] = useState<PdfPageData[]>([]);
  const [scale, setScale] = useState(1.3);
  const [error, setError] = useState('');
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [altHeld, setAltHeld] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const pan = useRef<{ id: number; x: number; y: number; left: number; top: number; moving: boolean } | null>(null);
  const textAnchor = useRef<{ id: number; x: number; y: number; caret: NonNullable<ReturnType<typeof pdfCaret>> } | null>(null);
  const lastPan = useRef(0);
  const jumpId = useRef(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const pageJumpScrollTop = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [textRevision, setTextRevision] = useState(0);
  const onTextReady = useCallback(() => setTextRevision((revision) => revision + 1), []);
  const searchRef = useRef<HTMLInputElement>(null);
  const lastSearch = useRef<{ query: string; index: number } | null>(null);
  const history = useRef<{ back: PdfPosition[]; forward: PdfPosition[] }>({ back: [], forward: [] });
  const [, refreshHistory] = useState(0);
  const appliedScale = useRef(scale);
  const pendingPosition = useRef<{ position: PdfPosition; x: number; y: number } | null>(null);
  const previousPath = useRef<string | null>(null);
  const scrolledHighlight = useRef<Highlight | null>(null);
  const matches = useMemo(() => containerRef.current && searchOpen
    ? findPdfText(containerRef.current, query.trim()) : [], [query, searchOpen, textRevision, pages]);
  const selected = matches.length ? matchIndex % matches.length : 0;

  useEffect(() => {
    const match = matches[selected];
    if (!match) return;
    CSS.highlights.set('pdf-search', new Highlight(...matches));
    CSS.highlights.set('pdf-search-current', new Highlight(match));
    const shouldScroll = lastSearch.current?.query !== query || lastSearch.current?.index !== selected;
    lastSearch.current = { query, index: selected };
    const view = containerRef.current;
    const bounds = match.getBoundingClientRect();
    const frame = view?.getBoundingClientRect();
    if (shouldScroll && view && frame && (bounds.top < frame.top || bounds.bottom > frame.bottom ||
        bounds.left < frame.left || bounds.right > frame.right)) {
      view.scrollBy(bounds.left - frame.left - view.clientWidth / 3, bounds.top - frame.top - view.clientHeight / 3);
    }
    return () => {
      CSS.highlights.delete('pdf-search');
      CSS.highlights.delete('pdf-search-current');
    };
  }, [matches, query, selected]);

  function moveMatch(direction: number) {
    if (matches.length) setMatchIndex((selected + direction + matches.length) % matches.length);
  }

  function openFind() {
    setSearchOpen(true);
    requestAnimationFrame(() => searchRef.current?.select());
  }

  function positionAt(x = 0, y = 0): PdfPosition | null {
    const view = containerRef.current;
    if (!view || !pages.length) return null;
    const viewport = view.getBoundingClientRect();
    const pointY = viewport.top + Math.max(y, 14);
    const page = pages.find((entry) => (pageRefs.current[entry.number]?.getBoundingClientRect().bottom ?? 0) > pointY)
      ?? pages[pages.length - 1];
    const bounds = pageRefs.current[page.number]?.getBoundingClientRect();
    if (!bounds) return null;
    return { page: page.number, x: (viewport.left + x - bounds.left) / page.viewport.scale,
      y: (viewport.top + y - bounds.top) / page.viewport.scale };
  }

  function scrollToPosition(position: PdfPosition, x = 0, y = 0) {
    const view = containerRef.current;
    const page = pages[Math.min(position.page, pages.length) - 1];
    const bounds = page && pageRefs.current[page.number]?.getBoundingClientRect();
    if (!view || !bounds) return;
    const frame = view.getBoundingClientRect();
    view.scrollTo({
      left: view.scrollLeft + bounds.left - frame.left + position.x * page.viewport.scale - x,
      top: view.scrollTop + bounds.top - frame.top + position.y * page.viewport.scale - y,
    });
    // Near the end, the scroll limit can leave part of the previous page visible.
    pageJumpScrollTop.current = position.visiblePage === undefined ? null : view.scrollTop;
    setCurrentPage(Math.min(position.visiblePage ?? positionAt()?.page ?? page.number, pages.length));
  }

  function navigate(position: PdfPosition) {
    const from = positionAt();
    if (!from) return;
    history.current.back = [...history.current.back.slice(-49), { ...from, visiblePage: currentPage }];
    history.current.forward = [];
    scrollToPosition(position);
    refreshHistory((revision) => revision + 1);
  }

  function goToPage(page: number) {
    if (!pages.length) return;
    const target = Math.max(1, Math.min(page, pages.length));
    navigate({ page: target, x: 0, y: 0, visiblePage: target });
  }

  function moveHistory(direction: 'back' | 'forward') {
    const from = positionAt();
    const target = history.current[direction].pop();
    if (!from || !target) return;
    history.current[direction === 'back' ? 'forward' : 'back'].push({ ...from, visiblePage: currentPage });
    scrollToPosition(target);
    refreshHistory((revision) => revision + 1);
  }

  function zoom(direction: number, x: number, y: number) {
    if (!pendingPosition.current) {
      const position = positionAt(x, y);
      if (position) pendingPosition.current = { position, x, y };
    }
    setScale((value) => zoomBy(value, direction));
  }

  useEffect(() => {
    let cancelled = false;
    if (previousPath.current === documentPath) {
      const position = positionAt();
      if (position) pendingPosition.current = { position, x: 0, y: 0 };
    } else {
      previousPath.current = documentPath;
      pendingPosition.current = null;
      history.current = { back: [], forward: [] };
      setCurrentPage(1);
      setPageDraft(null);
      pageJumpScrollTop.current = null;
      containerRef.current?.scrollTo(0, 0);
      setPages([]);
      setPdfDoc(null);
    }
    setError('');
    setHighlight(null);
    jumpId.current++;
    if (!pdfBytes) return;
    (async () => {
      try {
        // PDF.js transfers its buffer to the worker. Retain the original for export.
        const task = pdfjs.getDocument({
          data: new Uint8Array(pdfBytes.slice(0)),
          cMapPacked: true,
          BinaryDataFactory: PdfAssets,
          useWorkerFetch: false,
        });
        const doc = await task.promise;
        if (cancelled) return;
        setPdfDoc(doc);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfBytes, documentPath]);

  useLayoutEffect(() => {
    if (!pages.length || pages[0].viewport.scale !== scale) return;
    appliedScale.current = scale;
    const pending = pendingPosition.current;
    if (!pending) return;
    pendingPosition.current = null;
    scrollToPosition(pending.position, pending.x, pending.y);
  }, [pages, scale]);

  useEffect(() => {
    if (!pdfDoc) {
      setPages([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const loaded: PdfPageData[] = [];
      for (let i = 1; i <= pdfDoc.numPages; i++) {
        const page = await pdfDoc.getPage(i);
        if (cancelled) return;
        loaded.push({ number: i, viewport: page.getViewport({ scale }) });
      }
      if (!cancelled) setPages(loaded);
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, scale]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const direction = event.deltaY < 0 ? 1 : -1;
      if (zoomBy(appliedScale.current, direction) === appliedScale.current) return;
      const bounds = container.getBoundingClientRect();
      zoom(direction, event.clientX - bounds.left, event.clientY - bounds.top);
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    return () => container.removeEventListener('wheel', onWheel);
  }, [pages, pdfBytes, error]);

  useEffect(() => {
    function stopPan() {
      const drag = pan.current;
      const view = containerRef.current;
      if (drag && view?.hasPointerCapture(drag.id)) view.releasePointerCapture(drag.id);
      else pan.current = null;
    }
    function keys(event: KeyboardEvent) {
      setAltHeld(event.altKey);
      if (!event.altKey) stopPan();
    }
    function blur() { setAltHeld(false); stopPan(); }
    window.addEventListener('keydown', keys);
    window.addEventListener('keyup', keys);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', keys);
      window.removeEventListener('keyup', keys);
      window.removeEventListener('blur', blur);
    };
  }, []);

  useEffect(() => {
    const view = containerRef.current;
    const page = highlight && pageRefs.current[highlight.page];
    const info = highlight && pages.find((entry) => entry.number === highlight.page);
    if (!view || !page || !highlight || !info || scrolledHighlight.current === highlight) return;
    scrolledHighlight.current = highlight;
    const bounds = page.getBoundingClientRect();
    const viewport = view.getBoundingClientRect();
    const factor = info.viewport.scale;
    view.scrollTo({
      left: view.scrollLeft + bounds.left - viewport.left + (highlight.x + highlight.width / 2) * factor - view.clientWidth / 2,
      top: view.scrollTop + bounds.top - viewport.top + (highlight.y + highlight.height / 2) * factor - view.clientHeight / 2,
      behavior: 'smooth',
    });
  }, [highlight, pages]);

  useImperativeHandle(
    ref,
    () => ({
      jumpTo(page, x, y, image) {
        const id = ++jumpId.current;
        const fallback = { page, x: Math.max(0, x - 4), y: Math.max(0, y - 13), width: 70, height: 15 };
        if (!pdfDoc || !image) {
          setHighlight(fallback);
          return;
        }
        void pdfDoc.getPage(page).then((pdfPage) => matchingImage(pdfPage, x, y)).then((bounds) => {
          if (id === jumpId.current) setHighlight(bounds ? { page, ...bounds } : fallback);
        }).catch(() => { if (id === jumpId.current) setHighlight(fallback); });
      },
      clearHighlight() {
        jumpId.current++;
        setHighlight(null);
      },
      zoomIn() {
        const view = containerRef.current;
        if (view && zoomBy(appliedScale.current, 1) !== appliedScale.current) zoom(1, view.clientWidth / 2, view.clientHeight / 2);
      },
      zoomOut() {
        const view = containerRef.current;
        if (view && zoomBy(appliedScale.current, -1) !== appliedScale.current) zoom(-1, view.clientWidth / 2, view.clientHeight / 2);
      },
    }),
    [pdfDoc, pages],
  );

  if (error) {
    return <div className="preview preview-empty">{t('预览失败', 'Preview failed')} · {error}</div>;
  }
  if (!pdfBytes) {
    return <div className="preview preview-empty">{t('编译后显示 PDF 预览', 'Compile to preview the PDF')}</div>;
  }

  return (
    <div className="pdf-workspace" onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        openFind();
      } else if (event.key === 'Escape' && searchOpen) {
        event.stopPropagation();
        setSearchOpen(false);
        lastSearch.current = null;
        containerRef.current?.focus();
      }
    }}>
      <div className="pdf-controls">
        <button className="pane-btn pdf-square-btn" aria-label={t('查找', 'Find')} title={t('查找 (Ctrl+F)', 'Find (Ctrl+F)')}
          aria-expanded={searchOpen} onClick={openFind}><span className="magnifier" aria-hidden="true" /></button>
        {([
          ['left', t('后退', 'Back'), !history.current.back.length || !pages.length, () => moveHistory('back')],
          ['right', t('前进', 'Forward'), !history.current.forward.length || !pages.length, () => moveHistory('forward')],
          ['up', t('上一页', 'Previous page'), currentPage <= 1 || !pages.length, () => goToPage(currentPage - 1)],
          ['down', t('下一页', 'Next page'), currentPage >= pages.length, () => goToPage(currentPage + 1)],
        ] as const).map(([direction, label, disabled, onClick]) => (
          <button key={direction} className="pane-btn pdf-square-btn" disabled={disabled} aria-label={label} title={label} onClick={onClick}>
            <span className="pdf-arrow" data-direction={direction} aria-hidden="true" />
          </button>
        ))}
        <div className="pdf-page-control">
          <input className="pdf-page-input" aria-label={t('页码', 'Page number')}
            title={t('输入页码后按 Enter 跳转', 'Enter a page number and press Enter')}
            inputMode="numeric" size={Math.max(3, String(pages.length).length)} disabled={!pages.length}
            value={pageDraft ?? (pages.length ? currentPage : '–')}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setPageDraft(event.target.value)}
            onBlur={() => setPageDraft(null)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape') {
                event.stopPropagation();
                setPageDraft(null);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const value = pageDraft?.trim() ?? '';
                if (/^[+-]?\d+$/.test(value)) goToPage(Number(value));
                setPageDraft(null);
                event.currentTarget.select();
              }
            }} />
          <span> / {pdfDoc?.numPages ?? '–'}</span>
        </div>
      </div>
      {searchOpen && <div className="pdf-controls">
        <input ref={searchRef} autoFocus value={query} aria-label={t('查找 PDF 文字', 'Find PDF text')}
          onChange={(event) => { setQuery(event.target.value); setMatchIndex(0); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); moveMatch(event.shiftKey ? -1 : 1); }
          }} />
        <span role="status">{matches.length ? selected + 1 : 0} / {matches.length}</span>
        <button className="pane-btn pdf-square-btn" aria-label={t('上一处匹配', 'Previous match')} title={t('上一处匹配', 'Previous match')} disabled={!matches.length} onClick={() => moveMatch(-1)}><span className="pdf-arrow" data-direction="up" aria-hidden="true" /></button>
        <button className="pane-btn pdf-square-btn" aria-label={t('下一处匹配', 'Next match')} title={t('下一处匹配', 'Next match')} disabled={!matches.length} onClick={() => moveMatch(1)}><span className="pdf-arrow" data-direction="down" aria-hidden="true" /></button>
        <button className="pane-btn" aria-label={t('关闭查找', 'Close find')} onClick={() => {
          setSearchOpen(false);
          lastSearch.current = null;
          containerRef.current?.focus();
        }}>×</button>
      </div>}
    <div className={`preview preview-pan${altHeld ? ' pan-ready' : ''}`} ref={containerRef} tabIndex={0}
      onScroll={(event) => {
        if (pageJumpScrollTop.current === event.currentTarget.scrollTop) return;
        pageJumpScrollTop.current = null;
        const position = positionAt();
        if (position) setCurrentPage(position.page);
      }}
      onPointerDown={(event) => {
        setAltHeld(event.altKey);
        if (event.button !== 0 || !(event.target as Element).closest('.pdf-page')) return;
        event.currentTarget.focus({ preventScroll: true });
        if (!event.altKey) {
          if ((event.target as Element).closest('.pdf-link')) return;
          const caret = pdfCaret(event.clientX, event.clientY);
          textAnchor.current = caret ? { id: event.pointerId, x: event.clientX, y: event.clientY, caret } : null;
          return;
        }
        textAnchor.current = null;
        event.preventDefault();
        const { scrollLeft, scrollTop } = event.currentTarget;
        pan.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: scrollLeft, top: scrollTop, moving: false };
      }}
      onPointerMove={(event) => {
        setAltHeld(event.altKey);
        const anchor = textAnchor.current;
        if (anchor && anchor.id === event.pointerId && !event.altKey && (event.buttons & 1) &&
          Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) >= 4 && anchor.caret.node.isConnected) {
          const end = pdfCaret(event.clientX, event.clientY);
          if (end) window.getSelection()?.setBaseAndExtent(anchor.caret.node, anchor.caret.offset, end.node, end.offset);
        }
        const drag = pan.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (!(event.buttons & 1) || !event.altKey) {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
          else pan.current = null;
          return;
        }
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        const view = event.currentTarget;
        if (!drag.moving) {
          if (Math.hypot(dx, dy) < 4) return;
          drag.moving = true;
          view.setPointerCapture(event.pointerId);
          view.classList.add('panning');
        }
        view.scrollLeft = drag.left - dx;
        view.scrollTop = drag.top - dy;
      }}
      onLostPointerCapture={(event) => {
        if (pan.current?.moving) lastPan.current = Date.now();
        pan.current = null;
        event.currentTarget.classList.remove('panning');
      }}
      onPointerCancel={() => { textAnchor.current = null; if (!pan.current?.moving) pan.current = null; }}
      onPointerUp={() => { textAnchor.current = null; if (!pan.current?.moving) pan.current = null; }}>
      {pdfDoc && pages.map((p) => (
        <PdfPage
          key={p.number}
          pdfDoc={pdfDoc}
          pageNumber={p.number}
          viewport={p.viewport}
          highlight={highlight && highlight.page === p.number ? highlight : null}
          onTextReady={onTextReady}
          onDestination={async (dest) => {
            const target = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
            if (!target) return;
            const first = target[0] as number | Parameters<pdfjs.PDFDocumentProxy['getPageIndex']>[0];
            const number = (typeof first === 'number' ? first : await pdfDoc.getPageIndex(first)) + 1;
            const page = pageRefs.current[number];
            const view = containerRef.current;
            const viewport = pages.find((entry) => entry.number === number)?.viewport;
            if (!page || !view || !viewport) return;
            const kind = (target[1] as { name?: string })?.name;
            let x = positionAt()?.x ?? 0;
            let y = 0;
            if (['XYZ', 'FitH', 'FitBH', 'FitR'].includes(kind ?? '')) {
              const top = target[kind === 'XYZ' ? 3 : kind === 'FitR' ? 5 : 2];
              if (typeof top === 'number') [, y] = viewport.convertToViewportPoint(viewport.viewBox[0], top);
            }
            if (['XYZ', 'FitV', 'FitBV', 'FitR'].includes(kind ?? '') && typeof target[2] === 'number') {
              [x] = viewport.convertToViewportPoint(target[2], viewport.viewBox[3]);
              x /= viewport.scale;
            }
            jumpId.current++;
            setHighlight(null);
            navigate({ page: number, x, y: y / viewport.scale });
          }}
          onDoubleClick={(page, x, y, image) => { if (Date.now() - lastPan.current > 250) onDoubleClick(page, x, y, image); }}
          registerRef={(el) => {
            pageRefs.current[p.number] = el;
          }}
        />
      ))}
    </div>
    </div>
  );
});

PreviewPane.displayName = 'PreviewPane';
export default PreviewPane;
