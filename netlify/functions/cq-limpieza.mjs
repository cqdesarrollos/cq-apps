// Limpieza del navegador CQ, sin acceso a Firebase ni a bases de datos.
// El navegador ejecuta Clear-Site-Data para el origen de esta respuesta.
const headersBase={
  'Content-Type':'application/json; charset=utf-8',
  'Cache-Control':'no-store, max-age=0',
  'X-Content-Type-Options':'nosniff'
};
const respond=(status,data,extra={})=>new Response(JSON.stringify(data),{status,headers:{...headersBase,...extra}});
export default async function(req){
  // Una URL abierta, un enlace externo o una precarga nunca limpian datos.
  if(req.method!=='POST')return respond(405,{ok:false,error:'Método no permitido'},{Allow:'POST'});
  let url;
  try{url=new URL(req.url);}catch{return respond(400,{ok:false,error:'URL inválida'});}
  if(url.protocol!=='https:')return respond(400,{ok:false,error:'Se requiere HTTPS'});
  const origin=req.headers.get('origin'),fetchSite=req.headers.get('sec-fetch-site');
  if(origin!==url.origin||fetchSite!=='same-origin'||
     req.headers.get('x-cq-recovery')!=='confirmado-v1'||
     !(req.headers.get('content-type')||'').toLowerCase().startsWith('application/json')){
    return respond(403,{ok:false,error:'Solicitud no autorizada'});
  }
  let body;try{body=await req.json();}catch{return respond(400,{ok:false,error:'Solicitud inválida'});}
  if(body?.modo==='cache'&&body.confirmacion==='LIMPIAR CACHE'){
    return respond(200,{ok:true,modo:'cache'},{'Clear-Site-Data':'"cache"'});
  }
  if(body?.modo==='completa'&&body.confirmacion==='LIMPIAR DATOS LOCALES'){
    // No usar "cookies" ni "*" para evitar efectos sobre otros subdominios.
    return respond(200,{ok:true,modo:'completa'},{'Clear-Site-Data':'"cache", "storage"'});
  }
  return respond(400,{ok:false,error:'Confirmación inválida'});
}
