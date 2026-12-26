// Word 97–2003：只读 CFB 常规流与正文 piece table，不执行宏或外部链接。
export function legacyText(bytes) {
  const invalid = () => { throw new Error("此 DOC 格式暂不支持，请先转换为 DOCX"); };
  const view = a => new DataView(a.buffer,a.byteOffset,a.length);
  const h=view(bytes);
  if(bytes.length<512 || h.getUint32(0,true)!==0xe011cfd0 || h.getUint32(4,true)!==0xe11ab1a1) invalid();
  const size=2**h.getUint16(30,true);
  if(![512,4096].includes(size)) invalid();
  function sector(i) {
    if((i+2)*size>bytes.length) invalid();
    return bytes.subarray((i+1)*size,(i+2)*size);
  }
  const fat=[];
  const count=h.getUint32(44,true);
  if(count>109) invalid();
  for(let i=0;i<count;i++) fat.push(view(sector(h.getUint32(76+i*4,true))));
  function chain(first) {
    const ids=new Set();
    for(let i=first;i!==0xfffffffe;){
      if(ids.has(i) || !fat[Math.floor(i*4/size)]) invalid();
      ids.add(i);
      i=fat[Math.floor(i*4/size)].getUint32(i*4%size,true);
    }
    const out=new Uint8Array(ids.size*size);
    let pos=0;
    for(const id of ids){out.set(sector(id),pos);pos+=size;}
    return out;
  }
  const dir=chain(h.getUint32(48,true)), d=view(dir);
  const utf=new TextDecoder("utf-16le");
  function stream(name){
    for(let i=0;i+128<=dir.length;i+=128){
      if(dir[i+66]!==2 || utf.decode(dir.subarray(i,i+d.getUint16(i+64,true)-2))!==name) continue;
      const length=d.getUint32(i+120,true);
      if(length<4096) {
        const mini=chain(d.getUint32(116,true));
        const map=view(chain(h.getUint32(60,true)));
        const data=new Uint8Array(length);
        let id=d.getUint32(i+116,true);
        for(let pos=0;pos<length;pos+=64){
          const n=Math.min(64,length-pos);
          if(id*64+n>mini.length || id*4+4>map.byteLength) invalid();
          data.set(mini.subarray(id*64,id*64+n),pos);
          id=map.getUint32(id*4,true);
        }
        return data;
      }
      return chain(d.getUint32(i+116,true)).subarray(0,length);
    }
    invalid();
  }
  const word=stream("WordDocument"), w=view(word);
  const flags=w.getUint16(10,true);
  if(flags&0x8100) throw new Error("暂不支持加密 DOC");
  const table=stream(flags&512?"1Table":"0Table"), t=view(table);
  let pos=w.getUint32(418,true);
  while(table[pos]===1) pos+=3+t.getUint16(pos+1,true);
  if(table[pos++]!==2) invalid();
  const pieces=(t.getUint32(pos,true)-4)/12;
  if(!Number.isInteger(pieces)||pieces<1||pieces>100000) invalid();
  pos+=4;
  let left=w.getInt32(76,true);
  if(left<0||left>8000000) invalid();
  const ansi=new TextDecoder("windows-1252");
  const parts=[];
  for(let i=0;i<pieces&&left;i++){
    const n=Math.min(left,t.getUint32(pos+i*4+4,true)-t.getUint32(pos+i*4,true));
    const fc=t.getUint32(pos+4*(pieces+1)+i*8+2,true);
    const compressed=!!(fc&0x40000000), start=(fc&0x3fffffff)/(compressed?2:1);
    const end=start+n*(compressed?1:2);
    if(n<0||end>word.length) invalid();
    parts.push((compressed?ansi:utf).decode(word.subarray(start,end)));
    left-=n;
  }
  if(left) invalid();
  return parts.join("").replace(/\r|\x0b|\x07/g,"\n").replace(/[\x00-\x08\x0c-\x1f]/g,"");
}
