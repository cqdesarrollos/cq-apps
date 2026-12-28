/* CQ Caja Gerencia V2: motor de bloques, sin Firebase ni escrituras.
   R5: motor de partición y reconstrucción de Caja. */
const SOURCE=["cq_caja","gastos_compartidos_v1"], TARGET="cq_caja_gerencia_v2", LIMIT=1048576, BLOCK_LIMIT=240*1024;
const KEYS=["deudaPesos","deudaUsd","fondoPesosMovs","fondoUsdMovs","santanderMovs","santanderUsdMovs"];
const enc=new TextEncoder();
function stringSize(v){return enc.encode(v).length+1;}
function docNameSize(path){return 16+path.split("/").reduce((s,k)=>s+stringSize(k),0);}
function isMap(v){return !!v&&typeof v==="object"&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);}
function size(v){
  if(v===null||typeof v==="boolean")return 1;
  if(typeof v==="number")return 8;
  if(typeof v==="string")return stringSize(v);
  if(Array.isArray(v))return v.reduce((sum,x)=>sum+size(x),0);
  if(isMap(v))return 32+Object.entries(v).reduce((sum,[k,x])=>sum+stringSize(k)+size(x),0);
  throw new Error("Tipo de dato especial no compatible con esta etapa. No se copiará nada.");
}
function docSize(path,v){return docNameSize(path)+size(v);}
function canonical(v){
  if(v===null||typeof v==="boolean"||typeof v==="string")return JSON.stringify(v);
  if(typeof v==="number"){
    if(!Number.isFinite(v)||Object.is(v,-0)||Number.isInteger(v)&&!Number.isSafeInteger(v))throw new Error("Número no representable sin pérdida; operación detenida.");
    return JSON.stringify(v);
  }
  if(Array.isArray(v))return "["+v.map(canonical).join(",")+"]";
  if(isMap(v))return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}";
  throw new Error("Tipo de dato especial no compatible con esta etapa.");
}
async function digest(text){
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(text)));
  return Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("");
}
function assertSource(raw){
  if(!isMap(raw)||!isMap(raw.db)||!KEYS.every(k=>Array.isArray(raw.db[k])))throw new Error("Documento de Caja Gerencia incompleto o inesperado.");
  canonical(raw);
  const ids=new Set();
  for(const k of KEYS)for(const m of raw.db[k]){
    if(!isMap(m)||m.id===null||m.id===undefined||String(m.id)==="")throw new Error("Movimiento sin ID. No se copiará nada.");
    const id=String(m.id);
    if(ids.has(id))throw new Error("ID repetido en Caja. No se copiará nada.");
    ids.add(id);
    if(typeof m.fecha!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(m.fecha)||!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/.test(m.fecha))throw new Error("Fecha de movimiento no válida. No se copiará nada.");
  }
  return ids.size;
}
function partition(raw,generation){
  const count=assertSource(raw);
  const header=Object.fromEntries(Object.entries(raw).filter(([k])=>k!=="db"));
  const dbMeta=Object.fromEntries(Object.entries(raw.db).filter(([k])=>!KEYS.includes(k)));
  const buckets=new Map();
  for(const account of KEYS)for(let index=0;index<raw.db[account].length;index++){
    const mov=raw.db[account][index], month=mov.fecha.slice(0,7), key=account+"|"+month;
    if(!buckets.has(key))buckets.set(key,{account,month,rows:[]});
    buckets.get(key).rows.push({index,mov});
  }
  const blocks=[];
  for(const {account,month,rows} of buckets.values()){
    let ordinal=0,block=null,blockId="",used=0;
    const next=()=>{
      ordinal++;blockId=generation+"__"+account+"__"+month+"__"+String(ordinal).padStart(3,"0");
      block={schemaVersion:2,estado:"staging",generacion:generation,cuenta:account,periodo:month,fragmento:ordinal,posiciones:[],movimientos:[]};
      used=docSize(TARGET+"/"+blockId,block);
    };
    const finish=()=>{if(block&&block.movimientos.length)blocks.push({id:blockId,data:block});};
    next();
    for(const row of rows){
      // Un array ocupa la suma de sus elementos. La posición es un entero
      // Firestore de 8 bytes y cada movimiento aporta su tamaño calculado.
      const delta=8+size(row.mov);
      if(used+delta>BLOCK_LIMIT){
        if(!block.movimientos.length)throw new Error("Un movimiento supera el tamaño de seguridad del bloque.");
        finish();next();
        if(used+delta>BLOCK_LIMIT)throw new Error("Un movimiento supera el tamaño de seguridad del bloque.");
      }
      block.posiciones.push(row.index);block.movimientos.push(row.mov);used+=delta;
    }
    finish();
  }
  return {count,header,dbMeta,blocks};
}
function assemble(meta,blocks){
  if(!isMap(meta)||!isMap(meta.cabecera)||!isMap(meta.dbMeta)||!Array.isArray(meta.bloques)||blocks.length!==meta.bloques.length)throw new Error("Metadatos de copia incompletos.");
  const groups=new Map(KEYS.map(k=>[k,[]])),seen=new Set();
  for(let i=0;i<blocks.length;i++){
    const {id,data:b}=blocks[i],desc=meta.bloques[i];
    if(!b||!desc||id!==desc.id||seen.has(id)||b.generacion!==meta.generacion||b.cuenta!==desc.cuenta||b.periodo!==desc.periodo||b.fragmento!==desc.fragmento||!groups.has(b.cuenta)||!Array.isArray(b.movimientos)||!Array.isArray(b.posiciones)||b.movimientos.length!==b.posiciones.length||b.movimientos.length!==desc.movimientos)throw new Error("Bloque de copia inconsistente.");
    seen.add(id);
    for(let j=0;j<b.movimientos.length;j++)groups.get(b.cuenta).push([b.posiciones[j],b.movimientos[j]]);
  }
  const ledger={...meta.dbMeta};
  for(const k of KEYS){
    const rows=groups.get(k).sort((a,b)=>a[0]-b[0]);
    if(rows.some((entry,i)=>entry[0]!==i))throw new Error("Falta una posición original o hay una duplicada.");
    ledger[k]=rows.map(x=>x[1]);
  }
  const raw={...meta.cabecera,db:ledger};
  if(assertSource(raw)!==meta.movimientos)throw new Error("Cantidad de movimientos distinta en la reconstrucción.");
  return raw;
}
async function makePlan(raw,generation){
  const sourceCanonical=canonical(raw), sourceHash=await digest(sourceCanonical);
  const {count,header,dbMeta,blocks}=partition(raw,generation);
  const blockMeta=await Promise.all(blocks.map(async b=>({id:b.id,cuenta:b.data.cuenta,periodo:b.data.periodo,fragmento:b.data.fragmento,movimientos:b.data.movimientos.length,bytes:docSize(TARGET+"/"+b.id,b.data),sha256:await digest(canonical(b.data))})));
  const metaId=generation+"__meta";
  const meta={schemaVersion:2,estado:"staging",generacion:generation,origen:{ruta:SOURCE.join("/"),sha256:sourceHash,revision:raw.revision??null,updatedAt:raw.updatedAt??null},cabecera:header,dbMeta,bloques:blockMeta,movimientos:count,preparadoEn:new Date().toISOString()};
  if(docSize(TARGET+"/"+metaId,meta)>BLOCK_LIMIT)throw new Error("Metadatos demasiado grandes; revisar el diseño antes de copiar.");
  const reconstructed=assemble(meta,blocks);
  if(canonical(reconstructed)!==sourceCanonical)throw new Error("La reconstrucción local no coincide exactamente con la Caja.");
  const largest=Math.max(docSize(TARGET+"/"+metaId,meta),...blockMeta.map(b=>b.bytes));
  const docs=[{id:metaId,data:meta},...blocks];
  if(docs.length>199||docs.reduce((t,b)=>t+docSize(TARGET+"/"+b.id,b.data),0)>6*1024*1024)throw new Error("Copia demasiado grande para esta etapa de prueba; no escribir.");
  return {generation,count,sourceCanonical,sourceHash,metaId,meta,blocks,docs,largest};
}

// El estado activo se decide mediante metadatos/puntero. Los bloques conservan
// su formato original de preparación y sólo se reescriben si cambia contenido.
async function verificarGeneracion(meta,blocks){
  if(!["staging","active"].includes(meta?.estado)||meta.schemaVersion!==2||typeof meta.generacion!=="string"||!Array.isArray(meta.bloques))throw new Error("Generación inválida");
  const ids=new Set();
  if(blocks.length!==meta.bloques.length)throw new Error("Cantidad de bloques incompleta");
  for(let i=0;i<blocks.length;i++){
    const b=blocks[i],d=meta.bloques[i];
    if(!b||!d||b.id!==d.id||ids.has(b.id)||!b.id.startsWith(meta.generacion+"__")||b.data?.schemaVersion!==2)throw new Error("Identidad de bloque inválida");
    if(await digest(canonical(b.data))!==d.sha256||docSize(TARGET+"/"+b.id,b.data)!==d.bytes)throw new Error("Contenido de bloque alterado");
    ids.add(b.id);
  }
  const raw=assemble(meta,blocks),hash=await digest(canonical(raw));
  const expected=meta.estado==="staging"?meta.origen:meta.actual;
  if(!expected||expected.sha256!==hash||Number(expected.revision??0)!==Number(raw.revision??0))throw new Error("Huella o revisión de generación incorrecta");
  return {raw,hash};
}
async function activarEnMemoria(meta,blocks){
  const {raw,hash}=await verificarGeneracion(meta,blocks);
  if(meta.estado!=="staging")throw new Error("Sólo es posible preparar una generación de staging");
  return {...meta,estado:"active",actual:{sha256:hash,revision:raw.revision??null,updatedAt:raw.updatedAt??null}};
}
// Mantener un único documento de control y sólo los bloques modificados.
// No borrar bloques; los desreferenciados quedan fuera de la lectura activa.
async function prepararActualizacion(meta,blocks,nextRaw){
  if(meta.estado!=="active")throw new Error("Generación no activa: escritura bloqueada");
  const {raw:previous}=await verificarGeneracion(meta,blocks);
  const oldRev=Number(previous.revision),newRev=Number(nextRaw.revision);
  if(!Number.isSafeInteger(oldRev)||!Number.isSafeInteger(newRev)||newRev!==oldRev+1)throw new Error("Revisión no consecutiva: escritura bloqueada");
  const next=await makePlan(nextRaw,meta.generacion);
  const newMeta={...next.meta,estado:"active",origen:meta.origen,preparadoEn:meta.preparadoEn,actual:{sha256:next.sourceHash,revision:newRev,updatedAt:nextRaw.updatedAt??null}};
  if(docSize(TARGET+"/"+next.metaId,newMeta)>BLOCK_LIMIT)throw new Error("Documento de control cerca del límite");
  const oldById=new Map(blocks.map(b=>[b.id,b.data])),newIds=new Set(next.blocks.map(x=>x.id));
  const changed=next.blocks.filter(b=>!oldById.has(b.id)||canonical(oldById.get(b.id))!==canonical(b.data));
  const retired=blocks.filter(b=>!newIds.has(b.id)).map(b=>b.id);
  const result=await verificarGeneracion(newMeta,next.blocks);
  if(canonical(result.raw)!==canonical(nextRaw))throw new Error("Reconstrucción de escritura no coincide");
  return {metaId:next.metaId,meta:newMeta,blocks:next.blocks,changed,retired,totalWrites:changed.length+1,estimatedWriteBytes:docSize(TARGET+"/"+next.metaId,newMeta)+changed.reduce((n,b)=>n+docSize(TARGET+"/"+b.id,b.data),0)};
}
export {SOURCE,TARGET,LIMIT,BLOCK_LIMIT,KEYS,canonical,digest,size,docSize,assertSource,partition,assemble,makePlan,verificarGeneracion,activarEnMemoria,prepararActualizacion};
