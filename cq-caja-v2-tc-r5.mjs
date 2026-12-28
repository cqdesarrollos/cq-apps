/* CQ — lector de TC compatible con ambas versiones. R5.
 * La Caja Chica usa el adaptador HTTPS con sondeo; Pañol usa SDK web.
 * Este lector no escribe ni lee movimientos en la estructura nueva. */
export function crearLectorTC({db,doc,getDoc,getDocFromServer,onSnapshot,rest=false}){
  const viejo=doc(db,'cq_caja','gastos_compartidos_v1');
  const puente=doc(db,'cq_caja_publica','tipo_cambio');
  const server=getDocFromServer||getDoc;
  let activa=false,revision=-1,ultimo=null;
  const confirmado=s=>!!s&&(!s.metadata||(!s.metadata.fromCache&&!s.metadata.hasPendingWrites));
  function modo(s){
    if(!confirmado(s))throw Error('Tipo de cambio no confirmado por Firebase');
    if(!s.exists()){
      if(activa)throw Error('Control TC V2 ausente: se bloqueó la vuelta a Caja anterior');
      return null;
    }
    const d=s.data()||{};
    if(d.schemaVersion!==2)throw Error('Versión desconocida del control TC');
    if(d.estado==='preparacion'){
      if(activa)throw Error('No se permite retroceder al tipo de cambio anterior');
      return null;
    }
    if(d.estado!=='active')throw Error('Estado del control TC no válido');
    const tc=Number(d.db?.lastTC),r=Number(d.revision);
    if(!Number.isFinite(tc)||tc<=0||!Number.isSafeInteger(r)||r<0)throw Error('Tipo de cambio V2 inválido');
    activa=true;
    if(r<revision)return ultimo;
    if(r===revision&&ultimo&&Number(ultimo.db.lastTC)!==tc)throw Error('Tipos de cambio distintos en la misma revisión');
    revision=r;ultimo={db:{lastTC:tc}};return ultimo;
  }
  async function leerModo(){return modo(await server(puente));}
  async function leer(){
    const a=await leerModo();if(a)return a;
    const s=rest?await server(viejo,['db.lastTC']):await server(viejo);
    const b=await leerModo();if(b)return b;
    if(activa||!confirmado(s)||!s.exists())throw Error('Tipo de cambio anterior no confirmado');
    const v=Number(s.data()?.db?.lastTC);
    if(!Number.isFinite(v)||v<=0)throw Error('Tipo de cambio anterior inválido');
    return {db:{lastTC:v}};
  }
  function escuchar(notificar,error=()=>{}){
    let cerrado=false,stopViejo=null,stopPuente=null,orden=0,ultimoEmitido=null;
    const cancelarViejo=()=>{const u=stopViejo;stopViejo=null;if(u)u();};
    const emitir=d=>{if(cerrado||!d)return;const v=d.db.lastTC;if(v!==ultimoEmitido){ultimoEmitido=v;notificar(d);}};
    const fallar=e=>{if(!cerrado)error(e);};
    const iniciarViejo=()=>{
      if(cerrado||activa||stopViejo)return;
      const callback=s=>{
        if(cerrado||activa||!confirmado(s)||!s.exists())return;
        const t=++orden;
        // Verificar el selector incluso cuando el evento procede del lector antiguo.
        leerModo().then(d=>{
          if(cerrado||t!==orden)return;
          if(d){cancelarViejo();emitir(d);return;}
          const v=Number(s.data()?.db?.lastTC);
          if(Number.isFinite(v)&&v>0)emitir({db:{lastTC:v}});
        }).catch(fallar);
      };
      stopViejo=rest?onSnapshot(viejo,callback,fallar,{fieldMaskPaths:['db.lastTC']}):onSnapshot(viejo,{includeMetadataChanges:true},callback,fallar);
    };
    const procesar=s=>{
      if(cerrado||!confirmado(s))return;
      ++orden;
      try{const d=modo(s);if(d){cancelarViejo();emitir(d);}else iniciarViejo();}
      catch(e){cancelarViejo();fallar(e);}
    };
    const errorPuente=e=>{++orden;cancelarViejo();fallar(e);};
    stopPuente=rest?onSnapshot(puente,procesar,errorPuente):onSnapshot(puente,{includeMetadataChanges:true},procesar,errorPuente);
    // El sondeo HTTPS no emite el primer evento si el documento no existe.
    // Una lectura explícita inicial mantiene vivo el TC previo hasta el corte.
    if(rest){
      const t=orden;
      server(puente).then(s=>{if(!cerrado&&orden===t)procesar(s);}).catch(errorPuente);
    }
    return ()=>{cerrado=true;++orden;cancelarViejo();if(stopPuente)stopPuente();};
  }
  return {leer,escuchar,esV2:()=>activa,leerModo};
}
