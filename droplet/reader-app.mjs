// 小注阅读独立窗口：复用共用内容浏览器（content-browser.mjs）、共享 PDF 阅读器与
// 思维导图编辑器。宿主适配通过 reader_* 原生命令完成文件读取、保存和状态，
// 不依赖主面板、学习工作台、课程会话或后台服务。
import { ContentBrowser, kindOfName, DOCUMENT_KINDS } from "./content-browser.mjs";
import { createPdfReader } from "./pdf-reading.mjs";
import { mountMindToolbar, readerMindHistory, mindDraft, watchMindDraft } from "./mind-toolbar.mjs";
import { bindWindowControls } from "./window-controls.mjs";

const invoke = window.__TAURI__.core.invoke;
const event = window.__TAURI__.event;
const currentWindow = window.__TAURI__.window.getCurrentWindow();
const tablist = document.querySelector(".xz-tabs");
const surface = document.querySelector("#surface");
const recentHost = document.querySelector("#recent");
const statusLine = document.querySelector("#status");
const textKinds = ["doc","docx","txt"];
const isWordPath = path => /\.docx?$/i.test(path);
DOCUMENT_KINDS.push(...textKinds.map(id=>({id,title:id.toUpperCase(),extension:"."+id})));

let pdfjsLib;
let mindBundle;
let recentCache = [];

function showError(error) {
  if (error?.name === "AbortError") return;
  statusLine.textContent = String(error?.message || error);
}
function clearError() { statusLine.textContent = ""; }
function friendlyError(error) {
  const name = error?.name || "";
  const message = String(error?.message || error);
  if (name === "PasswordException") return "这个 PDF 受密码保护，暂时无法打开。";
  if (name === "InvalidPDFException") return "文件已损坏或不是有效的 PDF。";
  if (/missing pdf/i.test(message)) return "找不到文件，或文件无法读取。";
  if (/xmind/i.test(message)) return "无法识别这个思维导图文件。";
  return message;
}

async function loadPdfjs() {
  if (pdfjsLib) return pdfjsLib;
  const local = new URL("./vendor/pdfjs/pdf.mjs", import.meta.url);
  pdfjsLib = await import(local);
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.mjs", local).href;
  return pdfjsLib;
}

const MIND_LAYOUT_CSS = `.mind-plugin{height:100%;position:relative;background:#fff}.mind-plugin .toolbar{display:none}.mind-plugin .viewport{height:100%;background:#fff}.mind-plugin #emptyState{display:none}.mind-plugin #zoomOut,.mind-plugin #zoomIn,.mind-plugin #boldButton{position:absolute;left:10px;width:30px;height:30px;border:1px solid #ddd;background:#fff;z-index:4;padding:0;display:grid;place-items:center}.mind-plugin #zoomOut{bottom:42px;border-radius:15px 15px 0 0;border-bottom:0}.mind-plugin #zoomIn{bottom:12px;border-radius:0 0 15px 15px}.mind-plugin #boldButton{bottom:82px;border-radius:50%}.mind-plugin #fitButton{position:absolute;left:48px;bottom:12px;z-index:4;height:30px;border:1px solid #ddd;background:#fff}.mind-plugin #boldButton.active{background:#ddd}.mind-plugin .viewport{border:0}`;
// 模板必须与 tool-window.mjs 保持一致：编辑器 mountMind() 会直接给
// #fileInput、#resetView 绑定事件（app.js:129/303，无可选链），缺任一控件都会抛
// "Cannot read properties of null (reading 'addEventListener')"。完整控件即使被 CSS 隐藏也必须存在。
const MIND_MARKUP = `<section class="mind-plugin" tabindex="0"><header class="toolbar"><div class="controls"><button id="openButton">导入 XMind</button><button id="saveButton">导出副本</button><span id="zoomLabel">100%</span><button id="resetView">重置视图</button><input id="fileInput" type="file" accept=".xmind" hidden></div><p id="status" role="status"></p></header><button id="boldButton" aria-label="加粗"><img src="./window-assets/bold.svg" width="10" alt=""></button><button id="zoomOut" aria-label="缩小"><img src="./window-assets/minus.svg" width="12" alt=""></button><button id="fitButton" type="button">适应窗口</button><button id="zoomIn" aria-label="放大"><img src="./window-assets/plus.svg" width="12" alt=""></button><div id="viewport" class="viewport"><svg id="mindmap" class="mindmap"><g id="stage"></g></svg><div id="emptyState" class="empty-state">请选择 XMind 文件</div></div><div id="lightbox" class="lightbox"><button id="lightboxClose" aria-label="关闭图片"></button><img id="lightboxImg" alt="原图预览"></div></section>`;

async function loadMindBundle() {
  if (mindBundle) return mindBundle;
  const [css, zip, source] = await invoke("reader_mind_assets");
  const style = document.createElement("style");
  style.textContent = css + MIND_LAYOUT_CSS;
  document.head.append(style);
  await loadZip(zip);
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try { mindBundle = await import(url); }
  finally { URL.revokeObjectURL(url); }
  return mindBundle;
}

async function loadZip(source) {
  if (window.JSZip) return window.JSZip;
  const script = document.createElement("script");
  script.textContent = source || (await invoke("reader_mind_assets"))[1];
  document.head.append(script);
  return window.JSZip;
}

// pdf-reading 需要同步 storage；这里内存映射 + 防抖写回 reader.json。
const storageMap = new Map();
const pendingWrites = new Map();
let writeTimer = 0;
const storage = {
  getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
  setItem(key, value) {
    const text = String(value);
    storageMap.set(key, text);
    pendingWrites.set(key, text);
    clearTimeout(writeTimer);
    writeTimer = setTimeout(flushWrites, 250);
  },
};
function flushWrites() {
  clearTimeout(writeTimer);
  writeTimer = 0;
  for (const [key, value] of pendingWrites) invoke("reader_storage_set", { key, value }).catch(() => {});
  pendingWrites.clear();
}

function base64Of(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  }
  return btoa(binary);
}

/** 统一读取：PDF 分段 transport（保大文件能力），XMind 整读 base64。 */
async function readDocument(path, kind) {
  const meta = await invoke("reader_read_file", { path });
  const read = async (begin, end) => new Uint8Array(await invoke("reader_read_file", { path, begin, end, version: meta.version }));
  if (kind === "mind" || meta.kind === "xmind") {
    return { base64: base64Of(await read(0, meta.size)) };
  }
  if (meta.size <= 8 * 1024 * 1024) return { data: await read(0, meta.size) };
  const { PDFDataRangeTransport } = await loadPdfjs();
  const range = new class extends PDFDataRangeTransport {
    bindTask(task) { this.task = task; }
    abort() { this.closed = true; }
    async requestDataRange(begin, end) {
      try {
        const chunk = new Uint8Array(end - begin);
        for (let i = begin; i < end && !this.closed; i += 262144) {
          chunk.set(await read(i, Math.min(i + 262144, end)), i - begin);
        }
        if (!this.closed) this.onDataRange(begin, chunk);
      } catch (error) {
        if (this.closed) return;
        this.abort();
        showError(friendlyError(error));
        await this.task?.destroy();
      }
    }
  }(meta.size, await read(0, Math.min(meta.size, 262144)), true);
  return { range };
}

const TAB_ICONS = {
  "tab-close": 'url("./window-assets/tab-close.svg")',
  "tab-add": 'url("./window-assets/plus.svg")',
};

const adapter = {
  createBlankMind() {
    return { key: crypto.randomUUID(), name: "未命名.xmind", draft: true, source: null };
  },
  tabIcon(name) { return TAB_ICONS[name] || ""; },
  async pickFiles() {
    const paths = await invoke("reader_pick");
    return (Array.isArray(paths) ? paths : []).map(path => {
      const name = path.split(/[\\/]/).pop() || path;
      return { key: path, name, kind: kindOfName(name), source: path };
    });
  },
  async openDocument(tab, pane) {
    clearError();
    let path = tab.source;
    if (textKinds.includes(tab.kind)) {
      const {openTextDocument} = await import("./text-document.mjs");
      const meta = await invoke("reader_read_file",{path});
      if (meta.size > 32*1024*1024) throw new Error("文字文档超过 32 MB");
      const data = meta.size ? new Uint8Array(await invoke("reader_read_file",{
        path,begin:0,end:meta.size,version:meta.version
      })) : new Uint8Array();
      return openTextDocument(pane,tab.kind,data,loadZip,
        html=>invoke("reader_save_copy",{html}),showError);
    }
    if (tab.kind === "mind") {
      const { mountMind } = await loadMindBundle();
      let base64;
      if (path) {
        ({ base64 } = await readDocument(path, tab.kind));
      } else {
        const zip = new window.JSZip();
        const id = crypto.randomUUID();
        const rootTopic = { id: crypto.randomUUID(), class: "topic", title: "中心主题" };
        zip.file("content.json", JSON.stringify([{ id, class: "sheet", title: "画布 1", rootTopic }]));
        zip.file("metadata.json", JSON.stringify({ activeSheetId: id }));
        zip.file("manifest.json", JSON.stringify({ file_entries: { "content.json": {}, "metadata.json": {} } }));
        base64 = await zip.generateAsync({ type: "base64" });
      }
      pane.innerHTML = MIND_MARKUP;
      const mind = pane.firstElementChild;
      mountMind(mind);
      let lastCheckpoint = 0, pending, activity = 0, failed = false;
      mind.recoveryKey = path ? "reader:"+path.toLowerCase() : null;
      watchMindDraft(mind,showError);
      if (await mindDraft(mind.recoveryKey)) showError("历史版本中有临时恢复记录");
      const snapshot = async (automatic=false) => {
        if (!path) return;
        const current = await readDocument(path, "mind");
        if (current.base64 !== base64) throw new Error("文件已被其他程序修改，请另存副本");
        if (!automatic || Date.now()-lastCheckpoint >= 600000) {
          await readerMindHistory(path, base64);
          lastCheckpoint = Date.now();
        }
      };
      mountMindToolbar(mind, mountMind, {
        list: () => readerMindHistory(path),
        manage: (item, action) => readerMindHistory(path, null, {item,action}),
        read: async item => ({name:tab.title, base64:item.base64}),
        restore: async item => {
          await pending;
          await snapshot();
          const replace = () => invoke("reader_write_xmind", {path, base64:item.base64, expected:base64});
          if (mind.__zhuHasChanges()) {
            await mind.__zhuSaveToHandle({
              createWritable:async()=>({
                write:async blob=>readerMindHistory(path,base64Of(new Uint8Array(await blob.arrayBuffer()))),
                close:replace,abort:async()=>{},
              }),
            });
          } else await replace();
          base64 = item.base64;
          await mindDraft(mind.recoveryKey,null);
          await mind.__zhuLoadXmind({name:tab.title,base64,viewKey:mind.recoveryKey || ""});
          mind.__zhuSetEditMode(true);
        },
      });
      mind.__zhuSetEditMode(true);
      await mind.__zhuLoadXmind({ name: tab.title, base64, viewKey:mind.recoveryKey || "" });
      if (!mind.__zhuGetDocumentId()) throw new Error("无法识别该 XMind 文件");
      for (const event of ["keydown","input","pointerup"]) mind.addEventListener(event,()=>{
        activity=Date.now(); failed=false;
      },true);
      const timer=setInterval(()=>{
        if(!path || pending || failed || closing || document.querySelector(".xz-confirm") ||
           mind.querySelector(".map-history") || !mind.__zhuHasChanges() || mind.__zhuIsEditing()) return;
        if(!activity) activity=Date.now();
        if(Date.now()-activity>=10000) {
          controller.save(false,true).then(()=>showError("已保存 "+new Date().toLocaleTimeString()))
            .catch(error=>{failed=true;showError(error);});
        }
      },250);
      const controller = {
        mind, get path() { return path; },
        isDirty: () => !path || Boolean(mind.__zhuHasChanges?.()),
        async save(asCopy = false, automatic = false) {
          while (pending) await pending;
          if (!asCopy && path && !mind.__zhuHasChanges()) return;
          pending = this.write(asCopy,automatic);
          try { await pending; } finally { pending = null; }
        },
        async write(asCopy,automatic) {
          const started = activity;
          const exported = await mind.__zhuExportForHost?.({keepDirty:true});
          if (!exported) throw new Error("导图尚未修改或无法导出");
          if (!asCopy) await snapshot(automatic);
          const target = await invoke("reader_write_xmind", { path: asCopy ? null : path, base64: exported, expected:asCopy ? null : base64 });
          if (!target) throw new DOMException("已取消保存", "AbortError");
          path = tab.source = tab.key = target;
          base64 = exported;
          tab.title = target.split(/[\\/]/).pop();
          browser.renderTabs();
          adapter.touchRecent(tab);
          if (started === activity) {
            mind.__zhuSaveResult?.(true);
            await mindDraft(mind.recoveryKey,null);
          }
          mind.recoveryKey="reader:"+path.toLowerCase();
          mind.__zhuViewKey=mind.recoveryKey;
          mind.__zhuSetEditMode(true);
        },
        async persist() {
          await pending;
          if (mind.__zhuHasChanges()) await mindDraft(mind.recoveryKey,null);
        },
        destroy() { clearInterval(timer); mind.remove?.(); },
      };
      return controller;
    }
    const { data, range } = await readDocument(path, tab.kind);
    let pageTimer = 0;
    const reader = createPdfReader(pane, {
      storage,
      onPage: page => {
        clearTimeout(pageTimer);
        pageTimer = setTimeout(() => invoke("reader_recent_update", { path, page, kind: "pdf" }).catch(() => {}), 600);
      },
      onError: error => showError(friendlyError(error)),
    });
    await reader.open(data, await loadPdfjs(), { documentKey: path, range });
    return { reader, path, isDirty: () => false, persist: () => reader.persist?.(), destroy: () => reader.destroy?.() };
  },
  async saveDocument(tab) { await tab.controller?.save?.(); },
  async closeDocument() {},
  activateDocument(tab) {
    if (tab.kind === "mind") tab.controller?.mind?.focus?.();
    else tab.controller?.reader?.relayout?.();
  },
  getRecent() { return recentCache; },
  touchRecent(doc) {
    if (isWordPath(doc.key)) return;
    invoke("reader_recent_update", { path: doc.key, page: doc.page || 1, kind: doc.kind }).then(refreshRecent).catch(() => {});
  },
  removeRecent(key) { invoke("reader_recent_remove", { path: key }).then(refreshRecent).catch(() => {}); },
  async confirmUnsaved(tab) {
    return new Promise(resolve => {
      const dialog = document.createElement("div");
      dialog.className = "xz-confirm";
      const title = document.createElement("p");
      title.textContent = "「" + tab.title + "」有未保存的修改，是否保存？";
      const row = document.createElement("div");
      for (const [label, value] of [["保存", "save"], ["放弃", "discard"], ["取消", "cancel"]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.onclick = () => { dialog.remove(); resolve(value); };
        row.append(button);
      }
      dialog.append(title, row);
      document.body.append(dialog);
    });
  },
  setStatus: showError,
};

async function refreshRecent() {
  const boot = await invoke("reader_bootstrap");
  recentCache = Array.isArray(boot.recent) ? boot.recent.filter(item=>!isWordPath(item.path)).map(item => ({
    key: item.path, title: item.title, kind: kindOfName(item.path) || item.kind, page: item.page,
  })) : [];
  for (const [key, value] of Object.entries(boot.anchors || {})) storageMap.set(key, String(value));
  browser.renderRecent();
}

const browser = new ContentBrowser({ body: surface, tablist, recentHost, adapter, setStatus: showError });

async function takePending() {
  const payload = await invoke("reader_take_open");
  if (payload?.files?.length) {
    await openExternalPaths(payload.files);
  }
}

document.addEventListener("keydown", keyEvent => {
  if (keyEvent.ctrlKey && keyEvent.key.toLowerCase() === "o") {
    keyEvent.preventDefault();
    browser.pick().catch(showError);
  } else if (keyEvent.ctrlKey && keyEvent.key.toLowerCase() === "w") {
    keyEvent.preventDefault();
    const active = browser.tabs.active;
    if (active) browser.close(active.id).catch(showError);
  } else if (keyEvent.ctrlKey && keyEvent.key.toLowerCase() === "s") {
    keyEvent.preventDefault();
    const active = browser.tabs.active;
    if (active?.controller?.save) {
      keyEvent.stopImmediatePropagation();
      active.controller.save(keyEvent.shiftKey).then(() => showError("已保存")).catch(showError);
    }
  }
}, true);


async function openExternalPaths(paths) {
  const allowed = paths.filter(path=>!isWordPath(path));
  if (allowed.length) await browser.openPaths(allowed);
  if (allowed.length !== paths.length) showError("请按 Ctrl+O 选择 Word 文档，只读查看。");
}

window.__TAURI__.webview?.getCurrentWebview?.()?.onDragDropEvent?.(dropEvent => {
  if (dropEvent.payload?.type === "drop") openExternalPaths(dropEvent.payload.paths || []).catch(showError);
})?.catch?.(() => {});

window.addEventListener("beforeunload", () => { flushWrites(); });

(async () => {
  const ready = event.listen("xiaozhu-open-files", () => { takePending().catch(showError); });
  await ready;
  await refreshRecent();
  browser.addBlank();
  await takePending();
})().catch(showError);

bindWindowControls(currentWindow);
let closing = false;
currentWindow.onCloseRequested(async request => {
  request.preventDefault();
  if (closing) return;
  closing = true;
  try {
    if (await browser.closeAll()) await currentWindow.destroy();
  } catch (error) {
    showError(error);
  } finally {
    closing = false;
  }
}).catch(showError);
