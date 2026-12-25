'use strict';
// A one-time, staging-only baseline. No HTTP application, migrations, data imports,
// workers or external integrations are loaded. Plan and apply are separate runs.
const {createServer}=require('node:http');
const {createHash}=require('node:crypto');
const DB='lacra_cmis_stage',APP='lacra_cmis_stage_app',ADMIN='lacra_stage_admin';
const CONTROL='lacra_stage_control',OTHER='lacra_trace_stage';
const SERVICE='lacra-cmis-stage-schema';
function check(ok,code){if(!ok)throw Error(code);}
function config(e){
  check(e.RENDER==='true'&&e.RENDER_SERVICE_NAME===SERVICE&&e.LACRA_STAGE==='phase1b'&&e.LACRA_SCHEMA_STAGE==='phase1d','WRONG_STAGE');
  check(e.DB_HOST===e.LACRA_STAGE_DB_HOST&&e.DB_HOST===e.LACRA_STAGE_INSTANCE&&/^dpg-[a-z0-9]+-a$/.test(e.DB_HOST||''),'UNPINNED_PRIVATE_HOST');
  check(e.DB_NAME===DB&&e.DB_USER===APP&&e.DB_PORT==='5432'&&e.DB_SSL==='true'&&e.DB_SYNCHRONIZE==='false'&&e.ASSESSMENT_WORKER==='off','UNSAFE_APP_CONFIGURATION');
  check(e.LACRA_STAGE_TLS_MODE==='render-private-encrypted'&&e.LACRA_STAGE_PUBLIC_ACCESS==='disabled','PRIVATE_TLS_REQUIRED');
  check(/^[a-zA-Z0-9_-]{24,100}$/.test(e.DB_PASSWORD||'')&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.LACRA_STAGE_ID||''),'MISSING_APP_CREDENTIAL_OR_MARKER');
  for(const k of ['DATABASE_URL','PGDATABASE','PGUSER','PGHOST','PGPORT','PGSERVICE','PGPASSWORD','PGSSLMODE','DB_PASS','WHIMO_API_KEY','WHIMO_ORG_ID','GEOID_API_TOKEN','GEOID_COLLECTION_ID','WHISP_API_KEY','CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET','SMTP_HOST','SMTP_USER','SMTP_PASS','SENTRY_DSN'])
    check(!e[k],'UNSAFE_OR_AMBIGUOUS_ENVIRONMENT');
  check(['plan','apply'].includes(e.LACRA_SCHEMA_MODE),'EXPLICIT_MODE_REQUIRED');
  let adminPassword;
  if(e.LACRA_SCHEMA_MODE==='plan'){
    let u;try{u=new URL(e.LACRA_STAGE_ADMIN_URL||'')}catch{throw Error('INVALID_ADMIN_URI')}
    check(['postgres:','postgresql:'].includes(u.protocol)&&u.hostname===e.DB_HOST&&(!u.port||u.port==='5432')&&decodeURIComponent(u.username)===ADMIN&&u.pathname==='/'+CONTROL&&u.password&&!u.search&&!u.hash,'INVALID_ADMIN_URI');
    adminPassword=decodeURIComponent(u.password);
    check(adminPassword!==e.DB_PASSWORD,'SHARED_ADMIN_CREDENTIAL');
  }else{
    check(!e.LACRA_STAGE_ADMIN_URL&&/^[a-f0-9]{64}$/.test(e.LACRA_SCHEMA_APPROVED_SHA256||''),'REVIEWED_PLAN_AND_NO_ADMIN_REQUIRED');
  }
  return {host:e.DB_HOST,marker:e.LACRA_STAGE_ID,mode:e.LACRA_SCHEMA_MODE,appPassword:e.DB_PASSWORD,adminPassword,approved:e.LACRA_SCHEMA_APPROVED_SHA256};
}
const ssl={rejectUnauthorized:false,minVersion:'TLSv1.2'};
function options(cfg,user,password){return {host:cfg.host,port:5432,database:DB,user,password,ssl,connectionTimeoutMillis:10000,statement_timeout:120000,application_name:SERVICE};}
async function identity(query,cfg,role){
  const id=(await query("SELECT current_database() AS db,current_user AS role,session_user AS session"))[0];
  check(id&&id.db===DB&&id.role===role&&id.session===role,'DATABASE_IDENTITY_MISMATCH');
  const tls=(await query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()'))[0];
  check(tls&&tls.ssl===true,'TLS_NOT_IN_USE');
  const marker=await query('SELECT stage_id::text,service,instance FROM lacra_stage_guard.identity');
  check(marker.length===1&&marker[0].stage_id===cfg.marker&&marker[0].service==='cmis'&&marker[0].instance===cfg.host,'MARKER_MISMATCH');
  if(role===APP){
    const p=(await query("SELECT has_database_privilege(current_user,$1,'CONNECT') AS other,has_database_privilege(current_user,$2,'CONNECT') AS control,has_table_privilege(current_user,'lacra_stage_guard.identity','INSERT') AS marker",[OTHER,CONTROL]))[0];
    check(p&&Object.values(p).every(x=>x===false),'ROLE_NOT_ISOLATED');
    const r=(await query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user'))[0];
    check(r&&Object.values(r).every(x=>x===false),'ELEVATED_ROLE');
  }
}
// Exclude only extension-owned objects; refuse any previously created application
// tables/sequences/views or enum types, even if they contain no records.
async function empty(query){
  const objects=await query(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m','f')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
    UNION ALL SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype IN ('e','d')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')`);
  check(objects.length===0,'EXISTING_APPLICATION_SCHEMA');
}
async function extensions(query){
  const r=await query("SELECT extname FROM pg_extension WHERE extname IN ('postgis','uuid-ossp') ORDER BY extname");
  check(r.length===2&&r[0].extname==='postgis'&&r[1].extname==='uuid-ossp','REQUIRED_EXTENSIONS_MISSING');
  const v=(await query("SELECT postgis_version() AS version,ST_IsValid(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)) AS valid,uuid_generate_v4() IS NOT NULL AS uuid_ok"))[0];
  check(v.valid===true&&v.uuid_ok===true,'EXTENSION_FUNCTION_TEST_FAILED');
  return v.version;
}
function classify(sql){
  if(typeof sql!=='string'||sql.includes(';')||sql.includes('--')||sql.includes('/*'))return null;
  if(/^CREATE TABLE "([A-Za-z0-9_]+)" \(/i.test(sql))return 'table';
  if(/^CREATE TYPE "public"\."([A-Za-z0-9_]+)" AS ENUM \(/i.test(sql)||/^CREATE TYPE "([A-Za-z0-9_]+)" AS ENUM \(/i.test(sql))return 'enum';
  if(/^CREATE (?:UNIQUE )?INDEX "[A-Za-z0-9_]+" ON "[A-Za-z0-9_]+" /i.test(sql))return 'index';
  if(/^ALTER TABLE "[A-Za-z0-9_]+" ADD CONSTRAINT "[A-Za-z0-9_]+" /i.test(sql))return 'constraint';
  return null;
}
function analyze(queries){
  check(queries.length>0,'EMPTY_PLAN');
  const counts={},tables=[];
  for(const q of queries){
    const kind=classify(q.query);
    check(kind&&(!q.parameters||q.parameters.length===0),'UNREVIEWABLE_DDL');
    counts[kind]=(counts[kind]||0)+1;
    if(kind==='table')tables.push(q.query.match(/^CREATE TABLE "([A-Za-z0-9_]+)"/i)[1]);
  }
  check(['farmer','farm','plot','commodity','license','permit','batch','shipment','transfer','user'].every(t=>tables.includes(t)),'MISSING_CORE_ENTITIES');
  const sha=createHash('sha256').update(JSON.stringify(queries.map(q=>q.query))).digest('hex');
  return {sha,counts,tables};
}
'use strict';
// A one-time, staging-only baseline. No HTTP application, migrations, data imports,
// workers or external integrations are loaded. Plan and apply are separate runs.
const {createServer}=require('node:http');
const {createHash}=require('node:crypto');
const DB='lacra_cmis_stage',APP='lacra_cmis_stage_app',ADMIN='lacra_stage_admin';
const CONTROL='lacra_stage_control',OTHER='lacra_trace_stage';
const SERVICE='lacra-cmis-stage-schema';
function check(ok,code){if(!ok)throw Error(code);}
function config(e){
  check(e.RENDER==='true'&&e.RENDER_SERVICE_NAME===SERVICE&&e.LACRA_STAGE==='phase1b'&&e.LACRA_SCHEMA_STAGE==='phase1d','WRONG_STAGE');
  check(e.DB_HOST===e.LACRA_STAGE_DB_HOST&&e.DB_HOST===e.LACRA_STAGE_INSTANCE&&/^dpg-[a-z0-9]+-a$/.test(e.DB_HOST||''),'UNPINNED_PRIVATE_HOST');
  check(e.DB_NAME===DB&&e.DB_USER===APP&&e.DB_PORT==='5432'&&e.DB_SSL==='true'&&e.DB_SYNCHRONIZE==='false'&&e.ASSESSMENT_WORKER==='off','UNSAFE_APP_CONFIGURATION');
  check(e.LACRA_STAGE_TLS_MODE==='render-private-encrypted'&&e.LACRA_STAGE_PUBLIC_ACCESS==='disabled','PRIVATE_TLS_REQUIRED');
  check(/^[a-zA-Z0-9_-]{24,100}$/.test(e.DB_PASSWORD||'')&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(e.LACRA_STAGE_ID||''),'MISSING_APP_CREDENTIAL_OR_MARKER');
  for(const k of ['DATABASE_URL','PGDATABASE','PGUSER','PGHOST','PGPORT','PGSERVICE','PGPASSWORD','PGSSLMODE','DB_PASS','WHIMO_API_KEY','WHIMO_ORG_ID','GEOID_API_TOKEN','GEOID_COLLECTION_ID','WHISP_API_KEY','CLOUDINARY_CLOUD_NAME','CLOUDINARY_API_KEY','CLOUDINARY_API_SECRET','SMTP_HOST','SMTP_USER','SMTP_PASS','SENTRY_DSN'])
    check(!e[k],'UNSAFE_OR_AMBIGUOUS_ENVIRONMENT');
  check(['plan','apply'].includes(e.LACRA_SCHEMA_MODE),'EXPLICIT_MODE_REQUIRED');
  let adminPassword;
  if(e.LACRA_SCHEMA_MODE==='plan'&&e.LACRA_STAGE_ADMIN_URL){
    let u;try{u=new URL(e.LACRA_STAGE_ADMIN_URL||'')}catch{throw Error('INVALID_ADMIN_URI')}
    check(['postgres:','postgresql:'].includes(u.protocol)&&u.hostname===e.DB_HOST&&(!u.port||u.port==='5432')&&decodeURIComponent(u.username)===ADMIN&&u.pathname==='/'+CONTROL&&u.password&&!u.search&&!u.hash,'INVALID_ADMIN_URI');
    adminPassword=decodeURIComponent(u.password);
    check(adminPassword!==e.DB_PASSWORD,'SHARED_ADMIN_CREDENTIAL');
  }else if(e.LACRA_SCHEMA_MODE==='apply'){
    check(!e.LACRA_STAGE_ADMIN_URL&&/^[a-f0-9]{64}$/.test(e.LACRA_SCHEMA_APPROVED_SHA256||''),'REVIEWED_PLAN_AND_NO_ADMIN_REQUIRED');
  }
  return {host:e.DB_HOST,marker:e.LACRA_STAGE_ID,mode:e.LACRA_SCHEMA_MODE,appPassword:e.DB_PASSWORD,adminPassword,approved:e.LACRA_SCHEMA_APPROVED_SHA256};
}
const ssl={rejectUnauthorized:false,minVersion:'TLSv1.2'};
function options(cfg,user,password){return {host:cfg.host,port:5432,database:DB,user,password,ssl,connectionTimeoutMillis:10000,statement_timeout:120000,application_name:SERVICE};}
async function identity(query,cfg,role){
  const id=(await query("SELECT current_database() AS db,current_user AS role,session_user AS session"))[0];
  check(id&&id.db===DB&&id.role===role&&id.session===role,'DATABASE_IDENTITY_MISMATCH');
  const tls=(await query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()'))[0];
  check(tls&&tls.ssl===true,'TLS_NOT_IN_USE');
  const marker=await query('SELECT stage_id::text,service,instance FROM lacra_stage_guard.identity');
  check(marker.length===1&&marker[0].stage_id===cfg.marker&&marker[0].service==='cmis'&&marker[0].instance===cfg.host,'MARKER_MISMATCH');
  if(role===APP){
    const p=(await query("SELECT has_database_privilege(current_user,$1,'CONNECT') AS other,has_database_privilege(current_user,$2,'CONNECT') AS control,has_table_privilege(current_user,'lacra_stage_guard.identity','INSERT') AS marker",[OTHER,CONTROL]))[0];
    check(p&&Object.values(p).every(x=>x===false),'ROLE_NOT_ISOLATED');
    const r=(await query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user'))[0];
    check(r&&Object.values(r).every(x=>x===false),'ELEVATED_ROLE');
  }
}
// Exclude only extension-owned objects; refuse any previously created application
// tables/sequences/views or enum types, even if they contain no records.
async function empty(query){
  const objects=await query(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','S','v','m','f')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
    UNION ALL SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' AND t.typtype IN ('e','d')
      AND NOT EXISTS(SELECT 1 FROM pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')`);
  check(objects.length===0,'EXISTING_APPLICATION_SCHEMA');
}
async function extensions(query){
  const r=await query("SELECT extname FROM pg_extension WHERE extname IN ('postgis','uuid-ossp') ORDER BY extname");
  check(r.length===2&&r[0].extname==='postgis'&&r[1].extname==='uuid-ossp','REQUIRED_EXTENSIONS_MISSING');
  const v=(await query("SELECT postgis_version() AS version,ST_IsValid(ST_GeomFromText('POLYGON((0 0,0 1,1 1,1 0,0 0))',4326)) AS valid,uuid_generate_v4() IS NOT NULL AS uuid_ok"))[0];
  check(v.valid===true&&v.uuid_ok===true,'EXTENSION_FUNCTION_TEST_FAILED');
  return v.version;
}
function classify(sql){
  if(typeof sql!=='string'||sql.includes(';')||sql.includes('--')||sql.includes('/*'))return null;
  if(/^CREATE TABLE (?:"public"\.)?"([A-Za-z0-9_]+)"\s*\(/i.test(sql))return 'table';
  if(/^CREATE TYPE "public"\."([A-Za-z0-9_]+)" AS ENUM\s*\(/i.test(sql)||/^CREATE TYPE "([A-Za-z0-9_]+)" AS ENUM\s*\(/i.test(sql))return 'enum';
  if(/^CREATE (?:UNIQUE )?INDEX "[A-Za-z0-9_]+" ON (?:"public"\.)?"[A-Za-z0-9_]+" /i.test(sql))return 'index';
  if(/^ALTER TABLE (?:"public"\.)?"[A-Za-z0-9_]+" ADD CONSTRAINT "[A-Za-z0-9_]+" /i.test(sql))return 'constraint';
  return null;
}
function analyze(queries){
  check(queries.length>0,'EMPTY_PLAN');
  const counts={},tables=[];
  for(const q of queries){
    const kind=classify(q.query);
    if(!kind||q.parameters?.length){console.log('REJECTED DDL',q.query);throw Error('UNREVIEWABLE_DDL');}
    counts[kind]=(counts[kind]||0)+1;
    if(kind==='table')tables.push(q.query.match(/^CREATE TABLE (?:"public"\.)?"([A-Za-z0-9_]+)"/i)[1]);
  }
  check(['farmer','farm','plot','commodity','license','permit','batch','shipment','transfer','user'].every(t=>tables.includes(t)),'MISSING_CORE_ENTITIES');
  const sha=createHash('sha256').update(JSON.stringify(queries.map(q=>q.query))).digest('hex');
  return {sha,counts,tables};
}
async function run(e=process.env){
  const cfg=config(e);
  const {Client}=require('pg');
  if(cfg.mode==='plan'&&cfg.adminPassword){
    // Administrative credential is used strictly to install these two extensions,
    // then disconnected. It is never used to create application objects.
    const a=new Client(options(cfg,ADMIN,cfg.adminPassword));
    try{
      await a.connect();
      const q=async(s,p)=>(await a.query(s,p)).rows;
      await identity(q,cfg,ADMIN);
      await a.query('BEGIN');
      try{
        await empty(q);
        await a.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
        await a.query('CREATE EXTENSION IF NOT EXISTS postgis');
        const version=await extensions(q);
        await a.query('COMMIT');
        console.log('STAGING EXTENSIONS VERIFIED',JSON.stringify({postgis:version,uuid:true,geometry:true}));
      }catch(err){await a.query('ROLLBACK');throw err;}
    }finally{await a.end().catch(()=>{});}
  }
  // Verify the non-elevated role BEFORE importing TypeORM's DataSource.
  const app=new Client(options(cfg,APP,cfg.appPassword));
  try{
    await app.connect();
    const q=async(s,p)=>(await app.query(s,p)).rows;
    await identity(q,cfg,APP);await empty(q);await extensions(q);
  }finally{await app.end().catch(()=>{});}
  const {AppDataSource:ds}=require('./dist/data-source.js');
  // Override all startup write paths and the complete connection configuration.
  ds.setOptions({host:cfg.host,port:5432,database:DB,username:APP,password:cfg.appPassword,ssl,
    synchronize:false,dropSchema:false,migrationsRun:false,installExtensions:false,logging:false,
    extra:{connectionTimeoutMillis:10000,statement_timeout:120000,application_name:SERVICE}});
  await ds.initialize();
  try{
    await identity((s,p)=>ds.query(s,p),cfg,APP);
    await empty((s,p)=>ds.query(s,p));
    const log=await ds.driver.createSchemaBuilder().log();
    const queries=log.upQueries, plan=analyze(queries);
    console.log('CMIS BASELINE PLAN',JSON.stringify(plan));
    if(cfg.mode==='plan'){
      for(let i=0;i<queries.length;i++)console.log('DDL '+(i+1)+' '+queries[i].query);
    }else{
      check(plan.sha===cfg.approved,'PLAN_HASH_MISMATCH');
      const runner=ds.createQueryRunner();
      await runner.connect();
      try{
        await runner.startTransaction();
        const q=(s,p)=>runner.query(s,p);
        await identity(q,cfg,APP);await empty(q);
        // Serialize cooperating schema operations and ensure the same clean state.
        await q('SELECT pg_advisory_xact_lock(736642010)');
        await empty(q);
        for(const item of queries)await q(item.query);
        const rows=await q("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner=current_user ORDER BY tablename");
        check(rows.length===plan.tables.length&&plan.tables.every(t=>rows.some(r=>r.tablename===t)),'CREATED_TABLES_MISMATCH');
        await runner.rollbackTransaction(); // First verify the complete migration can run atomically without persisting.
        await empty(q);
        await runner.startTransaction();
        await q('SELECT pg_advisory_xact_lock(736642010)');
        await identity(q,cfg,APP);await empty(q);
        for(const item of queries)await q(item.query);
        const created=await q("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner=current_user ORDER BY tablename");
        check(created.length===plan.tables.length&&plan.tables.every(t=>created.some(r=>r.tablename===t)),'CREATED_TABLES_MISMATCH');
        await runner.commitTransaction();
        console.log('CMIS BASELINE APPLIED',JSON.stringify({sha:plan.sha,tables:created.length,syntheticRollbackVerified:true}));
      }catch(err){if(runner.isTransactionActive)await runner.rollbackTransaction();throw err;}
      finally{await runner.release();}
    }
  }finally{await ds.destroy();}
}
function start(){
  let ready=false;
  createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
    res.statusCode=req.url==='/healthz'?(ready?200:503):404;
    res.end(JSON.stringify({status:ready?'ready':'not-ready'}));
  }).listen(Number(process.env.PORT||10000),'0.0.0.0',async()=>{
    try{await run();ready=true;console.log('PHASE 1D CMIS SCHEMA PASS');}
    catch(err){console.error('PHASE 1D CMIS SCHEMA STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'FAILED');}
  });
}
module.exports={config,classify,analyze,identity,empty};
if(require.main===module)start();
async function run(e=process.env){
  const cfg=config(e);
  const {Client}=require('pg');
  if(cfg.mode==='plan'){
    // Administrative credential is used strictly to install these two extensions,
    // then disconnected. It is never used to create application objects.
    const a=new Client(options(cfg,ADMIN,cfg.adminPassword));
    try{
      await a.connect();
      const q=async(s,p)=>(await a.query(s,p)).rows;
      await identity(q,cfg,ADMIN);
      await a.query('BEGIN');
      try{
        await empty(q);
        await a.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
        await a.query('CREATE EXTENSION IF NOT EXISTS postgis');
        const version=await extensions(q);
        await a.query('COMMIT');
        console.log('STAGING EXTENSIONS VERIFIED',JSON.stringify({postgis:version,uuid:true,geometry:true}));
      }catch(err){await a.query('ROLLBACK');throw err;}
    }finally{await a.end().catch(()=>{});}
  }
  // Verify the non-elevated role BEFORE importing TypeORM's DataSource.
  const app=new Client(options(cfg,APP,cfg.appPassword));
  try{
    await app.connect();
    const q=async(s,p)=>(await app.query(s,p)).rows;
    await identity(q,cfg,APP);await empty(q);await extensions(q);
  }finally{await app.end().catch(()=>{});}
  const {AppDataSource:ds}=require('./dist/data-source.js');
  // Override all startup write paths and the complete connection configuration.
  ds.setOptions({host:cfg.host,port:5432,database:DB,username:APP,password:cfg.appPassword,ssl,
    synchronize:false,dropSchema:false,migrationsRun:false,installExtensions:false,logging:false,
    extra:{connectionTimeoutMillis:10000,statement_timeout:120000,application_name:SERVICE}});
  await ds.initialize();
  try{
    await identity((s,p)=>ds.query(s,p),cfg,APP);
    await empty((s,p)=>ds.query(s,p));
    const log=await ds.driver.createSchemaBuilder().log();
    const queries=log.upQueries, plan=analyze(queries);
    console.log('CMIS BASELINE PLAN',JSON.stringify(plan));
    if(cfg.mode==='plan'){
      for(let i=0;i<queries.length;i++)console.log('DDL '+(i+1)+' '+queries[i].query);
    }else{
      check(plan.sha===cfg.approved,'PLAN_HASH_MISMATCH');
      const runner=ds.createQueryRunner();
      await runner.connect();
      try{
        await runner.startTransaction();
        const q=(s,p)=>runner.query(s,p);
        await identity(q,cfg,APP);await empty(q);
        // Serialize cooperating schema operations and ensure the same clean state.
        await q('SELECT pg_advisory_xact_lock(736642010)');
        await empty(q);
        for(const item of queries)await q(item.query);
        const rows=await q("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner=current_user ORDER BY tablename");
        check(rows.length===plan.tables.length&&plan.tables.every(t=>rows.some(r=>r.tablename===t)),'CREATED_TABLES_MISMATCH');
        await runner.rollbackTransaction(); // First verify the complete migration can run atomically without persisting.
        await empty(q);
        await runner.startTransaction();
        await q('SELECT pg_advisory_xact_lock(736642010)');
        await identity(q,cfg,APP);await empty(q);
        for(const item of queries)await q(item.query);
        const created=await q("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tableowner=current_user ORDER BY tablename");
        check(created.length===plan.tables.length&&plan.tables.every(t=>created.some(r=>r.tablename===t)),'CREATED_TABLES_MISMATCH');
        await runner.commitTransaction();
        console.log('CMIS BASELINE APPLIED',JSON.stringify({sha:plan.sha,tables:created.length,syntheticRollbackVerified:true}));
      }catch(err){if(runner.isTransactionActive)await runner.rollbackTransaction();throw err;}
      finally{await runner.release();}
    }
  }finally{await ds.destroy();}
}
function start(){
  let ready=false;
  createServer((req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json');
    res.statusCode=req.url==='/healthz'?(ready?200:503):404;
    res.end(JSON.stringify({status:ready?'ready':'not-ready'}));
  }).listen(Number(process.env.PORT||10000),'0.0.0.0',async()=>{
    try{await run();ready=true;console.log('PHASE 1D CMIS SCHEMA PASS');}
    catch(err){console.error('PHASE 1D CMIS SCHEMA STOP',/^[A-Z_]{3,80}$/.test(err.message||'')?err.message:/^[A-Z0-9]{5}$/.test(err.code||'')?err.code:'FAILED');}
  });
}
module.exports={config,classify,analyze,identity,empty};
if(require.main===module)start();
