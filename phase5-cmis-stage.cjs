'use strict';
// Phase 2: isolated HTTP entrypoint for the actual compiled CMIS controllers.
// The existing dist/index.js and all production code remain unchanged.
// This initial release allows only the explicitly reviewed read paths and
// synthetic sign-in. Business writes and all external integrations stay disabled.
const crypto=require('node:crypto');
const net=require('node:net');
const http=require('node:http');
const SERVICE='lacra-cmis-stage-api';
const DB='lacra_cmis_stage', ROLE='lacra_cmis_stage_app';
const READS=Object.freeze({
  '/api/farmers':'farmer','/api/farms':'farm','/api/business':'business',
  '/api/licenses':'license','/api/permits':'permit','/api/batches':'batch',
  '/api/shipments':'shipment','/api/applications':'application','/api/users':'user',
});
const PILOT_PATH='/stage/phase3a/offline-sync';
const PILOT_B='/stage/phase3b/offline-sync', FEED='/stage/phase3b/identity-feed';
const SYNC_WINDOW=120;

const ADMIN='phase2-smoke-admin@example.invalid', INSPECTOR='phase2-smoke-inspector@example.invalid';
const FIXTURES=Object.freeze([{email:ADMIN,name:'STAGING PHASE2 SMOKE ADMIN',role:'ADMIN'},{email:INSPECTOR,name:'STAGING PHASE2 SMOKE INSPECTOR',role:'INSPECTOR'}]);
function check(ok,code){if(!ok)throw Error(code);}
function config(e){
  check(e.RENDER==='true'&&e.RENDER_SERVICE_NAME===SERVICE&&e.LACRA_STAGE==='phase1b'&&e.LACRA_STAGE_API==='phase2'&&e.LACRA_PHASE3A_MODE==='synthetic-identity-only'&&e.LACRA_PHASE3B_MODE==='synthetic-pull-only'&&e.LACRA_PHASE5_MODE==='synthetic-credentials-only','WRONG_STAGE');
  check(e.DB_HOST===e.LACRA_STAGE_DB_HOST&&e.DB_HOST===e.LACRA_STAGE_INSTANCE&&e.DB_HOST==='dpg-dcnceatckfvc73dg5nug-a','UNPINNED_HOST');
  check(e.DB_PORT==='5432'&&e.DB_NAME===DB&&e.DB_USER===ROLE&&e.DB_SSL==='true','WRONG_DATABASE');
  check(e.DB_SYNCHRONIZE==='false'&&e.ASSESSMENT_WORKER==='off'&&e.LACRA_STAGE_WRITE_MODE==='login-smoke-only','UNSAFE_STARTUP');
  check(e.LACRA_STAGE_TLS_MODE==='render-private-encrypted'&&e.LACRA_STAGE_PUBLIC_ACCESS==='disabled','PRIVATE_TLS_REQUIRED');
  check(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.LACRA_STAGE_ID||''),'MISSING_MARKER');
  check(/^[a-zA-Z0-9_-]{24,100}$/.test(e.DB_PASSWORD||''),'MISSING_DB_PASSWORD');
  for(const k of ['DATABASE_URL','PGDATABASE','PGUSER','PGHOST','PGPORT','PGSERVICE','PGPASSWORD','PGSSLMODE','DB_PASS','LACRA_STAGE_ADMIN_URL','WHIMO_API_KEY','WHIMO_ORG_ID','GEOID_API_TOKEN','GEOID_COLLECTION_ID','WHISP_API_KEY','CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET','CLOUDINARY_URL','SMTP_HOST','SMTP_USER','SMTP_PASS','SENTRY_DSN'])
    check(!e[k],'UNSAFE_OR_AMBIGUOUS_ENVIRONMENT');
  const secrets=[e.JWT_SECRET,e.LACRA_STAGE_GATE_KEY,e.LACRA_PHASE3B_SYNC_KEY];
  check(secrets.every(x=>typeof x==='string'&&/^[A-Za-z0-9_+\/=\-]{32,128}$/.test(x))&&new Set([...secrets,e.DB_PASSWORD]).size===4,'MISSING_DISTINCT_STAGE_SECRETS');
  const port=Number(e.PORT||10000);
  check(Number.isInteger(port)&&port>=1024&&port<=65535&&port!==5432,'INVALID_PORT');
  return {host:e.DB_HOST,marker:e.LACRA_STAGE_ID,dbPassword:e.DB_PASSWORD,gate:e.LACRA_STAGE_GATE_KEY,jwt:e.JWT_SECRET,syncKey:e.LACRA_PHASE3B_SYNC_KEY,port};
}
// Restrict Node TCP/TLS connection attempts to the exact private PG host
// and the local smoke-test HTTP port. Defense in depth, not a network firewall.
function destination(args){
  let a=Array.isArray(args[0])?args[0]:args;
  let v=a[0];
  if(v&&typeof v==='object'&&!Array.isArray(v)){
    if(v.path||typeof v.host!=='string')return null;
    return {host:v.host,port:Number(v.port)};
  }
  if((typeof v==='number'||(typeof v==='string'&&/^\d+$/.test(v)))&&typeof a[1]==='string')return {host:a[1],port:Number(v)};
  return null;
}
function allowDestination(cfg,d){return Boolean(d&&((d.host===cfg.host&&d.port===5432)||(d.host==='127.0.0.1'&&d.port===cfg.port)));}
function installEgressGuard(cfg){
  const original=net.Socket.prototype.connect;
  net.Socket.prototype.connect=function(...args){
    check(allowDestination(cfg,destination(args)),'STAGE_EGRESS_BLOCKED');
    return original.apply(this,args);
  };
}
function isAllowed(method,path){
  return (method==='GET'&&(path==='/api/version'||Object.hasOwn(READS,path)))||
    (method==='POST'&&(path==='/api/auth/login'||path===PILOT_PATH||path===PILOT_B));
}
function equalSecret(a,b){
  if(typeof a!=='string'||a.length!==b.length)return false;
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length&&crypto.timingSafeEqual(x,y);
}
async function identity(query,cfg){
  const row=(await query('SELECT current_database() AS db,current_user AS role,session_user AS session'))[0];
  check(row&&row.db===DB&&row.role===ROLE&&row.session===ROLE,'DB_IDENTITY_MISMATCH');
  check((await query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()'))[0]?.ssl===true,'TLS_NOT_IN_USE');
  const m=await query('SELECT stage_id::text,service,instance FROM lacra_stage_guard.identity');
  check(m.length===1&&m[0].stage_id===cfg.marker&&m[0].service==='cmis'&&m[0].instance===cfg.host,'STAGE_MARKER_MISMATCH');
  const p=(await query("SELECT has_database_privilege(current_user,'lacra_trace_stage','CONNECT') AS other,has_database_privilege(current_user,'lacra_stage_control','CONNECT') AS control,has_table_privilege(current_user,'lacra_stage_guard.identity','INSERT') AS marker"))[0];
  check(p&&Object.values(p).every(x=>x===false),'ROLE_NOT_ISOLATED');
  const r=(await query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user'))[0];
  check(r&&Object.values(r).every(x=>x===false),'ELEVATED_ROLE');
  const t=(await query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner=current_user"))[0];
  check(t?.n===49,'CMIS_BASELINE_NOT_49_TABLES');
  const ext=await query("SELECT extname FROM pg_extension WHERE extname IN ('postgis','uuid-ossp')");
  check(ext.length===2,'EXTENSIONS_MISSING');
}
async function seedFixtures(ds,bcrypt,User){
  const repo=ds.getRepository(User);
  const users=await repo.find({select:{email:true,name:true,role:true}});
  check(users.every(u=>FIXTURES.some(f=>f.email===u.email&&f.name===u.name&&f.role===u.role)),'NON_SMOKE_USERS_PRESENT');
  const creds=[];
  for(const fixture of FIXTURES){
    let u=await repo.findOneBy({email:fixture.email});
    check(!u||(u.name===fixture.name&&u.role===fixture.role),'FIXTURE_COLLISION');
    const password=crypto.randomBytes(36).toString('base64url');
    if(!u)u=repo.create({...fixture,status:'ACTIVE'});
    u.password=await bcrypt.hash(password,12);
    u.status='ACTIVE';
    await repo.save(u);
    creds.push({email:fixture.email,password,role:fixture.role});
  }
  return creds;
}
function localRequest(cfg,method,path,{gate=cfg.gate,token,body,extraHeaders={}}={}){
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const headers={...extraHeaders};
    if(gate!==null)headers['X-LACRA-Stage-Key']=gate;
    if(token)headers.Authorization='Bearer '+token;
    if(payload!==undefined){headers['Content-Type']='application/json';headers['Content-Length']=Buffer.byteLength(payload);}
    const req=http.request({host:'127.0.0.1',port:cfg.port,path,method,headers,timeout:10000},res=>{
      let data='';res.setEncoding('utf8');
      res.on('data',chunk=>{data+=chunk;if(data.length>1000000)req.destroy(Error('SMOKE_RESPONSE_TOO_LARGE'));});
      res.on('end',()=>{let json=null;try{json=JSON.parse(data)}catch{}resolve({status:res.statusCode,json,raw:data,headers:res.headers});});
    });
    req.on('timeout',()=>req.destroy(Error('SMOKE_TIMEOUT')));req.on('error',reject);
    req.end(payload);
  });
}
async function smoke(cfg,creds){
  const run=(m,p,o)=>localRequest(cfg,m,p,o);
  check((await run('GET','/api/farmers',{gate:null})).status===401,'GATE_NO_KEY_FAILED');
  check((await run('GET','/api/farmers',{gate:'wrong'})).status===401,'GATE_WRONG_KEY_FAILED');
  check((await run('GET','/api/farmers',{})).status===401,'JWT_REQUIRED_FAILED');
  check((await run('POST','/api/farmers',{body:{}})).status===403,'WRITE_BLOCK_FAILED');
  check((await run('POST','/api/auth/forget-password',{body:{email:ADMIN}})).status===403,'EMAIL_BLOCK_FAILED');
  const login=async c=>{
    const r=await run('POST','/api/auth/login',{body:{email:c.email,password:c.password,platform:'WEB'}});
    check(r.status===200&&r.json?.data?.user?.role===c.role&&typeof r.json?.data?.token==='string','ACTUAL_LOGIN_FAILED');
    return r.json.data.token;
  };
  const a=await login(creds[0]), i=await login(creds[1]);
  check((await run('POST','/api/auth/login',{body:{email:ADMIN,password:'intentionally-invalid'}})).status===401,'WRONG_PASSWORD_NOT_REJECTED');
  check((await run('GET','/api/users',{token:i})).status===403,'INSPECTOR_ADMIN_ACCESS_NOT_DENIED');
  check((await run('GET','/api/farmers',{token:'bad-token'})).status===401,'INVALID_JWT_NOT_DENIED');
  const result=[];
  for(const p of Object.keys(READS)){
    const r=await run('GET',p,{token:a});
    result.push({path:p,status:r.status});
    if(r.status!==200)console.error('CMIS STAGE ROUTE FAILED',p,r.status);
    check(r.status===200&&r.json!==null,'CORE_READ_ROUTE_FAILED');
  }
  check((await run('GET','/api/version',{token:a})).status===200,'BUILD_IDENTITY_FAILED');
  console.log('CMIS PHASE2 HTTP SMOKE PASS',JSON.stringify({actualLoginRoles:2,negativeChecks:8,readRoutes:result,externalEgress:'blocked except pinned private DB and local smoke port'}));
}

// Fixed synthetic input. The only mutation path is the exact test payload;
// no real PII, unmapped geometry or arbitrary client-supplied UUID accepted.
const fixture=Object.freeze({
  mode:'synthetic-only',clientRecordId:'phase3a-synthetic-offline-001',
  farmer:{firstName:'PHASE3A SYNTHETIC',lastName:'FARMER',phoneNumber:'TEST-NOT-A-PHONE',consent:false},
  farms:[{clientFarmId:'phase3a-cocoa-001',name:'PHASE3A SYNTHETIC COCOA',commodityCode:'1801'},
         {clientFarmId:'phase3a-coffee-001',name:'PHASE3A SYNTHETIC COFFEE',commodityCode:'0901'}]
});
const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
function canonical(o){if(Array.isArray(o))return o.map(canonical);if(o&&typeof o==='object')return Object.fromEntries(Object.keys(o).sort().map(k=>[k,canonical(o[k])]));return o;}
const payloadHash=digest(canonical(fixture));
const ids={farmer:'3a000001-0000-4000-8000-000000000001',
  farms:['3a000002-0000-4000-8000-000000000001','3a000002-0000-4000-8000-000000000002'],
  plots:['3a000003-0000-4000-8000-000000000001','3a000003-0000-4000-8000-000000000002']};
const fixtureB=JSON.parse(JSON.stringify(fixture).replaceAll('phase3a','phase3b').replaceAll('PHASE3A','PHASE3B'));
const idsB=JSON.parse(JSON.stringify(ids).replaceAll('3a00000','3b00000'));
const payloadHashB=digest(canonical(fixtureB));
const definitions=[
  {fixture,ids,hash:payloadHash,display:'LACRA-TEST-PHASE3A-001',source:'synthetic-phase3a',offset:0,tag:'PHASE3A'},
  {fixture:fixtureB,ids:idsB,hash:payloadHashB,display:'LACRA-TEST-PHASE3B-001',source:'synthetic-phase3b',offset:2,tag:'PHASE3B'}
];
function exactPayload(body,def=definitions[0]){return digest(canonical(body))===def.hash;}
async function pilotSync(ds,cfg,body,{readOnly=false}={}){
  const def=definitions.find(d=>exactPayload(body,d));
  check(def,'SYNTHETIC_PAYLOAD_ONLY');
  const {fixture,ids,display,source,offset,tag}=def;
  const {Farmer}=require('./dist/entities/Farmer.js');
  const {Farm}=require('./dist/entities/Farm.js');
  const {Plot}=require('./dist/entities/Plot.js');
  const {Commodity}=require('./dist/entities/Commodity.js');
  const {PlotCommodity}=require('./dist/entities/PlotCommodity.js');
  return ds.transaction('SERIALIZABLE',async em=>{
    if(readOnly) await em.query('SET TRANSACTION READ ONLY');
    await identity(s=>em.query(s),cfg);
    check((await em.query('SELECT pg_try_advisory_xact_lock(32026122601) AS locked'))[0].locked,'PILOT_LOCK_BUSY');
    const fr=em.getRepository(Farmer), fa=em.getRepository(Farm), pl=em.getRepository(Plot),
      co=em.getRepository(Commodity), pc=em.getRepository(PlotCommodity);
    const allFarmers=await fr.find(),allFarms=await fa.find({relations:['farmer']}),allPlots=await pl.find();
    check(allFarmers.every(x=>definitions.some(d=>x.id===d.ids.farmer))
      &&allFarms.every(x=>definitions.some(d=>d.ids.farms.includes(x.id)))
      &&allPlots.every(x=>definitions.some(d=>d.ids.plots.includes(x.id))),'NON_SYNTHETIC_DATA_PRESENT');
    // Each recognized fixture is wholly absent or wholly present.
    for(const d of definitions){
      const n=allFarmers.filter(x=>x.id===d.ids.farmer).length;
      check((n===0||n===1)&&allFarms.filter(x=>d.ids.farms.includes(x.id)).length===2*n
        &&allPlots.filter(x=>d.ids.plots.includes(x.id)).length===2*n,'PARTIAL_OR_COLLIDING_REPLAY');
    }
    check(await pc.count()===allPlots.length,'UNEXPECTED_COMMODITY_ROWS');
    const old=await fr.findOneBy({clientRecordId:fixture.clientRecordId});
    if(old){
      check(old.id===ids.farmer,'PARTIAL_OR_COLLIDING_REPLAY');
    }else{
      check(!readOnly&&!allFarmers.some(x=>x.id===ids.farmer),'FIXTURE_NOT_READY');
      const farmer=await fr.save(fr.create({id:ids.farmer,farmerId:display,
        ...fixture.farmer,clientRecordId:fixture.clientRecordId,identityStatus:'Unverified',isActive:true}));
      for(let i=0;i<2;i++){
        const f=fixture.farms[i], name=i===0?'Cocoa':'Coffee';
        // Synthetic point outside Liberia, explicitly not evidence of eligibility.
        const geometry={type:'Point',coordinates:[0,i+offset]};
        const farm=await fa.save(fa.create({id:ids.farms[i],name:f.name,cropType:name,farmer,
          location:geometry,geometryStatus:'Needs Review',boundaryReviewFlag:true,
          boundaryReviewReason:'SYNTHETIC FIXTURE ONLY',farmLatitude:i+offset,farmLongitude:0,
          geometrySource:source}));
        const h=digest(geometry);
        const plot=await pl.save(pl.create({id:ids.plots[i],name:tag+' SYNTHETIC PLOT '+(i+1),
           farm,farmId:farm.id,boundary:geometry,geometryHash:h,geometryVersion:1,isDefault:true,isActive:true}));
        let commodity=await co.findOneBy({name});
        if(!commodity)commodity=await co.save(co.create({name,category:'Perennial',isActive:true}));
        check(commodity.isActive===true,'INACTIVE_COMMODITY');
        await pc.save(pc.create({plot,plotId:plot.id,commodity,commodityId:commodity.id,commodityName:name,isActive:true}));
      }
    }
    // Read what actually persisted in the real ORM entities; never return guessed IDs.
    const farmer=await fr.findOneByOrFail({clientRecordId:fixture.clientRecordId});
    check(farmer.id===ids.farmer&&farmer.farmerId===display&&farmer.identityStatus==='Unverified'&&farmer.consent===false
      &&Object.keys(fixture.farmer).every(k=>farmer[k]===fixture.farmer[k]),'FARMER_IDENTITY_MISMATCH');
    const manifest={schema:'lacra.identity.v1',mode:'synthetic-only',source:'cmis-staging',
      clientRecordId:farmer.clientRecordId,farmerId:farmer.id,farmerDisplayId:farmer.farmerId,
      identityStatus:farmer.identityStatus,consent:farmer.consent,farms:[]};
    for(let i=0;i<2;i++){
      const farm=await fa.findOneOrFail({where:{id:ids.farms[i]},relations:['farmer']});
      const plot=await pl.findOneByOrFail({id:ids.plots[i]});
      const crop=await pc.findOneOrFail({where:{plotId:plot.id},relations:['commodity']});
      check(farm.farmer.id===farmer.id&&farm.name===fixture.farms[i].name&&farm.geometryStatus==='Needs Review'&&farm.boundaryReviewFlag===true
         &&plot.farmId===farm.id&&plot.geometryVersion===1&&plot.geometryHash===digest({type:'Point',coordinates:[0,i+offset]})
         &&crop.commodityName===(i===0?'Cocoa':'Coffee')&&crop.commodity.name===crop.commodityName,'PARENT_OR_COMMODITY_MISMATCH');
      manifest.farms.push({clientFarmId:fixture.farms[i].clientFarmId,farmId:farm.id,plotId:plot.id,
        geometryVersion:plot.geometryVersion,geometryHash:plot.geometryHash,commodityCode:fixture.farms[i].commodityCode,
        eligibility:'BLOCKED_SYNTHETIC'});
    }
    const count=await fr.count();
    check(count>=1&&count<=2&&await fa.count()===2*count&&await pl.count()===2*count&&await pc.count()===2*count,'PILOT_ROW_COUNT_MISMATCH');
    return {manifest,digest:digest(canonical(manifest)),replayed:!!old};
  });
}
const mac=(key,value)=>crypto.createHmac('sha256',key).update(value,'utf8').digest('hex');
const requestText=(ts,nonce)=>['lacra.phase3b.request.v1','GET',FEED,ts,nonce].join('\n');
const responseText=(nonce,raw)=>['lacra.phase3b.response.v1',nonce,raw].join('\n');
function syncHeaders(key,ts=String(Math.floor(Date.now()/1000)),nonce=crypto.randomBytes(16).toString('hex')){
  return {'X-LACRA-Sync-Time':ts,'X-LACRA-Sync-Nonce':nonce,'X-LACRA-Sync-Signature':mac(key,requestText(ts,nonce))};
}
function authorizeFeed(headers,key,seen,now=Math.floor(Date.now()/1000)){
  const ts=headers['x-lacra-sync-time'], nonce=headers['x-lacra-sync-nonce'], sig=headers['x-lacra-sync-signature'];
  if(typeof ts!=='string'||!/^\d{10}$/.test(ts)||Math.abs(now-Number(ts))>SYNC_WINDOW
    ||typeof nonce!=='string'||!(/^[0-9a-f]{32}$/).test(nonce)||typeof sig!=='string'||!(/^[0-9a-f]{64}$/).test(sig)
    ||!equalSecret(sig,mac(key,requestText(ts,nonce))))return 401;
  for(const [n,expires] of seen)if(expires<now)seen.delete(n);
  if(seen.has(nonce))return 409;
  if(seen.size>=2048)return 429;
  seen.set(nonce,now+2*SYNC_WINDOW);
  return 200;
}
async function sendFeed(req,res,ds,cfg,seen){
  if(req.originalUrl!==FEED||req.method!=='GET')return res.status(403).json({message:'Feed method or URL denied'});
  const status=authorizeFeed(req.headers,cfg.syncKey,seen);
  if(status!==200)return res.status(status).json({message:'Synchronization authentication denied'});
  try{
    // The feed reads committed real ORM rows only. No synthetic records are
    // created by a GET and no actual business data is returned.
    const receipts=[];
    for(const d of definitions){
      const result=await pilotSync(ds,cfg,d.fixture,{readOnly:true});
      receipts.push({manifest:result.manifest,digest:result.digest});
    }
    const nonce=req.headers['x-lacra-sync-nonce'];
    const raw=JSON.stringify({schema:'lacra.identity.feed.v1',mode:'synthetic-only',source:'cmis-staging',
      issuedAt:Math.floor(Date.now()/1000),nonce,receipts});
    res.set('X-LACRA-Sync-Signature',mac(cfg.syncKey,responseText(nonce,raw)));
    return res.type('application/json').send(raw);
  }catch(err){
    console.error('CMIS PHASE3B FEED STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:'FEED_FAILED');
    return res.status(503).json({message:'Synthetic feed not ready'});
  }
}
async function bridgeSmoke(cfg,creds){
  const login=await localRequest(cfg,'POST','/api/auth/login',{body:{email:creds[1].email,password:creds[1].password,platform:'WEB'}});
  check(login.status===200,'BRIDGE_LOGIN_FAILED');
  const token=login.json?.data?.token;
  const send=(body,opts={})=>localRequest(cfg,'POST',PILOT_B,{body,token,...opts});
  check((await send(fixtureB,{gate:null})).status===401,'BRIDGE_GATE_FAILED');
  check((await send(fixtureB,{token:null})).status===401,'BRIDGE_JWT_FAILED');
  check((await send({...fixtureB,farmer:{...fixtureB.farmer,consent:true}})).status===400,'BRIDGE_CONFLICT_NOT_REJECTED');
  const first=await send(fixtureB),again=await send(fixtureB);
  check(first.status===200&&again.status===200&&again.json?.replayed===true
    &&first.json?.digest===again.json?.digest,'BRIDGE_REPLAY_FAILED');
  const get=(headers={},path=FEED)=>localRequest(cfg,'GET',path,{gate:null,extraHeaders:headers});
  check((await get()).status===401,'FEED_NO_AUTH_FAILED');
  check((await get(syncHeaders('incorrect-key'))).status===401,'FEED_BAD_AUTH_FAILED');
  check((await get(syncHeaders(cfg.syncKey,String(Math.floor(Date.now()/1000)-300)))).status===401,'FEED_EXPIRED_AUTH_FAILED');
  const headers=syncHeaders(cfg.syncKey),response=await get(headers);
  check(response.status===200&&response.json?.receipts.length===2
    &&response.json.receipts[1].digest===again.json.digest
    &&equalSecret(response.headers['x-lacra-sync-signature'],mac(cfg.syncKey,responseText(headers['X-LACRA-Sync-Nonce'],response.raw))),'FEED_SIGNATURE_FAILED');
  check((await get(headers)).status===409,'FEED_NONCE_REPLAY_FAILED');
  check((await get(syncHeaders(cfg.syncKey),FEED+'?bad=1')).status===403,'FEED_QUERY_FAILED');
  check((await get(syncHeaders(cfg.syncKey),'/api/farmers')).status===401,'SYNC_KEY_AUTHORIZED_NORMAL_ROUTE');
  console.log('CMIS PHASE3B AUTHENTICATED FEED PASS',JSON.stringify({freshFixture:!first.json.replayed,
    receipts:2,farms:4,duplicatePrevented:true,negativeChecks:9,
    digests:response.json.receipts.map(r=>r.digest),feedReadOnly:true}));
}
async function pilotSmoke(cfg,creds){
  const login=await localRequest(cfg,'POST','/api/auth/login',{body:{email:creds[1].email,password:creds[1].password,platform:'WEB'}});
  check(login.status===200,'PILOT_LOGIN_FAILED');
  const token=login.json?.data?.token;
  const send=(body,opts={})=>localRequest(cfg,'POST',PILOT_PATH,{body,token,...opts});
  check((await send(fixture,{gate:null})).status===401,'PILOT_GATE_FAILED');
  check((await send(fixture,{token:null})).status===401,'PILOT_JWT_FAILED');
  check((await send({...fixture,clientRecordId:'unknown'})).status===400,'PILOT_ARBITRARY_ID_NOT_REJECTED');
  check((await send({...fixture,farmer:{...fixture.farmer,consent:true}})).status===400,'PILOT_CONFLICT_NOT_REJECTED');
  const first=await send(fixture),again=await send(fixture);
  check(first.status===200&&again.status===200&&again.json?.replayed===true
    &&first.json?.digest===again.json?.digest&&JSON.stringify(first.json.manifest)===JSON.stringify(again.json.manifest),'PILOT_REPLAY_FAILED');
  console.log('CMIS PHASE3A SYNTHETIC IDENTITY PASS',JSON.stringify({manifest:again.json.manifest,digest:again.json.digest,duplicatePrevented:true,negativeChecks:4}));
}

// Phase 5: fixed synthetic native Application + Certificate rows, never calls
// approval/issuance controllers, never creates QR tokens or notifications.
const MODE5='synthetic-credentials-only', CREDENTIAL_FEED='/stage/phase5/credential-feed';
const ACTORS5=['4a000001-0000-4000-8000-000000000001','7760c43f-5374-5aba-958e-1e63f308088f'];
const activeStart='2025-01-01T00:00:00.000Z',activeEnd='2028-12-31T23:59:59.999Z';
const cases5=[
 ['BUYER-COCOA',0,'Cocoa','ISSUED'],['BUYER-COFFEE',0,'Coffee','ISSUED'],
 ['EXPORTER-COCOA',1,'Cocoa','ISSUED'],['SUSPENDED',0,'Cocoa','SUSPENDED'],
 ['REVOKED',0,'Cocoa','REVOKED'],['EXPIRED',0,'Cocoa','ISSUED','2023-01-01T00:00:00.000Z','2024-12-31T23:59:59.999Z'],
 ['FUTURE',0,'Cocoa','ISSUED','2030-01-01T00:00:00.000Z','2031-12-31T23:59:59.999Z'],
 ['PENDING',0,'Cocoa','APPROVED_FOR_ISSUANCE'],['BLOCKED',0,'Cocoa','ISSUED',null,null,true],
 ['MISSING-SCOPE',0,null,'ISSUED']
];
const specs5=cases5.map(([name,actor,commodity,status,start,end,blocked],i)=>{
 const suffix=String(i+1).padStart(12,'0');
 return {name,actorId:ACTORS5[actor],applicationId:'5a000001-0000-4000-8000-'+suffix,
  certificateId:'5a000002-0000-4000-8000-'+suffix,
  applicationNumber:'TEST-ONLY-5-APP-'+name,certificateNumber:'TEST-ONLY-5-'+name+'-NOT-VALID',
  category:actor===0?'LOCAL_BUYER':'LOCAL_EXPORTER', credentialType:actor===0?'LOCAL_BUYER':'EXPORTER',
  commodity,status,issueDate:start||activeStart,expiryDate:end||activeEnd,
  issuedAt:status==='APPROVED_FOR_ISSUANCE'?null:(start||activeStart),
  blocked:!!blocked,eligibility:'BLOCKED_SYNTHETIC'};
});
const scope5=x=>({'Cocoa':'1801','Coffee':'0901'}[x]||null);
const date5=x=>x==null?null:new Date(x).toISOString();
const stageData5=s=>({phase5:{mode:'synthetic-only',actorId:s.actorId,fixture:s.name},step1:{commodity:s.commodity}});
async function nativeCredentials(ds,cfg,{readOnly=false,rehearse=false}={}){
 const {Application}=require('./dist/entities/Application.js'),{Certificate}=require('./dist/entities/Certificate.js');
 try{
 return await ds.transaction('SERIALIZABLE',async em=>{
  if(readOnly)await em.query('SET TRANSACTION READ ONLY');
  await identity(s=>em.query(s),cfg);
  check((await em.query('SELECT pg_try_advisory_xact_lock(52026122601) AS locked'))[0].locked,'CREDENTIAL_LOCK_BUSY');
  const ar=em.getRepository(Application),cr=em.getRepository(Certificate);
  const aa=await ar.find(),cc=await cr.find();
  check(aa.every(x=>specs5.some(s=>s.applicationId===x.id))&&cc.every(x=>specs5.some(s=>s.certificateId===x.id)),'NON_SYNTHETIC_CREDENTIALS_PRESENT');
  check((aa.length===0&&cc.length===0)||(aa.length===specs5.length&&cc.length===specs5.length),'PARTIAL_CREDENTIAL_FIXTURE');
  if(!aa.length){
   check(!readOnly,'CREDENTIALS_NOT_READY');
   for(const s of specs5){
    await ar.save(ar.create({id:s.applicationId,applicationNumber:s.applicationNumber,category:s.category,commodity:s.commodity,
      channel:'ONLINE',status:s.status,data:stageData5(s),applicantConsentConfirmed:false}));
    await cr.save(cr.create({id:s.certificateId,applicationId:s.applicationId,certificateNumber:s.certificateNumber,
      permitOrLicenceType:s.credentialType,issueDate:new Date(s.issueDate),expiryDate:new Date(s.expiryDate),
      issuedAt:s.issuedAt?new Date(s.issuedAt):null,isPubliclyBlocked:s.blocked,publicBlockReason:s.blocked?'SYNTHETIC CONFLICT FIXTURE':null,
      isHistoricalImport:false,staffingFlagged:false}));
   }
  }
  const rows=[];
  for(const s of specs5){
    const x=await ar.findOneByOrFail({id:s.applicationId}), y=await cr.findOneByOrFail({id:s.certificateId});
    check(x.applicationNumber===s.applicationNumber&&x.category===s.category&&x.status===s.status&&x.commodity===s.commodity
      &&digest(canonical(x.data))===digest(canonical(stageData5(s)))&&x.applicantConsentConfirmed===false
      &&y.applicationId===x.id&&y.certificateNumber===s.certificateNumber&&y.permitOrLicenceType===s.credentialType
      &&date5(y.issueDate)===s.issueDate&&date5(y.expiryDate)===s.expiryDate&&date5(y.issuedAt)===s.issuedAt
      &&y.isPubliclyBlocked===s.blocked&&!y.isHistoricalImport&&!y.staffingFlagged
      &&!y.verificationToken&&!y.documentUrl&&!y.predecessorCertificateId&&!y.agencyCertificateId&&!y.sourceRecordId,
      'NATIVE_CREDENTIAL_FIXTURE_MISMATCH');
    rows.push({name:s.name,actorId:x.data.phase5.actorId,applicationId:x.id,certificateId:y.id,
     applicationNumber:x.applicationNumber,certificateNumber:y.certificateNumber,category:x.category,
     credentialType:y.permitOrLicenceType,commodity:x.commodity,commodityCode:scope5(x.commodity),
     status:x.status,issueDate:date5(y.issueDate),expiryDate:date5(y.expiryDate),issuedAt:date5(y.issuedAt),
     blocked:y.isPubliclyBlocked,eligibility:'BLOCKED_SYNTHETIC'});
  }
  check(await ar.count()===specs5.length&&await cr.count()===specs5.length,'CREDENTIAL_COUNT_MISMATCH');
  if(rehearse)throw Error('PHASE5_REHEARSAL_ROLLBACK');
  return {rows,digest:digest(canonical(rows))};
 });
 }catch(err){if(rehearse&&err.message==='PHASE5_REHEARSAL_ROLLBACK')return null;throw err;}
}
const reqText5=(ts,nonce)=>['lacra.phase5.credentials.request.v1','GET',CREDENTIAL_FEED,ts,nonce].join('\n');
const resText5=(nonce,raw)=>['lacra.phase5.credentials.response.v1',nonce,raw].join('\n');
function head5(key,ts=String(Math.floor(Date.now()/1000)),nonce=crypto.randomBytes(16).toString('hex')){
 return {'X-LACRA-Sync-Time':ts,'X-LACRA-Sync-Nonce':nonce,'X-LACRA-Sync-Signature':mac(key,reqText5(ts,nonce))};
}
function auth5(headers,key,seen,now=Math.floor(Date.now()/1000)){
 const ts=headers['x-lacra-sync-time'],n=headers['x-lacra-sync-nonce'],s=headers['x-lacra-sync-signature'];
 if(typeof ts!=='string'||!/^\d{10}$/.test(ts)||Math.abs(now-Number(ts))>SYNC_WINDOW||
  typeof n!=='string'||!(/^[0-9a-f]{32}$/).test(n)||typeof s!=='string'||!(/^[0-9a-f]{64}$/).test(s)||
  !equalSecret(s,mac(key,reqText5(ts,n))))return 401;
 for(const [k,v] of seen)if(v<now)seen.delete(k);
 if(seen.has(n))return 409;if(seen.size>=2048)return 429;
 seen.set(n,now+2*SYNC_WINDOW);return 200;
}
async function send5(req,res,ds,cfg,seen){
 if(req.originalUrl!==CREDENTIAL_FEED||req.method!=='GET')return res.status(403).json({message:'Feed method or URL denied'});
 const status=auth5(req.headers,cfg.syncKey,seen);
 if(status!==200)return res.status(status).json({message:'Credential authentication denied'});
 try{
  const receipt=await nativeCredentials(ds,cfg,{readOnly:true});
  const nonce=req.headers['x-lacra-sync-nonce'];
  const raw=JSON.stringify({schema:'lacra.credentials.feed.v1',mode:'synthetic-only',source:'cmis-staging',issuedAt:Math.floor(Date.now()/1000),nonce,...receipt});
  res.set('X-LACRA-Sync-Signature',mac(cfg.syncKey,resText5(nonce,raw)));
  return res.type('application/json').send(raw);
 }catch(err){console.error('CMIS PHASE5 FEED STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:'CREDENTIAL_FEED_FAILED');return res.status(503).json({message:'Synthetic credentials not ready'});}
}
async function smoke5(cfg,expected){
 const get=(h={},path=CREDENTIAL_FEED,method='GET')=>localRequest(cfg,method,path,{gate:null,extraHeaders:h});
 check((await get()).status===401,'CREDENTIAL_NO_AUTH_FAILED');
 check((await get(head5('wrong-key'))).status===401,'CREDENTIAL_BAD_AUTH_FAILED');
 check((await get(head5(cfg.syncKey,String(Math.floor(Date.now()/1000)-300)))).status===401,'CREDENTIAL_EXPIRED_AUTH_FAILED');
 check((await get(syncHeaders(cfg.syncKey))).status===401,'CREDENTIAL_DOMAIN_SEPARATION_FAILED');
 const h=head5(cfg.syncKey),r=await get(h);
 check(r.status===200&&r.json?.digest===expected.digest&&digest(canonical(r.json.rows))===expected.digest
  &&equalSecret(r.headers['x-lacra-sync-signature'],mac(cfg.syncKey,resText5(h['X-LACRA-Sync-Nonce'],r.raw))),'CREDENTIAL_SIGNED_FEED_FAILED');
 check((await get(h)).status===409,'CREDENTIAL_REPLAY_FAILED');
 check((await get(head5(cfg.syncKey),CREDENTIAL_FEED+'?bad=1')).status===403,'CREDENTIAL_QUERY_FAILED');
 check((await get(head5(cfg.syncKey),CREDENTIAL_FEED,'POST')).status===403,'CREDENTIAL_WRITE_FAILED');
 console.log('CMIS PHASE5 SIGNED NATIVE CREDENTIAL FEED PASS',JSON.stringify({applications:10,certificates:10,actors:2,negativeChecks:7,digest:expected.digest,syntheticOnly:true,publicQrTokens:0}));
}

async function start(e=process.env){
  const cfg=config(e);
  installEgressGuard(cfg);
  let blocked=false;try{new net.Socket().connect(443,'example.invalid')}catch(err){blocked=err.message==='STAGE_EGRESS_BLOCKED'}
  check(blocked,'EGRESS_GUARD_FAILED');
  // Native preflight comes BEFORE loading actual compiled application code.
  const {Client}=require('pg');
  const ssl={rejectUnauthorized:false,minVersion:'TLSv1.2'};
  const c=new Client({host:cfg.host,port:5432,database:DB,user:ROLE,password:cfg.dbPassword,ssl,
    connectionTimeoutMillis:10000,statement_timeout:10000});
  try{await c.connect();await identity(async(s)=>(await c.query(s)).rows,cfg)}finally{await c.end().catch(()=>{});}
  // Never load src/index.ts's worker startup or automatic sync. Load the
  // unchanged, actual compiled CMIS DataSource/route/controller modules.
  const {AppDataSource:ds}=require('./dist/data-source.js');
  ds.setOptions({host:cfg.host,port:5432,database:DB,username:ROLE,password:cfg.dbPassword,ssl,
    synchronize:false,dropSchema:false,migrationsRun:false,installExtensions:false,logging:false,
    extra:{connectionTimeoutMillis:10000,statement_timeout:30000,application_name:SERVICE}});
  await ds.initialize();
  await identity(s=>ds.query(s),cfg);
  const express=require('express'), helmet=require('helmet');
  const {User}=require('./dist/entities/User.js'), bcrypt=require('bcryptjs');
  const creds=await seedFixtures(ds,bcrypt,User);
  const {Application}=require('./dist/entities/Application.js'),{Certificate}=require('./dist/entities/Certificate.js');
  const before=[await ds.getRepository(Application).count(),await ds.getRepository(Certificate).count()];
  await nativeCredentials(ds,cfg,{rehearse:true});
  check(before[0]===await ds.getRepository(Application).count()&&before[1]===await ds.getRepository(Certificate).count(),'CREDENTIAL_ROLLBACK_MISMATCH');
  console.log('CMIS PHASE5 ROLLBACK VERIFIED');
  const credentials=await nativeCredentials(ds,cfg);
  const replay=await nativeCredentials(ds,cfg,{readOnly:true});
  check(credentials.digest===replay.digest,'CREDENTIAL_COMMIT_REPLAY_MISMATCH');
  const app=express(); let ready=false; const seen=new Map(),seen5=new Map();
  app.disable('x-powered-by');app.set('trust proxy',1);app.use(helmet());app.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.method==='GET'&&req.path==='/healthz')return res.status(ready?200:503).json({status:ready?'ready':'not-ready',stage:'cmis-staging'});
    if(req.path===FEED)return sendFeed(req,res,ds,cfg,seen);
    if(req.path===CREDENTIAL_FEED)return send5(req,res,ds,cfg,seen5);
    if(!equalSecret(req.get('X-LACRA-Stage-Key'),cfg.gate))return res.status(401).json({message:'Staging access required'});
    if(!isAllowed(req.method,req.path))return res.status(403).json({message:'Route disabled in current staging phase'});
    // No query strings in this initial test; prevents unaudited controller paths.
    if(req.originalUrl.includes('?'))return res.status(400).json({message:'Query parameters are disabled in this stage'});
    next();
  });
  app.use(express.json({limit:'16kb'}));
  app.post('/api/auth/login',(req,res,next)=>{
    if(!FIXTURES.some(f=>f.email===req.body?.email)||typeof req.body?.password!=='string'||req.body.password.length>128)
      return res.status(401).json({message:'Only synthetic staging accounts are permitted'});
    next();
  });
  const {authMiddleware}=require('./dist/middleware/auth.middleware.js');
  const {UserRole}=require('./dist/entities/User.js');
  app.post(PILOT_PATH,authMiddleware([UserRole.ADMIN,UserRole.INSPECTOR]),async(req,res)=>{
    if(!exactPayload(req.body))return res.status(400).json({message:'Only the fixed synthetic Phase 3A fixture is permitted'});
    try{return res.json(await pilotSync(ds,cfg,req.body));}catch(err){
      console.error('CMIS PHASE3A PILOT STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'PILOT_FAILED');
      return res.status(409).json({message:'Synthetic identity transaction rejected'});
    }
  });
  app.post(PILOT_B,authMiddleware([UserRole.ADMIN,UserRole.INSPECTOR]),async(req,res)=>{
    if(!exactPayload(req.body,definitions[1]))return res.status(400).json({message:'Only the fixed synthetic Phase 3B fixture is permitted'});
    try{return res.json(await pilotSync(ds,cfg,req.body));}catch(err){
      console.error('CMIS PHASE3B PILOT STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'PILOT_FAILED');
      return res.status(409).json({message:'Synthetic identity transaction rejected'});
    }
  });
  app.use('/api/auth',require('./dist/routes/auth.routes.js').default);
  for(const [path,route] of Object.entries(READS))app.use(path,require('./dist/routes/'+route+'.routes.js').default);
  const {getBuildInfo}=require('./dist/utils/buildInfo.js');
  app.get('/api/version',(req,res)=>res.json({...getBuildInfo(),stage:'cmis-staging',writeMode:'login-smoke-only'}));
  app.use((err,req,res,next)=>res.status(500).json({message:'Staging request failed'}));
  const server=await new Promise((resolve,reject)=>{const s=app.listen(cfg.port,'0.0.0.0',()=>resolve(s));s.on('error',reject);});
  try{await smoke(cfg,creds);await pilotSmoke(cfg,creds);await bridgeSmoke(cfg,creds);await smoke5(cfg,credentials);ready=true;console.log('CMIS PHASE2 ACTUAL BACKEND READY');}
  catch(err){server.close();await ds.destroy();throw err;}
}
module.exports={specs5,head5,auth5,scope5,reqText5,resText5,CREDENTIAL_FEED,config,destination,allowDestination,isAllowed,equalSecret,identity,fixture,exactPayload,canonical,digest,ids,pilotSync,fixtureB,idsB,definitions,mac,requestText,responseText,syncHeaders,authorizeFeed,FEED,PILOT_B};
if(require.main===module)start().catch(err=>{console.error('CMIS PHASE2 STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'STARTUP_FAILED');process.exitCode=1;setTimeout(()=>process.exit(1),1000).unref();});
