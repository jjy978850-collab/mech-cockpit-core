'use strict';
// ===== 标准功能标注（control-core.js：裁决层）=====
// 对外标准方法（下划线开头的是内部实现，外面不要直接调）：
//   接入交接：attach(载体) 首次接入 / switchTo(载体) 换载体
//   插件：    registerPlugin(插件) 注册业务插件 / disablePlugin(名) 禁用 /
//             enablePlugin(名) 启用 / pluginSnapshot(名) 读插件状态快照
//   发指令：  dispatchCommand(cmd) 正式入口 / dispatch(intent) 简易入口
//   喂反馈：  onTelemetry(t) 遥测入口 / tick(now) 每帧看门狗
//   链路：    onDisconnect() 断连自动停 / onReconnect() 重连不自动恢复 /
//             inputLost() 输入丢失自动停
//   查状态：  canOperate() 能否动 / telemetryFresh() 遥测是否新鲜 /
//             targetSpeed() 目标速度 / telemetry() 遥测汇总 /
//             checkInvariants() 不变量自检 /
//             armPending()、gripperPending() 执行器是否还在动
//             endEffectorWorld() 末端执行器世界位置（通用运动学）
//   复位冻结：makeResetCommand() 造合法解锁指令 /
//             freezeActuators() 冻结全部执行器
//   测试用：  injectFault(code, label) 注入故障
// 裁决顺序：dispatchCommand 先裁决指令能不能进（校验/过期/去重/断连，
//   急停走安全通道），_dispatch 再按状态机与载体能力裁决能不能执行。
// 载体适配器标准接口：id、capabilities，以及 safeInitialize()、
//   apply(cmd)、telemetry()、clearFault()、setFault()、
//   resetActuators()、freezeActuators()、poseTarget(pose)。
// V0.5 业务解耦：核心只留通用件（协议/仲裁/状态机/遥测门/停止复位/
//   能力适配/执行器期限冻结/去重/停止记录不变量/通用执行器通道）。
//   业务（对象、距离门槛、区域、任务计数判定）全部在 plugins/ 里，
//   经 registerPlugin 注册指令；执行仍走核心裁决，插件只能读受控
//   快照、提交执行请求，不能改状态机/租约/锁存/目标/遥测/去重。
// Pure JS control core: no DOM/Three/WebXR. Adapter interface:
// {id,capabilities:{maxSpeed,arm,armRate,poses,workspace,actuator,label},apply(cmd),telemetry(),safeInitialize(),setFault(),clearFault(),resetActuators(),freezeActuators?(),poseTarget?(pose),x,z,heading,armActual,armTarget,gripper,gripperTarget,holding,halted,fault,sessionId,nowFn}
// Safety semantics (M01-M07 fixes):
// - Latches (estop/fault) survive attach/switch/reconnect; only Reset clears.
// - Stop/disconnect/timeout/estop freeze ALL actuators (chassis+arm+gripper),
//   arm holds position, holding preserved.
// - No motion without fresh valid telemetry bound to carrier+session.
//   Freshness uses the telemetry SAMPLE time (age <=500ms at reception and
//   at use), assuming one shared monotonic clock (see protocol.js); an old
//   sample received late never refreshes the motion permit.
// - Arm and gripper goals have INDEPENDENT deadlines; one never overwrites
//   the other.
// - Stop records form a bounded MUTABLE diagnostic history (max 64, oldest
//   evicted, records updated in place as a stop progresses / is superseded);
//   it is NOT an immutable or audit ledger. Each splits request /
//   target-zero / chassis-actual / actuator-actual / all-actual, and
//   separately records post-request TELEMETRY feedback confirmation, which
//   requires echoing the per-request stop nonce (causal barrier: a sample
//   generated before the request cannot contain it, whatever its seq/at).
//   Simulated instant freeze (target:=actual in the same tick) is labelled
//   as such and is not claimed as real feedback.
// - Future-dated telemetry never extends the permit (anchor=min(sample,
//   receive)); clock rollback fails closed. Dedup cache full rejects new
//   non-EStop commands instead of evicting ids inside their retention.
// - EStop is an independent safety channel: never blocked by ordinary
//   dedup (same id as a Move, full cache, expiry, disconnect). Its own
//   replay log rejects re-presentation of the same EStop id inside the
//   retention period (incl. after Reset); a new EStop id always latches.
// - Reset does NOT inherit the expiry exemption (R5): it must be fresh
//   and bound to the CURRENT latch generation (confirm:true + latchGen
//   + resetNonce minted when the latch engaged). An expired, delayed,
//   previous-generation or unconfirmed Reset never clears a latch.
//   A failed Reset does not consume its safety id (retry same id once
//   stopped); only a successful Reset is recorded in the replay log.
//   Reset still bypasses ordinary dedup/full cache so latch recovery
//   cannot be DoSed. Operator obtains binding via resetParams() /
//   makeResetCommand() at issue time (telemetry exposes it on the
//   operator channel).
// - Stop confirmation lifecycle (R6): each record binds carrierId +
//   sessionId and an immutable frozen arm/gripper target snapshot taken
//   at the stop request (after freeze for _stopAll). Feedback confirms
//   only against that snapshot, never the mutable current target.
//   Resuming motion (Move/SetArmTarget/SetArmPose/Gripper), plugin reset,
//   or a session switch (Reset/Reconnect/carrier switch) supersedes any
//   unconfirmed record; a later nonce sample cannot confirm it. Every
//   valid explicit Stop creates its own record, stationary ones marked
//   alreadyStopped / ALREADY_STOPPED. Legacy telemetry `grip` is
//   ignored; canonical `gripper` is strictly validated if present.
const {ERR,command,fault,event,validateCommand,validateTelemetry}=require('./protocol');
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const TELEMETRY_FRESH_MS=500, MOVE_TIMEOUT_MS=300, STOPPED_EPS=0.05;
const SEEN_CAPACITY=4096, SEEN_RETENTION_MS=60000, STOP_HISTORY_MAX=64, DEADLINE_GRACE_MS=250;
class ControlCore{
 constructor(opts={}){this.now=opts.now||(()=>Date.now());this.onEvent=opts.onEvent||(()=>{});
  this.state='OFFLINE';this.adapter=null;this.fault=null;this.estop=false;this.cmd={throttle:0,steer:0};
  this.lastMoveAt=0;this.lastRejection=null;
  this.plugins=new Map();this.pluginActions=new Map(); // V0.5 插件宿主
  this.seen=new Map(); // id -> retainUntil (M06 lifecycle: TTL + capacity)
  this.estopSeen=new Map(); // R4 safety-channel replay log: EStop id -> retainUntil
  this.latchGeneration=0;this.resetNonce=null; // R5 current latch binding
  this.estopSeenCapacity=opts.estopSeenCapacity??SEEN_CAPACITY;
  this._stopCounter=0;
  this.seenCapacity=opts.seenCapacity??SEEN_CAPACITY;
  this.seenRetentionMs=opts.seenRetentionMs??SEEN_RETENTION_MS;
  this.connected=true;this.violations=0;this.sessionCounter=0;this.sessionId=null;
  this.lastSeq=-1;this.lastTelemetryAt=null;this.lastTelemetryReceivedAt=null;this.lastTelemetry=null;
  this.armDeadline=0;this.gripperDeadline=0;this.stopRecord=null;this.stopHistory=[];
  this.executedIds=new Map(); // id -> {count,action,retainUntil} (invariant monitor)
  this._invariantActive=new Set();this.lastInvariantBreaches=[];this.invariantBreachLog=[];
  this.lastTelemetrySampleAgeMs=null;
  this._initialized=false;
  // V0.4 控制权仲裁（学习标注）：来源类型由宿主注册表绑定，
  // 优先级固定 Manual3>AI2>Script1，指令自声明不采信。
  this.sources=Object.assign({'local-manual':'Manual','ai-1':'AI','script-1':'Script'},opts.sources||{});
  this.lease=null;this.pendingHandover=null;this.leaseGeneration=0;
  this.arbitrationEvents=[];this._arbClockHigh=-Infinity;
  this.handoverTimeoutMs=opts.handoverTimeoutMs??3000;
  this.manualLeaseTtlMs=opts.manualLeaseTtlMs??600000;}
 // ===== V0.5 插件宿主（通用件）=====
 // 插件形状：{name, actions:{动作名:{validate(params)->{ok,reason?},
 //   execute(ctx,params,cmd)->{ok,code,detail}}}, requires?(capabilities)->bool,
 //   snapshot?(), onEvent?(type,ctx), onTick?(ctx)}
 // 插件只能读受控快照、提交执行请求；ctx 不暴露核心/适配器本体，
 // 改状态机/租约/锁存/目标/遥测/去重无入口。执行仍经核心裁决：
 // 业务指令与普通指令同走租约门/状态机/遥测门/去重/断连门。
 registerPlugin(plugin){
  if(!plugin||typeof plugin.name!=='string'||!plugin.name||
     !plugin.actions||typeof plugin.actions!=='object')
   return{ok:false,code:ERR.INVALID,reason:'plugin needs name + actions'};
  if(this.plugins.has(plugin.name))
   return{ok:false,code:ERR.INVALID,reason:'plugin already registered '+plugin.name};
  const CORE_ACTIONS=['Enable','Disable','Stop','EStop','Reset','Move',
   'SetArmPose','SetArmTarget','AcquireControl','RenewControl','ReleaseControl'];
  for(const action of Object.keys(plugin.actions)){
   if(CORE_ACTIONS.includes(action)||this.pluginActions.has(action))
    return{ok:false,code:ERR.INVALID,reason:'action collision '+action};
   const def=plugin.actions[action];
   if(!def||typeof def.execute!=='function')
    return{ok:false,code:ERR.INVALID,reason:'action '+action+' needs execute()'};}
  // 能力不符不加载：如无臂载体不加载需要臂的插件（AC07）。
  if(typeof plugin.requires==='function'&&this.adapter&&
     !plugin.requires(this.adapter.capabilities))
   return{ok:false,code:ERR.UNSUPPORTED,
    reason:'carrier capability does not satisfy plugin '+plugin.name};
  const entry={plugin,enabled:true};
  this.plugins.set(plugin.name,entry);
  for(const action of Object.keys(plugin.actions))
   this.pluginActions.set(action,entry);
  this._pluginHook(entry,'registered');
  return{ok:true,code:0,detail:'plugin registered '+plugin.name};}
 disablePlugin(name){
  const entry=this.plugins.get(name);
  if(!entry)return{ok:false,code:ERR.UNSUPPORTED,reason:'unknown plugin '+name};
  if(entry.enabled){entry.enabled=false;
   // 禁用不留执行中业务目标：冻结执行器于实际、底盘归零。
   this._stopAll('plugin-disabled');
   if(this.state==='ACTIVE')this.state='READY';
   this._pluginHook(entry,'disabled');}
  return{ok:true,code:0,detail:'plugin disabled '+name};}
 enablePlugin(name){
  const entry=this.plugins.get(name);
  if(!entry)return{ok:false,code:ERR.UNSUPPORTED,reason:'unknown plugin '+name};
  if(typeof entry.plugin.requires==='function'&&this.adapter&&
     !entry.plugin.requires(this.adapter.capabilities))
   return{ok:false,code:ERR.UNSUPPORTED,
    reason:'carrier capability does not satisfy plugin '+name};
  entry.enabled=true;entry.capabilityDisabled=false;this._pluginHook(entry,'enabled');
  return{ok:true,code:0,detail:'plugin enabled '+name};}
 pluginSnapshot(name){const entry=this.plugins.get(name);
  if(!entry)return null;
  let snap=null;
  try{snap=typeof entry.plugin.snapshot==='function'?entry.plugin.snapshot():null;}
  catch(e){snap={error:String(e&&e.message||e)};}
  return{name,enabled:entry.enabled,snapshot:this._frozenCopy(snap)};}
 // 受控只读快照：深拷贝 + 深度冻结（嵌套对象/数组一并冻结），
 // 插件改不动核心/载体状态，发出的快照也不是活引用。
 _deepFreeze(value,seen=new WeakSet()){
  if(!value||typeof value!=='object'||seen.has(value))return value;
  seen.add(value);
  for(const k of Object.keys(value))this._deepFreeze(value[k],seen);
  return Object.freeze(value);}
 _frozenCopy(value,seen=new WeakMap()){
  if(!value||typeof value!=='object')return value;
  if(seen.has(value))return seen.get(value);
  const copy=Array.isArray(value)?[]:{};
  seen.set(value,copy);
  for(const k of Object.keys(value))copy[k]=this._frozenCopy(value[k],seen);
  return Object.freeze(copy);}
 _pluginSnapshot(){
  const a=this.adapter;
  const snap={now:this.now(),state:this.state,connected:this.connected,
   estop:this.estop,fault:!!this.fault,canOperate:this.canOperate(),
   telemetryFresh:this.telemetryFresh(),
   leaseOwner:this.lease?this.lease.ownerId:null,
   carrier:a?{id:a.id,capabilities:JSON.parse(JSON.stringify(a.capabilities)),
    x:a.x,z:a.z,heading:a.heading,actualSpeed:this._adapterSpeed(),
    armActual:a.armActual?{...a.armActual}:null,
    armTarget:a.armTarget?{...a.armTarget}:null,
    gripper:a.gripper,gripperTarget:a.gripperTarget,
    holding:!!a.holding}:null,
   endEffector:this.endEffectorWorld(),
   armPending:this.armPending(),gripperPending:this.gripperPending()};
  return this._deepFreeze(snap);}
 // 插件 ctx 单次可撤销（V0.5 复验 P1）：每次调用（动作 execute /
 // onEvent / onTick）独立 token，绑定插件条目、来源、原租约
 // （leaseId+generation+owner）、载体实例与 session；调用结束
 // finally 立即撤销。插件长期持有旧 ctx 也写不了：所有有副作用
 // 方法统一经 _pluginEffect -> _pluginAdjudicate 裁决，逐项查
 // 调用有效期/插件启用/原租约/来源/载体 session，再查状态门。
 // 生命周期钩子默认只读（快照可读），唯一例外是安全停止这一
 // 独立安全权限（不查租约/状态/遥测，但仍查 token/启用/绑定）。
 _pluginCtx(entry,cmd,kind){
  const core=this;
  const token={active:true,entry,kind,
   ownerId:cmd?(cmd.source?cmd.source.ownerId:'local-manual')
    :(this.lease?this.lease.ownerId:null),
   lease:this.lease?{ownerId:this.lease.ownerId,leaseId:this.lease.leaseId,
    generation:this.lease.generation}:null,
   adapter:this.adapter,carrierId:this.adapter?this.adapter.id:null,
   sessionId:this.sessionId,safetyStopped:false};
  const ctx=Object.freeze({
   now:core.now(),
   snapshot(){if(!token.active)
     throw new Error('plugin ctx revoked: snapshot after call end');
    return core._pluginSnapshot();},
   ok:(detail,code=0)=>({ok:true,code,detail}),
   reject:(code,reason)=>({ok:false,code,reason}),
   requestActuator(req){return core._pluginEffect(token,'actuator',()=>{
    const a=core.adapter;
    if(!core.canOperate())
     return{ok:false,code:ERR.ILLEGAL_STATE,reason:'actuator frozen in '+core.state};
    if(!req||req.channel!=='gripper')
     return{ok:false,code:ERR.UNSUPPORTED,reason:'unknown actuator channel'};
    if(!a.capabilities.arm||a.capabilities.gripper===false)
     return{ok:false,code:ERR.UNSUPPORTED,reason:a.id+' no gripper'};
    if(typeof req.target!=='number'||!(req.target>=0&&req.target<=1))
     return{ok:false,code:ERR.INVALID,reason:'gripper target in [0,1]'};
    const r=core._requireTelemetry(cmd||{action:'PluginActuator'});
    if(r)return r;
    a.gripperTarget=req.target;core.gripperDeadline=core.now()+1500;
    core._noteMotionResumed('Gripper');
    return{ok:true,code:0,detail:'gripper target '+req.target};});},
   // 持有落位经核心裁决：可操作状态+能力+新鲜遥测+低速，且
   // 持有=true 必须先有闭合目标，不能凭空伪造持有。
   requestHolding(held){return core._pluginEffect(token,'holding',()=>{
    const a=core.adapter;
    if(typeof held!=='boolean')
     return{ok:false,code:ERR.INVALID,reason:'holding must be boolean'};
    if(!a||!a.capabilities.arm||a.capabilities.gripper===false)
     return{ok:false,code:ERR.UNSUPPORTED,reason:'no arm/gripper carrier'};
    if(!core.canOperate())
     return{ok:false,code:ERR.ILLEGAL_STATE,reason:'holding frozen in '+core.state};
    const r=core._requireTelemetry(cmd||{action:'PluginHolding'});
    if(r)return r;
    if(Math.abs(core._adapterSpeed())>0.5)
     return{ok:false,code:ERR.ILLEGAL_STATE,reason:'no holding change while moving'};
    if(held&&!(a.gripperTarget>0.5))
     return{ok:false,code:ERR.ILLEGAL_STATE,
      reason:'holding=true requires closed gripper target first'};
    a.holding=held;return{ok:true,code:0,detail:'holding='+held};});},
   // 安全停止独立权限：钩子/动作均可，不查租约，但 token 必须
   // 有效、插件启用、载体/session 绑定未变。
   requestSafetyStop(reason){return core._pluginEffect(token,'safetyStop',()=>{
    core._stopAll(reason||'plugin-stop');
    core._supersedeStopConfirmations('plugin-reset');
    if(core.state==='ACTIVE')core.state='READY';
    token.safetyStopped=true;
    return{ok:true,code:0,detail:'stopped'};});},
   // 执行器复位经核心裁决：普通复位要求未持有/执行器静止/停稳；
   // 冻结复位（强制路径）若仍持有/运动/未停稳，必须先在本调用
   // 内经安全停止。锁存/断连/租约变更一律拒绝（统一裁决点）。
   // opts.supersedeStopReason 与复位同属一次原子提交：全部检查
   // 通过、复位执行成功后才作废旧停止确认；复位被拒时未确认
   // 停止记录原样保留，仍可接收后续反馈（不得先作废再复位）。
   requestActuatorReset(opts={}){return core._pluginEffect(token,'reset',()=>{
    const a=core.adapter;
    if(!opts||typeof opts!=='object'||Array.isArray(opts)||
       (opts.freeze!==undefined&&typeof opts.freeze!=='boolean')||
       (opts.supersedeStopReason!==undefined&&
        (typeof opts.supersedeStopReason!=='string'||
         !opts.supersedeStopReason)))
     return{ok:false,code:ERR.INVALID,reason:'reset opts invalid'};
    if(!a)return{ok:false,code:ERR.UNSUPPORTED,reason:'no carrier attached'};
    const busy=!!a.holding||core.armPending()||
     Math.abs(core._adapterSpeed())>0.15;
    if(opts.freeze){if(busy&&!token.safetyStopped)
      return{ok:false,code:ERR.ILLEGAL_STATE,
       reason:'freeze reset while holding/moving requires safety stop first'};}
    else if(busy)
     return{ok:false,code:ERR.ILLEGAL_STATE,
      reason:'actuator reset refused while holding/moving/not stopped'};
    if(typeof a.resetActuators==='function')a.resetActuators();
    if(opts.freeze)core.freezeActuators();
    else{core.armDeadline=0;core.gripperDeadline=0;}
    if(opts.supersedeStopReason)
     core._supersedeStopConfirmations(opts.supersedeStopReason);
    return{ok:true,code:0,detail:'actuators reset'};});},
   supersedeStopConfirmations(reason){
    return core._pluginEffect(token,'supersede',()=>{
     core._supersedeStopConfirmations(reason||'plugin-reset');
     return{ok:true,code:0,detail:'stop confirmations superseded'};});},
  });
  return{ctx,token};}
 // 统一裁决点：一切插件副作用先过这里，插件无绕行入口。
 _pluginAdjudicate(token,kind){
  const deny=(code,reason)=>({ok:false,code,reason});
  if(!token||!token.active)
   return deny(ERR.PLUGIN_CTX_STALE,
    'plugin ctx revoked/stale: call ended, write refused');
  const entry=token.entry;
  if(this.plugins.get(entry.plugin.name)!==entry||!entry.enabled)
   return deny(entry.capabilityDisabled?ERR.UNSUPPORTED:ERR.PLUGIN_DISABLED,
    'plugin disabled '+entry.plugin.name+', write refused');
  if(token.kind!=='action'&&kind!=='safetyStop')
   return deny(ERR.PLUGIN_READONLY,
    'lifecycle hook ctx is read-only (safety stop excepted)');
  if(this.adapter!==token.adapter||
     (this.adapter?this.adapter.id:null)!==token.carrierId||
     this.sessionId!==token.sessionId)
   return deny(ERR.PLUGIN_CTX_STALE,
    'plugin ctx bound to old carrier/session, write refused');
  // 停止独立安全权限仅限钩子 ctx（无租约可绑）；动作 ctx 的
  // 一切副作用（含停止/日志）仍绑原租约/来源，变更即拒绝。
  if(kind==='safetyStop'&&token.kind!=='action')return null;
  if(!token.lease)return deny(ERR.NO_LEASE,'no control lease at call start');
  if(this.pendingHandover)
   return deny(ERR.HANDOVER_PENDING,'handover pending, write refused');
  if(!this.lease||this.lease.leaseId!==token.lease.leaseId||
     this.lease.generation!==token.lease.generation)
   return deny(ERR.LEASE_STALE,'lease changed since call start, write refused');
  if(this.lease.ownerId!==token.ownerId||token.lease.ownerId!==token.ownerId)
   return deny(ERR.NOT_OWNER,'source/lease owner mismatch, write refused');
  if(this._arbNow()>=this.lease.expiresAt)
   return deny(ERR.LEASE_EXPIRED,'lease expired, write refused');
  if(this.lease.carrierId!==token.carrierId||
     this.lease.sessionId!==token.sessionId)
   return deny(ERR.LEASE_STALE,'lease bound to old carrier/session');
  if(kind==='safetyStop')return null; // 已验 token/启用/绑定/原租约
  if(!this.connected)return deny(ERR.DISCONNECTED,'disconnected, write refused');
  if(this.estop||this.fault||this.state==='STOPPED'||this.state==='FAULT')
   return deny(ERR.LATCHED,'latched, plugin write refused');
  return null;}
 _pluginEffect(token,kind,fn){
  const err=this._pluginAdjudicate(token,kind);
  if(err)return err;
  return fn();}
 _withPluginCtx(entry,cmd,kind,fn){
  const{ctx,token}=this._pluginCtx(entry,cmd,kind);
  try{return fn(ctx);}finally{token.active=false;}}
 _pluginHook(entry,type){
  if(!entry.enabled&&type!=='disabled')return;
  try{if(typeof entry.plugin.onEvent==='function')
   this._withPluginCtx(entry,null,'hook',
    ctx=>entry.plugin.onEvent(type,ctx));}
  catch(e){this._pluginFault(entry,e);}}
 updatePlugins(dtMs){for(const entry of this.plugins.values()){
   if(!entry.enabled||typeof entry.plugin.onTick!=='function')continue;
   try{this._withPluginCtx(entry,null,'hook',
     ctx=>entry.plugin.onTick(ctx,dtMs/1000));}
   catch(e){this._pluginFault(entry,e);}}}
 _notifyPlugins(type){for(const entry of this.plugins.values())
  this._pluginHook(entry,type);}
 // 插件异常：禁用该插件 + 安全停止，核心 Stop/EStop 不受影响（AC09）。
 _pluginFault(entry,e){
  entry.enabled=false;
  this.lastRejection={type:'Plugin:'+entry.plugin.name,code:ERR.PLUGIN_ERROR,
   reason:'plugin fault, disabled: '+(e&&e.message||e),at:this.now()};
  this._stopAll('plugin-error');
  if(this.state==='ACTIVE')this.state='READY';}
 _dispatchPlugin(entry,cmd){
  if(!entry.enabled)
   return this.reject(cmd,entry.capabilityDisabled?ERR.UNSUPPORTED:ERR.PLUGIN_DISABLED,
    entry.capabilityDisabled
     ?'carrier capability does not satisfy plugin '+entry.plugin.name
     :'plugin disabled '+entry.plugin.name);
  const def=entry.plugin.actions[cmd.action];
  try{
   if(typeof def.validate==='function'){
    const v=def.validate(cmd.params);
    if(!v||!v.ok)return this.reject(cmd,(v&&v.code)||ERR.INVALID,
     (v&&v.reason)||'plugin params invalid');}
   const res=this._withPluginCtx(entry,cmd,'action',
    ctx=>def.execute(ctx,cmd.params,cmd));
   if(!res||typeof res.ok!=='boolean')
    throw new Error('plugin action returned no result');
   if(res.ok)this.onEvent(event('accepted',cmd.id,res.detail));
   else this.lastRejection={type:cmd.action,code:res.code,
    reason:res.reason||res.detail,at:this.now()};
   return res;
  }catch(e){this._pluginFault(entry,e);
   return this.reject(cmd,ERR.PLUGIN_ERROR,
    'plugin fault, disabled, carrier stopped: '+(e&&e.message||e));}}
 // ===== V0.4 控制权仲裁 =====
 // 仲裁时钟高水位：回拨不延长租期、已到期不复活。
 _arbNow(now=this.now()){if(now>this._arbClockHigh)this._arbClockHigh=now;return this._arbClockHigh;}
 _priorityOf(ownerId){const t=this.sources[ownerId];
  return t==='Manual'?3:t==='AI'?2:t==='Script'?1:0;}
 _arbEvent(type,f={}){this.arbitrationEvents.push({type,at:this._arbNow(),...f});
  while(this.arbitrationEvents.length>64)this.arbitrationEvents.shift();}
 leaseSnapshot(now=this.now()){if(!this.lease)return null;const eff=this._arbNow(now);
  return{...this.lease,priority:this._priorityOf(this.lease.ownerId),
   remainingMs:Math.max(0,this.lease.expiresAt-eff)};}
 _grantLease(ownerId,ttlMs,now,reason){
  // 新租约不继承旧目标：授予时归零底盘、冻结执行器于实际。
  this.freezeActuators();this.cmd={throttle:0,steer:0};
  if(this.adapter)this.adapter.apply(this.cmd);
  const gen=++this.leaseGeneration;
  this.lease={ownerId,sourceType:this.sources[ownerId],
   leaseId:'lease-'+gen+'-'+(globalThis.crypto&&crypto.randomUUID?crypto.randomUUID()
    :Math.random().toString(36).slice(2)+Date.now().toString(36)),
   generation:gen,carrierId:this.adapter?this.adapter.id:null,
   sessionId:this.sessionId,grantedAt:now,expiresAt:now+ttlMs};
  this._arbEvent('granted',{ownerId,sourceType:this.lease.sourceType,
   leaseId:this.lease.leaseId,generation:gen,reason});
  return this.leaseSnapshot(now);}
 _revokeLease(reason,now,stop=true){
  if(!this.lease)return false;const old=this.lease;this.lease=null;
  this._arbEvent('revoked',{ownerId:old.ownerId,leaseId:old.leaseId,
   generation:old.generation,reason});
  if(stop){this._stopAll(reason);if(this.state==='ACTIVE')this.state='READY';}
  return true;}
 _cancelPending(reason,now){
  if(!this.pendingHandover)return false;const p=this.pendingHandover;
  this.pendingHandover=null;
  this._arbEvent('handover-cancelled',{ownerId:p.ownerId,reason});
  return true;}
 _atStandstill(){return !!this.adapter&&
  Math.abs(this._adapterSpeed())<=STOPPED_EPS&&!this.armPending();}
 // 统一交接状态：无主不等于可授权。抢占、释放后申请、到期后申请
 // 只要未停稳都进同一 pendingHandover，先停旧意图（冻结目标、底盘
 // 归零），停稳才授予；期间普通指令 HANDOVER_PENDING，EStop 取消。
 _beginHandover(ownerId,ttl,now,fromOwnerId,stopReason){
  this._arbEvent(fromOwnerId?'preempt-start':'handover-start',
   {ownerId,fromOwnerId:fromOwnerId||null});
  this._stopAll(stopReason);if(this.state==='ACTIVE')this.state='READY';
  this.pendingHandover={ownerId,sourceType:this.sources[ownerId],ttlMs:ttl,
   requestedAt:now,deadlineAt:now+this.handoverTimeoutMs,
   carrierId:this.adapter.id,sessionId:this.sessionId,
   fromOwnerId:fromOwnerId||null};
  this._advanceArbitration(now);
  if(this.lease&&this.lease.ownerId===ownerId)
   return{lease:this.leaseSnapshot(now)};
  return{pending:{...this.pendingHandover}};}
 // 入口与 tick 都推进：到期回收、交接超时/停稳授予。边界确定：
 // 有效区间 [grantedAt,expiresAt)；交接截止与停稳同刻超时优先。
 _advanceArbitration(nowRaw=this.now()){
  const now=this._arbNow(nowRaw);
  if(this.lease&&now>=this.lease.expiresAt)
   this._revokeLease('lease-expired',now,true);
  if(this.pendingHandover){
   const p=this.pendingHandover;
   if(now>=p.deadlineAt)this._cancelPending('handover-timeout',now);
   else if(this._atStandstill()){
    this.pendingHandover=null;
    this._grantLease(p.ownerId,p.ttlMs,now,p.fromOwnerId?'preempt-handover':'standstill-handover');
    if(this.state==='ACTIVE')this.state='READY';}}
  return now;}
 _selfDeclaredMismatch(ownerId,claim){
  if(!claim)return false;const t=this.sources[ownerId];if(!t)return false;
  if(claim.sourceType!==undefined&&claim.sourceType!==t)return true;
  if(claim.priority!==undefined&&claim.priority!==this._priorityOf(ownerId))return true;
  return false;}
 // 仲裁来源身份绑定：带 source 信封必须 source.ownerId===params.ownerId
 // （信封身份与申请/续租/释放主体一致，注册表再验类型）；无信封仅
 // 本地手动通道（params.ownerId 必须 local-manual），其余来源必须
 // 出示信封。冒充高优先级/他人租约一律 INVALID，不消费 commandId。
 _arbIdentityError(p,cmd){
  if(cmd&&cmd.source){
   if(cmd.source.ownerId!==p.ownerId)
    return this.reject(cmd,ERR.INVALID,
     'source envelope owner '+cmd.source.ownerId+
     ' != params owner '+p.ownerId+', identity not bound');
   if(!this.sources[cmd.source.ownerId])
    return this.reject(cmd,ERR.UNKNOWN_SOURCE,'unknown source '+cmd.source.ownerId);
  }else if(p.ownerId!=='local-manual'){
   return this.reject(cmd,ERR.INVALID,
    'no source envelope: only local-manual channel, '+p.ownerId+
    ' must present source envelope');
  }
  return null;}
 _acquire(p,cmd,now){
  const idErr=this._arbIdentityError(p,cmd);if(idErr)return idErr;
  const ownerId=p.ownerId;
  if(!this.sources[ownerId])
   return this.reject(cmd,ERR.UNKNOWN_SOURCE,'unknown source '+ownerId);
  if(this._selfDeclaredMismatch(ownerId,p)||this._selfDeclaredMismatch(ownerId,cmd.source))
   return this.reject(cmd,ERR.INVALID,'self-declared sourceType/priority not trusted');
  if(!this.adapter)return this.reject(cmd,ERR.ILLEGAL_STATE,'no carrier attached');
  if(!this.connected)return this.reject(cmd,ERR.DISCONNECTED,'disconnected');
  if(this.estop||this.fault||this.state==='STOPPED'||this.state==='FAULT')
   return this.reject(cmd,ERR.LATCHED,'latched, no control grant');
  const ttl=p.ttlMs??10000;
  if(this.pendingHandover)
   return this.reject(cmd,ERR.HANDOVER_PENDING,'handover pending to '+this.pendingHandover.ownerId);
  if(!this.lease){
   // 释放/到期/断线后无主但未停稳：不直接授予，进统一交接等待停稳。
   if(!this._atStandstill()){
    const h=this._beginHandover(ownerId,ttl,now,null,'handover-wait-standstill');
    if(h.lease)return{...this.ok(cmd,'control granted after standstill '+ownerId),lease:h.lease};
    return{...this.ok(cmd,'handover pending: ownerless but not at standstill, awaiting standstill'),
     pending:h.pending};}
   const lease=this._grantLease(ownerId,ttl,now,'acquire');
   return{...this.ok(cmd,'control granted '+ownerId),lease};}
  if(this.lease.ownerId===ownerId)
   return this.reject(cmd,ERR.ALREADY_OWNER,'already owner, use RenewControl');
  if(this._priorityOf(ownerId)<=this._priorityOf(this.lease.ownerId)){
   this._arbEvent('acquire-rejected',{ownerId,code:ERR.PRIORITY,
    holder:this.lease.ownerId});
   return this.reject(cmd,ERR.PRIORITY,
    this.sources[ownerId]+' cannot preempt '+this.lease.sourceType+' '+this.lease.ownerId);}
  // 两阶段抢占与无主申请共用同一交接状态：先撤销旧租约并停旧
  // 意图，再登记待授予；停稳才授予。
  const from=this.lease.ownerId;this.lease=null;
  const h=this._beginHandover(ownerId,ttl,now,from,'preempt');
  if(h.lease)return{...this.ok(cmd,'control preempted from '+from),lease:h.lease};
  return{...this.ok(cmd,'handover pending: old intent stopped, awaiting standstill'),
   pending:h.pending};}
 _renew(p,cmd,now){
  const idErr=this._arbIdentityError(p,cmd);if(idErr)return idErr;
  if(!this.sources[p.ownerId])
   return this.reject(cmd,ERR.UNKNOWN_SOURCE,'unknown source '+p.ownerId);
  if(!this.lease)return this.reject(cmd,ERR.NO_LEASE,'no lease to renew');
  const l=this.lease;
  if(l.ownerId!==p.ownerId||l.leaseId!==p.leaseId||l.generation!==p.generation)
   return this.reject(cmd,ERR.LEASE_STALE,'renew credential mismatch (old lease/generation)');
  l.expiresAt=now+(p.ttlMs??10000);
  this._arbEvent('renewed',{ownerId:p.ownerId,leaseId:l.leaseId,generation:l.generation});
  return{...this.ok(cmd,'lease renewed'),lease:this.leaseSnapshot(now)};}
 _release(p,cmd,now){
  const idErr=this._arbIdentityError(p,cmd);if(idErr)return idErr;
  if(!this.sources[p.ownerId])
   return this.reject(cmd,ERR.UNKNOWN_SOURCE,'unknown source '+p.ownerId);
  if(!this.lease)return this.reject(cmd,ERR.NO_LEASE,'no lease to release');
  const l=this.lease;
  if(l.ownerId!==p.ownerId||l.leaseId!==p.leaseId||l.generation!==p.generation)
   return this.reject(cmd,ERR.LEASE_STALE,'release credential mismatch (old lease/generation)');
  this._revokeLease('lease-release',now,true);
  return this.ok(cmd,'control released, carrier stopped, no auto-resume');}
 // 普通指令租约门：每次入口查。EStop/Reset/仲裁动作豁免；
 // 锁存时豁免（由状态机以 LATCHED 拒绝，无运动可能）。
 _leaseGate(cmd,now){
  if(['EStop','Reset','AcquireControl','RenewControl','ReleaseControl'].includes(cmd.action))return null;
  if(this.estop||this.fault)return null;
  const ownerId=cmd.source?cmd.source.ownerId:'local-manual';
  if(cmd.source&&!this.sources[ownerId])
   return this.reject(cmd,ERR.UNKNOWN_SOURCE,'unknown source '+ownerId);
  if(this._selfDeclaredMismatch(ownerId,cmd.source))
   return this.reject(cmd,ERR.INVALID,'self-declared sourceType/priority not trusted');
  if(this.pendingHandover)
   return this.reject(cmd,ERR.HANDOVER_PENDING,'handover pending, no owner yet');
  if(!this.lease)return this.reject(cmd,ERR.NO_LEASE,'no control lease, acquire first');
  if(this.lease.ownerId!==ownerId)
   return this.reject(cmd,ERR.NOT_OWNER,'control held by '+this.lease.ownerId);
  if(cmd.source&&(cmd.source.leaseId!==this.lease.leaseId||
     cmd.source.generation!==this.lease.generation))
   return this.reject(cmd,ERR.LEASE_STALE,'stale lease credential (old lease/generation)');
  if(this.lease.carrierId!==(this.adapter&&this.adapter.id)||
     this.lease.sessionId!==this.sessionId)
   return this.reject(cmd,ERR.LEASE_STALE,'lease bound to old carrier/session');
  return null;}
 // R5: every NEW latch engagement mints a new generation + nonce,
 // invalidating any Reset issued for a previous latch.
 _mintLatch(){this.latchGeneration++;
  this.resetNonce='reset-'+this.latchGeneration+'-'+
   (globalThis.crypto&&crypto.randomUUID?crypto.randomUUID()
    :Math.random().toString(36).slice(2)+Date.now().toString(36));}
 resetParams(){return{confirm:true,latchGen:this.latchGeneration,resetNonce:this.resetNonce};}
 makeResetCommand(id,ttlMs=5000){return command('Reset',this.resetParams(),this.now(),ttlMs,id);}
 _newSession(a,reason='session-ended'){
  // R6: session switch terminates unconfirmed stop confirmations bound
  // to the old carrier/session; clear the ack nonce so new-session
  // samples cannot echo it.
  this._supersedeStopConfirmations(
   reason.startsWith('session-ended')?reason:'session-ended:'+reason);
  this.sessionId='sess-'+(++this.sessionCounter);
  if(a){a.sessionId=this.sessionId;a.nowFn=this.now;a.stopAckNonce=null;}
  this.lastSeq=-1;this.lastTelemetryAt=null;this.lastTelemetryReceivedAt=null;this.lastTelemetry=null;
  this.lastTelemetrySampleAgeMs=null;}
 // M01: attach is first-init only. Once initialized it is a carrier switch and
 // goes through switchTo rules; it NEVER clears estop/fault latches.
 _enforcePluginCapabilities(){
  if(!this.adapter)return;
  for(const entry of[...this.plugins.values()]){
   if(typeof entry.plugin.requires!=='function')continue;
   if(entry.enabled&&!entry.plugin.requires(this.adapter.capabilities)){
    entry.capabilityDisabled=true;this.disablePlugin(entry.plugin.name);}
   else if(!entry.enabled&&entry.capabilityDisabled&&
      entry.plugin.requires(this.adapter.capabilities))
    this.enablePlugin(entry.plugin.name);}}
 attach(a){const cmd=command('Attach',{},this.now());
  if(!a||!a.id)return this.reject(cmd,ERR.UNSUPPORTED,'no carrier');
  if(this._initialized)return this.switchTo(a);
  this._initialized=true;this.adapter=a;this.cmd={throttle:0,steer:0};
  a.safeInitialize();this._newSession(a);
  if(this.estop){this.state='STOPPED';a.halted=true;if(!this.resetNonce)this._mintLatch();}
  else if(this.fault){this.state='FAULT';if(!this.resetNonce)this._mintLatch();}
  else if(a.fault){this.fault=fault(a.fault,'carrier fault');this.state='FAULT';this._mintLatch();}
  else this.state='OFFLINE';
  // 本地手动通道初始租约（页面操作者）；锁存时不授予。
  if(this.state==='OFFLINE')this._grantLease('local-manual',this.manualLeaseTtlMs,this._arbNow(),'attach');
  this._enforcePluginCapabilities();this._notifyPlugins('attached');
  return this.ok(cmd,'attached '+a.id+' state='+this.state);}
 canOperate(){return this.state==='READY'||this.state==='ACTIVE';}
 targetSpeed(){return this.canOperate()?this.cmd.throttle*(this.adapter?this.adapter.capabilities.maxSpeed:0):0;}
 // Age must be within [0,500]: future anchor / clock rollback = not fresh.
 telemetryFresh(now=this.now()){if(this.lastTelemetryAt===null)return false;
  const age=now-this.lastTelemetryAt;return age>=0&&age<=TELEMETRY_FRESH_MS;}
 _adapterSpeed(){const a=this.adapter;if(!a)return 0;
  if(typeof a.actualSpeed==='number')return a.actualSpeed;
  if(typeof a.speed==='number')return a.speed;
  return a.telemetry().actualSpeed;}
 armOnlyPending(){const a=this.adapter;if(!a||!a.armActual||!a.armTarget)return false;
  return['reach','height','lateral'].some(k=>Math.abs(a.armTarget[k]-a.armActual[k])>0.02);}
 gripperPending(){const a=this.adapter;if(!a||a.gripper===undefined)return false;
  return Math.abs((a.gripperTarget??0)-(a.gripper??0))>0.02;}
 armPending(){return this.armOnlyPending()||this.gripperPending();}
 // Freeze arm only / gripper only / both, at actual position; holding kept.
 // Each freeze clears ONLY its own deadline (M02 round2).
 freezeArm(){const a=this.adapter;if(a&&a.armActual&&a.armTarget)a.armTarget={...a.armActual};
  this.armDeadline=0;}
 freezeGripper(){const a=this.adapter;if(a&&a.gripper!==undefined)a.gripperTarget=a.gripper;
  this.gripperDeadline=0;}
 freezeActuators(){const a=this.adapter;if(!a)return;
  if(typeof a.freezeActuators==='function')a.freezeActuators();
  else{this.freezeArm();this.freezeGripper();}
  this.armDeadline=0;this.gripperDeadline=0;}
 // M07/R3/R4: stop history is a bounded mutable diagnostic history (max
 // 64, oldest evicted, records updated in place); NOT an immutable ledger.
 // A new stop supersedes an incomplete earlier record (marked in place).
 // Actuator criterion: pending = arm/gripper target-actual >0.02. Freeze
 // in simulation sets target:=actual instantly -> basis
 // 'simulated-instant-freeze'. Real confirmation requires a telemetry
 // sample echoing this request's unpredictable stop nonce (causal
 // barrier) reporting chassis speed <=eps and arm/gripper actual within
 // eps of target; seq/at alone never confirm. Recorded separately.
 _supersedeStopConfirmations(reason){const now=this.now();let n=0;
  for(const r of this.stopHistory)
   if(r.feedbackConfirmedAt===null&&r.supersededAt===null){
    r.supersededAt=now;r.supersededBy=reason;n++;}
  return n;}
 _noteMotionResumed(action){
  this._supersedeStopConfirmations('motion-resumed:'+action);}
 _beginStop(reason,pre={}){const a=this.adapter;const now=this.now();
  const speed=pre.initialSpeed??(a?Math.abs(this._adapterSpeed()):0);
  const initialArmPending=pre.initialArmPending??this.armOnlyPending();
  const initialGripperPending=pre.initialGripperPending??this.gripperPending();
  const wasMoving=pre.wasMoving??(!!(this.cmd.throttle||this.cmd.steer)||
   speed>STOPPED_EPS||initialArmPending||initialGripperPending);
  const chassisStopped=speed<=STOPPED_EPS;
  const actPending=initialArmPending||initialGripperPending;
  // A new stop supersedes any still-unconfirmed earlier confirmation
  // (even if its actual stop already completed diagnostically).
  this._supersedeStopConfirmations(reason);
  const nonce='stop-'+(++this._stopCounter)+'-'+
   (globalThis.crypto&&crypto.randomUUID?crypto.randomUUID()
    :Math.random().toString(36).slice(2)+Date.now().toString(36));
  const rec={reason,requestedAt:now,targetZeroAt:null,stopNonce:nonce,
   carrierId:a?a.id:null,sessionId:this.sessionId,
   hasArm:!!(a&&a.capabilities&&a.capabilities.arm),
   alreadyStopped:!wasMoving,
   initialSpeed:speed,initialArmPending,initialGripperPending,
   chassisActualStoppedAt:chassisStopped?now:null,
   chassisActualStopMs:chassisStopped?0:null,
   chassisStopBasis:chassisStopped?'already-stopped':'pending',
   actuatorsActualStoppedAt:actPending?null:now,
   actuatorsActualStopMs:actPending?null:0,
   actuatorStopBasis:actPending?'pending':'already-stopped',
   actualStoppedAt:null,actualStopMs:null,
   telemetrySeqAtRequest:this.lastSeq,
   feedbackConfirmedAt:null,feedbackStopMs:null,feedbackConfirmedSeq:null,
   supersededAt:null,supersededBy:null};
  // R6 immutable frozen-target snapshot: _stopAll freezes actuators
  // BEFORE _beginStop, so this is the frozen target; chassis-only
  // _zero snapshots the unchanged goal. Later target changes (motion
  // resumed) can never rewrite what this stop must confirm against.
  Object.defineProperties(rec,{
   frozenArmTarget:{value:(rec.hasArm&&a&&a.armTarget)
     ?Object.freeze({...a.armTarget}):null,enumerable:true},
   frozenGripperTarget:{value:(rec.hasArm&&a&&typeof a.gripperTarget==='number')
     ?a.gripperTarget:null,enumerable:true}});
  this.stopHistory.push(rec);
  while(this.stopHistory.length>STOP_HISTORY_MAX)this.stopHistory.shift();
  this.stopRecord=rec;
  if(a)a.stopAckNonce=nonce; // adapter echoes only in samples made after this
  this._checkActualStop(now);return rec;}
 _stopPre(){const speed=this.adapter?Math.abs(this._adapterSpeed()):0;
  const initialArmPending=this.armOnlyPending();
  const initialGripperPending=this.gripperPending();
  return{initialSpeed:speed,initialArmPending,initialGripperPending,
   wasMoving:!!(this.cmd.throttle||this.cmd.steer)||speed>STOPPED_EPS||
    initialArmPending||initialGripperPending};}
 _zero(reason){const pre=this._stopPre();let rec=null;
  if(reason&&pre.wasMoving)rec=this._beginStop(reason,pre);
  this.cmd={throttle:0,steer:0};if(this.adapter)this.adapter.apply(this.cmd);
  if(rec&&rec.supersededAt===null)rec.targetZeroAt=this.now();}
 _stopAll(reason,opts={}){const pre=this._stopPre();
  this.freezeActuators(); // freeze first: snapshot = frozen target (R6)
  let rec=null;
  if(reason&&(pre.wasMoving||opts.forceRecord))rec=this._beginStop(reason,pre);
  this.cmd={throttle:0,steer:0};if(this.adapter)this.adapter.apply(this.cmd);
  if(rec&&rec.supersededAt===null)rec.targetZeroAt=this.now();
  this._checkActualStop(this.now());return rec;}
 _actuatorsAtSnapshot(r){const a=this.adapter;
  if(!r.hasArm)return true;
  if(!a||a.id!==r.carrierId||!r.frozenArmTarget||!a.armActual)return false;
  const armOk=['reach','height','lateral'].every(k=>
   typeof a.armActual[k]==='number'&&
   Math.abs(a.armActual[k]-r.frozenArmTarget[k])<=0.02);
  const gripOk=typeof r.frozenGripperTarget==='number'&&
   typeof a.gripper==='number'&&
   Math.abs(a.gripper-r.frozenGripperTarget)<=0.02;
  return armOk&&gripOk;}
 _checkActualStop(now,sample=null){const a=this.adapter;
  for(const r of this.stopHistory){
   // Terminal lifecycle: motion resumed / session ended / plugin reset
   // after this stop -- no later actual/feedback update may revive it.
   if(r.supersededBy&&(/^(motion-resumed:|session-ended|plugin-reset)/
       .test(r.supersededBy)))continue;
   if(r.actualStoppedAt!==null&&r.feedbackConfirmedAt!==null)continue;
   const sameBinding=!!a&&r.carrierId===a.id&&r.sessionId===this.sessionId;
   if(sameBinding&&r.chassisActualStoppedAt===null&&
      Math.abs(this._adapterSpeed())<=STOPPED_EPS){
    r.chassisActualStoppedAt=now;r.chassisActualStopMs=now-r.requestedAt;
    r.chassisStopBasis='simulated-actual-speed';}
   if(sameBinding&&r.actuatorsActualStoppedAt===null&&
      this._actuatorsAtSnapshot(r)){
    r.actuatorsActualStoppedAt=now;r.actuatorsActualStopMs=now-r.requestedAt;
    // No post-request telemetry yet: this is the simulator freeze, not
    // measured feedback. Label it honestly.
    r.actuatorStopBasis=(sample&&sample.stopAck===r.stopNonce)
     ?'telemetry-feedback':'simulated-instant-freeze';}
   if(r.actualStoppedAt===null&&r.chassisActualStoppedAt!==null&&r.actuatorsActualStoppedAt!==null){
    r.actualStoppedAt=Math.max(r.chassisActualStoppedAt,r.actuatorsActualStoppedAt);
    r.actualStopMs=r.actualStoppedAt-r.requestedAt;}
   // Feedback confirmation: causal nonce + same carrier/session +
   // lifecycle still open + actuals at the FROZEN SNAPSHOT (R6), never
   // the mutable current target. Legacy `grip` is ignored; only the
   // canonical `gripper` field can confirm.
   if(sample&&r.feedbackConfirmedAt===null&&r.supersededAt===null&&
      sameBinding&&sample.carrierId===r.carrierId&&
      sample.sessionId===r.sessionId&&
      sample.stopAck===r.stopNonce&&
      Math.abs(sample.actualSpeed)<=STOPPED_EPS){
    const armOk=!r.hasArm||
     (r.frozenArmTarget&&sample.armActual&&['reach','height','lateral']
       .every(k=>typeof sample.armActual[k]==='number'&&
         Math.abs(sample.armActual[k]-r.frozenArmTarget[k])<=0.02));
    const gripOk=!r.hasArm||
     (typeof r.frozenGripperTarget==='number'&&
      typeof sample.gripper==='number'&&
      Math.abs(sample.gripper-r.frozenGripperTarget)<=0.02);
    if(armOk&&gripOk){r.feedbackConfirmedAt=now;r.feedbackStopMs=now-r.requestedAt;
     r.feedbackConfirmedSeq=sample.seq;
     if(r.actuatorStopBasis==='simulated-instant-freeze')
      r.actuatorStopBasis='simulated-instant-freeze+telemetry-confirmed';}}
  }}
 reject(cmd,code,reason){this.lastRejection={type:(cmd&&(cmd.action||cmd.type))||'?',code,reason,at:this.now()};
  this.onEvent(event('rejected',cmd&&cmd.id,reason));return{ok:false,code,reason};}
 ok(cmd,detail){this.onEvent(event('accepted',cmd&&cmd.id,detail));return{ok:true,code:0,detail};}
 // Protocol entry: M06 validate -> expiry -> dedup -> disconnect gate.
 // Invalid/expired messages never mutate state and do NOT consume the id.
 // R3 dedup capacity: duplicate check BEFORE any capacity handling; ids
 // inside retention are NEVER evicted to make room. Cache full (after
 // pruning expired ids) rejects new commands with DEDUP_FULL and does not
 // consume the id.
 // R4 EStop safety channel: EStop bypasses ordinary dedup entirely (same
 // id as a prior Move, full cache, expiry, disconnect never block it).
 // Replay policy: presented EStop ids are kept in a dedicated safety log
 // for the retention period; re-presenting the same EStop id inside the
 // period (incl. after Reset, incl. expired envelope) is rejected as
 // DUPLICATE and does not re-latch. A new EStop id always latches. The
 // safety log is bounded; when full the oldest EStop id is evicted (an
 // EStop is never refused for capacity), so replaying an evicted/expired
 // EStop id re-latches -- fail-safe direction, documented in issues.md.
 // R5 Reset: bypasses ordinary dedup/full cache only. Expiry applies,
 // latch-generation binding is enforced in _dispatch, and the safety id
 // is recorded ONLY on success -- a failed Reset (not stopped, stale,
 // expired) never consumes its id, so the operator can retry it.
 _pruneSeen(now){for(const[id,until]of this.seen)if(until<now)this.seen.delete(id);
  for(const[id,until]of this.estopSeen)if(until<now)this.estopSeen.delete(id);
  for(const[id,e]of this.executedIds)if(e.retainUntil<now)this.executedIds.delete(id);}
 dispatchCommand(cmd){
  const nowRaw=this.now();
  const v=validateCommand(cmd,nowRaw,new Set(this.pluginActions.keys()));
  if(!v.ok)return this.reject(isObjCmd(cmd)?cmd:{},v.code,v.reason);
  // 插件参数校验与协议校验同层：非法/禁用不消费 commandId（M06）。
  const pluginEntry0=this.pluginActions.get(cmd.action);
  if(pluginEntry0){
   if(!pluginEntry0.enabled)
    return this.reject(cmd,pluginEntry0.capabilityDisabled?ERR.UNSUPPORTED:ERR.PLUGIN_DISABLED,
     pluginEntry0.capabilityDisabled
      ?'carrier capability does not satisfy plugin '+pluginEntry0.plugin.name
      :'plugin disabled '+pluginEntry0.plugin.name);
   const def0=pluginEntry0.plugin.actions[cmd.action];
   if(typeof def0.validate==='function'){
    let pv;try{pv=def0.validate(cmd.params);}
    catch(e){this._pluginFault(pluginEntry0,e);
     return this.reject(cmd,ERR.PLUGIN_ERROR,'plugin validate fault, disabled');}
    if(!pv||!pv.ok)return this.reject(cmd,(pv&&pv.code)||ERR.INVALID,
     (pv&&pv.reason)||'plugin params invalid');}}
  // V0.4 入口先推进仲裁（到期回收/交接授予或超时），不只靠 tick。
  // 到期边界：凭证匹配的续租/指令在 expiresAt 时刻报 LEASE_EXPIRED。
  const effNow=this._arbNow(nowRaw);
  const leaseBefore=this.lease;
  const expiredMatch=!!(leaseBefore&&effNow>=leaseBefore.expiresAt);
  const now=this._advanceArbitration(nowRaw);
  this._pruneSeen(now);
  const ownerId=cmd.source?cmd.source.ownerId:
   (['AcquireControl','RenewControl','ReleaseControl'].includes(cmd.action)
    ?cmd.params.ownerId:'local-manual');
  const retainUntil=Math.max(cmd.expiry,now)+this.seenRetentionMs;
  // 仲裁动作：去重按来源隔离，失败不消费 id（可重试）。
  if(['AcquireControl','RenewControl','ReleaseControl'].includes(cmd.action)){
   const idErr=this._arbIdentityError(cmd.params,cmd);if(idErr)return idErr;
   if(nowRaw>cmd.expiry)return this.reject(cmd,ERR.EXPIRED,'expired arbitration command');
   const key=ownerId+':'+cmd.id;
   if(this.seen.has(key))return this.reject(cmd,ERR.DUPLICATE,'duplicate command id for source');
   let res;
   if(cmd.action==='AcquireControl')res=this._acquire(cmd.params,cmd,now);
   else if(cmd.action==='RenewControl'){
    if(expiredMatch&&leaseBefore.ownerId===cmd.params.ownerId&&
       leaseBefore.leaseId===cmd.params.leaseId&&leaseBefore.generation===cmd.params.generation)
     res=this.reject(cmd,ERR.LEASE_EXPIRED,'lease expired at boundary, renew refused');
    else res=this._renew(cmd.params,cmd,now);}
   else res=this._release(cmd.params,cmd,now);
   if(res.ok){this.seen.set(key,retainUntil);
    const ekey=ownerId+':'+cmd.action+':'+cmd.id;
    const e=this.executedIds.get(ekey);
    if(e)e.count++;else this.executedIds.set(ekey,{count:1,action:cmd.action,retainUntil});}
   return res;
  }
  if(cmd.action==='EStop'){
   // 安全通道不受仲裁：任意来源（含低优先级）可急停。
   const skey=ownerId+':EStop:'+cmd.id;
   if(this.estopSeen.has(skey))
    return this.reject(cmd,ERR.DUPLICATE,'safety replay: id already presented in retention period');
   while(this.estopSeen.size>=this.estopSeenCapacity)
    this.estopSeen.delete(this.estopSeen.keys().next().value);
   this.estopSeen.set(skey,retainUntil);
  }else if(cmd.action==='Reset'){
   if(nowRaw>cmd.expiry)return this.reject(cmd,ERR.EXPIRED,'expired Reset, latch kept, id not consumed');
   if(this.estopSeen.has(ownerId+':Reset:'+cmd.id))
    return this.reject(cmd,ERR.DUPLICATE,'safety replay: Reset id already succeeded in retention period');
  }else{
   if(nowRaw>cmd.expiry)return this.reject(cmd,ERR.EXPIRED,'expired command');
   if(expiredMatch&&leaseBefore.ownerId===ownerId)
    return this.reject(cmd,ERR.LEASE_EXPIRED,'lease expired at entry, command refused');
   const gate=this._leaseGate(cmd,now);if(gate)return gate;
   // 去重按来源隔离：相同 commandId 不同来源不混淆。
   const key=ownerId+':'+cmd.id;
   if(this.seen.has(key))return this.reject(cmd,ERR.DUPLICATE,'duplicate command id');
   if(this.seen.size>=this.seenCapacity)
    return this.reject(cmd,ERR.DEDUP_FULL,
     'dedup cache full ('+this.seenCapacity+'), new command rejected; protected ids not evicted');
   this.seen.set(key,retainUntil);
  }
  if(!this.connected&&!['EStop','Reset'].includes(cmd.action))return this.reject(cmd,ERR.DISCONNECTED,'disconnected');
  const res=this._dispatch(cmd.action,cmd.params,cmd);
  if(res.ok){const key=ownerId+':'+cmd.action+':'+cmd.id;const e=this.executedIds.get(key);
   if(e)e.count++;else this.executedIds.set(key,{count:1,action:cmd.action,retainUntil});
   if(cmd.action==='Reset'){
    while(this.estopSeen.size>=this.estopSeenCapacity)
     this.estopSeen.delete(this.estopSeen.keys().next().value);
    this.estopSeen.set(ownerId+':Reset:'+cmd.id,retainUntil);}}
  return res;
 }
 // Legacy intent entry (Web page compatibility)
 dispatch(intent){if(!intent||!intent.type)return false;
  const c=command(intent.type,intent,this.now(),intent.ttlMs??300);c.params=intent;
  return this.dispatchCommand(c).ok;}
 _requireTelemetry(cmd){if(!this.telemetryFresh())
   return this.reject(cmd,ERR.NO_TELEMETRY,'no fresh valid telemetry, motion refused');return null;}
 _dispatch(type,p,cmd){
  const s=this.state,a=this.adapter;
  const pluginEntry=this.pluginActions.get(type);
  if(pluginEntry)return this._dispatchPlugin(pluginEntry,cmd);
  switch(type){
   case 'Enable':
    if(!a)return this.reject(cmd,ERR.ILLEGAL_STATE,'no carrier attached');
    if(s==='STOPPED'||this.estop)return this.reject(cmd,ERR.LATCHED,'estop latched');
    if(s==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
    if(s!=='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'Enable only OFFLINE->READY');
    this.state='READY';this._zero();this._notifyPlugins('enabled');return this.ok(cmd,'READY');
   case 'Disable':
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched, no bypass');
    if(s==='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'already OFFLINE');
    this._stopAll('disable');this.state='OFFLINE';return this.ok(cmd,'OFFLINE');
   case 'Stop':
    if(s==='ACTIVE'||s==='READY'){const already=!this._stopPre().wasMoving;
     this._stopAll('stop',{forceRecord:true});this.state='READY';
     return this.ok(cmd,already
      ?'ALREADY_STOPPED: independent stop record, feedback confirmation pending'
      :'stop requested, actual stop measured separately');}
    return this.reject(cmd,ERR.ILLEGAL_STATE,'cannot Stop in '+s);
   case 'EStop':
    if(s==='STOPPED')return this.reject(cmd,ERR.LATCHED,'already latched');
    this._cancelPending('estop',this._arbNow());
    this._revokeLease('estop',this._arbNow(),false);
    this.estop=true;this.state='STOPPED';this._mintLatch();this._stopAll('estop');if(a)a.halted=true;this._notifyPlugins('estop');
    return this.ok(cmd,'STOPPED latched, all actuators frozen, holding preserved');
   case 'Reset':
    if(s!=='FAULT'&&s!=='STOPPED')return this.reject(cmd,ERR.ILLEGAL_STATE,'nothing latched');
    if(p.confirm!==true||p.latchGen!==this.latchGeneration||
       !this.resetNonce||p.resetNonce!==this.resetNonce)
     return this.reject(cmd,ERR.LATCHED,
      'stale/unconfirmed Reset (not bound to current latch generation '+this.latchGeneration+'), latch kept');
    if(a&&Math.abs(a.telemetry().actualSpeed)>0.15)return this.reject(cmd,ERR.ILLEGAL_STATE,'not stopped');
    if(a){a.clearFault();a.halted=false;}this.fault=null;this.estop=false;this.resetNonce=null;
    // Reset 不自动授权：租约已在锁存时撤销，此处不授予。
    this._cancelPending('reset',this._arbNow());this._revokeLease('reset',this._arbNow(),false);
    this._stopAll('reset');this.state='OFFLINE';this._newSession(a,'session-ended:reset');this._notifyPlugins('reset');
    return this.ok(cmd,'OFFLINE, re-Enable + fresh telemetry required');
   case 'Move':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'Move rejected in '+s);
    if((p.throttle||p.steer)){const r=this._requireTelemetry(cmd);if(r)return r;}
    this.cmd={throttle:clamp(p.throttle,-0.55,1),steer:clamp(p.steer,-1,1)};
    this.lastMoveAt=this.now();a.apply(this.cmd);
    if(this.cmd.throttle||this.cmd.steer)this._noteMotionResumed('Move');
    this.state=(Math.abs(this.cmd.throttle)>0.02||Math.abs(this.cmd.steer)>0.02)?'ACTIVE':'READY';
    return this.ok(cmd,'move');}
   case 'SetArmPose':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'pose rejected in '+s);
    const cap=a.capabilities;
    if(!cap.poses.includes(p.pose))return this.reject(cmd,ERR.UNSUPPORTED,a.id+' unsupported pose '+p.pose);
    {const r=this._requireTelemetry(cmd);if(r)return r;}
    if(cap.arm){const preset=typeof a.poseTarget==='function'?a.poseTarget(p.pose):null;
      if(!preset)return this.reject(cmd,ERR.UNSUPPORTED,a.id+' no pose target '+p.pose);
      return this._dispatch('SetArmTarget',{target:preset},cmd);}
    if(a.setArmPose)a.setArmPose(p.pose);this._noteMotionResumed('SetArmPose');return this.ok(cmd,'pose');}
   case 'SetArmTarget':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'arm rejected in '+s);
    if(!a.capabilities.arm)return this.reject(cmd,ERR.UNSUPPORTED,a.id+' no arm');
    const t=p.target,ws=a.capabilities.workspace;
    if(t.reach<ws.reach[0]||t.reach>ws.reach[1]||t.height<ws.height[0]||t.height>ws.height[1]||t.lateral<ws.lateral[0]||t.lateral>ws.lateral[1])
      return this.reject(cmd,ERR.OUT_OF_WORKSPACE,'target outside workspace, unchanged');
    {const r=this._requireTelemetry(cmd);if(r)return r;}
    const dist=Math.max(...['reach','height','lateral'].map(k=>Math.abs(t[k]-a.armActual[k])));
    const rate=a.capabilities.armRate||1.0;
    a.armTarget={...t};
    // Goal deadline: travel time at rated speed + margin; expiry freezes arm (M02).
    this.armDeadline=this.now()+dist/rate*1000+1500;
    this._noteMotionResumed('SetArmTarget');
    return this.ok(cmd,'arm target');}
  }
  return this.reject(cmd,ERR.UNSUPPORTED,'unknown action '+type);
 }
 // 通用末端运动学：载体位姿 + 臂实际（reach/height/lateral）-> 世界位置。
 // 业务对象距离判定在插件里用快照算，核心不认识对象。
 endEffectorWorld(){const a=this.adapter;if(!a||!a.armActual)return null;
  const fx=Math.sin(a.heading),fz=Math.cos(a.heading),rx=Math.cos(a.heading),rz=-Math.sin(a.heading);
  return{x:a.x+fx*a.armActual.reach+rx*a.armActual.lateral,y:a.armActual.height,z:a.z+fz*a.armActual.reach+rz*a.armActual.lateral};}
 switchTo(next){const cmd=command('SwitchCarrier',{},this.now());
  this._advanceArbitration();this._cancelPending('carrier-switch',this._arbNow());
  if(!next||!next.id)return this.reject(cmd,ERR.UNSUPPORTED,'no carrier');
  if(this.adapter&&next.id===this.adapter.id)return this.reject(cmd,ERR.ILLEGAL_STATE,'same carrier');
  if(this.state==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
  if(this.adapter&&this.adapter.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'holding, no switch');
  // R7: actuator motion refuses + freezes BOTH actuators and zeroes the
  // chassis cmd (same _stopAll as the not-stopped refusal below);
  // carrier/session unchanged. Retry once frozen and chassis stopped.
  if(this.armPending()){this._stopAll('switch-refused');
    if(this.state==='ACTIVE')this.state='READY';
    return this.reject(cmd,ERR.ILLEGAL_STATE,
     'arm/gripper moving, frozen at actual + chassis cmd zero, switch refused');}
  const old=this.adapter;
  if(old&&Math.abs(old.telemetry().actualSpeed)>0.15){this._stopAll('switch-refused');
    if(this.state==='ACTIVE')this.state='READY';
    return this.reject(cmd,ERR.ILLEGAL_STATE,'old carrier not stopped, stop issued');}
  // R7 handover quiesce BEFORE swap: freeze old targets to actual
  // (sub-eps residual included), zero cmd, clear deadlines/nonce, park
  // halted -- the old carrier executes no legacy target afterwards.
  if(old){this.freezeActuators();
   old.apply({throttle:0,steer:0});old.cmd={throttle:0,steer:0};
   old.stopAckNonce=null;old.halted=true;}
  this.armDeadline=0;this.gripperDeadline=0;
  this._revokeLease('carrier-switch',this._arbNow(),false);
  this._initialized=true;this.adapter=next;this.cmd={throttle:0,steer:0};this.lastMoveAt=0;
  next.safeInitialize();this._newSession(next,'session-ended:switch');
  if(next.fault){this.fault=fault(next.fault,'carrier fault');this.state='FAULT';this._mintLatch();}
  else if(this.estop){this.state='STOPPED';next.halted=true;}
  else this.state='OFFLINE';
  this._enforcePluginCapabilities();this._notifyPlugins('carrier-switch');
  return this.ok(cmd,'switched to '+next.id+' state='+this.state);}
 inputLost(src){this._stopAll('input-lost');this.lastMoveAt=0;
  if(this.state==='ACTIVE')this.state='READY';return true;}
 injectFault(code,label){const cmd=command('InjectFault',{},this.now());
  if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'fault only READY/ACTIVE');
  this._cancelPending('fault',this._arbNow());this._revokeLease('fault',this._arbNow(),false);
  this.fault=fault(code,label);this.state='FAULT';this._mintLatch();this._stopAll('fault');this.adapter.setFault(code);
  return this.ok(cmd,'FAULT latched');}
 // Link management: disconnect stops ALL actuators; reconnect starts a new
 // telemetry session and never auto-resumes; estop latch survives.
 onDisconnect(){this.connected=false;
  this._cancelPending('disconnect',this._arbNow());
  this._revokeLease('disconnect',this._arbNow(),false);
  this._stopAll('disconnect');
  if(this.state==='ACTIVE')this.state='READY';this._notifyPlugins('disconnect');}
 onReconnect(){this.connected=true;this._cancelPending('reconnect',this._arbNow());
  this._revokeLease('reconnect',this._arbNow(),false);
  this._stopAll('reconnect');this._newSession(this.adapter,'session-ended:reconnect');
  if(this.estop)this.state='STOPPED';
  else if(this.fault)this.state='FAULT';
  else if(this.state==='ACTIVE')this.state='READY';
  this._notifyPlugins('reconnect');}
 // M03/M04/M06: only valid telemetry for current carrier+session, monotonic
 // seq, establishes the feedback condition for motion.
 onTelemetry(t){
  if(!this.connected||!this.adapter)return false;
  const v=validateTelemetry(t,{carrierId:this.adapter.id,sessionId:this.sessionId,now:this.now()});
  if(!v.ok)return false;
  if(t.seq<=this.lastSeq)return false;
  // R3: permit anchor = min(sample, receive): a future-dated sample gains
  // no extra permit time. Sample age kept for invariant monitoring.
  const receivedAt=this.now();
  this.lastSeq=t.seq;this.lastTelemetryAt=v.permitAt;
  this.lastTelemetryReceivedAt=receivedAt;
  // R6: legacy `grip` ignored and stripped, never stored as gripper.
  const stored={...t};delete stored.grip;this.lastTelemetry=stored;
  this.lastTelemetrySampleAgeMs=v.sampleAgeMs;
  this._checkActualStop(receivedAt,stored);return true;}
 // Independent invariant monitor (M10/R3): counts safety invariant breach
 // EPISODES (a persisting breach counts once until it clears), separate
 // from test assertion failures. Categories: live cmd while latched /
 // disconnected / not operable; telemetry permit anomaly (future anchor,
 // stale sample accepted, session mismatch); duplicate execution;
 // actuator out-of-bounds or deadline overdue beyond grace; holding vs
 // world inconsistency.
 checkInvariants(now=this.now()){const a=this.adapter;const breaches=[];
  const liveCmd=!!(this.cmd.throttle||this.cmd.steer);
  if(liveCmd&&(this.estop||this.fault||!this.connected||!this.canOperate()))
   breaches.push('live-cmd-while-latched');
  if(liveCmd&&!this.estop&&!this.fault&&
     (!this.lease||this._arbNow(now)>=this.lease.expiresAt||
      this.lease.carrierId!==(a&&a.id)||this.lease.sessionId!==this.sessionId))
   breaches.push('live-cmd-without-lease');
  if(this.lease&&this.pendingHandover)breaches.push('lease-and-pending-both');
  if(this.lastTelemetryAt!==null&&this.lastTelemetryAt>now)
   breaches.push('telemetry-permit-future-anchor');
  if(this.lastTelemetrySampleAgeMs!==null&&
     (this.lastTelemetrySampleAgeMs>TELEMETRY_FRESH_MS||this.lastTelemetrySampleAgeMs<-1000))
   breaches.push('telemetry-permit-stale-sample-accepted');
  if(this.lastTelemetry&&a&&(this.lastTelemetry.carrierId!==a.id||
     this.lastTelemetry.sessionId!==this.sessionId))
   breaches.push('telemetry-permit-session-mismatch');
  for(const[id,e]of this.executedIds)if(e.count>1){breaches.push('duplicate-execution:'+id);break;}
  if(a&&a.capabilities){
   const ws=a.capabilities.workspace;
   if(ws&&a.armActual&&['reach','height','lateral'].some(k=>
      a.armActual[k]<ws[k][0]-0.02||a.armActual[k]>ws[k][1]+0.02))
    breaches.push('actuator-out-of-bounds:armActual');
   if(ws&&a.armTarget&&['reach','height','lateral'].some(k=>
      a.armTarget[k]<ws[k][0]-0.02||a.armTarget[k]>ws[k][1]+0.02))
    breaches.push('actuator-out-of-bounds:armTarget');
   if(a.gripper!==undefined&&(a.gripper<-0.02||a.gripper>1.02))
    breaches.push('actuator-out-of-bounds:gripper');
   if(a.gripperTarget!==undefined&&(a.gripperTarget<-0.02||a.gripperTarget>1.02))
    breaches.push('actuator-out-of-bounds:gripperTarget');
   if(Math.abs(this._adapterSpeed())>a.capabilities.maxSpeed+0.05)
    breaches.push('actuator-out-of-bounds:speed');
  }
  if(this.armDeadline&&now>this.armDeadline+DEADLINE_GRACE_MS&&this.armOnlyPending())
   breaches.push('actuator-overdue:arm');
  if(this.gripperDeadline&&now>this.gripperDeadline+DEADLINE_GRACE_MS&&this.gripperPending())
   breaches.push('actuator-overdue:gripper');
  // 插件可贡献业务不变量（只读快照判定），核心统一计数与安全停止。
  for(const entry of this.plugins.values()){
   if(!entry.enabled||typeof entry.plugin.invariantBreaches!=='function')continue;
   try{for(const b of entry.plugin.invariantBreaches(this._pluginSnapshot()))
    if(typeof b==='string')breaches.push(b);}
   catch(e){breaches.push('plugin-invariant-error:'+entry.plugin.name);}}
  let fresh=0;
  for(const b of breaches)if(!this._invariantActive.has(b)){fresh++;this._invariantActive.add(b);
   this.invariantBreachLog.push({breach:b,at:now});
   while(this.invariantBreachLog.length>64)this.invariantBreachLog.shift();}
  for(const b of[...this._invariantActive])if(!breaches.includes(b))this._invariantActive.delete(b);
  this.lastInvariantBreaches=breaches;
  if(fresh){this.violations+=fresh;
   if(liveCmd||breaches.some(b=>b.startsWith('telemetry-permit')||
      b.startsWith('actuator-')||b.startsWith('duplicate')))
    this._stopAll('invariant');}
  return fresh;}
 tick(now=this.now()){
  this._advanceArbitration(now);
  this.checkInvariants(now);
  if(!this.canOperate()&&(this.cmd.throttle||this.cmd.steer))this._zero('not-operable');
  // Move-command timeout: chassis input stale -> stop chassis.
  if(this.canOperate()&&(this.cmd.throttle||this.cmd.steer)&&now-this.lastMoveAt>MOVE_TIMEOUT_MS){
   this._zero('move-timeout');this.state='READY';}
  // Telemetry watchdog (M02/M03): stale/absent feedback while anything can
  // move -> stop ALL actuators, arm holds position and holding.
  const moving=(this.cmd.throttle||this.cmd.steer)||this.armPending();
  if(this.canOperate()&&moving&&!this.telemetryFresh(now)){
   this._stopAll('telemetry-watchdog');if(this.state==='ACTIVE')this.state='READY';}
  // Independent goal deadlines (M02 round2): arm expiry freezes ONLY the
  // arm, gripper expiry freezes ONLY the gripper.
  if(this.canOperate()&&this.armDeadline&&now>this.armDeadline&&this.armOnlyPending()){
   this.freezeArm();this.lastRejection={type:'SetArmTarget',code:ERR.EXPIRED,
    reason:'arm goal deadline exceeded, arm frozen at actual',at:now};}
  if(this.canOperate()&&this.gripperDeadline&&now>this.gripperDeadline&&this.gripperPending()){
   this.freezeGripper();this.lastRejection={type:'Gripper',code:ERR.EXPIRED,
    reason:'gripper goal deadline exceeded, gripper frozen at actual',at:now};}
  // 插件每帧更新（自己状态，如业务世界物理）；异常只禁用该插件。
  const dtSec=this._lastTickNow===undefined?0:Math.max(0,(now-this._lastTickNow)/1000);
  this._lastTickNow=now;this.updatePlugins(dtSec*1000);
  this._checkActualStop(now);
 }
 telemetry(){const a=this.adapter;const t=a?a.telemetry():{};
  return{state:this.state,carrierId:a?a.id:null,sessionId:this.sessionId,
   targetSpeed:this.targetSpeed(),actualSpeed:t.actualSpeed??0,contact:!!t.contact,
   holding:!!(a&&a.holding),estop:this.estop,fault:this.fault,connected:this.connected,
   latchGeneration:this.latchGeneration,resetNonce:this.resetNonce,
   telemetryFresh:this.telemetryFresh(),lastTelemetryAt:this.lastTelemetryAt,
   lastTelemetryReceivedAt:this.lastTelemetryReceivedAt,
   armDeadline:this.armDeadline,gripperDeadline:this.gripperDeadline,seenSize:this.seen.size,
   stopRecord:this.stopRecord,stopHistorySize:this.stopHistory.length,
   violations:this.violations,lastInvariantBreaches:this.lastInvariantBreaches,
   lease:this.leaseSnapshot(),pendingHandover:this.pendingHandover?{...this.pendingHandover}:null,
   arbitrationEvents:this.arbitrationEvents.slice(),
   lastRejection:this.lastRejection};}
}
function isObjCmd(c){return c!==null&&typeof c==='object'&&!Array.isArray(c);}
module.exports={ControlCore,clamp,TELEMETRY_FRESH_MS,MOVE_TIMEOUT_MS,SEEN_CAPACITY,SEEN_RETENTION_MS,STOP_HISTORY_MAX,DEADLINE_GRACE_MS};
