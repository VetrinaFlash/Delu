/**
 * Serve the admin pages with the admin PWA manifest already in the HTML.
 * iOS Safari reads the manifest linked in the first HTML response when "Add to Home Screen"
 * is used: swapping it later from JavaScript is not reliable, so the installed app would open
 * the shop ("/") instead of the dashboard. Here the link is rewritten at the edge.
 */
declare const HTMLRewriter:any
type Ctx={request:Request;env:{ASSETS:{fetch:(r:Request|string)=>Promise<Response>}};next:()=>Promise<Response>}

export async function onRequest(ctx:Ctx){
 const {request,env}=ctx
 if(!['GET','HEAD'].includes(request.method))return ctx.next()
 const page=await env.ASSETS.fetch(request)
 if(!(page.headers.get('content-type')||'').includes('text/html'))return page
 const rewritten=new HTMLRewriter()
  .on('link[rel="manifest"]',{element(el:any){el.setAttribute('href','/admin.webmanifest')}})
  .on('meta[name="theme-color"]',{element(el:any){el.setAttribute('content','#efbdd0')}})
  .on('title',{element(el:any){el.setInnerContent('DeLù Admin')}})
  .on('head',{element(el:any){el.append('<link rel="apple-touch-icon" href="/admin-icon-192.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="DeLù Admin"><meta name="apple-mobile-web-app-status-bar-style" content="default">',{html:true})}})
  .transform(page)
 const headers=new Headers(rewritten.headers)
 headers.set('cache-control','no-store')
 return new Response(rewritten.body,{status:page.status,headers})
}
