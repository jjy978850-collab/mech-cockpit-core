'use strict';
// 职责：指令/遥测契约与结构校验（单位 m、m/s、ms，版本 3）。
// 入口：command/telemetry/capability/fault/event、validateCommand/validateTelemetry。
// 安全：非法消息不改状态、不消费 id；过期与去重由核心执行。
// 安全：共享单调时钟；未来采样不延长许可，回拨判不新鲜。
const VERSION=3;
const TELEMETRY_MAX_AGE_MS=500;
const ERR={OK:0,EXPIRED:1001,DUPLICATE:1002,UNSUPPORTED:1003,ILLEGAL_STATE:1004,LATCHED:1005,OUT_OF_WORKSPACE:1006,DISCONNECTED:1009,STALE_TELEMETRY:1010,INVALID:1011,NO_TELEMETRY:1012,DEDUP_FULL:1013,PLUGIN_DISABLED:1022,PLUGIN_ERROR:1023,PLUGIN_CTX_STALE:1024,PLUGIN_READONLY:1025,
 NO_LEASE:1014,NOT_OWNER:1015,LEASE_EXPIRED:1016,LEASE_STALE:1017,
 PRIORITY:1018,HANDOVER_PENDING:1019,UNKNOWN_SOURCE:1020,ALREADY_OWNER:1021};
// 核心指令集；业务指令由插件注册传入。
const ACTIONS=new Set(['Enable','Disable','Stop','EStop','Reset','Move','SetArmPose','SetArmTarget','AcquireControl','RenewControl','ReleaseControl']);
const MAX_TTL_MS=60000, CLOCK_SKEW_MS=1000;
let _id=0;
function command(action,params={},now=0,ttlMs=300,id){return{kind:'Command',version:VERSION,id:id??('cmd-'+(++_id)),action,params,issuedAt:now,expiry:now+ttlMs};}
function telemetry(seq,state,pos,holding,extra={}){return{kind:'Telemetry',version:VERSION,seq,state,pos,holding,...extra};}
function capability(carrierId,caps){return{kind:'Capability',version:VERSION,carrierId,...caps};}
function fault(code,reason){return{kind:'Fault',version:VERSION,code,reason};}
function event(type,commandId,detail){return{kind:'Event',version:VERSION,type,commandId:commandId||null,detail};}
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const fin=(v,a,b)=>typeof v==='number'&&Number.isFinite(v)&&v>=a&&v<=b;
function bad(reason){return{ok:false,code:ERR.INVALID,reason};}
// 只查结构；过期由核心执行（仅 EStop 豁免，Reset 不豁免）。
function validateCommand(cmd,now,pluginActions){
 if(!isObj(cmd))return bad('command not an object');
 if(cmd.kind!=='Command')return bad('kind must be Command');
 if(cmd.version!==VERSION)return bad('unsupported protocol version '+cmd.version);
 if(typeof cmd.id!=='string'||!cmd.id||cmd.id.length>128)return bad('command id must be non-empty string <=128');
 if(typeof cmd.action!=='string'||!cmd.action)return bad('action must be non-empty string');
 const isPluginAction=!!pluginActions&&(typeof pluginActions.has==='function'?pluginActions.has(cmd.action):!!pluginActions[cmd.action]);
 if(!ACTIONS.has(cmd.action)&&!isPluginAction)return{ok:false,code:ERR.UNSUPPORTED,reason:'unknown action '+cmd.action};
 if(!isObj(cmd.params))return bad('params must be an object');
 // 来源信封：自声明类型/优先级不采信，注册表在核心绑定。
 if(cmd.source!==undefined){
  if(!isObj(cmd.source))return bad('source must be an object');
  if(typeof cmd.source.ownerId!=='string'||!cmd.source.ownerId||cmd.source.ownerId.length>64)
   return bad('source.ownerId must be non-empty string <=64');
  if(cmd.source.leaseId!==undefined&&cmd.source.leaseId!==null&&
     (typeof cmd.source.leaseId!=='string'||!cmd.source.leaseId||cmd.source.leaseId.length>128))
   return bad('source.leaseId must be non-empty string <=128 or null');
  if(cmd.source.generation!==undefined&&cmd.source.generation!==null&&
     (!Number.isInteger(cmd.source.generation)||cmd.source.generation<0))
   return bad('source.generation must be non-negative integer or null');
  if(cmd.source.sourceType!==undefined&&typeof cmd.source.sourceType!=='string')
   return bad('source.sourceType must be string');
  if(cmd.source.priority!==undefined&&typeof cmd.source.priority!=='number')
   return bad('source.priority must be number');
 }
 if(!fin(cmd.issuedAt,-1e15,1e15))return bad('issuedAt must be finite number');
 if(!fin(cmd.expiry,-1e15,1e15))return bad('expiry must be finite number');
 if(cmd.expiry<=cmd.issuedAt)return bad('expiry must be after issuedAt');
 if(cmd.expiry-cmd.issuedAt>MAX_TTL_MS)return bad('ttl exceeds '+MAX_TTL_MS+'ms');
 if(cmd.issuedAt>now+CLOCK_SKEW_MS)return bad('issuedAt in future beyond skew');
 const p=cmd.params;
 switch(cmd.action){
  case 'Move':
   if(!fin(p.throttle,-2,2))return bad('throttle must be finite in [-2,2]');
   if(!fin(p.steer,-2,2))return bad('steer must be finite in [-2,2]');
   break;
  case 'SetArmTarget':{
   if(!isObj(p.target))return bad('target must be an object');
   for(const k of['reach','height','lateral'])
    if(!fin(p.target[k],-10,10))return bad('target.'+k+' must be finite in [-10,10]');
   break;}
  case 'SetArmPose':
   if(typeof p.pose!=='string'||!p.pose||p.pose.length>32)return bad('pose must be non-empty string');
   break;
  case 'Reset':
   // R5 latch binding fields: types checked here; core requires
   // confirm:true + current latchGen + current resetNonce to clear.
   if(p.confirm!==undefined&&typeof p.confirm!=='boolean')return bad('confirm must be boolean');
   if(p.latchGen!==undefined&&(!Number.isInteger(p.latchGen)||p.latchGen<0))return bad('latchGen must be non-negative integer');
   if(p.resetNonce!==undefined&&p.resetNonce!==null&&
      (typeof p.resetNonce!=='string'||!p.resetNonce||p.resetNonce.length>128))
    return bad('resetNonce must be non-empty string <=128 or null');
   break;
  case 'AcquireControl':
   if(typeof p.ownerId!=='string'||!p.ownerId||p.ownerId.length>64)
    return bad('ownerId must be non-empty string <=64');
   // 身份绑定（结构层）：信封主体必须与 params 主体一致；
   // 无信封仅本地手动通道由核心注册表层裁决。
   if(cmd.source&&cmd.source.ownerId!==p.ownerId)
    return bad('source.ownerId must equal params.ownerId (identity binding)');
   if(p.ttlMs!==undefined&&!fin(p.ttlMs,100,600000))return bad('ttlMs in [100,600000]');
   break;
  case 'RenewControl':
  case 'ReleaseControl':
   if(typeof p.ownerId!=='string'||!p.ownerId||p.ownerId.length>64)
    return bad('ownerId must be non-empty string <=64');
   if(typeof p.leaseId!=='string'||!p.leaseId||p.leaseId.length>128)
    return bad('leaseId must be non-empty string <=128');
   if(!Number.isInteger(p.generation)||p.generation<0)
    return bad('generation must be non-negative integer');
   if(cmd.source&&cmd.source.ownerId!==p.ownerId)
    return bad('source.ownerId must equal params.ownerId (identity binding)');
   if(cmd.action==='RenewControl'&&p.ttlMs!==undefined&&!fin(p.ttlMs,100,600000))
    return bad('ttlMs in [100,600000]');
   break;
 }
 return{ok:true};
}
// 遥测须绑当前载体/session；legacy grip 忽略，不规范化。
function validateTelemetry(t,ctx={}){
 if(!isObj(t))return bad('telemetry not an object');
 if(t.kind!=='Telemetry')return bad('kind must be Telemetry');
 if(t.version!==VERSION)return bad('unsupported protocol version '+t.version);
 if(!Number.isInteger(t.seq)||t.seq<0)return bad('seq must be non-negative integer');
 if(typeof t.carrierId!=='string'||!t.carrierId)return bad('carrierId required');
 if(ctx.carrierId&&t.carrierId!==ctx.carrierId)return bad('telemetry carrier mismatch '+t.carrierId);
 if(typeof t.sessionId!=='string'||!t.sessionId)return bad('sessionId required');
 if(ctx.sessionId&&t.sessionId!==ctx.sessionId)return bad('telemetry session mismatch (old session)');
 if(typeof t.state!=='string'||!t.state)return bad('state required');
 if(!isObj(t.pos)||!fin(t.pos.x,-1000,1000)||!fin(t.pos.z,-1000,1000))return bad('pos.x/z must be finite in range');
 if(t.pos.heading!==undefined&&!fin(t.pos.heading,-1e4,1e4))return bad('pos.heading finite');
 if(typeof t.holding!=='boolean')return bad('holding must be boolean');
 if(!fin(t.actualSpeed,-50,50))return bad('actualSpeed must be finite in [-50,50]');
 if(t.targetSpeed!==undefined&&!fin(t.targetSpeed,-50,50))return bad('targetSpeed finite');
 if(t.gripper!==undefined&&!fin(t.gripper,0,1))return bad('gripper in [0,1]');
 if(t.stopAck!==undefined&&t.stopAck!==null&&
    (typeof t.stopAck!=='string'||!t.stopAck||t.stopAck.length>128))
  return bad('stopAck must be non-empty string <=128 or null');
 if(t.armActual!==undefined){if(!isObj(t.armActual))return bad('armActual object');
  for(const k of['reach','height','lateral'])if(!fin(t.armActual[k],-10,10))return bad('armActual.'+k+' finite');}
 if(!fin(t.at,-1e15,1e15))return bad('at timestamp required finite');
 if(ctx.now!==undefined&&t.at>ctx.now+CLOCK_SKEW_MS)
  return{ok:false,code:ERR.INVALID,
   reason:'telemetry timestamp in future beyond skew '+(t.at-ctx.now)+'ms > '+CLOCK_SKEW_MS+'ms'};
 // M03 round2: stale SAMPLE rejected even if just received. Age is
 // receive-now minus sample-at; boundary age==MAX is still fresh.
 const maxAge=ctx.maxAgeMs??TELEMETRY_MAX_AGE_MS;
 if(ctx.now!==undefined&&ctx.now-t.at>maxAge)
  return{ok:false,code:ERR.STALE_TELEMETRY,
   reason:'stale telemetry sample age '+(ctx.now-t.at)+'ms > '+maxAge+'ms'};
 // Permit anchor: never later than reception (future sample gains nothing).
 return{ok:true,permitAt:ctx.now!==undefined?Math.min(t.at,ctx.now):t.at,
  sampleAgeMs:ctx.now!==undefined?ctx.now-t.at:null};
}
module.exports={VERSION,ERR,ACTIONS,TELEMETRY_MAX_AGE_MS,CLOCK_SKEW_MS,command,telemetry,capability,fault,event,validateCommand,validateTelemetry};
