/* CQ Caja Gerencia V2 — R5. Conserva el contrato de datos original. */
import {SOURCE,TARGET,KEYS,canonical,digest,docSize,makePlan,verificarGeneracion,prepararActualizacion} from './cq-caja-v2-core-r5.mjs';
const LEGACY=SOURCE.join('/'),ACTIVE='control_activo',BACKUPS='cq_caja_backups';
const clone=v=>JSON.parse(canonical(v));
const isMap=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const validId=x=>typeof x==='string'&&/^[A-Za-z0-9_-]+$/.test(x);
const validGen=x=>validId(x)&&/^prep_(?!test_)/.test(x);
export function createCajaAdapter(sdk,db,{mode='isolated'}={}){
  // Impide iniciar el adaptador fuera del sitio y proyecto de CQ.
  const esProduccion=mode==='production'&&sdk.__cqProduction===true&&typeof location!=='undefined'&&location.protocol==='https:'&&['cqdesarrollos.github.io','cq-desarrollos.netlify.app'].includes(location.hostname)&&db?.app?.options?.projectId==='cq-mano-de-obra';
  if(!esProduccion)throw Error('Entorno de Caja Gerencia no autorizado');
  let capacidad=null;
  // Un error de integridad durante lecturas cruzadas NO es necesariamente
  // corrupción: otra transacción pudo actualizar el manifiesto y los bloques
  // entre las lecturas. Sólo se reintenta si una lectura REAL del servidor
  // demuestra un avance de revisión. No se relaja ninguna comprobación.
  const MAX_REINTENTOS_REVISION=3;
  class RevisionEnCurso extends Error{
    constructor(anterior,nueva,cause){
      super('Caja cambió durante la lectura; repetir transacción completa',{cause});
      this.name='RevisionEnCurso';this.code='CQ_CAJA_REVISION_EN_CURSO';
      this.anterior=anterior;this.nueva=nueva;
    }
  }
  const revisionMeta=m=>m?.actual?.revision;
  const metaActivaValida=(m,g)=>m?.schemaVersion===2&&m.generacion===g&&m.estado==='active'
    &&m.soloPrueba!==true&&m.tipo!=='backup'&&Number.isSafeInteger(revisionMeta(m))
    &&revisionMeta(m)>=0&&typeof m.actual.sha256==='string'&&/^[a-f0-9]{64}$/.test(m.actual.sha256);
  const tcValido=p=>p?.schemaVersion===2&&p.estado==='active'&&Number.isSafeInteger(p.revision)
    &&p.revision>=0&&Number.isFinite(p.db?.lastTC)&&p.db.lastTC>0;
  let totalReintentosRevision=0;
  async function volverSiCambio(meta,error,puenteAnterior){
    const rev=revisionMeta(meta);
    if(!metaActivaValida(meta,meta?.generacion))throw error;
    // La relectura sólo confirma el motivo del reintento. NO se usa para
    // componer la escritura ni se mezclan datos de distintas transacciones.
    let vigente;
    try{vigente=confirm(await sdk.getDocFromServer(ref(meta.generacion+'__meta')),'revisión de Caja');}
    catch(_e){throw error;}
    if(!metaActivaValida(vigente,meta.generacion))throw error;
    const nueva=revisionMeta(vigente);
    if(nueva>rev&&vigente.actual.sha256!==meta.actual.sha256)throw new RevisionEnCurso(rev,nueva,error);
    // Si el manifiesto ya era nuevo pero el TC paralelo era anterior,
    // verificar también que avanzó el documento de TC compartido.
    if(nueva===rev&&vigente.actual.sha256===meta.actual.sha256&&tcValido(puenteAnterior)){
      let p;
      try{p=confirm(await sdk.getDocFromServer(sdk.doc(db,'cq_caja_publica','tipo_cambio')),'revisión de TC');}
      catch(_e){throw error;}
      if(tcValido(p)&&p.revision>puenteAnterior.revision&&p.revision<=rev
        &&p.db.lastTC===meta.dbMeta?.lastTC)throw new RevisionEnCurso(puenteAnterior.revision,p.revision,error);
    }
    throw error; // manifiesto estable: conservar el error real de integridad.
  }
  async function transaccionConsistente(nativeDb,callback){
    for(let reintento=0;;reintento++){
      try{return await sdk.runTransaction(nativeDb,callback);}
      catch(e){
        // Nunca repetir otros errores, permisos, conflictos de edición ni
        // fallos de confirmación de una escritura: sólo lecturas demostradas
        // obsoletas ANTES de preparar cualquier escritura de la operación.
        if(!(e instanceof RevisionEnCurso))throw e;
        if(reintento>=MAX_REINTENTOS_REVISION){
          const fin=new Error('Caja muy activa: no se pudo confirmar una revisión consistente. Reintentá.',{cause:e});
          fin.code='CQ_CAJA_REVISION_REINTENTOS_AGOTADOS';throw fin;
        }
        totalReintentosRevision++;
        console.info('CQ Caja V2 · reintento de revisión concurrente',{intento:reintento+1,anterior:e.anterior,nueva:e.nueva});
        // Pequeña espera escalonada para evitar que los dos clientes vuelvan
        // a competir al mismo tiempo. En pruebas en memoria no se duerme.
        if(!esLocal)await new Promise(r=>setTimeout(r,60*2**reintento+Math.floor(Math.random()*50)));
      }
    }
  }
  const ref=id=>{if(!validId(id))throw Error('ID de bloque inválido');return sdk.doc(db,TARGET,id);};
  const isCaja=r=>r?.path===LEGACY;
  const isBackup=r=>r?.path?.startsWith(BACKUPS+'/')&&r.path.split('/').length===2;
  const confirm=(s,label)=>{if(!s?.exists()||s.metadata?.fromCache||s.metadata?.hasPendingWrites)throw Error('Lectura no confirmada: '+label);return s.data();};
  const virtual=(r,data)=>({id:r.id,ref:r,exists:()=>data!=null,data:()=>data==null?undefined:clone(data),metadata:{fromCache:false,hasPendingWrites:false}});
  async function readGen(get,g,mode){
    if(!validId(g)||(!(validGen(g))&&!(mode==='backup'&&g.startsWith('bak_'))))throw Error('Generación inválida');
    const metaId=g+'__meta',meta=confirm(await get(ref(metaId)),metaId);
    if(meta.generacion!==g||meta.estado!==(mode==='backup'?'staging':'active')||!Array.isArray(meta.bloques)||meta.bloques.length>199||meta.bloques.some(b=>!validId(b?.id)||b.id===metaId||!b.id.startsWith(g+'__')))throw Error('Manifiesto inválido');
    if(mode==='backup'?(meta.tipo!=='backup'):meta.soloPrueba===true||meta.tipo==='backup')throw Error('Tipo de generación inválido');
    const blocks=await Promise.all(meta.bloques.map(async b=>({id:b.id,data:confirm(await get(ref(b.id)),b.id)})));
    let verificado;
    try{verificado=await verificarGeneracion(meta,blocks);}
    catch(e){if(mode==='active')await volverSiCambio(meta,e);throw e;}
    const {raw,hash}=verificado;
    return {raw,hash,meta,blocks,metaId,g};
  }
  async function current(get){
    const c=confirm(await get(ref(ACTIVE)),ACTIVE);
    if(c.schemaVersion!==2||c.estado!=='active'||!validGen(c.generacion)||c.metaId!==c.generacion+'__meta')throw Error('Caja V2 no disponible. No se utiliza la versión anterior.');
    const [s,puente]=await Promise.all([readGen(get,c.generacion,'active'),get(sdk.doc(db,'cq_caja_publica','tipo_cambio'))]);
    const p=confirm(puente,'tipo de cambio compartido');
    if(!tcValido(p)||p.revision>Number(s.raw.revision)||p.db.lastTC!==Number(s.raw.db.lastTC))
      await volverSiCambio(s.meta,Error('Caja V2 y tipo de cambio compartido inconsistentes'),p);
    const bytes=[docSize(TARGET+'/'+ACTIVE,c),docSize(TARGET+'/'+s.metaId,s.meta),...s.meta.bloques.map(b=>b.bytes)];
    capacidad={max:Math.max(...bytes),total:bytes.reduce((a,b)=>a+b,0),bloques:s.blocks.length,revision:Number(s.raw.revision)};
    return {...s,control:c};
  }
  function backupGen(r){if(!validId(r.id))throw Error('Backup ID inválido');return 'bak_'+r.id;}
  async function readBackup(get,r){
    const g=backupGen(r),s=await get(ref(g+'__meta'));
    if(!s.exists())return get(r); // lectura de respaldos históricos solamente
    const b=await readGen(get,g,'backup');
    return virtual(r,b.raw);
  }
  async function get(r){
    if(isCaja(r))return transaccionConsistente(db,async tx=>virtual(r,(await current(x=>tx.get(x))).raw));
    if(isBackup(r))return sdk.runTransaction(db,tx=>readBackup(x=>tx.get(x),r));
    return sdk.getDocFromServer(r);
  }
  async function backupSet(r,v){
    const g=backupGen(r);
    const p=await makePlan(v,g),m={...p.meta,tipo:'backup'};
    return sdk.runTransaction(db,async tx=>{
      const existing=await tx.get(ref(p.metaId));if(existing.exists())throw Error('El backup V2 ya existe; no se sobrescribe');
      const old=await tx.get(r);if(old.exists())throw Error('El backup histórico ya existe; no se sobrescribe');
      const checks=await Promise.all(p.blocks.map(x=>tx.get(ref(x.id))));if(checks.some(x=>x.exists()))throw Error('Bloques de backup preexistentes');
      for(const b of p.blocks)tx.set(ref(b.id),b.data);
      tx.set(ref(p.metaId),m);
    });
  }
  function transaction(nativeDb,callback){
    return transaccionConsistente(nativeDb,async native=>{
      let state=null,write=null,writing=false;
      const queued=[];
      const getState=()=>state||(state=current(r=>native.get(r)));
      function enqueue(kind,r,args){
        writing=true;
        if(isCaja(r)){
          if(!state||write)throw Error('Escritura Caja V2 no autorizada');
          if(kind!=='set'||args.length!==1||!isMap(args[0]))throw Error('Caja V2 requiere el documento virtual completo');
          write=clone(args[0]);
        }else{
          if(isBackup(r)||r?.path?.startsWith(TARGET+'/'))throw Error('Escritura directa a estructura protegida no permitida');
          queued.push({kind,r,args});
        }
        return facade;
      }
      const facade={
        get:async r=>{if(writing)throw Error('Lectura después de escritura');return isCaja(r)?virtual(r,(await getState()).raw):native.get(r);},
        set:(r,...a)=>enqueue('set',r,a),update:(r,...a)=>enqueue('update',r,a),delete:r=>enqueue('delete',r,[])
      };
      const result=await callback(facade);
      if(write){
        const old=await getState(),rev=Number(old.raw.revision);
        if(Number(write.revision)!==rev+1)throw Error('Revisión no consecutiva');
        const p=await prepararActualizacion(old.meta,old.blocks,write);
        for(const b of p.changed)native.set(ref(b.id),b.data);
        native.set(ref(p.metaId),p.meta);
        // Proyección mínima, sin saldos ni movimientos, para TC de Caja Chica y Pañol.
        const tc=Number(write.db.lastTC);
        if(Number.isFinite(tc)&&tc>0&&tc!==Number(old.raw.db.lastTC))native.set(sdk.doc(db,'cq_caja_publica','tipo_cambio'),{schemaVersion:2,estado:'active',db:{lastTC:tc},revision:write.revision,updatedAt:write.updatedAt});
      }
      for(const w of queued)native[w.kind](w.r,...w.args);
      return result;
    });
  }
  function onSnapshot(r,options,next,error){
    if(typeof options==='function'){error=next;next=options;options={};}
    if(!isCaja(r))return sdk.onSnapshot(r,options,next,error);
    let closed=false,seq=0,unsubMeta=null,gen=null,lastHash=null;
    const fail=e=>{if(!closed&&typeof error==='function')error(e);};
    async function reload(){
      const token=++seq;
      try{
        const s=await transaccionConsistente(db,tx=>current(x=>tx.get(x)));
        if(closed||token!==seq||s.g!==gen)return;
        if(lastHash!==s.hash){lastHash=s.hash;next(virtual(r,s.raw));}
      }catch(e){if(token===seq)fail(e);}
    }
    const unsub=sdk.onSnapshot(ref(ACTIVE),{...options,includeMetadataChanges:true},s=>{
      if(closed||s.metadata?.fromCache||s.metadata?.hasPendingWrites)return;
      try{
        const c=confirm(s,ACTIVE);
        if(c.estado!=='active'||!validGen(c.generacion))throw Error('Puntero V2 inválido');
        if(c.generacion!==gen){if(unsubMeta)unsubMeta();gen=c.generacion;unsubMeta=sdk.onSnapshot(ref(gen+'__meta'),{...options,includeMetadataChanges:true},s=>{if(!s.metadata?.fromCache&&!s.metadata?.hasPendingWrites)reload();},fail);}
        reload();
      }catch(e){fail(e);}
    },fail);
    return ()=>{closed=true;++seq;unsub();if(unsubMeta)unsubMeta();};
  }
  return {db,doc:sdk.doc,FieldPath:sdk.FieldPath,arrayUnion:sdk.arrayUnion,cajaV2:true,capacidadCaja:()=>capacidad?{...capacidad}:null,diagnosticoRevisionCaja:()=>({reintentos:totalReintentosRevision,maxPorOperacion:MAX_REINTENTOS_REVISION}),
    getDoc:get,getDocFromServer:get,runTransaction:transaction,onSnapshot,
    setDoc:(r,data,...args)=>{if(isCaja(r))throw Error('Caja sólo admite transacciones');if(isBackup(r)){if(args.length)throw Error('Backup requiere foto íntegra');return backupSet(r,data);}if(r?.path?.startsWith(TARGET+'/'))throw Error('Escritura directa V2 bloqueada');return sdk.setDoc(r,data,...args);}
  };
}
