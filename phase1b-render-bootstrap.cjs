'use strict';
// Staging-only administrative bootstrap, deliberately separate from either application startup.
const { Client } = require('pg');
const { createServer } = require('node:http');
const { createHash, createHmac, pbkdf2Sync, randomBytes } = require('node:crypto');
const env = process.env;
const CONTROL = 'lacra_stage_control', ADMIN = 'lacra_stage_admin';
const pairs = [
  {service:'cmis', database:'lacra_cmis_stage', role:'lacra_cmis_stage_app', password:env.LACRA_CMIS_STAGE_PASSWORD, stageId:env.LACRA_CMIS_STAGE_ID},
  {service:'trace', database:'lacra_trace_stage', role:'lacra_trace_stage_app', password:env.LACRA_TRACE_STAGE_PASSWORD, stageId:env.LACRA_TRACE_STAGE_ID}
];
const assert = (ok, msg) => { if (!ok) throw Error(msg); };
const qi = v => { assert(/^[a-z_][a-z0-9_]*$/.test(v), 'invalid identifier'); return '"' + v + '"'; };
function verifier(pw) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(pw, salt, 4096, 32, 'sha256');
  const stored = createHash('sha256').update(createHmac('sha256',salted).update('Client Key').digest()).digest();
  const server = createHmac('sha256',salted).update('Server Key').digest();
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' + stored.toString('base64') + ':' + server.toString('base64');
}
let ready = false;
async function main() {
  assert(env.RENDER === 'true' && env.RENDER_SERVICE_NAME === 'lacra-phase1b-bootstrap' &&
    env.LACRA_STAGE_BOOTSTRAP === 'phase1b-isolated', 'wrong deployment environment');
  const url = new URL(env.LACRA_STAGE_ADMIN_URL || '');
  const host = env.LACRA_STAGE_INSTANCE;
  assert(/^dpg-[a-z0-9]+-a$/.test(host || '') && url.hostname === host &&
    ['postgres:','postgresql:'].includes(url.protocol) && (!url.port || url.port==='5432') &&
    url.pathname === '/'+CONTROL && decodeURIComponent(url.username) === ADMIN &&
    url.password && !url.search && !url.hash, 'not the isolated internal control database');
  assert(pairs.every(p=>typeof p.password==='string' && /^[a-zA-Z0-9_-]{32,100}$/.test(p.password)) &&
    pairs[0].password!==pairs[1].password, 'invalid/matching staging role credentials');
  assert(pairs.every(p=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.stageId||'')) && pairs[0].stageId!==pairs[1].stageId,'invalid/matching staging marker IDs');
  const adminPw=decodeURIComponent(url.password);
  assert(pairs.every(p=>p.password !== adminPw), 'application credentials must differ from admin');
  // Only the explicitly pinned Render private hostname is permitted. No public or production fallback.
  const cfg = (database,user,password)=>({host,port:5432,database,user,password,ssl:false,
    connectionTimeoutMillis:10000,statement_timeout:15000,application_name:'lacra-phase1b-bootstrap'});
  async function withClient(database,user,password,fn) {
    const c = new Client(cfg(database,user,password)); await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  }
  await withClient(CONTROL,ADMIN,adminPw,async a=>{
    const q=(s,values)=>a.query(s,values);
    const identity=(await q('SELECT current_database() AS db,current_user AS role,session_user AS session')).rows[0];
    assert(identity.db===CONTROL && identity.role===ADMIN && identity.session===ADMIN,'control identity mismatch');
    const cap=(await q('SELECT rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert(cap.rolcreatedb && cap.rolcreaterole,'staging administrator cannot provision roles/databases');
    const {rows:dbs} = await q('SELECT datname FROM pg_database WHERE datname=ANY($1::text[])',[pairs.map(p=>p.database)]);
    const {rows:roles} = await q('SELECT rolname FROM pg_roles WHERE rolname=ANY($1::text[])',[pairs.map(p=>p.role)]);
    assert((dbs.length===0 && roles.length===0) || (dbs.length===2 && roles.length===2), 'partial staging setup; refusing to overwrite objects');
    console.log('Verified control identity and administrative capability');
    if (!dbs.length) {
      for (const p of pairs) {
        await q('CREATE ROLE '+qi(p.role)+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '"+verifier(p.password)+"'");
        await q('CREATE DATABASE '+qi(p.database));
        await q('REVOKE ALL ON DATABASE '+qi(p.database)+' FROM PUBLIC');
        await q('GRANT CONNECT,TEMP ON DATABASE '+qi(p.database)+' TO '+qi(p.role));
        await withClient(p.database,ADMIN,adminPw,async d=>{
          const id=(await d.query('SELECT current_database() AS db,current_user AS role')).rows[0];
          assert(id.db===p.database && id.role===ADMIN,'destination mismatch');
          await d.query('BEGIN');
          try {
            await d.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
            await d.query('GRANT USAGE,CREATE ON SCHEMA public TO '+qi(p.role));
            await d.query('CREATE SCHEMA lacra_stage_guard');
            await d.query('REVOKE ALL ON SCHEMA lacra_stage_guard FROM PUBLIC');
            await d.query('CREATE TABLE lacra_stage_guard.identity (stage_id uuid PRIMARY KEY, service text NOT NULL UNIQUE, instance text NOT NULL)');
            await d.query('INSERT INTO lacra_stage_guard.identity VALUES ($1,$2,$3)',[p.stageId,p.service,host]);
            await d.query('GRANT USAGE ON SCHEMA lacra_stage_guard TO '+qi(p.role));
            await d.query('GRANT SELECT ON lacra_stage_guard.identity TO '+qi(p.role));
            await d.query('COMMIT');
          } catch(e) { await d.query('ROLLBACK'); throw e; }
        });
        console.log('Created dedicated staging database and role: '+p.service);
      }
      await q('REVOKE ALL ON DATABASE '+qi(CONTROL)+' FROM PUBLIC');
    }
    for (const p of pairs) {
      const other = pairs.find(x=>x!==p);
      await withClient(p.database,p.role,p.password,async c=>{
        const id = (await c.query('SELECT current_database() AS db,current_user AS role')).rows[0];
        assert(id.db===p.database && id.role===p.role,'app identity mismatch');
        const marker = (await c.query('SELECT stage_id::text,service,instance FROM lacra_stage_guard.identity')).rows;
        assert(marker.length===1 && marker[0].stage_id===p.stageId && marker[0].service===p.service && marker[0].instance===host,'staging marker mismatch');
        const role=(await c.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows[0];
        assert(Object.values(role).every(x=>x===false),'app role elevated');
        const privileges=(await c.query("SELECT has_database_privilege(current_user,$1,'CONNECT') AS other,has_database_privilege(current_user,$2,'CONNECT') AS control,has_table_privilege(current_user,'lacra_stage_guard.identity','INSERT') AS marker",[other.database,CONTROL])).rows[0];
        assert(Object.values(privileges).every(x=>x===false),'cross database/marker access granted');
        await c.query('BEGIN');
        try {
          await c.query('CREATE TABLE public.phase1b_connection_probe(value integer NOT NULL)');
          await c.query('INSERT INTO public.phase1b_connection_probe VALUES (42)');
          assert((await c.query('SELECT value FROM public.phase1b_connection_probe')).rows[0].value===42,'write mismatch');
        } finally { await c.query('ROLLBACK'); }
        assert((await c.query("SELECT to_regclass('public.phase1b_connection_probe') IS NULL AS gone")).rows[0].gone,'rollback failed');
      });
      let denied=false;
      try { await withClient(other.database,p.role,p.password,async()=>{}); } catch(e) { denied=e.code==='42501'; }
      assert(denied,'wrong-database login was not explicitly denied');
      console.log('PASS: '+p.service+' dedicated role, marker, synthetic write/read/rollback, cross-database denial');
    }
  });
  ready=true;
  console.log('COMPLETE: isolated CMIS and Trace database roles verified; no application schemas or production data touched');
}
async function start(){
  const port=Number(env.PORT||10000);
  createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.setHeader('Cache-Control','no-store');
    res.statusCode=req.url==='/healthz'?(ready?200:503):404;
    res.end(JSON.stringify({status:ready?'ready':'not-ready'}));
  }).listen(port,'0.0.0.0');
  try { await main(); } catch(e) {
    // Never print a connection string, query payload, password, stack or raw server error.
    console.error('STOP: staging bootstrap failed; SQLSTATE '+(typeof e.code==='string' && /^[A-Z0-9]{5}$/.test(e.code)?e.code:'none'));
  }
}
if(require.main===module) start();
