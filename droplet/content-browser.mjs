// 共用内容浏览器：文档类型识别、混合标签状态、空白首页与最近打开。
//
// 本模块只处理"文档集合"这一层，不含任何宿主能力：
//   - 文件读取 / 校验 / 渲染 / 保存由 adapter 注入（独立 EXE 走本地命令，学习工作台走 bridge）；
//   - 不依赖主面板、课程会话、窗口外壳或后台服务。
// 新增文档格式时只需在 DOCUMENT_KINDS 登记，并在 adapter.openDocument 增加分派。

export const DOCUMENT_KINDS = [
  { id: "pdf", title: "PDF 文档", extension: ".pdf" },
  { id: "mind", title: "思维导图", extension: ".xmind" },
];

/** 按文件名判断文档类型；不支持的返回空串。 */
export function kindOfName(name) {
  const lower = String(name || "").toLowerCase();
  for (const kind of DOCUMENT_KINDS) {
    if (lower.endsWith(kind.extension)) return kind.id;
  }
  return "";
}

/** 批量去重：同一 key+kind 只保留第一次，保持输入顺序。 */
export function uniqueDocuments(entries) {
  const seen = new Set();
  const result = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.key) continue;
    const id = entry.kind + ":" + entry.key;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(entry);
  }
  return result;
}

/**
 * 混合标签状态机（纯逻辑，可在 Node 中单测）。
 * tab = { id, kind, key, title, source }
 * controller 由宿主在打开时挂到 tab 上，本类只持有引用、不解释其内容。
 */
export class DocumentTabs {
  constructor() {
    this.tabs = [];
    this.activeId = "";
  }

  find(id) { return this.tabs.find(tab => tab.id === id) || null; }
  findByKey(key, kind) { return this.tabs.find(tab => tab.key === key && (!kind || tab.kind === kind)) || null; }
  get active() { return this.find(this.activeId); }

  add(tab) {
    const existing = this.findByKey(tab.key, tab.kind);
    if (existing) { this.activate(existing.id); return { tab: existing, created: false }; }
    const entry = { ...tab, id: tab.id || (globalThis.crypto?.randomUUID?.() || String(Date.now() + Math.random())) };
    this.tabs.push(entry);
    this.activeId = entry.id;
    return { tab: entry, created: true };
  }

  addBlank() {
    return this.add({ kind: "blank", key: "blank:" + (globalThis.crypto?.randomUUID?.() || Date.now()), title: "新标签页" });
  }

  activate(id) {
    if (!this.find(id)) return false;
    this.activeId = id;
    return true;
  }

  remove(id) {
    const index = this.tabs.findIndex(tab => tab.id === id);
    if (index < 0) return null;
    const [removed] = this.tabs.splice(index, 1);
    if (this.activeId === id) {
      const next = this.tabs[index] || this.tabs[index - 1] || null;
      this.activeId = next ? next.id : "";
    }
    return removed;
  }

  get isEmpty() { return this.tabs.length === 0; }
}

/**
 * 共用内容浏览器控制器。
 * adapter 约定：
 *   pickFiles() -> Promise<[{ key, name, kind, source }]>   取消返回 []
 *   openDocument(tab, pane) -> Promise<controller>          controller: { persist?, destroy?, goToPage?, save?, isDirty? }
 *   createBlankMind() -> Promise<{ key, name, source }>
 *   getRecent() -> [{ key, title, kind, page? }]
 *   touchRecent(doc) / removeRecent(key)
 *   confirmUnsaved?(tab) -> Promise<"save"|"discard"|"cancel">
 *   tabIcon?(name) -> string   "tab-close" | "tab-add" 的 CSS mask url()，由宿主按自身资源路径提供
 *   setStatus(text)
 */
export class ContentBrowser {
  constructor({ body, tablist, recentHost, adapter, setStatus }) {
    this.body = body;
    this.tablist = tablist;
    this.adapter = adapter || {};
    this.setStatus = setStatus || (() => {});
    this.tabs = new DocumentTabs();
    this.onStateChange = null;
    // 首页与其最近记录区由本组件持有；文档面板与首页并存，通过 hidden 切换。
    this.homeEl = document.createElement("div");
    this.homeEl.className = "xz-browser-home";
    if (recentHost) {
      this.recentHost = recentHost;
    } else {
      this.recentHost = document.createElement("div");
      this.recentHost.className = "reader-recent";
      this.homeEl.append(this.recentHost);
    }
    if (this.body) this.body.append(this.homeEl);
  }

  notify() { if (typeof this.onStateChange === "function") this.onStateChange(); }

  renderTabs() {
    if (!this.tablist) return;
    const list = this.tablist;
    list.replaceChildren();
    for (const tab of this.tabs.tabs) {
      appendReaderTab(list, tab, tab.id === this.tabs.activeId, this.adapter.tabIcon?.("tab-close"),
        () => this.activate(tab.id), () => this.close(tab.id).catch(error => {
          if (error?.name !== "AbortError") this.setStatus(String(error?.message || error));
        }));
    }
    appendReaderAdd(list, this.adapter.tabIcon?.("tab-add"), () => this.addBlank());
  }

  renderHome() {
    if (!this.homeEl) return;
    const home = this.homeEl;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "xz-home-action";
    open.textContent = "打开文件";
    open.onclick = () => this.pick().catch(error => this.setStatus(String(error?.message || error)));
    const create = document.createElement("button");
    create.type = "button";
    create.className = "xz-home-action";
    create.textContent = "新建思维导图";
    create.onclick = () => this.newMind().catch(error => this.setStatus(String(error?.message || error)));
    const actions = document.createElement("div");
    actions.className = "xz-home-actions";
    if (typeof actions.append === "function") actions.append(open, create);
    // 保留最近记录区，只重建操作按钮，避免把宿主传入的 recentHost 清掉。
    home.replaceChildren(actions);
    if (this.recentHost && this.recentHost !== home) home.append(this.recentHost);
    home.hidden = false;
    this.renderRecent();
  }

  renderRecent() {
    if (!this.recentHost) return;
    const host = this.recentHost;
    host.replaceChildren();
    const recent = uniqueDocuments(this.adapter.getRecent?.() || []).slice(0, 8);
    if (!recent.length) return;
    const label = document.createElement("div");
    label.className = "reader-recent-title";
    label.textContent = "最近打开";
    host.append(label);
    for (const doc of recent) {
      const button = document.createElement("button");
      button.type = "button";
      button.title = doc.key;
      button.textContent = doc.title || doc.key;
      if (Number.isFinite(doc.page) && doc.page > 1) {
        const page = document.createElement("small");
        page.textContent = `第 ${doc.page} 页`;
        button.append(page);
      }
      button.onclick = () => {
        const descriptor = { key: doc.key, name: doc.title || doc.key, kind: doc.kind || kindOfName(doc.key), source: doc.key };
        this.openDocuments([descriptor]).catch(error => this.setStatus(String(error?.message || error)));
      };
      host.append(button);
    }
  }

  addBlank() {
    const blank = this.tabs.addBlank();
    for (const item of this.tabs.tabs) if (item.pane) item.pane.hidden = true;
    this.renderTabs();
    this.renderHome();
    this.notify();
    return blank.tab;
  }

  activate(id) {
    if (!this.tabs.activate(id)) return false;
    const tab = this.tabs.active;
    if (tab.kind === "blank") this.renderHome();
    else if (this.homeEl) this.homeEl.hidden = true;
    for (const item of this.tabs.tabs) if (item.pane) item.pane.hidden = item.id !== id;
    if (tab?.pane && tab.idle !== false) this.adapter.activateDocument?.(tab);
    this.renderTabs();
    this.notify();
    return true;
  }

  async pick() {
    const files = await this.adapter.pickFiles?.();
    if (Array.isArray(files) && files.length) await this.openDocuments(files);
  }

  async openDocuments(entries) {
    const docs = uniqueDocuments(entries).filter(entry => {
      const kind = entry.kind || kindOfName(entry.name);
      return kind && DOCUMENT_KINDS.some(item => item.id === kind);
    });
    for (const entry of docs) {
      const kind = entry.kind || kindOfName(entry.name);
      const key = entry.key;
      const existing = this.tabs.findByKey(key, kind);
      if (existing) { this.activate(existing.id); continue; }
      await this.openDocument({ ...entry, kind, key });
    }
  }

  async openDocument(descriptor) {
    const previous = this.tabs.active;
    const { kind, key, name } = descriptor;
    const pane = document.createElement("div");
    pane.className = "xz-pane";
    if (this.body) this.body.append(pane);
    const { tab } = this.tabs.add({ kind, key, title: name || key, source: descriptor.source, pane });
    try {
      const controller = await this.adapter.openDocument?.(tab, pane);
      tab.controller = controller || null;
      tab.idle = false;
      if (this.homeEl) this.homeEl.hidden = true;
      for (const item of this.tabs.tabs) if (item.pane) item.pane.hidden = item.id !== tab.id;
      if (previous?.kind === "blank" && this.tabs.find(previous.id)) {
        const list = this.tabs.tabs;
        list.splice(list.indexOf(tab), 1);
        list.splice(list.indexOf(previous), 1, tab);
        if (this.tabs.activeId === previous.id) this.tabs.activate(tab.id);
      }
      if (!descriptor.draft) this.adapter.touchRecent?.({ key, title: name || key, kind });
      this.renderTabs();
      this.renderRecent();
      this.notify();
      return tab;
    } catch (error) {
      this.tabs.remove(tab.id);
      pane.remove?.();
      if (previous) this.activate(previous.id);
      this.renderTabs();
      throw error;
    }
  }

  async newMind() {
    const descriptor = await this.adapter.createBlankMind?.();
    if (!descriptor) throw new Error("当前环境不能新建思维导图");
    return this.openDocument({ ...descriptor, kind: "mind" });
  }

  /** 关闭标签；有未保存修改时按 adapter.confirmUnsaved 的三态结果处理。 */
  async close(id) {
    const tab = this.tabs.find(id);
    if (!tab) return false;
    if (typeof tab.controller?.isDirty === "function" && tab.controller.isDirty()) {
      const choice = await this.adapter.confirmUnsaved?.(tab) ?? "discard";
      if (choice === "cancel") return false;
      if (choice === "save") await this.adapter.saveDocument?.(tab);
    }
    await this.adapter.closeDocument?.(tab);
    await tab.controller?.persist?.();
    tab.controller?.destroy?.();
    tab.pane?.remove?.();
    this.tabs.remove(id);
    if (this.tabs.isEmpty || !this.tabs.active?.pane) {
      for (const item of this.tabs.tabs) if (item.pane) item.pane.hidden = true;
      this.renderHome();
    } else {
      const active = this.tabs.active;
      if (this.homeEl) this.homeEl.hidden = true;
      for (const item of this.tabs.tabs) if (item.pane) item.pane.hidden = item.id !== active?.id;
      if (active.idle !== false) this.adapter.activateDocument?.(active);
    }
    this.renderTabs();
    this.notify();
    return true;
  }

  /** 关闭全部（应用退出时）：返回 false 表示用户取消，阻止退出。 */
  async closeAll() {
    for (const tab of [...this.tabs.tabs]) {
      if (tab.kind === "blank") continue;
      if (typeof tab.controller?.isDirty === "function" && tab.controller.isDirty()) {
        const choice = await this.adapter.confirmUnsaved?.(tab) ?? "discard";
        if (choice === "cancel") return false;
        if (choice === "save") await this.adapter.saveDocument?.(tab);
      }
    }
    for (const tab of this.tabs.tabs) {
      await this.adapter.closeDocument?.(tab);
      await tab.controller?.persist?.();
      tab.controller?.destroy?.();
    }
    return true;
  }

  /** 供宿主把拖放路径交给统一打开流程；返回实际打开的数量。 */
  async openPaths(paths) {
    const docs = (Array.isArray(paths) ? paths : []).map(path => {
      const name = String(path).split(/[\\/]/).pop() || String(path);
      return { key: String(path), name, kind: kindOfName(name), source: String(path) };
    }).filter(entry => entry.kind);
    await this.openDocuments(docs);
    return docs.length;
  }
}

// 独立阅读和学习窗格只传状态与动作，标签结构统一在这里维护。
export function appendReaderTab(list, tab, selected, icon, activate, dismiss) {
  const item = document.createElement("div");
  item.className = "xz-tab";
  item.setAttribute("role", "tab");
  item.setAttribute("aria-selected", String(selected));
  const title = document.createElement("button");
  title.type = "button";
  title.className = "xz-tab-title";
  title.textContent = tab.title;
  title.title = tab.key || "";
  title.onclick = activate;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "xz-tab-close";
  close.setAttribute("aria-label", "关闭" + tab.title);
  // 图标由宿主提供，共用组件不写死资源路径（见 window-chrome.css 的 mask:var(--icon)）。
  const closeIcon = icon;
  if (closeIcon) close.style.setProperty("--icon", closeIcon);
  close.onclick = event => { event.stopPropagation(); dismiss(); };
  item.append(title, close);
  list.append(item);
}

export function appendReaderAdd(list, icon, action, label = "新建标签页") {
  const add = document.createElement("button");
  add.type = "button";
  add.className = "xz-tab-add";
  add.setAttribute("aria-label", label);
  const addIcon = icon;
  if (addIcon) add.style.setProperty("--icon", addIcon);
  add.onclick = action;
  list.append(add);
}

