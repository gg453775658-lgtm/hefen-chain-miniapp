import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, openSync, closeSync, copyFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createDemoServer } from '../server/index.mjs';
import { hashPassword } from '../server/auth.mjs';
import { openReadOnlyDatabase, runSqliteBackup, runSqliteRestore, verifySqliteBackup, inspectRollbackGate, compareJsonAndSqlite } from '../server/db/index.mjs';
import { DEFAULT_SQLITE_BACKUP_KEEP } from '../server/db/backup.mjs';
import { exportSqliteStateProjection } from '../server/db/store-service.mjs';

const root=fileURLToPath(new URL('..',import.meta.url)),SAMPLE='[示例] XW-506B-02',ORG='org-xunwei';
const D1='2026-12-16T03:00:00.000Z',D2='2026-12-17T03:00:00.000Z',LX='longxu';
const originalTables=['orders','order_items','order_events','payment_intents','payment_transactions','refunds','ledger_entries',
  'settlement_batches','settlement_items','settlement_reversals','inventory_balances','inventory_reservations','inventory_movements',
  'inventory_batches','batch_movements','purchase_orders','purchase_items','shipments','purchase_receipts','receipt_items','idempotency_keys'];
const rows=db=>Object.fromEntries(originalTables.map(table=>[table,db.all('SELECT * FROM '+table+' ORDER BY rowid')]));
const meta=db=>JSON.parse(db.get('SELECT metadata_json FROM organizations WHERE id=?',[ORG]).metadata_json);
const hashFile=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const ro=(path,fn)=>{const db=openReadOnlyDatabase({path});try{return fn(db);}finally{db.close();}};
const ok=r=>{assert.equal(r.status,200,r.data?.code || 'expected successful local API result');return r.data;};
const key=(h,k)=>({...h,'idempotency-key':'xw506b02-'+k});
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'xw506b02-'));
  const sqlDir=join(dir,'sqlite'),jsonDir=join(dir,'json-source'),backupDir=join(dir,'separate-backups');
  for(const d of [sqlDir,jsonDir,backupDir])mkdirSync(d);
  const dbPath=join(sqlDir,'drill.sqlite'),jsonPath=join(jsonDir,'demo.json');
  const people=Object.fromEntries(Object.entries({customer:[{role:'customer'}],finance:[{role:'hq_finance'}]}).map(([name,roleScopes])=>{
    const password=randomBytes(24).toString('hex');
    return [name,{password,registration:{id:'usr-xw506b02-'+name,username:'fixture-xw506b02-'+name,displayName:SAMPLE+' '+name,
      passwordHash:hashPassword(password),roleScopes}}];
  }));
  let clock=new Date(D1),server,origin;
  const make=()=>createDemoServer({db:jsonPath,sqlitePath:dbPath,seed:false,storageBackend:'sqlite',now:()=>clock,
    auditLogPath:join(sqlDir,'audit.jsonl'),env:{DEMO_MODE:'1',STORAGE_BACKEND:'sqlite',AUTH_USERS_JSON:JSON.stringify(Object.values(people).map(p=>p.registration))}});
  const start=async()=>{
    server=make();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    origin='http://127.0.0.1:'+server.address().port;
    const health=ok(await call('/api/health'));
    assert.equal(health.storage.backend,'sqlite');assert.equal(health.mode,'simulation');assert.equal(health.businessDate,clock.toISOString().slice(0,10));
    assert.equal(health.healthy,true);assert.equal(health.audit.enabled,true);assert.equal(health.audit.healthy,true);
    assert.equal(health.audit.compensation.healthy,true);assert.equal(health.security.healthy,true);assert.equal(health.security.compatRevocation.healthy,true);
    assert.equal(health.audit.compensation.pendingCount,0);assert.equal(health.audit.compensation.corruptRecordCount,0);
    assert.equal(health.audit.unpersistedCompensationCount,0);assert.equal(health.security.compatRevocation.pendingCount,0);
    return server;
  };
  async function call(path,b,h={}){
    const r=await fetch(origin+path,b===undefined?{headers:h}:{method:'POST',headers:{...h,'content-type':'application/json'},body:JSON.stringify(b)});
    return {status:r.status,data:await r.json()};
  }
  const login=async name=>{const p=people[name],r=ok(await call('/api/auth/login',{username:p.registration.username,password:p.password}));
    assert.equal(r.userId,p.registration.id);return {authorization:'Bearer '+r.token};};
  const stop=async()=>{if(server?.listening)await new Promise(resolve=>server.close(resolve));};
  t.after(async()=>{await stop();rmSync(dir,{recursive:true,force:true});});
  await start();
  return {dir,dbPath,jsonPath,backupDir,get server(){return server;},get db(){return server.sqliteService.db;},start,stop,make,login,call,at:iso=>{clock=new Date(iso);},now:()=>clock};
}
const childOpts={encoding:'utf8',timeout:30000,env:{TZ:'UTC',...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot} : {})}};
const argsFor=(script,args)=>[join(root,'scripts',script),...args,'--json'];
const cli=(script,args)=>JSON.parse(execFileSync(process.execPath,argsFor(script,args),childOpts));
const order=async(ctx,c,id)=>ok(await ctx.call('/api/orders',{storeId:LX,clientId:'xw506b02-fixture-cl',requestId:'xw506b02-'+id,
  channel:'mini',diningType:'pickup',items:[{productId:'tomato-pho',sizeId:'regular',toppingIds:[],qty:1}],note:SAMPLE},c));
async function seedFacts(ctx){
  const c=await ctx.login('customer');
  const s=await order(ctx,c,'first-sale');
  ok(await ctx.call('/api/orders/'+s.id+'/pay',{},key(c,'first-pay')));
  ctx.at(D2);
  const f=await ctx.login('finance'),d2=await ctx.login('customer');
  const b=ok(await ctx.call('/api/hq/settle',{date:D2.slice(0,10)},key(f,'first-settle'))).batches[0];
  assert.equal(b.netFen,s.totalFen);
  const r=ok(await ctx.call('/api/hq/settlements/'+b.id+'/reverse',{reasonCode:'OPERATION_ERROR'},key(f,'first-reversal'))).reversal;
  assert.equal(r.deltaFen,-s.totalFen);
  return {f,c:d2,s,b,r};
}
test('XW-506B-02 实际在线WAL VACUUM INTO、错目标拒绝、同环境授权历史恢复、逐主键业务快照与RPO/RTO',async t=>{
  const ctx=await fixture(t);
  const opening=ctx.db.all('SELECT * FROM inventory_balances ORDER BY id');
  let {c,f,s,b,r}=await seedFacts(ctx);
  const info=ctx.db.getInfo();assert.equal(info.pragmas.journalMode,'wal');assert.equal(info.pragmas.synchronous,'FULL');
  // Establish a real checkpoint, disable auto-checkpoint, then commit a distinct actual
  // order into WAL. The backup is the official VACUUM INTO script, never a main-file copy.
  ctx.db.exec('PRAGMA wal_autocheckpoint=0;');
  const cp=ctx.db.get('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(cp.busy,0);
  const walPath=ctx.dbPath+'-wal',beforeWal=existsSync(walPath)?statSync(walPath).size:0;
  const walOrder=await order(ctx,c,'wal-acknowledged');
  const ackAt=Date.now(),walBytes=statSync(walPath).size;
  assert.ok(walBytes>beforeWal);
  const snapshotRows=rows(ctx.db),snapshotMeta=meta(ctx.db),snapshotProjection=exportSqliteStateProjection(ctx.db,{now:ctx.now()});
  const startWall=Date.now(),started=performance.now();
  const backup=cli('db-backup.mjs',['--db',ctx.dbPath,'--dir',ctx.backupDir,'--keep','2']);
  const backupMs=Math.round(performance.now()-started);
  assert.ok(Date.parse(backup.createdAt)>=startWall && Date.parse(backup.createdAt)<=Date.now());
  assert.equal(backup.ok,true);assert.equal(backup.method,'VACUUM_INTO');assert.equal(backup.sourceJournalMode,'wal');
  assert.ok(ctx.server.listening,'the actual business server remains listening during hot backup');
  assert.equal(backup.schemaVersion,10);assert.equal(backup.integrityCheck,'ok');assert.equal(backup.foreignKeyViolations,0);
  assert.equal(hashFile(backup.backupPath),backup.sha256);assert.ok(basename(backup.backupPath).endsWith('-sha256-'+backup.sha256+'.sqlite'));
  assert.equal(existsSync(backup.backupPath+'-wal'),false);
  const verified=verifySqliteBackup(backup.backupPath);assert.equal(verified.ok,true);assert.equal(verified.storageId,ctx.server.storageId);
  assert.equal(verified.boundSqlitePath,ctx.dbPath);assert.equal(verified.boundJsonPath,ctx.jsonPath);
  assert.equal(verified.businessWriteCount,snapshotMeta.businessWriteCount);
  assert.equal(verified.latestSchemaVersion,10);assert.equal(verified.appliedMigrationCount,10);assert.equal(verified.isHistoricalSchemaVersion,false);
  assert.match(verified.schemaFingerprint,/^[0-9a-f]{64}$/);assert.equal(verified.lastBusinessWriteAt,snapshotMeta.lastBusinessWriteAt);
  assert.equal(verified.lastBusinessWriteId,snapshotMeta.lastBusinessWriteId);assert.equal(verified.lastBusinessWriteAction,'order.create');
  const expectedManifestPaths=[ctx.dbPath,ctx.jsonPath].map(p=>join(dirname(p),'storage-state.json')).sort();
  function checkDomain(db){
    assert.deepEqual(db.all('SELECT version,filename,checksum FROM schema_migrations ORDER BY version').map(row=>{assert.equal(row.checksum,hashFile(join(root,'server/db/migrations',row.filename)));return row.version;}),[1,2,3,4,5,6,7,8,9,10]);
    const orders=db.all('SELECT id,store_id,total_fen,paid_fen,refunded_fen FROM orders ORDER BY created_at');
    assert.deepEqual(orders,[{id:s.id,store_id:LX,total_fen:1600,paid_fen:1600,refunded_fen:0},{id:walOrder.id,store_id:LX,total_fen:1600,paid_fen:0,refunded_fen:0}]);
    assert.deepEqual(db.all("SELECT i.order_id,p.amount_fen,p.is_simulated FROM payment_transactions p JOIN payment_intents i ON i.id=p.payment_intent_id WHERE i.biz_type='retail_order'"),[{order_id:s.id,amount_fen:1600,is_simulated:1}]);
    assert.deepEqual(db.all("SELECT b.id AS batch,l.source_id,l.amount_fen,r.id AS reversal,r.delta_fen FROM settlement_batches b JOIN settlement_items i ON i.settlement_batch_id=b.id JOIN ledger_entries l ON l.id=i.ledger_entry_id JOIN settlement_reversals r ON r.original_batch_id=b.id WHERE l.account_type='retail_revenue'"),[{batch:b.id,source_id:s.id,amount_fen:1600,reversal:r.id,delta_fen:-1600}]);
    for(const [id,status] of [[s.id,'consumed'],[walOrder.id,'active']]) assert.deepEqual(db.all('SELECT ingredient_id,qty,status FROM inventory_reservations WHERE order_id=? ORDER BY ingredient_id',[id]),[{ingredient_id:'greens',qty:30,status},{ingredient_id:'rice-pho',qty:200,status}]);
    assert.equal(db.get('SELECT count(*) n FROM inventory_reservations').n,4);
    assert.deepEqual(db.all("SELECT source_id,ingredient_id,qty_delta FROM inventory_movements WHERE movement_type<>'initial' ORDER BY ingredient_id"),[{source_id:s.id,ingredient_id:'greens',qty_delta:-30},{source_id:s.id,ingredient_id:'rice-pho',qty_delta:-200}]);
    const balance=db.all('SELECT * FROM inventory_balances ORDER BY id');
    assert.equal(balance.length,opening.length);
    assert.deepEqual(balance.map(({id,store_id,ingredient_id,on_hand_qty,reserved_qty,available_qty})=>[id,store_id,ingredient_id,on_hand_qty,reserved_qty,available_qty]),opening.map(v=>{const qty=v.store_id===LX?({'rice-pho':200,greens:30}[v.ingredient_id]||0):0;return [v.id,v.store_id,v.ingredient_id,v.on_hand_qty-qty,v.reserved_qty+qty,v.available_qty-2*qty];}));
  }
  ro(backup.backupPath,db=>{
    checkDomain(db);assert.deepEqual(rows(db),snapshotRows);assert.equal(meta(db).lastBusinessWriteId,snapshotMeta.lastBusinessWriteId);
    assert.ok(db.get('SELECT id FROM orders WHERE id=?',[walOrder.id]));
    assert.equal(db.get("SELECT delta_fen FROM settlement_reversals WHERE id=?",[r.id]).delta_fen,r.deltaFen);
    assert.equal(db.get('PRAGMA integrity_check').integrity_check,'ok');assert.deepEqual(db.all('PRAGMA foreign_key_check'),[]);
  });
  const still=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,f));assert.equal(still.reversals[0].id,r.id);
  const badBytes=Buffer.from(readFileSync(backup.backupPath));badBytes[badBytes.length-1]^=0xff;
  const badDir=join(ctx.dir,'tampered-fixture');mkdirSync(badDir);
  const tampered=join(badDir,basename(backup.backupPath));writeFileSync(tampered,badBytes);
  assert.throws(()=>runSqliteRestore({from:tampered,target:ctx.dbPath,backupDir:ctx.backupDir,syncManifest:true}),/SHA-256/);
  assert.throws(()=>runSqliteRestore({from:backup.backupPath,target:ctx.dbPath,backupDir:ctx.backupDir,syncManifest:true}),/服务正在运行|锁/);
  // Model a backup from a newer release; bytes and filename digest agree, but our app only knows v010.
  const futureStaging=join(badDir,'future-building.sqlite');
  copyFileSync(backup.backupPath,futureStaging);
  const newer=new DatabaseSync(futureStaging);
  try{newer.prepare('INSERT INTO schema_migrations(version,filename,checksum,applied_at) VALUES (?,?,?,?)')
    .run(11,'011_future_fixture.sql',createHash('sha256').update('[示例] future schema').digest('hex'),D2);}
  finally{newer.close();}
  const future=join(badDir,'future-sha256-'+hashFile(futureStaging)+'.sqlite');renameSync(futureStaging,future);
  const wrongDir=join(ctx.dir,'wrong-target');mkdirSync(wrongDir);
  const wrongPath=join(wrongDir,'wrong.sqlite');
  // Wrong-target/identity tests run after stopping the source; while it is
  // running, the bound JSON directory lock properly stops restoration first.
  // Separate valid environment with its own identity; cannot overwrite it with our backup.
  const otherPath=join(wrongDir,'other.sqlite');
  const other=createDemoServer({db:null,auditLogPath:join(wrongDir,'audit.jsonl'),sqlitePath:otherPath,storageBackend:'sqlite',seed:false,env:{DEMO_MODE:'1'}});
  await new Promise(resolve=>other.listen(0,'127.0.0.1',resolve));
  assert.notEqual(other.storageId,ctx.server.storageId);
  await new Promise(resolve=>other.close(resolve));
  const otherHash=hashFile(otherPath);
  await delay(30);
  const later=await order(ctx,c,'later-confirmed-outside-recovery-point'),tailAckAt=Date.now();
  const tailRows=rows(ctx.db),tailMeta=meta(ctx.db);
  assert.ok(tailRows.orders.some(x=>x.id===later.id));assert.equal(tailMeta.businessWriteCount,snapshotMeta.businessWriteCount+1);
  const incidentWall=Date.now(),outageStart=performance.now();
  await ctx.stop();
  const stableHashes=[ctx.dbPath,backup.backupPath,...expectedManifestPaths].map(p=>[p,hashFile(p)]),beforeInvalid=readdirSync(ctx.backupDir).sort();
  assert.throws(()=>runSqliteRestore({from:future,target:ctx.dbPath,backupDir:ctx.backupDir,syncManifest:true}),/未知迁移版本 11/);
  assert.throws(()=>runSqliteRestore({from:backup.backupPath,target:wrongPath,backupDir:ctx.backupDir,syncManifest:true}),/存储身份|绑定的目标数据库路径|错位恢复/);
  assert.equal(existsSync(wrongPath),false);
  assert.throws(()=>runSqliteRestore({from:backup.backupPath,target:otherPath,backupDir:ctx.backupDir,syncManifest:true}),/存储身份|错位恢复/);
  assert.equal(hashFile(otherPath),otherHash);for(const [p,digest] of stableHashes)assert.equal(hashFile(p),digest);
  assert.deepEqual(readdirSync(ctx.backupDir).sort(),beforeInvalid);
  const rtoStart=performance.now(),startRestoreWall=Date.now();
  // This explicitly authorized fixture rollback is within the same environment and paths.
  const result=cli('db-restore.mjs',['--from',backup.backupPath,'--db',ctx.dbPath,'--json-path',ctx.jsonPath,'--backup-dir',ctx.backupDir,'--sync-manifest']);
  assert.equal(result.ok,true);assert.equal(result.manifestSynced,true);assert.equal(result.schemaVersion,10);
  assert.ok(result.preRestoreBackupPath&&existsSync(result.preRestoreBackupPath));
  ro(result.preRestoreBackupPath,db=>{assert.deepEqual(rows(db),tailRows);assert.equal(meta(db).lastBusinessWriteId,tailMeta.lastBusinessWriteId);});
  assert.ok(Date.parse(result.restoredAt)>=startRestoreWall && Date.parse(result.restoredAt)<=Date.now());
  assert.equal(verifySqliteBackup(result.preRestoreBackupPath).lastBusinessWriteId,tailMeta.lastBusinessWriteId);
  assert.equal(result.sha256,backup.sha256);assert.equal(result.schemaFingerprint,verified.schemaFingerprint);
  assert.deepEqual(result.syncedManifestPaths.slice().sort(),expectedManifestPaths);
  for(const path of expectedManifestPaths){
    const m=JSON.parse(readFileSync(path,'utf8'));assert.equal(m.storageId,verified.storageId);assert.equal(m.sqlitePath,ctx.dbPath);assert.equal(m.jsonPath,ctx.jsonPath);
    assert.equal(m.schemaVersion,10);assert.equal(m.cutoverLocked,true);assert.equal(m.businessWriteCount,snapshotMeta.businessWriteCount);
    assert.equal(m.lastBusinessWriteId,snapshotMeta.lastBusinessWriteId);assert.equal(m.lastBusinessWriteAt,snapshotMeta.lastBusinessWriteAt);
    assert.equal(m.recoveryEpoch,result.recoveryEpoch);assert.equal(m.recoveryEpochSeq,result.recoveryEpochSeq);
    assert.equal(m.lastRecovery.backupSha256,backup.sha256);assert.equal(m.lastRecovery.preRestoreBackupPath,result.preRestoreBackupPath);
    assert.equal(m.lastRecovery.at,result.restoredAt);assert.equal(m.lastRecovery.previousFingerprint.lastBusinessWriteId,tailMeta.lastBusinessWriteId);
  }
  ro(ctx.dbPath,db=>{
    checkDomain(db);
    assert.deepEqual(rows(db),snapshotRows);assert.equal(meta(db).businessWriteCount,snapshotMeta.businessWriteCount);
    assert.equal(meta(db).lastBusinessWriteId,snapshotMeta.lastBusinessWriteId);
    assert.notEqual(meta(db).recoveryEpoch,tailMeta.recoveryEpoch);
    assert.equal(compareJsonAndSqlite(snapshotProjection,db,{now:ctx.now()}).matched,true);
    assert.equal(db.get('SELECT id FROM orders WHERE id=?',[later.id]),null);
    assert.ok(db.get('SELECT id FROM orders WHERE id=?',[walOrder.id]));
  });
  await ctx.start();
  assert.equal((await ctx.call('/api/auth/me',undefined,c)).status,401);
  c=await ctx.login('customer');f=await ctx.login('finance');
  const own=ok(await ctx.call('/api/orders?channel=mini',undefined,c)).orders;
  assert.ok(own.some(o=>o.id===walOrder.id));assert.ok(!own.some(o=>o.id===later.id));
  const restoredView=ok(await ctx.call('/api/hq?date='+D2.slice(0,10),undefined,f));
  assert.equal(restoredView.reversals[0].id,r.id);assert.equal(restoredView.batches[0].id,b.id);
  assert.deepEqual(rows(ctx.db),snapshotRows);checkDomain(ctx.db);assert.equal(hashFile(backup.backupPath),backup.sha256);
  const rtoMs=Math.round(performance.now()-rtoStart);
  assert.ok(incidentWall>=tailAckAt && tailAckAt>=ackAt);
  const endToEndMs=Math.round(performance.now()-outageStart);
  t.diagnostic('local fixture scope: tables='+originalTables.length+', orders at recovery='+snapshotRows.orders.length+', orders before recovery='+tailRows.orders.length+
    ', WAL bytes='+walBytes+', snapshot bytes='+backup.sizeBytes+', backup wall-ms='+backupMs+', RPO acknowledged-intents-outside=1, wall-ms='+ (tailAckAt-ackAt)+
    ', actual last-restored-ack-to-outage-ms='+(incidentWall-ackAt)+', actual outage-to-business-verified-ms='+endToEndMs+', RTO restore-start-to-new-session-and-domain-check-ms='+rtoMs+'; confirmed in-snapshot loss=0; later acknowledged order preserved only in pre-restore, NOT auto-replayed');
  await ctx.stop();
});

test('XW-506B-02 清单失败明确未知已安装、启动拒绝及同绑定授权恢复收口；实际保留策略和失败不轮转',async t=>{
  const ctx=await fixture(t);const c=await ctx.login('customer');
  await order(ctx,c,'before-failure-snapshot');
  const snapshot=runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'point-in-time',rotate:false,now:ctx.now()});
  const frozen=ro(snapshot.backupPath,rows);
  const later=await order(ctx,c,'after-snapshot');
  const before=rows(ctx.db);await ctx.stop();
  let fault;
  try{runSqliteRestore({from:snapshot.backupPath,target:ctx.dbPath,jsonPath:ctx.jsonPath,backupDir:ctx.backupDir,syncManifest:true,now:ctx.now(),
      _beforeManifestWrite:({index})=>{if(index===1)throw new Error('XW506B02_LOCAL_SECOND_MANIFEST_FAILURE');}});}
  catch(e){fault=e;}
  assert.ok(fault);assert.equal(fault.code,'ERR_RECOVERY_MANIFEST_SYNC_FAILED');
  assert.equal(fault.details.syncedManifestPaths.length,1);assert.equal(fault.details.remainingManifestPaths.length,1);
  assert.ok(existsSync(fault.details.preRestoreBackupPath));
  ro(fault.details.preRestoreBackupPath,db=>{assert.deepEqual(rows(db),before);assert.ok(db.get('SELECT id FROM orders WHERE id=?',[later.id]));});
  ro(ctx.dbPath,db=>{assert.deepEqual(rows(db),frozen);assert.equal(db.get('SELECT id FROM orders WHERE id=?',[later.id]),null);});
  const reservedHashes=[snapshot.backupPath,fault.details.preRestoreBackupPath,...fault.details.syncedManifestPaths,...fault.details.remainingManifestPaths].map(p=>[p,hashFile(p)]);
  const beforeDenied=ro(ctx.dbPath,meta);
  assert.throws(()=>ctx.make(),err=>err.code==='ERR_SQLITE_STATE_REGRESSION');
  assert.deepEqual(ro(ctx.dbPath,rows),frozen);assert.deepEqual(ro(ctx.dbPath,meta),beforeDenied);
  for(const [p,digest] of reservedHashes)assert.equal(hashFile(p),digest);
  const recovered=runSqliteRestore({from:snapshot.backupPath,target:ctx.dbPath,jsonPath:ctx.jsonPath,backupDir:ctx.backupDir,syncManifest:true,now:ctx.now()});
  assert.equal(recovered.ok,true);assert.equal(recovered.manifestSynced,true);
  await ctx.start();assert.deepEqual(rows(ctx.db),frozen);
  const fresh=await ctx.login('customer');assert.equal(ok(await ctx.call('/api/orders?channel=mini',undefined,fresh)).orders.length,1);
  assert.equal(inspectRollbackGate(ctx.dbPath).locked,true);
  assert.equal(DEFAULT_SQLITE_BACKUP_KEEP,30);
  // Actual repeated short-cycle local backups: two of this prefix retained; independent
  // prefix and every pre-restore evidence snapshot are preserved. No cron/remote activation.
  const preserved=runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'unrelated-prefix',keep:1,now:ctx.now()});
  const a=runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'rotation-drill',keep:2,now:ctx.now()});
  await delay(20);
  const b=runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'rotation-drill',keep:2,now:new Date(ctx.now().getTime()+1000)});
  await delay(20);
  const c2=runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'rotation-drill',keep:2,now:new Date(ctx.now().getTime()+2000)});
  assert.equal(c2.keptCount,2);assert.ok(!existsSync(a.backupPath)&&existsSync(b.backupPath)&&existsSync(c2.backupPath));
  assert.ok(existsSync(preserved.backupPath));assert.ok(existsSync(fault.details.preRestoreBackupPath));
  const beforeFailure=readdirSync(ctx.backupDir).sort();
  const eio=new Error('XW506B02_LOCAL_FSYNC_FAILURE');eio.code='EIO';
  assert.throws(()=>runSqliteBackup({source:ctx.dbPath,backupDir:ctx.backupDir,prefix:'rotation-drill',keep:1,now:new Date(ctx.now().getTime()+3000),
    _fsOps:{openSync,closeSync,fsyncSync:()=>{throw eio;}}}),err=>err.code==='ERR_BACKUP_DURABILITY_FAILED');
  assert.deepEqual(readdirSync(ctx.backupDir).sort(),beforeFailure);
  assert.equal(hashFile(snapshot.backupPath),snapshot.sha256);assert.equal(hashFile(fault.details.preRestoreBackupPath),reservedHashes[1][1]);
  assert.equal(verifySqliteBackup(b.backupPath).ok,true);assert.equal(verifySqliteBackup(c2.backupPath).ok,true);
  t.diagnostic('manifest injected failure: SQLite restored facts installed, old confirmed later fact preserved in pre-restore, one manifest synced/one pending, startup denied, new explicit same-environment recovery succeeded; actual rotation keep=2; default 30 retained; unrelated/pre-restore kept; failed fsync did not remove good files');
});

test('XW-506B-02 连续真实 HTTP 下单时，独立长读事务与热备均只读到完整已提交前缀',async t=>{
  const ctx=await fixture(t),c=await ctx.login('customer');
  const immutableBusinessAudit=db=>db.all("SELECT * FROM audit_logs WHERE action='order.create' ORDER BY id");
  const capture=db=>({facts:rows(db),audit:immutableBusinessAudit(db),count:meta(db).businessWriteCount??0,last:meta(db).lastBusinessWriteId??null});
  const committed=[capture(ctx.db)],cutFiles=[],ids=[];let freePoint;
  const pinNative=new DatabaseSync(ctx.dbPath,{readOnly:true});
  const pinned={all:(sql,params=[])=>pinNative.prepare(sql).all(...params).map(v=>({...v})),get:(sql,params=[])=>({...pinNative.prepare(sql).get(...params)})};
  try{
    pinNative.exec('BEGIN');assert.deepEqual(capture(pinned),committed[0]); // establish actual read snapshot before any request
    // A standard CLI in a separate process runs freely alongside the sequence below.
    // Its snapshot may see any complete committed prefix; scheduling does not pick the expected answer.
    const freeDir=join(ctx.dir,'free-running-backups');
    const freeCli=promisify(execFile)(process.execPath,argsFor('db-backup.mjs',['--db',ctx.dbPath,'--dir',freeDir]),childOpts)
      .then(x=>({value:JSON.parse(x.stdout)}),error=>({error}));
    try{
      for(let i=0;i<3;i++){
        const original=ctx.db.run,prior=committed[i];
        try{
          ctx.db.run=function(sql,params){
            const result=original.call(this,sql,params);
            if(/^\s*INSERT INTO orders\s*\(/i.test(sql)){
              assert.equal(this.isTransaction,true);assert.equal(result.changes,1);
              assert.equal(this.get('SELECT COUNT(*) n FROM orders').n,i+1);
              assert.deepEqual(ro(ctx.dbPath,capture),prior); // second connection cannot read this uncommitted row
              const point=cli('db-backup.mjs',['--db',ctx.dbPath,'--dir',ctx.backupDir,'--prefix','held-write']);
              assert.equal(point.sourceJournalMode,'wal');assert.equal(point.method,'VACUUM_INTO');
              assert.deepEqual(ro(point.backupPath,capture),prior);cutFiles.push(point);
              assert.equal(this.isTransaction,true); // no commit/rollback in the harness
            }
            return result;
          };
          ids.push((await order(ctx,c,'concurrent-'+i)).id);
        }finally{ctx.db.run=original;}
        const after=capture(ctx.db);assert.equal(after.count,prior.count+1);assert.equal(after.facts.orders.length,i+1);
        assert.equal(after.facts.inventory_reservations.length,2*(i+1));assert.equal(after.audit.length,prior.audit.length+1);
        assert.deepEqual(after.facts.orders.map(v=>v.id),ids);
        assert.deepEqual((ok(await ctx.call('/api/orders?channel=mini',undefined,c)).orders.map(x=>x.id)).sort(),ids.slice().sort());
        committed.push(after);assert.deepEqual(capture(pinned),committed[0]);
      }
    }finally{const done=await freeCli;if(done.error)throw done.error;freePoint=done.value;}
    assert.equal(cutFiles.length,3);
    const free=ro(freePoint.backupPath,capture),ref=committed.find(s=>s.count===free.count);
    assert.ok(ref);assert.deepEqual(free,ref);
    for(const [i,point] of cutFiles.entries()){assert.equal(hashFile(point.backupPath),point.sha256);assert.deepEqual(ro(point.backupPath,capture),committed[i]);}
    pinNative.exec('COMMIT');assert.deepEqual(capture(pinned),committed.at(-1));
    t.diagnostic('3 committed HTTP orders; three native VACUUM INTO snapshots taken while the next actual order transaction held an uncommitted inserted row: prefixes 0,1,2; pinned WAL reader 0 -> 3 after ending snapshot; free-running CLI captured prefix '+free.facts.orders.length+'; matched actual order IDs, full domain rows and original audits.');
  }finally{pinNative.close();}
});
