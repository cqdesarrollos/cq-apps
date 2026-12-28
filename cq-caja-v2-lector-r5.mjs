import {seleccionarCajaSDK} from './cq-caja-v2-selector-r5.mjs';
export function crearLectorCaja({db,doc,getDocFromServer,runTransaction,auth}){
  const sdk={db,doc,getDocFromServer,runTransaction,__cqProduction:true};
  let v2Vista=false;
  const referencia=doc(db,'cq_caja','gastos_compartidos_v1');
  return async function leer(){
    const uid=auth.currentUser?.uid;
    if(!uid)throw Error('Sesión no confirmada');
    const elegir=async()=>seleccionarCajaSDK(sdk,db,uid,{mode:'production'});
    let s=await elegir();
    if(s.version==='legacy'){
      if(v2Vista)throw Error('Caja V2 no disponible; no se permite retroceder');
      const anterior=await getDocFromServer(referencia);
      s=await elegir(); // detectar si se activó durante la lectura anterior
      if(s.version==='legacy'){
        if(auth.currentUser?.uid!==uid||anterior.metadata?.fromCache||anterior.metadata?.hasPendingWrites)throw Error('Lectura no confirmada');
        return {raw:anterior.exists()?anterior.data():null,version:'legacy',capacidad:null};
      }
    }
    v2Vista=true;
    const snap=await s.sdk.getDocFromServer(referencia);
    if(auth.currentUser?.uid!==uid||!snap.exists())throw Error('Sesión o Caja V2 no confirmada');
    return {raw:snap.data(),version:'v2',capacidad:s.sdk.capacidadCaja()};
  };
}
