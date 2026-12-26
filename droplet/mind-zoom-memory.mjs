export function rememberMindZoom(root, preference, storage = localStorage) {
  let key=null,restoring=true,timer,pending,writing=Promise.resolve();
  const valid=value=>Number.isFinite(value)&&value>=0.25&&value<=12;
  const localKey=value=>'xiaozhu.mind.zoom:'+value;
  function observe() {
    if(restoring||!key)return;
    const zoom=root.__zhuGetZoom();if(!valid(zoom))return;
    try{storage.setItem(localKey(key),String(zoom));}catch{}
    pending={key,zoom};clearTimeout(timer);timer=setTimeout(()=>{flush();},200);
  }
  async function flush() {
    clearTimeout(timer);
    if(pending){const snapshot=pending;pending=null;writing=writing.catch(()=>{}).then(()=>preference(snapshot.key,snapshot.zoom)).catch(()=>{});}
    await writing;
  }
  const observer=new MutationObserver(observe);
  observer.observe(root.querySelector('#zoomLabel'),{childList:true,characterData:true,subtree:true});
  return {
    async beforeLoad(){await flush();restoring=true;key=null;},
    async restore(documentKey){
      key=documentKey;let zoom;
      try{const local=storage.getItem(localKey(key));if(local!==null&&valid(Number(local)))zoom=Number(local);}catch{}
      if(zoom===undefined){try{const result=await preference(key);if(valid(result?.zoom))zoom=result.zoom;}catch{}}
      root.__zhuSetZoom(zoom??1);
      observer.takeRecords();restoring=false;
    },
    flush,
    dispose(){observe();observer.disconnect();return flush();},
  };
}
