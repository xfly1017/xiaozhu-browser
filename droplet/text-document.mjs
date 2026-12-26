// 从文档节点构造受控 DOM，不加载外链、脚本和嵌入对象。
async function renderWord(page,bytes,Zip) {
  const zip=await Zip.loadAsync(bytes);
  let budget=64*1024*1024;
  async function read(path,kind) {
    const file=zip.file(path);
    if(!file || (budget-=file._data.uncompressedSize)<0) throw new Error("文档缺少正文或解压后过大");
    return file.async(kind);
  }
  async function xml(path) {
    const tree=new DOMParser().parseFromString(await read(path,"string"),"application/xml");
    if(tree.querySelector("parsererror")) throw new Error("文档 XML 无效");
    return tree;
  }
  const tree=await xml("word/document.xml");
  const first=(node,name)=>node.getElementsByTagNameNS("*",name)[0];
  const attr=(node,name)=>Array.from(node?.attributes||[]).find(a=>a.localName===name)?.value;
  const val=(node,name)=>attr(first(node,name),"val");
  const body=first(tree,"body");
  if(!body) throw new Error("未找到 Word 正文");
  const images=new Map();
  const rel="word/_rels/document.xml.rels";
  if(zip.file(rel)) for(const link of (await xml(rel)).documentElement.children){
    const target=link.getAttribute("Target");
    if(!link.hasAttribute("TargetMode") && /^media\/[\w.-]+\.(png|jpg|jpeg|gif)$/i.test(target))
      images.set(link.getAttribute("Id"),target);
  }
  const tags={p:"p",r:"span",tbl:"table",tr:"tr",tc:"td",br:"br",cr:"br"};
  async function render(parent,node){
    const type=node.localName;
    if(type==="t"||type==="tab"){parent.append(type==="t"?node.textContent:"\t");return;}
    if(type==="drawing"){
      const path=images.get(attr(first(node,"blip"),"embed"));
      if(!path){parent.append("[图片]");return;}
      const img=document.createElement("img");
      img.src="data:image/"+path.split(".").pop().toLowerCase().replace(/^jpg$/,"jpeg")+";base64,"+await read("word/"+path,"base64");
      parent.append(img);
      return;
    }
    let el=parent;
    if(Object.hasOwn(tags,type)){
      el=document.createElement(tags[type]);
      parent.append(el);
    } else if(!["body","hyperlink","ins","sdt","sdtContent","smartTag"].includes(type)) return;
    if(type==="p"){
      const align=val(node,"jc");
      if(["center","right","left","both"].includes(align)) el.style.textAlign=align==="both"?"justify":align;
    }
    if(type==="r"){
      const enabled=k=>first(node,k)&&!["0","false","none"].includes(val(node,k));
      if(enabled("b"))el.style.fontWeight="bold";
      if(enabled("i"))el.style.fontStyle="italic";
      if(enabled("u"))el.style.textDecoration="underline";
      const color=val(node,"color"),size=Number(val(node,"sz")),highlight=val(node,"highlight");
      if(/^[a-f0-9]{6}$/i.test(color))el.style.color="#"+color;
      if(size>=8&&size<=300)el.style.fontSize=size/2+"pt";
      if(/^[a-z]+$/i.test(highlight))el.style.backgroundColor=highlight;
    }
    for(const child of node.children) await render(el,child);
  }
  await render(page,body);
}

export async function openTextDocument(pane,kind,bytes,loadZip,saveCopy,report){
  const host=document.createElement("section");
  host.style.cssText="position:absolute;inset:0;display:flex;flex-direction:column;background:#eef1f5";
  const style=document.createElement("style");
  const css="article{box-sizing:border-box;max-width:840px;margin:20px auto;background:white;padding:6%;min-height:90vh;white-space:pre-wrap;overflow-wrap:anywhere;font:17px/1.75 'Microsoft YaHei',sans-serif;color:#202632;outline:none;user-select:text}p{margin:0 0 .55em;min-height:1em}table{border-collapse:collapse}td{border:1px solid #aaa;padding:5px}img{max-width:100%}";
  style.textContent=css+"nav{display:flex;flex-wrap:wrap;gap:5px;padding:7px;background:white;border-bottom:1px solid #ddd}button,select,input{background:white;border:1px solid #dde2eb;border-radius:5px;cursor:pointer;height:30px}button:hover{background:#eef5ff}button:active{background:#bcd9ff}main{overflow:auto;flex:1}";
  const shadow=host.attachShadow({mode:"open"});
  const bar=document.createElement("nav"),scroll=document.createElement("main"),page=document.createElement("article");
  shadow.append(style,bar,scroll);
  scroll.append(page);
  if(kind==="docx") await renderWord(page,bytes,await loadZip());
  else if(kind==="doc") page.textContent=(await import("./legacy-doc.mjs")).legacyText(bytes);
  else {
    try {page.textContent=new TextDecoder(bytes[0]===255&&bytes[1]===254?"utf-16le":"utf-8",{fatal:true}).decode(bytes);}
    catch {page.textContent=new TextDecoder("gb18030").decode(bytes);}
  }
  pane.append(host);
  if(kind==="docx" || kind==="doc"){
    page.contentEditable="false";
    if(kind==="doc")bar.append("旧版 DOC · 仅显示正文");
    else bar.remove();
    return {isDirty:()=>false,destroy:()=>host.remove()};
  }
  let dirty=false,revision=0;
  page.oninput=()=>{dirty=true;revision++;};
  page.onpaste=e=>{e.preventDefault();document.execCommand("insertText",false,e.clipboardData.getData("text/plain"));};
  page.ondrop=e=>e.preventDefault();
  function button(label,fn){
    const b=document.createElement("button");
    b.textContent=label;b.type="button";b.onmousedown=e=>e.preventDefault();b.onclick=fn;bar.append(b);
    return b;
  }
  async function save(){
    const before=revision;
    const html='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:"><style>'+css+'</style><article>'+page.innerHTML+'</article>';
    if(!await saveCopy(html))throw new DOMException("已取消","AbortError");
    if(revision!==before)throw new Error("编辑期间内容已更新，请重新保存");
    dirty=false;
  }
  function command(name,value){
    page.focus();
    document.execCommand("styleWithCSS",false,true);
    document.execCommand(name,false,value);
  }
  function edit(){
    bar.replaceChildren();page.contentEditable="true";page.focus();
    for(const [name,label] of Object.entries({bold:"加粗",italic:"斜体",underline:"下划线",justifyLeft:"左",justifyCenter:"中",justifyRight:"右",indent:"缩进",outdent:"减少缩进",insertUnorderedList:"• 列表",insertOrderedList:"1. 列表"}))
      button(label,()=>command(name));
    for(const [name,values] of [["fontName",["字体","宋体","微软雅黑","黑体","楷体","Arial"]],["fontSize",["字号","1","2","3","4","5","6","7"]]]){
      const select=document.createElement("select");
      for(const value of values)select.add(new Option(value,value));
      select.onchange=()=>{if(select.selectedIndex)command(name,select.value);select.selectedIndex=0;};
      bar.append(select);
    }
    for(const [name,title,color] of [["foreColor","文字颜色","#245aea"],["hiliteColor","高亮","#fff198"]]){
      const input=document.createElement("input");
      input.type="color";input.title=title;input.value=color;
      input.onchange=()=>command(name,input.value);
      bar.append(input);
    }
    button("另存 HTML 副本",()=>save().then(()=>report("副本已保存")).catch(report));
  }
  button("编辑副本",edit);
  return {isDirty:()=>dirty,save,destroy:()=>host.remove()};
}
