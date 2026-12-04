/**
 * Nexi XPay gateway adapter.
 *
 * Two credential types are supported, chosen from the configured variables:
 * - Alias + Chiave MAC ("codice base" redirect, ecommerce.nexi.it): NEXI_XPAY_ALIAS + NEXI_XPAY_MAC_KEY.
 *   NEXI_XPAY_ENV=test switches to int-ecommerce.nexi.it (test alias/key only).
 * - API Key (Hosted Payment Page, xpay.nexigroup.com): NEXI_XPAY_API_KEY + NEXI_XPAY_BASE_URL.
 * Alias + MAC wins when both are set.
 *
 * Every status/notification is normalised to the shape the rest of the shop already uses:
 * {orderId, operationId, operationResult: EXECUTED|DECLINED|CANCELED|FAILED|PENDING, operationAmount (cents), operationCurrency}.
 */
export type NexiEnv={NEXI_XPAY_API_KEY?:string;NEXI_XPAY_BASE_URL?:string;NEXI_XPAY_ALIAS?:string;NEXI_XPAY_MAC_KEY?:string;NEXI_XPAY_ENV?:string;[key:string]:any}
export type NexiOperation={orderId:string;operationId:string;operationResult:string;operationAmount:number;operationCurrency:string}
export type NexiSession={orderId:string;amountCents:number;description:string;email:string;name:string;locale:string;resultUrl:string;cancelUrl:string;notificationUrl:string;extra?:Record<string,any>}
export type NexiStart={ok:true;hostedPage:string;securityToken:string}|{ok:false;ambiguous:boolean;error:string}
/** null = Nexi not reachable / answer not trustworthy: callers must not release stock. */
export type NexiLookup=null|{found:false}|{found:true;operation:NexiOperation;raw?:string}

const enc=new TextEncoder()
const str=(v:unknown,max=300)=>String(v??'').trim().slice(0,max)

export function nexiMode(env:NexiEnv):'mac'|'apikey'|null{
 if(str(env.NEXI_XPAY_ALIAS)&&str(env.NEXI_XPAY_MAC_KEY))return 'mac'
 if(str(env.NEXI_XPAY_API_KEY))return 'apikey'
 return null
}
export const nexiConfigured=(env:NexiEnv)=>nexiMode(env)!==null

export async function sha1Hex(input:string){
 const hash=await crypto.subtle.digest('SHA-1',enc.encode(input))
 return [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('')
}
function sameHex(a:string,b:string){
 a=a.toLowerCase();b=b.toLowerCase()
 if(a.length!==b.length||!a.length)return false
 let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i)
 return diff===0
}
function macHost(env:NexiEnv){return str(env.NEXI_XPAY_ENV).toLowerCase()==='test'?'https://int-ecommerce.nexi.it':'https://ecommerce.nexi.it'}
function apiBase(env:NexiEnv){return(str(env.NEXI_XPAY_BASE_URL,500)||'https://xpaysandbox.nexigroup.com/api/phoenix-0.0/psp').replace(/\/$/,'')}
const macLanguage:Record<string,string>={it:'ITA',en:'ENG',fr:'FRA',de:'GER',es:'SPA'}
const apiLanguage:Record<string,string>={it:'ita',en:'eng',fr:'fra',de:'deu',es:'spa'}

/** Start a payment and return the Nexi page the customer must be redirected to. */
export async function startNexiPayment(env:NexiEnv,s:NexiSession):Promise<NexiStart>{
 const mode=nexiMode(env)
 if(!mode)return{ok:false,ambiguous:false,error:'Pagamento Nexi non ancora configurato.'}
 if(mode==='mac'){
  // codTrans must be unique per attempt (2-30 chars): callers never open a second session for the same order.
  const alias=str(env.NEXI_XPAY_ALIAS),key=str(env.NEXI_XPAY_MAC_KEY),importo=String(Math.round(s.amountCents)),codTrans=s.orderId
  const mac=await sha1Hex('codTrans='+codTrans+'divisa=EUR'+'importo='+importo+key)
  const url=new URL(macHost(env)+'/ecomm/ecomm/DispatcherServlet')
  const params:Record<string,string>={alias,importo,divisa:'EUR',codTrans,url:s.resultUrl,url_back:s.cancelUrl,urlpost:s.notificationUrl,mac,languageId:macLanguage[s.locale]||'ITA',descrizione:str(s.description,2000)}
  if(str(s.email))params.mail=str(s.email,150)
  for(const[k,v]of Object.entries(params))url.searchParams.set(k,v)
  // No server call: the signed URL is the session. The token only marks the payment row as started.
  return{ok:true,hostedPage:url.toString(),securityToken:'mac:'+crypto.randomUUID()}
 }
 const payload={
  order:{orderId:s.orderId,amount:String(s.amountCents),currency:'EUR',description:s.description,customerInfo:{cardHolderName:s.name,cardHolderEmail:s.email,...(s.extra?.customerInfo||{})}},
  paymentSession:{actionType:'PAY',amount:String(s.amountCents),captureType:'IMPLICIT',language:apiLanguage[s.locale]||'ita',resultUrl:s.resultUrl,cancelUrl:s.cancelUrl,notificationUrl:s.notificationUrl}
 }
 let response:Response
 try{response=await fetch(apiBase(env)+'/api/v1/orders/hpp',{method:'POST',headers:{'content-type':'application/json','X-API-KEY':str(env.NEXI_XPAY_API_KEY),'Correlation-Id':crypto.randomUUID()},body:JSON.stringify(payload)})}
 catch{return{ok:false,ambiguous:true,error:'Non è stato possibile confermare l’avvio del pagamento. Non ripetere il pagamento senza verificare con il negozio.'}}
 const data:any=await response.json().catch(()=>({}))
 if(!response.ok)return response.status>=500
  ?{ok:false,ambiguous:true,error:'Nexi non ha confermato l’avvio. Verifica il pagamento con il negozio prima di riprovare.'}
  :{ok:false,ambiguous:false,error:'Nexi non ha accettato l’avvio del pagamento. Riprova.'}
 try{
  const page=new URL(String(data.hostedPage))
  if(page.protocol!=='https:'||!/(^|\.)nexigroup\.com$|(^|\.)nexi\.it$/i.test(page.hostname)||!str(data.securityToken))throw new Error('invalid')
  return{ok:true,hostedPage:page.toString(),securityToken:str(data.securityToken)}
 }catch{return{ok:false,ambiguous:true,error:'Risposta di Nexi incompleta. Contatta il negozio prima di riprovare.'}}
}

function macResult(esito:string){
 const e=esito.toUpperCase()
 return e==='OK'?'EXECUTED':e==='KO'?'DECLINED':e==='ANNULLO'?'CANCELED':e==='ERRORE'?'FAILED':'PENDING'
}
function cents(value:unknown){
 const raw=str(value,30)
 if(!raw)return NaN
 if(/[.,]/.test(raw))return Math.round(Number(raw.replace(',','.'))*100)
 return Number(raw)
}
function currency(value:unknown){const c=str(value,3).toUpperCase();return c==='978'?'EUR':c}

/**
 * Validate a server-to-server notification.
 * Returns the normalised operation plus the security token for API-key mode (checked by the caller against the DB).
 */
export async function readNexiNotification(request:Request,env:NexiEnv):Promise<{ok:true;operation:NexiOperation;securityToken?:string}|{ok:false;status:number;error:string;form?:boolean;orderId?:string;debug?:Record<string,any>}>{
 const type=request.headers.get('content-type')||''
 if(request.method!=='GET'&&/application\/json/i.test(type)){
  const b:any=await request.json().catch(()=>null),op=b?.operation
  if(!str(op?.orderId,80)||!str(b?.securityToken))return{ok:false,status:400,error:'Notifica non valida'}
  return{ok:true,securityToken:str(b.securityToken),operation:{orderId:str(op.orderId,80),operationId:str(op.operationId,120),operationResult:str(op.operationResult,80),operationAmount:Number(op.operationAmount),operationCurrency:str(op.operationCurrency,3).toUpperCase()}}
 }
 // Alias + MAC: urlpost form (POST), fields signed with the merchant MAC key.
 if(nexiMode(env)!=='mac')return{ok:false,status:400,error:'Notifica non valida'}
 // urlpost is normally a form POST; GET with query parameters is accepted too.
 const form:FormData|URLSearchParams|null=request.method==='GET'?new URL(request.url).searchParams:await request.formData().catch(()=>null)
 const f=(k:string)=>str(form?.get(k),300)
 const codTrans=f('codTrans'),esito=f('esito'),importo=f('importo'),divisa=f('divisa'),data=f('data'),orario=f('orario'),codAut=f('codAut'),mac=f('mac')
 const debug={fields:[...((form as any)?.keys?.()||[])].sort().join(','),codTrans,esito,importo,divisa,data,orario,codAut:codAut?'set':'',codiceEsito:f('codiceEsito'),messaggio:f('messaggio').slice(0,120)}
 if(!codTrans||!esito||!mac)return{ok:false,status:400,error:'Notifica non valida',form:true,orderId:codTrans,debug}
 const expected=await sha1Hex('codTrans='+codTrans+'esito='+esito+'importo='+importo+'divisa='+divisa+'data='+data+'orario='+orario+'codAut='+codAut+str(env.NEXI_XPAY_MAC_KEY))
 if(!sameHex(expected,mac))return{ok:false,status:401,error:'MAC non valido',form:true,orderId:codTrans,debug}
 return{ok:true,operation:{orderId:codTrans.slice(0,80),operationId:(codAut||data+orario||esito).slice(0,120),operationResult:macResult(esito),operationAmount:cents(importo),operationCurrency:currency(divisa)}}
}

/** Ask Nexi for the authoritative state of an order. */
export async function lookupNexiOrder(env:NexiEnv,orderId:string):Promise<NexiLookup>{
 const mode=nexiMode(env)
 if(!mode)return null
 if(mode==='mac'){
  const alias=str(env.NEXI_XPAY_ALIAS),key=str(env.NEXI_XPAY_MAC_KEY),timeStamp=String(Date.now())
  const mac=await sha1Hex('apiKey='+alias+'codiceTransazione='+orderId+'timeStamp='+timeStamp+key)
  let r:Response
  try{r=await fetch(macHost(env)+'/ecomm/api/bo/situazioneOrdine',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({apiKey:alias,codiceTransazione:orderId,timeStamp,mac})})}catch{return null}
  if(!r.ok)return null
  const d:any=await r.json().catch(()=>null)
  if(!d)return null
  if(str(d.esito).toUpperCase()!=='OK'){
   const message=str(d?.errore?.messaggio,300)
   return /non trovat|not found|inesistent|nessun/i.test(message)?{found:false}:null
  }
  const signed=await sha1Hex('esito='+str(d.esito)+'idOperazione='+str(d.idOperazione)+'timeStamp='+str(d.timeStamp)+key)
  if(!sameHex(signed,str(d.mac)))return null
  const reports=(Array.isArray(d.report)?d.report:[]).filter((x:any)=>!x?.codiceTransazione||str(x.codiceTransazione,80)===orderId)
  if(!reports.length)return{found:false}
  // Conservative: an order counts as paid only when Nexi reports an authorised/settled state and no
  // negative state anywhere (report or operation details). A voided or refused authorisation is never paid.
  const state=(x:any)=>str(x?.stato,80)
  const states=reports.flatMap((x:any)=>[state(x),...(Array.isArray(x?.dettaglio)?x.dettaglio.map(state):[])]).filter(Boolean)
  const cancelled=states.some((x:string)=>/annullat|stornat|rimborsat|revocat/i.test(x))
  const refused=states.some((x:string)=>/negat|rifiutat|\bko\b|errore|fallit|scadut/i.test(x))
  const paid=!cancelled&&!refused?reports.find((x:any)=>/^(autorizzato|contabilizzato)$/i.test(state(x))):undefined
  const pick=paid||reports[reports.length-1]
  const result=paid?'EXECUTED':cancelled?'CANCELED':refused?'DECLINED':'PENDING'
  return{found:true,raw:states.join(' | ').slice(0,300),operation:{orderId,operationId:str(pick?.codiceAutorizzazione||d.idOperazione,120),operationResult:result,operationAmount:cents(pick?.importo),operationCurrency:currency(pick?.divisa||'EUR')}}
 }
 let r:Response
 try{r=await fetch(apiBase(env)+'/api/v1/orders/'+encodeURIComponent(orderId),{headers:{'X-API-KEY':str(env.NEXI_XPAY_API_KEY),'Correlation-Id':crypto.randomUUID()}})}catch{return null}
 if(r.status===404)return{found:false}
 if(!r.ok)return null
 const data:any=await r.json().catch(()=>null)
 if(!data)return null
 const ops=data?.operations||data?.orderStatus?.operations||[],all=Array.isArray(ops)?ops:[]
 const op=[...all].reverse().find((x:any)=>x?.operationResult==='EXECUTED')||all[all.length-1]
 const result=str(op?.operationResult||data?.operationResult,80)
 if(!result)return{found:false}
 return{found:true,operation:{orderId,operationId:str(op?.operationId,120),operationResult:result,operationAmount:Number(op?.operationAmount),operationCurrency:str(op?.operationCurrency,3).toUpperCase()}}
}
