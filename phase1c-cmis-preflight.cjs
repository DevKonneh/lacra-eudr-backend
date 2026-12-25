'use strict';
// Phase 1C: native CMIS PostgreSQL connectivity preflight. This service never
// imports the application, initializes TypeORM, runs migrations or sends notifications.
const {createServer}=require('node:http');
const SERVICE='lacra-cmis-stage-preflight';
const DB='lacra_cmis_stage', ROLE='lacra_cmis_stage_app';
const OTHER='lacra_trace_stage', CONTROL='lacra_stage_control';
function requireOk(condition,code){if(!condition)throw Error(code);}
function config(env){
  requireOk(env.RENDER==='true' && env.RENDER_SERVICE_NAME===SERVICE,'WRONG_RENDER_SERVICE');
  requireOk(env.LACRA_STAGE==='phase1b' && env.LACRA_STAGE_PREFLIGHT==='phase1c','WRONG_STAGE');
  requireOk(env.DB_NAME===DB && env.DB_USER===ROLE,'WRONG_DATABASE_ROLE');
  requireOk(env.DB_PORT==='5432' && env.DB_SSL==='true','EXPLICIT_TLS_REQUIRED');
  requireOk(env.DB_SYNCHRONIZE==='false' && env.ASSESSMENT_WORKER==='off','WRITES_OR_WORKER_ENABLED');
  const instance=env.LACRA_STAGE_INSTANCE||'', host=env.LACRA_STAGE_DB_HOST||'';
  requireOk(/^dpg-[a-z0-9]+-a$/.test(instance) && env.DB_HOST===host,'UNPINNED_HOST');
  requireOk(typeof env.DB_PASSWORD==='string' && /^[a-zA-Z0-9_-]{24,100}$/.test(env.DB_PASSWORD),'MISSING_DEDICATED_PASSWORD');
  requireOk(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(env.LACRA_STAGE_ID||''),'MISSING_MARKER');
  for(const k of ['DATABASE_URL','PGDATABASE','PGUSER','PGHOST','PGPORT','PGSERVICE','PGPASSWORD','PGSSLMODE','DB_PASS','WHIMO_API_KEY','WHIMO_ORG_ID','GEOID_API_TOKEN','GEOID_COLLECTION_ID','WHISP_API_KEY','CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET','SMTP_HOST','SMTP_USER','SMTP_PASS','SENTRY_DSN'])
    requireOk(!env[k],'UNSAFE_OR_AMBIGUOUS_ENVIRONMENT');
  const mode=env.LACRA_STAGE_TLS_MODE;
  let ssl;
  if(mode==='verified-public'){
    requireOk(new RegExp('^'+instance+'[.][a-z0-9-]+-postgres[.]render[.]com$').test(host),'WRONG_VERIFIED_HOST');
    ssl={rejectUnauthorized:true,minVersion:'TLSv1.2'};
  } else if(mode==='render-private-encrypted'){
    // Render's documented self-signed internal certificates cannot use public-CA
    // verify-full. This path requires explicit selection, exact private host,
    // externally closed firewall per operator, and a DB-side TLS/identity check.
    requireOk(host===instance && env.LACRA_STAGE_PUBLIC_ACCESS==='disabled','PRIVATE_NETWORK_NOT_CONFIRMED');
    ssl={rejectUnauthorized:false,minVersion:'TLSv1.2'};
  } else throw Error('EXPLICIT_TLS_MODE_REQUIRED');
  return {instance,mode,marker:env.LACRA_STAGE_ID,options:{host,port:5432,database:DB,user:ROLE,
    password:env.DB_PASSWORD,ssl,connectionTimeoutMillis:10000,statement_timeout:10000,
    options:'-c default_transaction_read_only=on',application_name:'lacra-phase1c-cmis-preflight'}};
}
async function probe(env,ClientProvider){
  const cfg=config(env), Client=ClientProvider||require('pg').Client, client=new Client(cfg.options);
  try {
    await client.connect();
    const identity=(await client.query("SELECT current_database() AS db,current_user AS role,session_user AS session,current_setting('transaction_read_only') AS ro")).rows;
    requireOk(identity.length===1 && identity[0].db===DB && identity[0].role===ROLE && identity[0].session===ROLE && identity[0].ro==='on','DATABASE_IDENTITY_MISMATCH');
    const ssl=(await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows;
    requireOk(ssl.length===1 && ssl[0].ssl===true,'TLS_NOT_IN_USE');
    const marker=(await client.query('SELECT stage_id::text,service,instance FROM lacra_stage_guard.identity')).rows;
    requireOk(marker.length===1 && marker[0].stage_id===cfg.marker && marker[0].service==='cmis' && marker[0].instance===cfg.instance,'MARKER_MISMATCH');
    const priv=(await client.query("SELECT has_database_privilege(current_user,$1,'CONNECT') AS other,has_database_privilege(current_user,$2,'CONNECT') AS control,has_table_privilege(current_user,'lacra_stage_guard.identity','INSERT') AS marker",[OTHER,CONTROL])).rows;
    requireOk(priv.length===1 && ['other','control','marker'].every(k=>priv[0][k]===false),'DATABASE_PRIVILEGE_ISOLATION_FAILED');
    const role=(await client.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows;
    requireOk(role.length===1 && ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls'].every(k=>role[0][k]===false),'ELEVATED_ROLE');
    const extensions=(await client.query("SELECT name,installed_version IS NOT NULL AS installed FROM pg_available_extensions WHERE name IN ('postgis','uuid-ossp','pgcrypto') ORDER BY name")).rows;
    const publicTables=(await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows[0].count;
    return {connectionVerified:true,encrypted:true,certificateVerified:cfg.mode==='verified-public',readOnly:true,roleIsolated:true,markerVerified:true,
      extensions:extensions.map(x=>({name:x.name,installed:x.installed})),publicTables,postgisInstalled:extensions.some(x=>x.name==='postgis'&&x.installed)};
  } finally {await client.end().catch(()=>{});}
}
function start(env=process.env){
  let ready=false;
  const server=createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json');
    res.statusCode=req.url==='/healthz'?(ready?200:503):404;
    res.end(JSON.stringify({status:req.url==='/healthz'?(ready?'ready':'not-ready'):'not-found'}));
  });
  server.listen(Number(env.PORT||10000),'0.0.0.0',async()=>{
    try{
      const result=await probe(env);
      console.log('CMIS CONNECTION PREFLIGHT PASS',JSON.stringify(result));ready=true;
    }catch(e){
      // Report only known uppercase guard codes or sanitized SQLSTATE; never raw
      // exception strings, passwords, connection strings, or stack traces.
      const code=/^[A-Z_]{3,70}$/.test(e.message||'')?e.message:
        (/^[A-Z0-9]{5}$/.test(e.code||'')?e.code:'CONNECTION_FAILED');
      console.error('CMIS CONNECTION PREFLIGHT STOP',code);
    }
  });
}
module.exports={config,probe};
if(require.main===module)start();
