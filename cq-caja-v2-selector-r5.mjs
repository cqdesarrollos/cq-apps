/* Selector de versión R5. No activa la estructura ni usa el legado como fallback de V2. */
import {createCajaAdapter} from './cq-caja-v2-adapter-r5.mjs';
const duenos=new Set(['Vtq9qj0SCLNLDEqOhsp1JKT5TG83','hQRn6PR4ibOnCujRxuxzZl6iIkk1']);
export async function seleccionarCajaSDK(sdk,db,uid,{mode='isolated'}={}){
  const publico=sdk.doc(db,'cq_caja_publica','tipo_cambio'),privado=sdk.doc(db,'cq_caja_gerencia_v2','control_activo');
  const confirm=s=>{
    if(!s||s.metadata?.fromCache||s.metadata?.hasPendingWrites)throw Error('No se pudo confirmar la versión de Caja');
    return s.exists()?s.data():null;
  };
  const p=confirm(await sdk.getDocFromServer(publico));
  if(p&&(p.schemaVersion!==2||!['preparacion','active'].includes(p.estado)))throw Error('Control de versión no reconocido');
  if(!duenos.has(uid)){
    if(p?.estado==='active')throw Error('La Caja V2 es exclusiva de Emilio y Juan');
    return {sdk:{...sdk,db,cajaV2:false},version:'legacy',publico};
  }
  const c=confirm(await sdk.getDocFromServer(privado));
  if(p?.estado==='active'||c){
    if(p?.estado!=='active'||!c||c.schemaVersion!==2||c.estado!=='active')throw Error('Activación de Caja inconsistente: no se abre la base anterior');
    return {sdk:createCajaAdapter(sdk,db,{mode}),version:'v2',publico};
  }
  return {sdk:{...sdk,db,cajaV2:false},version:'legacy',publico};
}
