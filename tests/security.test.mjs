import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
let root,handler,security
before(async()=>{
 root=await mkdtemp(join(process.cwd(),'.delu-security-'));await mkdir(join(root,'_lib'));await mkdir(join(root,'api'))
 for(const filename of await readdir('functions/_lib')){if(!filename.endsWith('.ts'))continue;const source=(await readFile('functions/_lib/'+filename,'utf8')).replace(/from '(\.\/[a-zA-Z]+)'/g,"from '$1.ts'");await writeFile(join(root,'_lib',filename),source)}
 const source=(await readFile('functions/api/[[path]].ts','utf8')).replace(/from '(\.\.\/_lib\/[a-zA-Z]+)'/g,"from '$1.ts'")
 await writeFile(join(root,'api/handler.ts'),source.replace("from '../../shared/catalog'", "from '../../shared/catalog.ts'"));handler=await import('file://'+join(root,'api/handler.ts'));security=await import('file://'+join(root,'_lib/security.ts'))
})
after(async()=>{await rm(root,{recursive:true,force:true})})
class DB{
 constructor(){this.db=new DatabaseSync(':memory:');this.queue=Promise.resolve()}
 prepare(sql){const db=this.db;let args=[];const obj={bind(...values){args=values;return obj},async first(){return db.prepare(sql).get(...args)||null},async all(){return {results:db.prepare(sql).all(...args)}},async run(){const r=db.prepare(sql).run(...args);return {meta:{changes:Number(r.changes)}}}};return obj}
 async batch(statements){const perform=async()=>{this.db.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.run());this.db.exec('COMMIT');return out}catch(e){this.db.exec('ROLLBACK');throw e}};const run=this.queue.then(perform,perform);this.queue=run.catch(()=>{});return run}
}
async function setup(){const DBi=new DB();DBi.db.exec(await readFile('database/schema.sql','utf8'));return {DB:DBi,ADMIN_EMAIL:'owner@example.test',ADMIN_PASSWORD_SHA256:await security.digest('OwnerPassword!12345'),AUTH_SECRET:'test-only-secret',SITE_URL:'https://shop.test',RESEND_API_KEY:'test-key',EMAIL_FROM:'DeLu <shop@example.test>',PRIVACY_NOTICE:'Test privacy notice',TERMS_NOTICE:'Test sale terms',RETURNS_ADDRESS:'Test return address'}}
async function request(env,path,body,sessionCookie,origin='https://shop.test'){
 const work=[];const r=new Request('https://shop.test/api/'+path,{method:body===undefined?'GET':'POST',headers:{origin,'content-type':'application/json',...(sessionCookie?{cookie:sessionCookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})})
 const result=await handler.onRequest({request:r,env,params:{},waitUntil:p=>work.push(p)});await Promise.all(work);return result
}
test('admin sessions are opaque, revocable, bounded and reject CSRF',async()=>{
 const env=await setup()
 assert.equal((await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'},null,'https://evil.test')).status,403)
 const r=await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'});assert.equal(r.status,200)
 const c=r.headers.get('set-cookie');assert.match(c,/HttpOnly; Secure; SameSite=Lax/);assert.ok(!c.includes('OwnerPassword'))
 assert.equal((await request(env,'auth/me',undefined,c)).status,200)
 const raw=c.split(';')[0].split('=')[1],row=env.DB.db.prepare('SELECT * FROM sessions').get();assert.notEqual(row.hash,raw);assert.equal(row.hash,await security.digest(raw));assert.ok(row.absolute_expires>Date.now())
 await request(env,'auth/logout',{},c);assert.equal((await request(env,'auth/me',undefined,c)).status,401)
})
test('registration verifies email once, uses salted password and isolates customer data',async()=>{
 const env=await setup();const original=globalThis.fetch;globalThis.fetch=async()=>new Response('{"id":"test"}',{status:200})
 try{
 assert.equal((await request(env,'customer/register',{name:'Anna',email:'anna@example.test',password:'A-long-password-123',privacy:true,phone:'+393331234567',delivery:{address:'Via Test 1',city:'Roma',postcode:'00100',province:'RM',country:'IT'}})).status,200)
 const user=env.DB.db.prepare('SELECT * FROM customers').get();assert.equal(user.verified,0);assert.equal(user.marketing,0);assert.ok(!user.password.includes('A-long-password-123'))
 assert.equal((await request(env,'customer/login',{email:user.email,password:'A-long-password-123'})).status,401)
 const mail=env.DB.db.prepare('SELECT * FROM email_outbox').get(),raw=mail.body.match(/verify=([a-f0-9]+)/)[1]
 const verify=await request(env,'customer/verify',{token:raw});assert.equal(verify.status,200);const c=verify.headers.get('set-cookie')
 assert.equal((await request(env,'customer/verify',{token:raw})).status,400)
 const profile=await request(env,'customer/me',undefined,c);assert.equal(profile.status,200);assert.equal((await profile.json()).delivery.postcode,'00100')
 assert.equal((await request(env,'admin/community/status',undefined,c)).status,401)
 const promo=await request(env,'admin/community/promotion',{customerId:user.id,percent:20},c);assert.equal(promo.status,401)
 assert.equal((await request(env,'customer/orders',undefined,c)).status,200)
 env.DB.db.prepare('UPDATE sessions SET expires=0').run();assert.equal((await request(env,'customer/me',undefined,c)).status,401)
 }finally{globalThis.fetch=original}
})
test('guest returns require email proof; receipt is durable and request is not rejected by purchase date',async()=>{
 const env=await setup();const original=globalThis.fetch;globalThis.fetch=async()=>new Response('{"id":"test"}',{status:200})
 try{
 env.DB.db.prepare("INSERT INTO orders(id,customer_name,customer_email,total_cents,items_json,status) VALUES('order-1','Anna','anna@example.test',5000,'[]','Spedito')").run()
 assert.equal((await request(env,'customer/returns',{orderId:'order-1',name:'Anna'})).status,401)
 await request(env,'customer/return-access',{orderId:'order-1',email:'wrong@example.test'});assert.equal(env.DB.db.prepare('SELECT count(*) n FROM email_outbox').get().n,0)
 await request(env,'customer/return-access',{orderId:'order-1',email:'anna@example.test'})
 const mail=env.DB.db.prepare('SELECT * FROM email_outbox').get(),raw=mail.body.match(/token=([a-f0-9]+)/)[1]
 assert.equal((await request(env,'customer/returns',{token:raw,name:'Anna',kind:'withdrawal',message:'Una giacca'})).status,200)
 assert.equal(env.DB.db.prepare('SELECT count(*) n FROM returns_requests').get().n,1)
 assert.equal((await request(env,'customer/returns',{name:'Anna',token:raw})).status,401)
 assert.ok(env.DB.db.prepare("SELECT * FROM email_outbox WHERE id='return-receipt-order-1-withdrawal'").get())
 }finally{globalThis.fetch=original}
})
test('Google callback rejects forged or missing state; promotions require consent',async()=>{
 const env=await setup()
 assert.equal((await request(env,'customer/google/callback')).status,400)
 const login=await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'}),c=login.headers.get('set-cookie')
 env.DB.db.prepare("INSERT INTO customers(id,email,name,verified,marketing) VALUES('one','one@example.test','One',1,0)").run()
 assert.equal((await request(env,'admin/community/promotion',{customerId:'one',percent:20,message:'Ciao'},c)).status,400)
})
test('direct Nexi payment reserves variant stock, confirms once and releases failed checkouts',async()=>{
 const env=await setup();env.NEXI_XPAY_API_KEY='test'
 await request(env,'customer/config')
 env.DB.db.prepare('INSERT INTO products(id,name,slug,price_cents,category,colors_json,sizes_json,stock) VALUES(?,?,?,?,?,?,?,?)')
  .run('p','Dress','dress',10000,'Abiti','["Nero","Rosa"]','["M","L"]',2)
 env.DB.db.prepare("INSERT INTO product_variants(product_id,color,size,stock) VALUES('p','Nero','M',1),('p','Rosa','L',1)").run()
 env.DB.db.prepare("INSERT INTO customer_discounts VALUES('PROMO','anna@example.test',20,?,1)").run(Date.now()+86400000)
 const original=globalThis.fetch,charges=[],operations=new Map()
 globalThis.fetch=async(url,options)=>{
  const address=String(url)
  if(address.includes('resend'))return new Response('{"id":"mail-test"}',{status:200})
  if(address.includes('/api/v1/orders/hpp')){
   const payload=JSON.parse(options.body);charges.push(payload)
   if(payload.order.description.includes('REJECT_ME'))return new Response('{}',{status:422})
   return new Response(JSON.stringify({hostedPage:'https://xpaysandbox.nexigroup.com/monetaweb/page/hosted/demo',securityToken:'secret'}),{status:200})
  }
  if(address.includes('/api/v1/orders/'))return new Response(JSON.stringify({operations:operations.get(address.split('/').pop())||[]}),{status:200})
  throw new Error('Unexpected provider: '+address)
 }
 const checkout=items=>request(env,'checkout/nexi',{termsAccepted:true,customer:{name:'Anna',email:'anna@example.test',phone:'+393331234567'},shipping:{address:'Via Test 1',city:'Roma',postcode:'00100',country:'IT'},items})
 const stock=(color,size)=>env.DB.db.prepare('SELECT stock FROM product_variants WHERE product_id=? AND color=? AND size=?').get('p',color,size)?.stock
 try{
  const cart=[{id:'p',qty:1,size:'M',color:'Nero'}]
  const r=await request(env,'checkout/nexi',{termsAccepted:true,discountCode:'PROMO',customer:{name:'Anna',email:'anna@example.test',phone:'+393331234567'},shipping:{address:'Via Test 1',city:'Roma',postcode:'00100',country:'IT'},items:cart})
  assert.equal(r.status,201)
  const data=await r.json()
  assert.equal(new URL(data.hostedPage).hostname,'xpaysandbox.nexigroup.com')
  assert.equal(charges[0].order.amount,'8000')
  assert.equal(charges[0].paymentSession.captureType,'IMPLICIT')
  const id=data.orderId
  assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(id).status,'PENDING')
  assert.equal(env.DB.db.prepare('SELECT state FROM stock_reservations WHERE order_id=?').get(id).state,'HELD')
  assert.equal(stock('Nero','M'),0)
  assert.equal(env.DB.db.prepare('SELECT stock FROM products WHERE id=?').get('p').stock,1)
  assert.equal((await checkout(cart)).status,409,'a second buyer must not reserve an unavailable variant')
  assert.equal(charges.length,1,'oversold attempt must never contact Nexi')
  const wrong={securityToken:'incorrect',operation:{orderId:id,operationId:'nexi-1',operationResult:'EXECUTED',operationAmount:'8000',operationCurrency:'EUR'}}
  assert.equal((await request(env,'payments/nexi/notification',wrong)).status,401)
  assert.equal((await request(env,'payments/nexi/notification',{...wrong,securityToken:'secret',operation:{...wrong.operation,operationAmount:'10'}})).status,400)
  // Simulate a Worker crash after taking the payment lock but before committing inventory.
  env.DB.db.prepare("UPDATE payments SET status='PROCESSING',updated_at=datetime('now','-6 minutes') WHERE order_id=?").run(id)
  const paid={...wrong,securityToken:'secret'}
  assert.equal((await request(env,'payments/nexi/notification',paid)).status,200)
  assert.equal((await request(env,'payments/nexi/notification',paid)).status,200)
  assert.equal(stock('Nero','M'),0,'must not decrement twice after webhook retries')
  assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(id).status,'PAID')
  assert.equal(env.DB.db.prepare('SELECT status FROM orders WHERE id=?').get(id).status,'Pagato - da preparare')
  assert.equal(env.DB.db.prepare('SELECT state FROM stock_reservations WHERE order_id=?').get(id).state,'PAID')
  assert.equal(env.DB.db.prepare('SELECT COUNT(*) count FROM inventory_movements WHERE order_id=?').get(id).count,1)
  assert.equal((await(await request(env,'payments/nexi/status?orderId='+id)).json()).paid,true)
  const other=await checkout([{id:'p',qty:1,size:'L',color:'Rosa'}])
  assert.equal(other.status,201)
  const otherId=(await other.json()).orderId
  assert.equal(stock('Rosa','L'),0)
  const failed={securityToken:'secret',operation:{orderId:otherId,operationId:'nexi-2',operationResult:'FAILED',operationAmount:'10000',operationCurrency:'EUR'}}
  assert.equal((await request(env,'payments/nexi/notification',failed)).status,200)
  assert.equal((await request(env,'payments/nexi/notification',failed)).status,200)
  assert.equal(stock('Rosa','L'),1,'failed payment releases exactly one unit')
  assert.equal(env.DB.db.prepare('SELECT status FROM orders WHERE id=?').get(otherId).status,'Pagamento fallito')
  const abandoned=await checkout([{id:'p',qty:1,size:'L',color:'Rosa'}])
  assert.equal(abandoned.status,201);const abandonedId=(await abandoned.json()).orderId
  assert.equal(stock('Rosa','L'),0)
  env.DB.db.prepare('UPDATE stock_reservations SET expires_at=0 WHERE order_id=?').run(abandonedId)
  const catalogue=await(await request(env,'products')).json()
  assert.equal(stock('Rosa','L'),1,'expired Nexi session is reconciled and releases inventory')
  assert.equal(catalogue.find(p=>p.id==='p').stock,1)
  assert.equal(env.DB.db.prepare('SELECT state FROM stock_reservations WHERE order_id=?').get(abandonedId).state,'RELEASED')
  const late=await request(env,'payments/nexi/notification',{securityToken:'secret',operation:{orderId:abandonedId,operationId:'nexi-late',operationResult:'EXECUTED',operationAmount:'10000',operationCurrency:'EUR'}})
  assert.equal(late.status,200)
  assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(abandonedId).status,'PAID')
  assert.equal(stock('Rosa','L'),0,'late paid status cannot create free stock')
  assert.equal((await checkout([{id:'p',qty:2,size:'M',color:'Nero'}])).status,409)
 }finally{globalThis.fetch=original}
})

test('plain stock checkout cannot oversell and backend refuses unverified manual paid statuses',async()=>{
 const env=await setup();env.NEXI_XPAY_API_KEY='test';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('simple','One remaining','one',2000,'Accessori',1)").run()
 const original=globalThis.fetch
 globalThis.fetch=async url=>String(url).includes('resend')?new Response('{}',{status:200}):new Response(JSON.stringify({hostedPage:'https://xpaysandbox.nexigroup.com/hpp',securityToken:'token'}),{status:200})
 try{
  const payload={termsAccepted:true,customer:{name:'Cliente',email:'buyer@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'simple',qty:1,size:'',color:''}]}
  const first=await request(env,'checkout/nexi',payload)
  assert.equal(first.status,201)
  const orderId=(await first.json()).orderId
  assert.equal(env.DB.db.prepare("SELECT stock FROM products WHERE id='simple'").get().stock,0)
  assert.equal((await request(env,'checkout/nexi',payload)).status,409)
  const login=await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'})
  const cookie=login.headers.get('set-cookie')
  const update=await handler.onRequest({env,request:new Request('https://shop.test/api/admin/orders/'+orderId,{method:'PATCH',headers:{origin:'https://shop.test','content-type':'application/json',cookie},body:JSON.stringify({status:'Spedito'})}),params:{},waitUntil:()=>{}})
  assert.equal(update.status,409,'staff cannot mark an unpaid order as shipped')
  const shipping=await handler.onRequest({env,request:new Request('https://shop.test/api/admin/orders/'+orderId,{method:'PATCH',headers:{origin:'https://shop.test','content-type':'application/json',cookie},body:JSON.stringify({fulfillment:{carrier:'BRT',trackingCode:'FAKE'}})}),params:{},waitUntil:()=>{}})
  assert.equal(shipping.status,409,'staff cannot add tracking to unpaid orders')
  const canceled={securityToken:'token',operation:{orderId,operationId:'cancel-1',operationResult:'CANCELED',operationAmount:'2690',operationCurrency:'EUR'}}
  assert.equal((await request(env,'payments/nexi/notification',canceled)).status,200)
  assert.equal(env.DB.db.prepare("SELECT stock FROM products WHERE id='simple'").get().stock,1)
 }finally{globalThis.fetch=original}
})
test('concurrent buyers cannot reserve the same last item twice',async()=>{
 const env=await setup();env.NEXI_XPAY_API_KEY='test';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,colors_json,sizes_json,stock) VALUES('last-one','One piece','one-piece',5000,'Abiti','[\"Nero\"]','[\"M\"]',1)").run()
 env.DB.db.prepare("INSERT INTO product_variants(product_id,color,size,stock) VALUES('last-one','Nero','M',1)").run()
 const original=globalThis.fetch;let nexiStarts=0
 globalThis.fetch=async(url)=>{
  if(String(url).includes('resend'))return new Response('{"id":"test"}',{status:200})
  if(String(url).includes('/api/v1/orders/hpp')){nexiStarts++;return new Response(JSON.stringify({hostedPage:'https://xpaysandbox.nexigroup.com/monetaweb/page/hosted/demo',securityToken:'token'}),{status:200})}
  if(String(url).includes('/api/v1/orders/'))return new Response(JSON.stringify({operations:[]}),{status:200})
  throw Error('Unexpected provider: '+url)
 }
 const payload={termsAccepted:true,customer:{name:'Anna',email:'anna@example.test',phone:'+393331234567'},shipping:{address:'Via Test 1',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'last-one',qty:1,color:'Nero',size:'M'}]}
 try{
  const responses=await Promise.all([request(env,'checkout/nexi',payload),request(env,'checkout/nexi',payload)])
  assert.deepEqual(responses.map(r=>r.status).sort(),[201,409])
  assert.equal(nexiStarts,1)
  assert.equal(env.DB.db.prepare("SELECT stock FROM product_variants WHERE product_id='last-one'").get().stock,0)
  assert.equal(env.DB.db.prepare("SELECT COUNT(*) AS n FROM stock_reservations WHERE state='HELD'").get().n,1)
 }finally{globalThis.fetch=original}
})

test('first API request bootstraps schema and preserves existing records',async()=>{
 const env=await setup();env.DB=new DB()
 assert.equal((await request(env,'config')).status,200)
 assert.ok(env.DB.db.prepare('SELECT name FROM sqlite_master WHERE name=\'products\'').get())
 assert.equal(env.DB.db.prepare('SELECT count(*) n FROM customers').get().n,0)
 assert.equal((await request(env,'config')).status,200)
 assert.equal(env.DB.db.prepare('SELECT count(*) n FROM shop_settings').get().n,1);assert.ok(env.DB.db.prepare('SELECT count(*) n FROM products').get().n>0)
})

test('Fidelity enrollment is separate from marketing; native Apple and Samsung payloads are signed',async()=>{
 const env=await setup();env.FIDELITY_TERMS='Tessera personale; benefici definiti dal negozio.'
 await request(env,'customer/config')
 env.DB.db.prepare("INSERT INTO customers(id,email,name,verified,marketing) VALUES('fidelity-user','fidelity@example.test','Anna',1,0)").run()
 const c=await security.createSession(env,'fidelity-user','customer')
 assert.equal((await request(env,'fidelity/join',{accepted:false},c)).status,400)
 assert.equal((await request(env,'fidelity/join',{accepted:true},c)).status,200)
 await request(env,'fidelity/join',{accepted:true},c)
 assert.equal(env.DB.db.prepare('SELECT count(*) n FROM fidelity_members').get().n,1)
 assert.equal(env.DB.db.prepare("SELECT marketing FROM customers WHERE id='fidelity-user'").get().marketing,0)
 assert.equal((await request(env,'fidelity/apple',undefined,c)).status,503)
 const {default:forge}=await import('node-forge'),{unzipSync,strFromU8}=await import('fflate')
 const keys=forge.pki.rsa.generateKeyPair(2048),cert=forge.pki.createCertificate();cert.publicKey=keys.publicKey;cert.serialNumber='01';cert.validity.notBefore=new Date(Date.now()-1000);cert.validity.notAfter=new Date(Date.now()+86400000)
 cert.setSubject([{name:'commonName',value:'Test DeLu'},{name:'organizationalUnitName',value:'TEAMTEST'},{type:'0.9.2342.19200300.100.1.1',value:'pass.test.delu'}]);cert.setIssuer(cert.subject.attributes);cert.sign(keys.privateKey,forge.md.sha256.create())
 env.APPLE_PASS_CERT_PEM=forge.pki.certificateToPem(cert);env.APPLE_WWDR_CERT_PEM=env.APPLE_PASS_CERT_PEM;env.APPLE_PASS_KEY_PEM=forge.pki.privateKeyToPem(keys.privateKey);env.APPLE_PASS_TYPE_ID='pass.test.delu';env.APPLE_TEAM_ID='TEAMTEST'
 const response=await request(env,'fidelity/apple',undefined,c);assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'application/vnd.apple.pkpass')
 const archive=unzipSync(new Uint8Array(await response.arrayBuffer())),pass=JSON.parse(strFromU8(archive['pass.json'])),manifest=JSON.parse(strFromU8(archive['manifest.json']))
 assert.equal(pass.passTypeIdentifier,'pass.test.delu');assert.equal(pass.barcodes[0].message,env.DB.db.prepare('SELECT id FROM fidelity_members').get().id)
 for(const [name,hash]of Object.entries(manifest))assert.equal(forge.md.sha1.create().update(String.fromCharCode(...archive[name])).digest().toHex(),hash)
 await writeFile(join(root,'signature.der'),archive.signature);await writeFile(join(root,'manifest.json'),archive['manifest.json'])
 const {execFileSync}=await import('node:child_process');execFileSync('openssl',['cms','-verify','-binary','-inform','DER','-in',join(root,'signature.der'),'-content',join(root,'manifest.json'),'-noverify'],{stdio:'pipe'})
 env.SAMSUNG_PARTNER_KEY_PEM=env.APPLE_PASS_KEY_PEM;env.SAMSUNG_PUBLIC_KEY_PEM=forge.pki.publicKeyToPem(keys.publicKey);env.SAMSUNG_CARD_ID='CARD';env.SAMSUNG_PARTNER_ID='PARTNER';env.SAMSUNG_CERTIFICATE_ID='CERT'
 const samsung=await (await request(env,'fidelity/samsung',{},c)).json();assert.ok(samsung.url.startsWith('https://a.swallet.link/atw/v3/CARD#Clip?cdata='))
 const data=samsung.url.split('cdata=')[1],parts=data.split('.'),decode=v=>Buffer.from(v,'base64url').toString('binary')
 assert.equal(JSON.parse(decode(parts[0])).cty,'CARD');assert.ok(keys.publicKey.verify(forge.md.sha256.create().update(parts[0]+'.'+parts[1]).digest().bytes(),decode(parts[2])))
 const inner=decode(parts[1]).split('.'),cek=keys.privateKey.decrypt(decode(inner[1]),'RSAES-PKCS1-V1_5'),cipher=forge.cipher.createDecipher('AES-GCM',cek);cipher.start({iv:decode(inner[2]),additionalData:inner[0],tag:forge.util.createBuffer(decode(inner[4])),tagLength:128});cipher.update(forge.util.createBuffer(decode(inner[3])));assert.ok(cipher.finish());assert.equal(JSON.parse(forge.util.decodeUtf8(cipher.output.bytes())).card.type,'loyalty')
})

test('category attributes round-trip, custom translations and composition validation are enforced before writes',async()=>{
 const env=await setup();env.ADMIN_USERNAME='admin'
 const signed=await request(env,'auth/login',{email:'admin',password:'OwnerPassword!12345'});assert.equal(signed.status,200);const cookie=signed.headers.get('set-cookie').split(';')[0]
 const attributes={values:{length:['Midi'],model:['A tubino'],occasion:['Da sera','Da cerimonia'],craft:['Ricamato a mano']},compositions:{Composizione:[{material:'Viscosa',percent:95},{material:'Elastan',percent:5}],Fodera:[{material:'Seta',percent:100}]},translations:{en:{'Tessuto esclusivo':'Exclusive fabric'},uk:{'Tessuto esclusivo':'Ексклюзивна тканина'}}}
 const created=await request(env,'admin/products',{name:'Abito test',price:89,category:'Abiti',colors:['Nero'],sizes:['S','M'],fabrics:['Viscosa','Tessuto esclusivo'],attributes},cookie);assert.equal(created.status,201);const p=await created.json();assert.deepEqual(p.attributes.values,attributes.values);assert.deepEqual(p.attributes.compositions,attributes.compositions)
 const publicProducts=await(await request(env,'products')).json();assert.deepEqual(publicProducts.find(x=>x.id===p.id).attributes,p.attributes)
 async function patch(body){const work=[];const response=await handler.onRequest({env,request:new Request('https://shop.test/api/admin/products/'+p.id,{method:'PATCH',headers:{origin:'https://shop.test',cookie,'content-type':'application/json'},body:JSON.stringify(body)}),waitUntil:p=>work.push(p)});await Promise.all(work);return response}
 const bad=await patch({name:'Must not be saved',attributes:{...attributes,compositions:{Composizione:[{material:'Lana',percent:80}]}}});assert.equal(bad.status,400);assert.equal(env.DB.db.prepare('SELECT name FROM products WHERE id=?').get(p.id).name,'Abito test')
 const ok=await patch({fabrics:['Cotone'],attributes:{...attributes,values:{length:['Maxi'],occasion:['Da sera']}}});assert.equal(ok.status,200);const updated=await ok.json();assert.deepEqual(updated.fabrics,['Cotone']);assert.deepEqual(updated.attributes.values.length,['Maxi']);assert.equal(updated.attributes.translations.en['Tessuto esclusivo'],'Exclusive fabric')
 const preserved=await patch({description:'Only description changes'});assert.deepEqual((await preserved.json()).attributes.values.length,['Maxi'])
 const invalid=await patch({attributes:{values:{unknown:['Invented']}}});assert.equal(invalid.status,400)
})

test('the demo customer requires the configured secret and can manage its own international phone',async()=>{
 const env=await setup()
 const email='cliente.demo@delu.example',password='Local demo password 123!'
 assert.equal((await request(env,'customer/login',{email,password})).status,401)
 env.DEMO_CUSTOMER_PASSWORD_HASH=await security.passwordHash(password)
 const login=await request(env,'customer/login',{email,password})
 assert.equal(login.status,200)
 const cookie=login.headers.get('set-cookie').split(';')[0]
 const initial=await(await request(env,'customer/me',undefined,cookie)).json()
 assert.equal(initial.phone,'+12025550143')
 assert.deepEqual(initial.delivery,{address:'Via Esempio 12',city:'Roma',postcode:'00100',province:'RM',country:'IT'})
 assert.equal((await request(env,'customer/preferences',{phone:'331123'} ,cookie)).status,400)
 assert.equal((await request(env,'customer/preferences',{phone:'+39 331 123 4567',marketing:false},cookie)).status,200)
 const profile=await(await request(env,'customer/me',undefined,cookie)).json()
 assert.equal(profile.phone,'+393311234567')
 assert.equal((await request(env,'customer/preferences',{phone:'',marketing:false},cookie)).status,200)
 assert.equal((await(await request(env,'customer/me',undefined,cookie)).json()).phone,null)
 delete env.DEMO_CUSTOMER_PASSWORD_HASH
 assert.equal((await request(env,'customer/me',undefined,cookie)).status,401)
})

test('Facebook requires email proof in the initiating browser and GitHub requires verified primary email',async()=>{
 const env=await setup()
 Object.assign(env,{FACEBOOK_CLIENT_ID:'fb',FACEBOOK_CLIENT_SECRET:'secret',GITHUB_CLIENT_ID:'gh',GITHUB_CLIENT_SECRET:'secret'})
 const originalFetch=globalThis.fetch
 let verified=false,mail
 globalThis.fetch=async(url,options)=>{
  const u=new URL(url)
  if(u.hostname==='api.resend.com'){mail=JSON.parse(options.body);return Response.json({id:'mock'})}
  if(u.pathname.endsWith('/access_token'))return Response.json({access_token:'mock'})
  if(u.hostname==='graph.facebook.com')return Response.json({id:'12345',name:'Facebook Demo',email:'fb@example.test'})
  if(u.pathname==='/user/emails')return Response.json([{email:'gh@example.test',verified,primary:true}])
  if(u.pathname==='/user')return Response.json({id:67890,name:'GitHub Demo'})
  throw new Error('Unexpected OAuth URL '+u.hostname+u.pathname)
 }
 try{
  async function start(provider){
   const begin=await request(env,'customer/'+provider)
   assert.equal(begin.status,302)
   const location=new URL(begin.headers.get('location'))
   const cookie=begin.headers.get('set-cookie').split(';')[0]
   const callback='customer/'+provider+'/callback?code=demo&state='+location.searchParams.get('state')
   return {callback,cookie,location}
  }
  const fb=await start('facebook')
  assert.equal((await request(env,fb.callback)).status,400)
  const confirmation=await request(env,fb.callback,undefined,fb.cookie)
  assert.equal(confirmation.status,302)
  assert.equal(confirmation.headers.get('location'),'/account?social=verify')
  assert.equal(env.DB.db.prepare("SELECT count(*) AS n FROM customers WHERE email='fb@example.test'").get().n,0)
  const token=mail.text.match(/#socialVerify=(\w+)/)[1]
  assert.equal((await request(env,'customer/socialVerify',{token})).status,400)
  const proofCookie=confirmation.headers.get('set-cookie').split(';')[0]
  const confirmed=await request(env,'customer/socialVerify',{token},proofCookie)
  assert.equal(confirmed.status,200)
  assert.equal((await request(env,'customer/socialVerify',{token},proofCookie)).status,400)
  const gh=await start('github')
  assert.equal(gh.location.searchParams.get('code_challenge_method'),'S256')
  assert.equal((await request(env,gh.callback,undefined,gh.cookie)).status,400)
  verified=true
  const ghVerified=await start('github')
  assert.equal((await request(env,ghVerified.callback,undefined,ghVerified.cookie)).status,302)
 }finally{globalThis.fetch=originalFetch}
})

test('admin Web Push is authenticated, rejects arbitrary endpoints and delivers encrypted order alerts once',async()=>{
 const env=await setup();env.NEXI_XPAY_API_KEY='test'
 const signing=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify'])
 const subscriber=await crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},true,['deriveBits'])
 const userKey=Buffer.from(await crypto.subtle.exportKey('raw',subscriber.publicKey))
 const auth=crypto.getRandomValues(new Uint8Array(16))
 env.WEB_PUSH_PUBLIC_KEY=Buffer.from(await crypto.subtle.exportKey('raw',signing.publicKey)).toString('base64url')
 env.WEB_PUSH_PRIVATE_KEY=(await crypto.subtle.exportKey('jwk',signing.privateKey)).d
 env.WEB_PUSH_SUBJECT='mailto:owner@example.test'
 const subscription={endpoint:'https://fcm.googleapis.com/fcm/send/demo',keys:{p256dh:userKey.toString('base64url'),auth:Buffer.from(auth).toString('base64url')}}
 const pushes=[],original=globalThis.fetch
 globalThis.fetch=async(url,init)=>{
  if(String(url)===subscription.endpoint){pushes.push(init);return new Response(null,{status:201})}
  if(String(url).includes('resend'))return new Response('{}',{status:200})
  if(String(url).includes('/api/v1/orders/hpp'))return new Response(JSON.stringify({hostedPage:'https://xpaysandbox.nexigroup.com/hpp',securityToken:'push-token'}),{status:200})
  throw new Error('Unexpected provider '+url)
 }
 try{
  assert.equal((await request(env,'admin/push/subscribe',{subscription})).status,401)
  const login=await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'})
  const cookie=login.headers.get('set-cookie')
  const bad={...subscription,endpoint:'https://fcm.googleapis.com.example.test/private'}
  assert.equal((await request(env,'admin/push/subscribe',{subscription:bad},cookie)).status,400)
  assert.equal((await request(env,'admin/push/subscribe',{subscription},cookie)).status,200)
  env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,colors_json,sizes_json,stock) VALUES('push-product','Push dress','push-dress',10000,'Abiti','[\"Nero\"]','[\"S\"]',1)").run()
  const product={id:'push-product',colors_json:'["Nero"]',sizes_json:'["S"]'}
  const order=await request(env,'checkout/nexi',{termsAccepted:true,customer:{name:'Anna',email:'anna@example.test',phone:'+393331234567'},shipping:{address:'Via Test 1',city:'Roma',postcode:'00100',country:'IT'},items:[{id:product.id,qty:1,size:JSON.parse(product.sizes_json)[0],color:JSON.parse(product.colors_json)[0]}]})
  assert.equal(order.status,201)
  assert.equal(pushes.length,0,'staff should be notified after payment, not on a pending checkout')
  const {orderId}=await order.json()
  const amount=env.DB.db.prepare('SELECT amount_cents FROM payments WHERE order_id=?').get(orderId).amount_cents
  assert.equal((await request(env,'payments/nexi/notification',{securityToken:'push-token',operation:{orderId,operationId:'push-paid',operationResult:'EXECUTED',operationAmount:String(amount),operationCurrency:'EUR'}})).status,200)
  assert.equal(pushes.length,1)
  assert.equal(pushes[0].headers['Content-Encoding'],'aes128gcm')
  assert.equal(pushes[0].redirect,'manual')
  const jwt=pushes[0].headers.Authorization.match(/^vapid t=([^,]+), k=/)[1]
  const [header,claims,signature]=jwt.split('.')
  assert.equal(JSON.parse(Buffer.from(claims,'base64url')).aud,'https://fcm.googleapis.com')
  assert.equal(await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},signing.publicKey,Buffer.from(signature,'base64url'),Buffer.from(header+'.'+claims)),true)
  const payload=Buffer.from(pushes[0].body)
  assert.equal(payload.readUInt32BE(16),4096)
  const keyLength=payload[20],serverKey=payload.subarray(21,21+keyLength)
  const remote=await crypto.subtle.importKey('raw',serverKey,{name:'ECDH',namedCurve:'P-256'},false,[])
  const secret=await crypto.subtle.deriveBits({name:'ECDH',public:remote},subscriber.privateKey,256)
  async function expand(material,salt,info,length){
   const key=await crypto.subtle.importKey('raw',material,'HKDF',false,['deriveBits'])
   return crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt,info},key,length*8)
  }
  const salt=payload.subarray(0,16),ikm=await expand(secret,auth,Buffer.concat([Buffer.from('WebPush: info\0'),userKey,serverKey]),32)
  const cek=await expand(ikm,salt,Buffer.from('Content-Encoding: aes128gcm\0'),16)
  const nonce=await expand(ikm,salt,Buffer.from('Content-Encoding: nonce\0'),12)
  const aes=await crypto.subtle.importKey('raw',cek,'AES-GCM',false,['decrypt'])
  const plaintext=Buffer.from(await crypto.subtle.decrypt({name:'AES-GCM',iv:nonce},aes,payload.subarray(21+keyLength)))
  assert.equal(plaintext.at(-1),2)
  assert.equal(JSON.parse(plaintext.subarray(0,-1)).title,'DeLù · nuovo ordine pagato')
  await request(env,'config')
  assert.equal(pushes.length,1)
  assert.equal((await request(env,'admin/push/unsubscribe',{endpoint:subscription.endpoint},cookie)).status,200)
  assert.equal(env.DB.db.prepare('SELECT count(*) AS n FROM admin_push_devices').get().n,0)
 }finally{globalThis.fetch=original}
})


test('single pelliccia has five colors, independent photos and stock in public D1 catalogue',async()=>{
 const env=await setup()
 const login=await request(env,'auth/login',{email:env.ADMIN_EMAIL,password:'OwnerPassword!12345'})
 const cookie=login.headers.get('set-cookie')
 const colors=['Rosso','Nero','Marrone','Bianco','Cammello']
 const colorImages=colors.flatMap(color=>[1,2].map(n=>({color,url:'https://images.example.test/'+color.toLowerCase()+'-'+n+'.jpg'})))
 const variants=colors.map((color,index)=>({color,size:'Unica',sku:'PEL-'+index,stock:index+1}))
 const created=await request(env,'admin/products',{name:'Pelliccia cinque colori',category:'Pellicce',price:99,colors,sizes:['Unica'],images:[],colorImages,variants},cookie)
 assert.equal(created.status,201)
 const p=await created.json()
 assert.equal(p.name,'Pelliccia cinque colori')
 assert.equal(p.stock,15)
 assert.equal(p.image,colorImages[0].url)
 assert.deepEqual(p.colors,colors)
 assert.equal(p.colorImages.length,10)
 assert.deepEqual(p.colorImages.filter(x=>x.color==='Nero').map(x=>x.url),colorImages.filter(x=>x.color==='Nero').map(x=>x.url))
 const listing=await(await request(env,'products')).json()
 assert.equal(listing.filter(x=>x.id===p.id).length,1)
 assert.equal(listing.find(x=>x.id===p.id).colorImages.length,10)
 assert.equal(env.DB.db.prepare('SELECT COUNT(*) n FROM product_color_media WHERE product_id=?').get(p.id).n,10)
 const change=[...colorImages].reverse()
 const patched=await handler.onRequest({env,request:new Request('https://shop.test/api/admin/products/'+p.id,{method:'PATCH',headers:{origin:'https://shop.test','content-type':'application/json',cookie},body:JSON.stringify({colorImages:change})}),params:{},waitUntil:()=>{}})
 assert.equal(patched.status,200)
 const updated=await patched.json()
 assert.equal(updated.colorImages[0].url,change[0].url)
 assert.equal(updated.stock,15,'editing photos must not overwrite variant stock')
 assert.deepEqual(updated.variants.map(x=>x.stock).sort(),[1,2,3,4,5])
 assert.equal(updated.image,change[0].url,'first selected color photo becomes cover without general images')
 const after=(await(await request(env,'products')).json()).find(x=>x.id===p.id)
 assert.equal(after.colorImages.filter(x=>x.color==='Rosso').length,2)
 assert.equal(after.colorImages.filter(x=>x.color==='Cammello').length,2)
})
test('Nexi Alias + MAC: signed redirect, verified urlpost notification and situazioneOrdine polling',async()=>{
 const env=await setup();env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='TEST_MAC_KEY';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('mac1','Mac item','mac-item',2000,'Accessori',2)").run()
 const {createHash}=await import('node:crypto'),sha1=s=>createHash('sha1').update(s).digest('hex')
 const original=globalThis.fetch,lookups=[]
 globalThis.fetch=async(url,init)=>{
  const address=String(url)
  if(address.includes('situazioneOrdine')){const body=JSON.parse(init.body);lookups.push(body)
   assert.equal(body.mac,sha1('apiKey=ALIAS_TEST'+'codiceTransazione='+body.codiceTransazione+'timeStamp='+body.timeStamp+'TEST_MAC_KEY'))
   const r={esito:'OK',idOperazione:'op1',timeStamp:'123'};r.mac=sha1('esito=OK'+'idOperazione=op1'+'timeStamp=123'+'TEST_MAC_KEY')
   return new Response(JSON.stringify({...r,report:[{codiceTransazione:body.codiceTransazione,stato:'Autorizzato',importo:2690,divisa:'EUR',codiceAutorizzazione:'A1'}]}),{status:200})}
  return new Response('{}',{status:200})
 }
 const notify=(fields)=>handler.onRequest({env,params:{},waitUntil:()=>{},request:new Request('https://shop.test/api/payments/nexi/notification',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()})})
 const sign=f=>sha1('codTrans='+f.codTrans+'esito='+f.esito+'importo='+f.importo+'divisa='+f.divisa+'data='+f.data+'orario='+f.orario+'codAut='+f.codAut+'TEST_MAC_KEY')
 try{
  const payload={termsAccepted:true,customer:{name:'Cliente',email:'buyer@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'mac1',qty:1,size:'',color:''}]}
  const first=await request(env,'checkout/nexi',payload);assert.equal(first.status,201)
  const data=await first.json(),page=new URL(data.hostedPage),orderId=data.orderId,amount=page.searchParams.get('importo')
  assert.equal(page.origin+page.pathname,'https://ecommerce.nexi.it/ecomm/ecomm/DispatcherServlet')
  assert.equal(page.searchParams.get('alias'),'ALIAS_TEST');assert.equal(page.searchParams.get('codTrans'),orderId);assert.equal(page.searchParams.get('divisa'),'EUR')
  assert.equal(page.searchParams.get('mac'),sha1('codTrans='+orderId+'divisa=EUR'+'importo='+amount+'TEST_MAC_KEY'))
  assert.equal(page.searchParams.get('urlpost'),'https://shop.test/api/payments/nexi/notification')
  assert.ok(!data.hostedPage.includes('TEST_MAC_KEY'),'secret key never leaves the server')
  const paid={codTrans:orderId,esito:'OK',importo:amount,divisa:'EUR',data:'20261203',orario:'120000',codAut:'AUTH1'}
  // Bad MAC / wrong amount: answered 200 (Nexi would void a real payment otherwise) but never marked paid.
  const forged=await notify({...paid,mac:'0'.repeat(40)});assert.equal(forged.status,200);assert.equal((await forged.json()).ok,false)
  assert.notEqual(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(orderId).status,'PAID')
  assert.equal((await(await notify({...paid,importo:'1',mac:sign({...paid,importo:'1'})})).json()).ok,false)
  assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(orderId).status,'CHECK_REQUIRED')
  assert.ok(env.DB.db.prepare("SELECT COUNT(*) n FROM order_audit WHERE order_id=? AND action='NEXI_NOTIFY_REJECTED'").get(orderId).n>=1)
  assert.equal((await notify({...paid,mac:sign(paid)})).status,200)
  assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(orderId).status,'PAID')
  assert.equal((await notify({...paid,mac:sign(paid)})).status,200,'duplicate notifications are idempotent')
  // Second order: confirmed by polling situazioneOrdine instead of urlpost.
  const second=await request(env,'checkout/nexi',payload);assert.equal(second.status,201)
  const secondId=(await second.json()).orderId
  const status=await(await request(env,'payments/nexi/status?orderId='+secondId)).json()
  assert.equal(status.paid,true);assert.equal(lookups.length,1)
 }finally{globalThis.fetch=original}
})
test('legal texts fall back to bundled defaults and Cloudflare values win',async()=>{
 const env=await setup();delete env.PRIVACY_NOTICE;delete env.TERMS_NOTICE;delete env.RETURNS_ADDRESS
 const privacy=(await(await request(env,'customer/privacy')).json()).notice,terms=(await(await request(env,'customer/terms')).json()).notice
 assert.match(privacy,/INFORMATIVA SUL TRATTAMENTO/);assert.match(terms,/Partita IVA 01769440536/);assert.match(privacy,/RF S\.r\.l\.s\./)
 env.TERMS_NOTICE='Testo personalizzato'
 assert.equal((await(await request(env,'customer/terms')).json()).notice,'Testo personalizzato')
})
test('Nexi Alias + MAC: voided or refused authorisations are never marked paid',async()=>{
 const env=await setup();env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='TEST_MAC_KEY';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('mac2','Mac item 2','mac-item-2',2000,'Accessori',5)").run()
 const {createHash}=await import('node:crypto'),sha1=s=>createHash('sha1').update(s).digest('hex')
 const original=globalThis.fetch;let report
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes('situazioneOrdine')){const body=JSON.parse(init.body),r={esito:'OK',idOperazione:'op2',timeStamp:'9'};r.mac=sha1('esito=OK'+'idOperazione=op2'+'timeStamp=9'+'TEST_MAC_KEY')
   return new Response(JSON.stringify({...r,report:report(body.codiceTransazione)}),{status:200})}
  return new Response('{}',{status:200})
 }
 const payload={termsAccepted:true,customer:{name:'Cliente',email:'buyer@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'mac2',qty:1,size:'',color:''}]}
 const status=async id=>(await(await request(env,'payments/nexi/status?orderId='+id)).json())
 try{
  // Authorisation later voided (e.g. notification not accepted): stays unpaid.
  const a=(await(await request(env,'checkout/nexi',payload)).json()).orderId
  report=id=>[{codiceTransazione:id,stato:'Autorizzato',importo:2690,divisa:'EUR',dettaglio:[{stato:'Autorizzato'},{stato:'Annullato'}]}]
  const s1=await status(a);assert.equal(s1.paid,false);assert.equal(s1.status,'CANCELED')
  // Once a failure is recorded, a later "Autorizzato" answer cannot flip it to paid.
  report=id=>[{codiceTransazione:id,stato:'Autorizzato',importo:2690,divisa:'EUR'}]
  assert.equal((await status(a)).paid,false)
  assert.notEqual(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(a).status,'PAID')
  // Refused card.
  const b=(await(await request(env,'checkout/nexi',payload)).json()).orderId
  report=id=>[{codiceTransazione:id,stato:'Negato',importo:2690,divisa:'EUR'}]
  assert.equal((await status(b)).paid,false)
 }finally{globalThis.fetch=original}
})
test('Nexi return/notification URLs use the official domain instead of the old pages.dev address',async()=>{
 const env=await setup();env.SITE_URL='https://delu-49u.pages.dev';env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='K';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('dom1','Dom','dom',2000,'Accessori',2)").run()
 const r=await request(env,'checkout/nexi',{termsAccepted:true,customer:{name:'C',email:'b@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'dom1',qty:1,size:'',color:''}]})
 const page=new URL((await r.json()).hostedPage)
 assert.equal(page.searchParams.get('urlpost'),'https://deluclotheshop.it/api/payments/nexi/notification')
 assert.ok(page.searchParams.get('url').startsWith('https://deluclotheshop.it/payment/result'))
})
test('admin nexi log requires admin session',async()=>{const env=await setup();const r=await request(env,'admin/nexi-log');assert.ok([401,403].includes(r.status))})
test('Nexi Alias + MAC: urlpost sent as GET is accepted and every hit is logged',async()=>{
 const env=await setup();env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='TEST_MAC_KEY';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('get1','Get','get',2000,'Accessori',2)").run()
 const {createHash}=await import('node:crypto'),sha1=s=>createHash('sha1').update(s).digest('hex')
 const r=await request(env,'checkout/nexi',{termsAccepted:true,customer:{name:'C',email:'b@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'get1',qty:1,size:'',color:''}]})
 const d=await r.json(),amount=new URL(d.hostedPage).searchParams.get('importo')
 const f={codTrans:d.orderId,esito:'OK',importo:amount,divisa:'EUR',data:'20261204',orario:'130000',codAut:'X1'}
 f.mac=sha1('codTrans='+f.codTrans+'esito=OK'+'importo='+amount+'divisa=EUR'+'data=20261204'+'orario=130000'+'codAut=X1'+'TEST_MAC_KEY')
 const res=await handler.onRequest({env,params:{},waitUntil:()=>{},request:new Request('https://shop.test/api/payments/nexi/notification?'+new URLSearchParams(f))})
 assert.equal(res.status,200)
 assert.equal(env.DB.db.prepare('SELECT status FROM payments WHERE order_id=?').get(d.orderId).status,'PAID')
 assert.ok(env.DB.db.prepare("SELECT COUNT(*) n FROM order_audit WHERE action='NEXI_NOTIFY_HIT'").get().n>=1)
})
test('failed or cancelled Nexi payments give the reserved stock back',async()=>{
 const env=await setup();env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='TEST_MAC_KEY';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('st1','Stock','stock',2000,'Accessori',3)").run()
 const {createHash}=await import('node:crypto'),sha1=s=>createHash('sha1').update(s).digest('hex')
 const original=globalThis.fetch;let mode='missing'
 globalThis.fetch=async(url,init)=>{if(String(url).includes('situazioneOrdine')){const b=JSON.parse(init.body)
   if(mode==='missing')return new Response(JSON.stringify({esito:'KO',errore:{codice:1,messaggio:'Ordine non trovato'}}),{status:200})
   const r={esito:'OK',idOperazione:'o',timeStamp:'1'};r.mac=sha1('esito=OK'+'idOperazione=o'+'timeStamp=1'+'TEST_MAC_KEY');return new Response(JSON.stringify({...r,report:[{codiceTransazione:b.codiceTransazione,stato:'Annullato',importo:2690,divisa:'EUR'}]}),{status:200})}
  return new Response('{}',{status:200})}
 const stock=()=>env.DB.db.prepare("SELECT stock FROM products WHERE id='st1'").get().stock
 const payload={termsAccepted:true,customer:{name:'C',email:'b@example.test',phone:'+393331234567'},shipping:{address:'Via 3',city:'Roma',postcode:'00100',country:'IT'},items:[{id:'st1',qty:1,size:'',color:''}]}
 try{
  const a=(await(await request(env,'checkout/nexi',payload)).json()).orderId;assert.equal(stock(),2)
  assert.equal((await(await request(env,'payments/nexi/status?cancelled=1&orderId='+a)).json()).status,'CANCELED');assert.equal(stock(),3)
  mode='annullato'
  const b=(await(await request(env,'checkout/nexi',payload)).json()).orderId;assert.equal(stock(),2)
  await request(env,'payments/nexi/status?orderId='+b);assert.equal(stock(),3)
  await request(env,'payments/nexi/status?orderId='+b);assert.equal(stock(),3,'release is idempotent')
 }finally{globalThis.fetch=original}
})
test('in-store pickup: no address required and no shipping cost',async()=>{
 const env=await setup();env.NEXI_XPAY_ALIAS='ALIAS_TEST';env.NEXI_XPAY_MAC_KEY='K';await request(env,'config')
 env.DB.db.prepare("INSERT INTO products(id,name,slug,price_cents,category,stock) VALUES('pk1','Pick','pick',2000,'Accessori',2)").run()
 const r=await request(env,'checkout/nexi',{termsAccepted:true,delivery:'pickup',customer:{name:'C',email:'b@example.test',phone:'+393331234567'},shipping:{country:'IT'},items:[{id:'pk1',qty:1,size:'',color:''}]})
 assert.equal(r.status,201);const d=await r.json()
 assert.equal(d.shipping,0);assert.equal(d.total,20)
 assert.equal(new URL(d.hostedPage).searchParams.get('importo'),'2000')
 const o=env.DB.db.prepare('SELECT shipping_json FROM orders WHERE id=?').get(d.orderId),s=JSON.parse(o.shipping_json)
 assert.equal(s.method,'pickup');assert.equal(s.cost,0);assert.match(s.pickupPoint,/Via Roma 27/)
 // Without pickup the address is still mandatory
 const missing=await request(env,'checkout/nexi',{termsAccepted:true,customer:{name:'C',email:'b@example.test',phone:'+393331234567'},shipping:{country:'IT'},items:[{id:'pk1',qty:1,size:'',color:''}]})
 assert.equal(missing.status,409)
})
