// Isolated functional child process for XW-506B-01 only; never a production server.
// Parent passes only randomized [示例] identities, a private temporary path and a fixed clock.
import { createDemoServer } from '../server/index.mjs';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const cfg=JSON.parse(process.env.XW506B_CHILD_FIXTURE || '{}');
if(!process.send || !cfg.dir || dirname(realpathSync(cfg.dir)) !== realpathSync(tmpdir()) || !/^xw506b01-[A-Za-z0-9]{6}$/.test(basename(cfg.dir)) || !Array.isArray(cfg.users)) throw new Error('test fixture configuration missing');
let clock=new Date(cfg.clock);
const srv=createDemoServer({db:null,sqlitePath:join(cfg.dir,'drill.sqlite'),auditLogPath:join(cfg.dir,'audit.jsonl'),
  storageBackend:'sqlite',seed:false,now:()=>clock,
  env:{DEMO_MODE:'1',STORAGE_BACKEND:'sqlite',WECHAT_MOCK:cfg.mock?'1':'0',AUTH_USERS_JSON:JSON.stringify(cfg.users)}});
const db=srv.sqliteService.db;
const run=db.run.bind(db);
let active=null;
const stopPoint=(info)=>{
  // Durable local synchronization point, not a simulated result. Freeze here until
  // the parent actually kills the child; never run the normal cleanup handlers.
  const marker=join(cfg.dir,'stage-'+active.marker+'.json');
  writeFileSync(marker+'.part', JSON.stringify({...info,pid:process.pid}), {flag:'wx', mode:0o600});
  renameSync(marker+'.part',marker); // publish only complete process-local barrier evidence
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,90_000);
  throw new Error('test parent failed to stop child at evidence boundary');
};
db.run=(sql,params)=>{
  const result=run(sql,params);
  if(active?.mode==='precommit'&&/^\s*INSERT INTO orders\s*\(/i.test(sql)){
    if(!db.isTransaction||result.changes!==1) throw new Error('expected actual uncommitted insert');
    stopPoint({phase:'uncommitted-order-insert',nativeTransaction:db.isTransaction,changes:result.changes,
      inTxOrderCount:db.get("SELECT COUNT(*) n FROM orders WHERE organization_id='org-xunwei'").n});
  }
  return result;
};
srv.prependListener('request',(req,res)=>{
  const marker=req.headers['x-xw506b-fixture'];
  if(typeof marker!=='string'||!/^\w{16}$/.test(marker)) return;
  const mode=req.headers['x-xw506b-phase'];
  if(!['precommit','committed'].includes(mode)) throw new Error('invalid test phase');
  active={marker,mode};
  if(mode==='committed') {
    res.end=(chunk)=>{
      if(db.isTransaction || res.statusCode!==200 || typeof chunk!=='string') throw new Error('expected actual committed 200 result ready to send');
      // No response body or result ID is passed to the test client.
      stopPoint({phase:'committed-response-not-sent',nativeTransaction:db.isTransaction,readyStatus:res.statusCode,
        businessWriteCount:JSON.parse(db.get("SELECT metadata_json FROM organizations WHERE id='org-xunwei'").metadata_json).businessWriteCount});
    };
  }
});
process.on('message',msg=>{
  if(msg?.type==='clock'){
    clock=new Date(msg.iso);process.send({type:'clock',iso:clock.toISOString()});
  }else if(msg?.type==='close'){
    srv.close(()=>process.disconnect());
  }
});
srv.listen(0,'127.0.0.1',()=>process.send({type:'ready',port:srv.address().port,pid:process.pid,
  pragmas:db.getInfo().pragmas}));
