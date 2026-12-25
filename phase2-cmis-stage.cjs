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
const ADMIN='phase2-smoke-admin@example.invalid', INSPECTOR='phase2-smoke-inspector@example.invalid';
const FIXTURES=Object.freeze([{email:ADMIN,name:'STAGING PHASE2 SMOKE ADMIN',role:'ADMIN'},{email:INSPECTOR,name:'STAGING PHASE2 SMOKE INSPECTOR',role:'INSPECTOR'}]);
function check(ok,code){if(!ok)throw Error(code);}
function config(e){
  check(e.RENDER==='true'&&e.RENDER_SERVICE_NAME===SERVICE&&e.LACRA_STAGE==='phase1b'&&e.LACRA_STAGE_API==='phase2','WRONG_STAGE');
  check(e.DB_HOST===e.LACRA_STAGE_DB_HOST&&e.DB_HOST===e.LACRA_STAGE_INSTANCE&&/^dpg-[a-z0-9]+-a$/.test(e.DB_HOST||''),'UNPINNED_HOST');
  check(e.DB_PORT==='5432'&&e.DB_NAME===DB&&e.DB_USER===ROLE&&e.DB_SSL==='true','WRONG_DATABASE');
  check(e.DB_SYNCHRONIZE==='false'&&e.ASSESSMENT_WORKER==='off'&&e.LACRA_STAGE_WRITE_MODE==='login-smoke-only','UNSAFE_STARTUP');
  check(e.LACRA_STAGE_TLS_MODE==='render-private-encrypted'&&e.LACRA_STAGE_PUBLIC_ACCESS==='disabled','PRIVATE_TLS_REQUIRED');
  check(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.LACRA_STAGE_ID||''),'MISSING_MARKER');
  check(/^[a-zA-Z0-9_-]{24,100}$/.test(e.DB_PASSWORD||''),'MISSING_DB_PASSWORD');
  for(const k of ['DATABASE_URL','PGDATABASE','PGUSER','PGHOST','PGPORT','PGSERVICE','PGPASSWORD','PGSSLMODE','DB_PASS','LACRA_STAGE_ADMIN_URL','WHIMO_API_KEY','WHIMO_ORG_ID','GEOID_API_TOKEN','GEOID_COLLECTION_ID','WHISP_API_KEY','CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET','CLOUDINARY_URL','SMTP_HOST','SMTP_USER','SMTP_PASS','SENTRY_DSN'])
    check(!e[k],'UNSAFE_OR_AMBIGUOUS_ENVIRONMENT');
  const secrets=[e.JWT_SECRET,e.LACRA_STAGE_GATE_KEY];
  check(secrets.every(x=>typeof x==='string'&&/^[A-Za-z0-9_+\/=\-]{32,128}$/.test(x))&&new Set([...secrets,e.DB_PASSWORD]).size===3,'MISSING_DISTINCT_STAGE_SECRETS');
  const port=Number(e.PORT||10000);
  check(Number.isInteger(port)&&port>=1024&&port<=65535&&port!==5432,'INVALID_PORT');
  return {host:e.DB_HOST,marker:e.LACRA_STAGE_ID,dbPassword:e.DB_PASSWORD,gate:e.LACRA_STAGE_GATE_KEY,jwt:e.JWT_SECRET,port};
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
    (method==='POST'&&path==='/api/auth/login');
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
function localRequest(cfg,method,path,{gate=cfg.gate,token,body}={}){
  return new Promise((resolve,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const headers={};
    if(gate!==null)headers['X-LACRA-Stage-Key']=gate;
    if(token)headers.Authorization='Bearer '+token;
    if(payload!==undefined){headers['Content-Type']='application/json';headers['Content-Length']=Buffer.byteLength(payload);}
    const req=http.request({host:'127.0.0.1',port:cfg.port,path,method,headers,timeout:10000},res=>{
      let data='';res.setEncoding('utf8');
      res.on('data',chunk=>{data+=chunk;if(data.length>1000000)req.destroy(Error('SMOKE_RESPONSE_TOO_LARGE'));});
      res.on('end',()=>{let json=null;try{json=JSON.parse(data)}catch{}resolve({status:res.statusCode,json});});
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
  const app=express(); let ready=false;
  app.disable('x-powered-by');app.set('trust proxy',1);app.use(helmet());app.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.method==='GET'&&req.path==='/healthz')return res.status(ready?200:503).json({status:ready?'ready':'not-ready',stage:'cmis-staging'});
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
  app.use('/api/auth',require('./dist/routes/auth.routes.js').default);
  for(const [path,route] of Object.entries(READS))app.use(path,require('./dist/routes/'+route+'.routes.js').default);
  const {getBuildInfo}=require('./dist/utils/buildInfo.js');
  app.get('/api/version',(req,res)=>res.json({...getBuildInfo(),stage:'cmis-staging',writeMode:'login-smoke-only'}));
  app.use((err,req,res,next)=>res.status(500).json({message:'Staging request failed'}));
  const server=await new Promise((resolve,reject)=>{const s=app.listen(cfg.port,'0.0.0.0',()=>resolve(s));s.on('error',reject);});
  try{await smoke(cfg,creds);ready=true;console.log('CMIS PHASE2 ACTUAL BACKEND READY');}
  catch(err){server.close();await ds.destroy();throw err;}
}
module.exports={config,destination,allowDestination,isAllowed,equalSecret,identity};
if(require.main===module)start().catch(err=>{console.error('CMIS PHASE2 STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'STARTUP_FAILED');process.exitCode=1;setTimeout(()=>process.exit(1),1000).unref();});
