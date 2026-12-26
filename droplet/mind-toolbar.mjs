// 复用编辑器已经绑定的控件，避免对同一次点击执行两次缩放。
export function mountMindToolbar(root, mountMind, history) {
  const doc = root.ownerDocument;
  const template = root.cloneNode(true);
  let previewEditor;
  root.classList.add("xz-map");
  const bar = doc.createElement("div");
  bar.className = "pdf-bar map-bar";
  bar.innerHTML = '<div class="pdf-zoom map-actions"></div><div class="pdf-zoom map-scale"></div>';
  function button(name, icon) {
    const node = doc.createElement("button");
    node.type = "button";
    node.title = name;
    node.setAttribute("aria-label", name);
    node.innerHTML = icon;
    return node;
  }
  const bold = root.querySelector("#boldButton");
  bold.title = "加粗";
  bold.innerHTML = "<strong>B</strong>";
  root.querySelector("#fitButton")?.remove();
  const clock = button("历史版本", '<svg viewBox="0 0 24 24"><path d="M4 10a8 8 0 1 1 1 7M4 5v5h5m3-3v5l3 2"/></svg>');
  bar.firstChild.append(clock, bold);
  const minus = root.querySelector("#zoomOut"), plus = root.querySelector("#zoomIn");
  minus.textContent = "−";
  plus.textContent = "+";
  const reset = button("恢复至 100%", "");
  reset.className = "pdf-percent";
  reset.append(root.querySelector("#zoomLabel"));
  reset.onclick = () => root.__zhuSetZoom(1);
  bar.lastChild.append(minus, reset, plus);
  root.prepend(bar);
  let dismiss;
  clock.onclick = async () => {
    if (root.querySelector(".map-history")) return dismiss();
    const panel = doc.createElement("section");
    panel.className = "map-history";
    panel.innerHTML = '<header><strong>历史版本</strong></header><div class="map-rows"></div><p role="status"></p>';
    panel.addEventListener("pointerdown",event=>event.stopPropagation());
    panel.addEventListener("keydown",event=>event.stopPropagation());
    root.append(panel);
    const rows = panel.querySelector(".map-rows"), status = panel.lastChild;
    const listeners = new AbortController();
    const options = {capture:true, signal:listeners.signal};
    const closePanel = () => { listeners.abort(); previewEditor?.remove(); panel.remove(); };
    dismiss = closePanel;
    doc.addEventListener("pointerdown", event => {
      const path = event.composedPath();
      if (!path.includes(panel) && !path.includes(clock)) dismiss();
    }, options);
    doc.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.stopPropagation(); dismiss(); }
    }, options);
    async function run(task) {
      if (panel.hasAttribute("inert")) return;
      panel.setAttribute("inert", "");
      status.textContent = "正在读取…";
      try { await task(); }
      catch (e) { status.textContent = e.message || String(e); }
      finally { panel.removeAttribute("inert"); }
    }
    function restore(item) {
      return run(async () => {
        if (!doc.defaultView.confirm("恢复此版本？当前内容会先保存到历史版本。")) {
          status.textContent = "";
          return;
        }
        await history.restore(item);
        closePanel();
      });
    }
    function preview(item) {
      return run(async () => {
        const data = await history.read(item);
        if (!panel.isConnected) return;
        const view = previewEditor || template.cloneNode(true);
        view.classList.add("map-preview");
        panel.classList.add("previewing");
        panel.append(view);
        try {
          if (!previewEditor) { mountMind(view); previewEditor = view; }
          await view.__zhuLoadXmind({...data,viewKey:""});
          if (!view.__zhuGetDocumentId()) throw new Error("无法预览此版本");
          view.__zhuSetEditMode(false);
          panel.querySelector("strong").textContent = "只读预览";
          const back = button("返回历史", "返回");
          const apply = button("恢复此版", "恢复此版");
          back.onclick = () => {
            panel.querySelector("strong").textContent = "历史版本";
            view.remove(); back.remove(); apply.remove();
            panel.classList.remove("previewing");
          };
          apply.onclick = () => restore(item);
          panel.querySelector("header").append(back, apply);
          status.textContent = "";
        } catch (error) { view.remove(); panel.classList.remove("previewing"); throw error; }
      });
    }
    await run(async () => {
      const items = await history.list();
      const draft = await mindDraft(root.recoveryKey);
      if (draft) items.unshift({...draft, draft:true});
      status.textContent = items.length ? "" : "暂无历史版本";
      for (const item of items) {
        const row = doc.createElement("div");
        const time = doc.createElement("time");
        time.textContent = (item.draft ? "临时恢复 " : "") + new Date(item.at).toLocaleString("zh-CN", {hour12:false});
        const show = button("预览", "预览"), apply = button("恢复", "恢复");
        show.onclick = () => preview(item);
        apply.onclick = () => restore(item);
        row.append(time, show, apply);
        if (history.manage && !item.draft) {
          const pin = button(item.pinned ? "取消固定" : "固定", item.pinned ? "★" : "☆");
          const remove = button("删除此历史版本", "删除");
          remove.disabled = !!item.pinned;
          pin.onclick = () => run(async () => {
            await history.manage(item, item.pinned ? "unpin" : "pin");
            item.pinned = !item.pinned;
            pin.textContent = item.pinned ? "★" : "☆";
            pin.title = item.pinned ? "取消固定" : "固定";
            pin.setAttribute("aria-label", pin.title);
            remove.disabled = item.pinned;
            status.textContent = "";
          });
          remove.onclick = () => {
            if (doc.defaultView.confirm("仅删除此历史版本？此操作无法撤销。")) run(async () => {
              await history.manage(item, "delete");
              row.remove();
              status.textContent = rows.children.length ? "" : "暂无历史版本";
            });
          };
          row.append(pin, remove);
        }
        rows.append(row);
      }
    });
  };
}

// 独立阅读端离线工作，历史按原文件路径隔离。
export async function mindDraft(key, value) {
  if (!key) return;
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("xz-mind-recovery", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("drafts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("drafts", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("drafts");
      const req = value === undefined ? store.get(key) : value === null ? store.delete(key)
        : store.put({at:Date.now(),base64:value},key);
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export function watchMindDraft(mind, report) {
  let timer;
  function changed() {
    clearTimeout(timer);
    const key = mind.recoveryKey;
    if (!key) return;
    timer = setTimeout(async () => {
      if (!mind.__zhuHasChanges() || mind.__zhuIsEditing() || mind.recoveryKey !== key) return;
      try {
        const data = await mind.__zhuExportForHost({keepDirty:true});
        if (data && mind.__zhuHasChanges() && key === mind.recoveryKey) await mindDraft(key,data);
      } catch(error) { report("临时恢复失败："+error); }
    },2000);
  }
  for (const event of ["input","keydown","pointerup","focusout"]) mind.addEventListener(event,changed,true);
}

export function retainMindVersions(items, now = Date.now()) {
  const seen = new Set();
  const day = 86400000;
  let bytes = 0;
  return items.filter((item, index) => {
    const age = (now - item.at) / day;
    const bucket = age < 7 ? "d" + Math.floor(item.at/day) : "w" + Math.floor(item.at/day/7);
    const keep = index < 20 || (age < 30 && !seen.has(bucket));
    if (!item.pinned && index && (!keep || bytes + item.base64.length * 0.75 > 2 ** 31)) return false;
    bytes += item.base64.length * 0.75;
    seen.add(bucket);
    return true;
  });
}

function inventory(key, items) {
  return {key, versions:items.map(({at,pinned,base64})=>({at,pinned,size:base64.length*0.75}))};
}

// 只扫描小型元数据。固定版和每份导图的最后一个备份不参与容量淘汰。
export function excessVersions(files, limit = 2 ** 31) {
  let total = 0;
  const candidates = [], remove = new Map();
  for (const {key,versions} of files) versions.forEach(({at,size,pinned},index)=>{
    total += size;
    if (index && !pinned) candidates.push({key,index,at,size});
  });
  for (const {key,index,size} of candidates.sort((a,b)=>a.at-b.at)) {
    if (total <= limit) break;
    if (!remove.has(key)) remove.set(key,new Set());
    remove.get(key).add(index);
    total -= size;
  }
  return remove;
}

export async function readerMindHistory(path, snapshot, change) {
  if (!path) return [];
  const opening = indexedDB.open("xz-reader-mind-history", 2);
  opening.onupgradeneeded = event => {
    const db=opening.result;
    const meta=db.createObjectStore("inventory",{keyPath:"key"});
    if (!event.oldVersion) db.createObjectStore("history");
    else {
      const cursor=opening.transaction.objectStore("history").openCursor();
      cursor.onsuccess=()=>{
        const row=cursor.result;
        if(row){meta.put(inventory(row.key,row.value));row.continue();}
      };
    }
  };
  return new Promise((resolve, reject) => {
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = () => db.close();
      const tx = db.transaction(["history","inventory"], snapshot || change ? "readwrite" : "readonly");
      const meta = tx.objectStore("inventory");
      const store = tx.objectStore("history"), key = path.toLowerCase();
      const request = store.get(key);
      let items;
      request.onsuccess = () => {
        items = request.result || [];
        if (change) {
          const index = items.findIndex(i => i.at === change.item.at && i.base64 === change.item.base64);
          if (index < 0 || (change.action === "delete" && items[index].pinned)) {
            reject(new Error("版本已变化，请刷新历史")); return;
          }
          if (change.action === "delete") items.splice(index, 1);
          else items[index].pinned = change.action === "pin";
        } else if (snapshot && items[0]?.base64 !== snapshot) {
          items.unshift({at:Date.now(), base64:snapshot});
          items = retainMindVersions(items);
        } else return;
        store.put(items,key);
        meta.put(inventory(key,items));
        const all=meta.getAll();
        all.onsuccess=()=>{
          for(const [file,indices] of excessVersions(all.result)) {
            const read=store.get(file);
            read.onsuccess=()=>{
              const kept=read.result.filter((_,index)=>!indices.has(index));
              store.put(kept,file);
              meta.put(inventory(file,kept));
              if(file===key)items=kept;
            };
          }
        };
      };
      tx.oncomplete = () => { db.close(); resolve(items); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
