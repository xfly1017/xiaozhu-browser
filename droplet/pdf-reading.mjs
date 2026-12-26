// 阅读位置用「页码 + 页内比例」，缩放和改窗口时按这个锚点滚回去。
// 旧画面留到新的一页画完再换掉，避免缩放时先空白再闪一下。
// 调度方式对齐 PDF.js Viewer：连续纵向滚动、可见页优先、少量缓存。

export function stepScale(scale, delta) {
  const next = Math.round((Number(scale) + delta) * 100) / 100;
  return Math.min(3, Math.max(0.3, next));
}

export function pageOffsets(heights, gap) {
  const tops = [];
  let y = 0;
  for (const height of heights) {
    tops.push(y);
    y += height + gap;
  }
  return tops;
}

export function anchorFromScroll(scrollTop, tops, heights) {
  if (!tops.length) return { pageNumber: 1, topRatio: 0 };
  let index = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] <= scrollTop + 1) index = i;
  }
  const height = heights[index] || 1;
  const topRatio = (scrollTop - tops[index]) / height;
  return { pageNumber: index + 1, topRatio: Math.max(0, Math.min(1, topRatio)) };
}

export function scrollTopForAnchor(anchor, tops, heights) {
  const index = Math.min(tops.length, Math.max(1, anchor.pageNumber || 1)) - 1;
  return (tops[index] || 0) + Math.max(0, Math.min(1, anchor.topRatio || 0)) * (heights[index] || 0);
}

export function visiblePageRange(scrollTop, viewHeight, tops, heights, buffer) {
  if (!tops.length) return [0, -1];
  const bottom = scrollTop + Math.max(1, viewHeight);
  let first = tops.length - 1;
  let last = 0;
  for (let i = 0; i < tops.length; i++) {
    const pageBottom = tops[i] + heights[i];
    if (pageBottom >= scrollTop && tops[i] <= bottom) {
      first = Math.min(first, i);
      last = Math.max(last, i);
    }
  }
  if (first > last) first = last;
  return [Math.max(0, first - buffer), Math.min(tops.length - 1, last + buffer)];
}

const GAP = 12;
const CACHE_LIMIT = 8;

// 标题独占一行。正文引用、带页码的目录项、重复标题都不自动跳转。
export async function pdfLessonAnchors(doc) {
  const anchors = new Map();
  if (doc.numPages > 500) return anchors;
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
    const page = await doc.getPage(pageNumber);
    const {items} = await page.getTextContent();
    const viewport = page.getViewport({scale:1});
    let line = "", first;
    for (const item of items) {
      if (typeof item.str !== "string") continue;
      if (!first && item.str.trim()) first = item;
      line += item.str;
      if (!item.hasEOL && item !== items.at(-1)) continue;
      const match = /^(?:《[^》]+》)?第(\d+|[零〇一二三四五六七八九十百]+)[课讲]$/.exec(line.replace(/\s/g,""));
      if (match && first) {
        let number = 0, digit = 0;
        for (const ch of match[1]) {
          if (ch === "十" || ch === "百") {
            number += (digit || 1) * (ch === "十" ? 10 : 100);
            digit = 0;
          } else digit = Math.max(0, "零一二三四五六七八九".indexOf(ch));
        }
        number = Number(match[1]) || number + digit;
        const y = viewport.convertToViewportPoint(first.transform[4], first.transform[5])[1];
        const topRatio = Math.max(0, (y - first.height - 10) / viewport.height);
        anchors.set(number, anchors.has(number) ? null : {pageNumber, topRatio});
      }
      first = null;
      line = "";
    }
  }
  return anchors;
}

export function createPdfReader(container, hooks = {}) {
  const root = document.createElement("div");
  root.className = "pdf-reader";
  root.dataset.pdfReader = "";
  root.dataset.scale = "1";
  root.innerHTML = `<div class="pdf-bar"><span class="pdf-page-label" aria-label="页码">1/1</span><div class="pdf-zoom"><button type="button" aria-label="缩小">−</button><span class="pdf-percent">100%</span><button type="button" aria-label="放大">+</button></div></div><div class="pdf-scroll" tabindex="0"><div class="pdf-pages"></div></div>`;
  container.replaceChildren(root);
  const scroll = root.querySelector(".pdf-scroll");
  const pagesHost = root.querySelector(".pdf-pages");
  const pageLabel = root.querySelector(".pdf-page-label");
  const percentLabel = root.querySelector(".pdf-percent");
  let pdf = null;
  let lessonAnchors;
  let bases = [];
  let scale = 1;
  let fit = null;
  let documentKey = "";
  let boxes = [];
  let tokens = [];
  let tasks = [];
  let laying = false;
  let frame = 0;
  let persistTimer = 0;
  const storage = hooks.storage || null;

  function heights() {
    return bases.map(base => base.h * scale);
  }

  function currentAnchor() {
    return anchorFromScroll(scroll.scrollTop, pageOffsets(heights(), GAP), heights());
  }

  function paintChrome(anchor) {
    root.dataset.scale = String(scale);
    const page = anchor?.pageNumber || 1;
    pageLabel.textContent = `${page}/${bases.length || 0}`;
    percentLabel.textContent = `${Math.round(scale * 100)}%`;
    hooks.onPage?.(page);
  }

  function applyGeometry(anchor) {
    const tops = pageOffsets(heights(), GAP);
    pagesHost.style.height = (tops.at(-1) || 0) + (heights().at(-1) || 0) + "px";
    boxes.forEach((box, index) => {
      const width = bases[index].w * scale;
      const height = bases[index].h * scale;
      box.style.width = width + "px";
      box.style.height = height + "px";
      box.style.top = tops[index] + "px";
      box.style.marginLeft = (-width / 2) + "px";
      const canvas = box.querySelector("canvas");
      const rendered = Number(canvas?.dataset.renderedScale);
      if (canvas && rendered > 0) {
        canvas.style.transform = `scale(${scale / rendered})`;
      }
    });
    scroll.scrollTop = scrollTopForAnchor(anchor, tops, heights());
    paintChrome(anchor);
  }

  function persist(anchor = currentAnchor(), immediate = false) {
    if (!storage || !documentKey) return;
    const write = () => {
      try {
        storage.setItem("xiaozhu.pdf.anchor." + documentKey, JSON.stringify({
          pageNumber: anchor.pageNumber, topRatio: anchor.topRatio, scale, fit,
        }));
      } catch { /* 配额不足时仍保留当前画面 */ }
    };
    if (immediate) { clearTimeout(persistTimer); write(); return; }
    clearTimeout(persistTimer);
    persistTimer = setTimeout(write, 300);
  }

  function readAnchor(key, page) {
    let saved = null;
    try { saved = JSON.parse(storage?.getItem("xiaozhu.pdf.anchor." + key) || "null"); } catch { saved = null; }
    const pageNumber = page || saved?.pageNumber || 1;
    const same = saved && saved.pageNumber === pageNumber;
    if (!saved) return { pageNumber, topRatio: 0, scale: 1, fit: "width" };
    return {
      pageNumber,
      topRatio: same ? saved.topRatio || 0 : 0,
      scale: saved.scale || 1,
      fit: saved.fit || null,
    };
  }

  async function renderPage(index) {
    const token = (tokens[index] = (tokens[index] || 0) + 1);
    tasks[index]?.cancel?.();
    const page = await pdf.getPage(index + 1);
    if (tokens[index] !== token) return;
    const pixelRatio = window.devicePixelRatio || 1;
    const viewport = page.getViewport({ scale: scale * pixelRatio });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const rendered = scale;
    canvas.dataset.renderedScale = String(rendered);
    canvas.style.width = (bases[index].w * rendered) + "px";
    canvas.style.height = (bases[index].h * rendered) + "px";
    canvas.style.transformOrigin = "0 0";
    const task = page.render({ canvasContext: canvas.getContext("2d"), viewport });
    tasks[index] = task;
    try { await task.promise; }
    catch (error) {
      if (error?.name === "RenderingCancelledException") return;
      throw error;
    }
    if (tokens[index] !== token) return;
    canvas.style.transform = Math.abs(scale - rendered) < 0.001 ? "scale(1)" : `scale(${scale / rendered})`;
    const box = boxes[index];
    box.append(canvas);
    for (const child of [...box.querySelectorAll("canvas")]) {
      if (child !== canvas) child.remove();
    }
  }

  function scheduleRender() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!pdf) return;
      const viewHeights = heights();
      const [start, end] = visiblePageRange(scroll.scrollTop, scroll.clientHeight, pageOffsets(viewHeights, GAP), viewHeights, 1);
      for (let index = start; index <= end; index++) {
        const canvas = boxes[index].querySelector("canvas");
        const fresh = canvas && Math.abs(Number(canvas.dataset.renderedScale) - scale) < 0.001 && canvas.style.transform === "scale(1)";
        if (!fresh) renderPage(index).catch(error => hooks.onError?.(error));
      }
      boxes.forEach((box, index) => {
        if (index < start - 1 || index > end + CACHE_LIMIT) {
          tasks[index]?.cancel?.();
          box.replaceChildren();
        }
      });
    });
  }

  function relayout() {
    if (laying || !bases.length) return;
    laying = true;
    try {
      const anchor = currentAnchor();
      if (fit === "width") scale = fitWidth();
      else if (fit === "page") scale = fitPage();
      applyGeometry(anchor);
      scheduleRender();
      persist(anchor);
    } finally { laying = false; }
  }

  function fitWidth() {
    const width = Math.max(1, scroll.clientWidth - 24);
    const base = bases[Math.max(0, currentAnchor().pageNumber - 1)] || bases[0];
    return stepScale(width / base.w, 0);
  }

  function fitPage() {
    const base = bases[Math.max(0, currentAnchor().pageNumber - 1)] || bases[0];
    const width = Math.max(1, scroll.clientWidth - 24) / base.w;
    const height = Math.max(1, scroll.clientHeight - 24) / base.h;
    return stepScale(Math.min(width, height), 0);
  }

  function zoomBy(delta) {
    fit = null;
    const anchor = bases.length ? currentAnchor() : { pageNumber: 1, topRatio: 0 };
    scale = stepScale(scale, delta);
    if (bases.length) applyGeometry(anchor);
    else root.dataset.scale = String(scale);
    scheduleRender();
    persist(anchor);
  }

  function goToPage(pageNumber, topRatio = 0) {
    const anchor = { pageNumber: Math.max(1, Math.min(bases.length || pageNumber, Math.round(pageNumber))), topRatio };
    applyGeometry(anchor);
    scheduleRender();
    persist(anchor);
  }

  scroll.addEventListener("scroll", () => {
    const anchor = currentAnchor();
    paintChrome(anchor);
    scheduleRender();
    persist(anchor);
  }, { passive: true });
  root.querySelector(".pdf-zoom [aria-label='缩小']").onclick = () => zoomBy(-0.3);
  root.querySelector(".pdf-zoom [aria-label='放大']").onclick = () => zoomBy(0.3);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(() => relayout()) : null;
  observer?.observe(scroll);

  return {
    root,
    zoomBy,
    goToPage,
    async lessonAnchor(lesson) {
      if (!pdf) return null;
      lessonAnchors ??= pdfLessonAnchors(pdf);
      return (await lessonAnchors).get(lesson) || null;
    },
    relayout,
    persist: () => { if (bases.length) persist(currentAnchor(), true); },
    async open(data, library, options = {}) {
      documentKey = options.documentKey || "";
      const restored = readAnchor(documentKey, options.page);
      scale = restored.fit ? 1 : restored.scale;
      fit = restored.fit;
      const task = library.getDocument(options.range
        ? { range: options.range, rangeChunkSize: 262144, disableStream: true, disableAutoFetch: true }
        : { data });
      options.range?.bindTask(task);
      pdf = await task.promise;
      lessonAnchors = null;
      bases = [];
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const viewport = page.getViewport({ scale: 1 });
        bases.push({ w: viewport.width, h: viewport.height });
        page.cleanup?.();
      }
      pageLabel.textContent = `1/${bases.length}`;
      pagesHost.replaceChildren();
      boxes = bases.map(() => {
        const box = document.createElement("div");
        box.className = "pdf-sheet";
        pagesHost.append(box);
        return box;
      });
      tokens = bases.map(() => 0);
      if (fit === "width") scale = fitWidth();
      else if (fit === "page") scale = fitPage();
      applyGeometry({ pageNumber: restored.pageNumber, topRatio: restored.topRatio });
      scheduleRender();
      persist({ pageNumber: restored.pageNumber, topRatio: restored.topRatio });
    },
    destroy() {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      tasks.forEach(task => task?.cancel?.());
      pdf?.destroy?.();
      pdf = null;
    },
  };
}
