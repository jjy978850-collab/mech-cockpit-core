'use strict';
// Pure JS control core: no DOM/Three/WebXR. Adapter interface:
// {id,capabilities:{maxSpeed,arm,armRate,poses,workspace,actuator,label},apply(cmd),telemetry(),safeInitialize(),setFault(),clearFault(),resetManipulation(),freezeActuators?(),x,z,heading,armActual,armTarget,gripper,gripperTarget,holding,halted,fault,sessionId,nowFn}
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
// - Stop record splits request / target-zero / chassis-actual-stop /
//   actuator-actual-stop / all-actual-stop, per stop reason.
const {ERR,command,fault,event,validateCommand,validateTelemetry}=require('./protocol');
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const TELEMETRY_FRESH_MS=500, MOVE_TIMEOUT_MS=300, STOPPED_EPS=0.05;
const SEEN_CAPACITY=4096, SEEN_RETENTION_MS=60000;
class World{constructor(){this.cubeStart={x:0,z:3};this.workZone={x:0,z:3,r:4.6};this.dropZone={x:0,z:-7,r:1.7};this.reset();}
 reset(){this.cube={x:0,y:0.3,z:3,held:false,falling:false};}}
class ControlCore{
 constructor(opts={}){this.now=opts.now||(()=>Date.now());this.onEvent=opts.onEvent||(()=>{});
  this.state='OFFLINE';this.adapter=null;this.fault=null;this.estop=false;this.cmd={throttle:0,steer:0};
  this.lastMoveAt=0;this.lastRejection=null;this.world=null;
  this.seen=new Map(); // id -> retainUntil (M06 lifecycle: TTL + capacity)
  this.seenCapacity=opts.seenCapacity??SEEN_CAPACITY;
  this.seenRetentionMs=opts.seenRetentionMs??SEEN_RETENTION_MS;
  this.connected=true;this.violations=0;this.sessionCounter=0;this.sessionId=null;
  this.lastSeq=-1;this.lastTelemetryAt=null;this.lastTelemetryReceivedAt=null;this.lastTelemetry=null;
  this.armDeadline=0;this.gripperDeadline=0;this.stopRecord=null;this._initialized=false;this.resetTask();}
 resetTask(){this.task={complete:false,startedAt:0,finishedMs:0,graspAttempts:0,emptyGrasps:0,farRejects:0,releases:0,forcedResets:0,lastPlacement:null};}
 attachWorld(w){this.world=w;}
 _newSession(a){this.sessionId='sess-'+(++this.sessionCounter);
  if(a){a.sessionId=this.sessionId;a.nowFn=this.now;}
  this.lastSeq=-1;this.lastTelemetryAt=null;this.lastTelemetryReceivedAt=null;this.lastTelemetry=null;}
 // M01: attach is first-init only. Once initialized it is a carrier switch and
 // goes through switchTo rules; it NEVER clears estop/fault latches.
 attach(a){const cmd=command('Attach',{},this.now());
  if(!a||!a.id)return this.reject(cmd,ERR.UNSUPPORTED,'no carrier');
  if(this._initialized)return this.switchTo(a);
  this._initialized=true;this.adapter=a;this.cmd={throttle:0,steer:0};
  a.safeInitialize();this._newSession(a);
  if(this.estop){this.state='STOPPED';a.halted=true;}
  else if(this.fault){this.state='FAULT';}
  else if(a.fault){this.fault=fault(a.fault,'carrier fault');this.state='FAULT';}
  else this.state='OFFLINE';
  return this.ok(cmd,'attached '+a.id+' state='+this.state);}
 canOperate(){return this.state==='READY'||this.state==='ACTIVE';}
 targetSpeed(){return this.canOperate()?this.cmd.throttle*(this.adapter?this.adapter.capabilities.maxSpeed:0):0;}
 telemetryFresh(now=this.now()){return this.lastTelemetryAt!==null&&now-this.lastTelemetryAt<=TELEMETRY_FRESH_MS;}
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
 // M07 round2: request, target-zero, chassis actual, actuator actual and
 // all-actual are separate fields. Pure arm/gripper motion also records.
 _beginStop(reason){const a=this.adapter;const now=this.now();
  const speed=a?Math.abs(a.telemetry().actualSpeed):0;
  const chassisStopped=speed<=STOPPED_EPS, actPending=this.armPending();
  this.stopRecord={reason,requestedAt:now,targetZeroAt:null,
   initialSpeed:speed,initialArmPending:this.armOnlyPending(),
   initialGripperPending:this.gripperPending(),
   chassisActualStoppedAt:chassisStopped?now:null,
   chassisActualStopMs:chassisStopped?0:null,
   actuatorsActualStoppedAt:actPending?null:now,
   actuatorsActualStopMs:actPending?null:0,
   actualStoppedAt:null,actualStopMs:null};
  this._checkActualStop(now);}
 _zero(reason){const wasMoving=!!(this.cmd.throttle||this.cmd.steer)
   ||(this.adapter&&Math.abs(this.adapter.telemetry().actualSpeed)>STOPPED_EPS)
   ||this.armPending();
  if(reason&&wasMoving)this._beginStop(reason);
  this.cmd={throttle:0,steer:0};if(this.adapter)this.adapter.apply(this.cmd);
  if(reason&&wasMoving&&this.stopRecord&&this.stopRecord.reason===reason)
   this.stopRecord.targetZeroAt=this.now();}
 _stopAll(reason){this._zero(reason);this.freezeActuators();this._checkActualStop(this.now());}
 _checkActualStop(now){const r=this.stopRecord,a=this.adapter;if(!r)return;
  if(r.chassisActualStoppedAt===null&&a&&Math.abs(a.telemetry().actualSpeed)<=STOPPED_EPS){
   r.chassisActualStoppedAt=now;r.chassisActualStopMs=now-r.requestedAt;}
  if(r.actuatorsActualStoppedAt===null&&!this.armPending()){
   r.actuatorsActualStoppedAt=now;r.actuatorsActualStopMs=now-r.requestedAt;}
  if(r.actualStoppedAt===null&&r.chassisActualStoppedAt!==null&&r.actuatorsActualStoppedAt!==null){
   r.actualStoppedAt=Math.max(r.chassisActualStoppedAt,r.actuatorsActualStoppedAt);
   r.actualStopMs=r.actualStoppedAt-r.requestedAt;}}
 reject(cmd,code,reason){this.lastRejection={type:(cmd&&(cmd.action||cmd.type))||'?',code,reason,at:this.now()};
  this.onEvent(event('rejected',cmd&&cmd.id,reason));return{ok:false,code,reason};}
 ok(cmd,detail){this.onEvent(event('accepted',cmd&&cmd.id,detail));return{ok:true,code:0,detail};}
 // Protocol entry: M06 validate -> expiry -> dedup -> disconnect gate.
 // Invalid/expired messages never mutate state and do NOT consume the id,
 // so the same id may be retried fresh. Seen ids expire after retention
 // and are capacity-bounded (oldest evicted first).
 _pruneSeen(now){for(const[id,until]of this.seen)if(until<now)this.seen.delete(id);
  while(this.seen.size>=this.seenCapacity)this.seen.delete(this.seen.keys().next().value);}
 dispatchCommand(cmd){
  const now=this.now();
  const v=validateCommand(cmd,now);
  if(!v.ok)return this.reject(isObjCmd(cmd)?cmd:{},v.code,v.reason);
  if(now>cmd.expiry&&cmd.action!=='EStop')return this.reject(cmd,ERR.EXPIRED,'expired command');
  this._pruneSeen(now);
  if(this.seen.has(cmd.id))return this.reject(cmd,ERR.DUPLICATE,'duplicate command id');
  this.seen.set(cmd.id,Math.max(cmd.expiry,now)+this.seenRetentionMs);
  if(!this.connected&&!['EStop','Reset'].includes(cmd.action))return this.reject(cmd,ERR.DISCONNECTED,'disconnected');
  return this._dispatch(cmd.action,cmd.params,cmd);
 }
 // Legacy intent entry (Web page compatibility)
 dispatch(intent){if(!intent||!intent.type)return false;
  const c=command(intent.type,intent,this.now(),intent.ttlMs??300);c.params=intent;
  return this.dispatchCommand(c).ok;}
 _requireTelemetry(cmd){if(!this.telemetryFresh())
   return this.reject(cmd,ERR.NO_TELEMETRY,'no fresh valid telemetry, motion refused');return null;}
 _dispatch(type,p,cmd){
  const s=this.state,a=this.adapter;
  switch(type){
   case 'Enable':
    if(!a)return this.reject(cmd,ERR.ILLEGAL_STATE,'no carrier attached');
    if(s==='STOPPED'||this.estop)return this.reject(cmd,ERR.LATCHED,'estop latched');
    if(s==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
    if(s!=='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'Enable only OFFLINE->READY');
    this.state='READY';this._zero();if(!this.task.startedAt)this.task.startedAt=this.now();return this.ok(cmd,'READY');
   case 'Disable':
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched, no bypass');
    if(s==='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'already OFFLINE');
    this._stopAll('disable');this.state='OFFLINE';return this.ok(cmd,'OFFLINE');
   case 'Stop':
    if(s==='ACTIVE'||s==='READY'){this._stopAll('stop');this.state='READY';return this.ok(cmd,'stop requested, actual stop measured separately');}
    return this.reject(cmd,ERR.ILLEGAL_STATE,'cannot Stop in '+s);
   case 'EStop':
    if(s==='STOPPED')return this.reject(cmd,ERR.LATCHED,'already latched');
    this.estop=true;this.state='STOPPED';this._stopAll('estop');if(a)a.halted=true;
    return this.ok(cmd,'STOPPED latched, all actuators frozen, holding preserved');
   case 'Reset':
    if(s!=='FAULT'&&s!=='STOPPED')return this.reject(cmd,ERR.ILLEGAL_STATE,'nothing latched');
    if(a&&Math.abs(a.telemetry().actualSpeed)>0.15)return this.reject(cmd,ERR.ILLEGAL_STATE,'not stopped');
    if(a){a.clearFault();a.halted=false;}this.fault=null;this.estop=false;
    this._stopAll('reset');this.state='OFFLINE';this._newSession(a);
    return this.ok(cmd,'OFFLINE, re-Enable + fresh telemetry required');
   case 'Move':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'Move rejected in '+s);
    if((p.throttle||p.steer)){const r=this._requireTelemetry(cmd);if(r)return r;}
    this.cmd={throttle:clamp(p.throttle,-0.55,1),steer:clamp(p.steer,-1,1)};
    this.lastMoveAt=this.now();a.apply(this.cmd);
    this.state=(Math.abs(this.cmd.throttle)>0.02||Math.abs(this.cmd.steer)>0.02)?'ACTIVE':'READY';
    return this.ok(cmd,'move');}
   case 'SetArmPose':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'pose rejected in '+s);
    const cap=a.capabilities;
    if(!cap.poses.includes(p.pose))return this.reject(cmd,ERR.UNSUPPORTED,a.id+' unsupported pose '+p.pose);
    {const r=this._requireTelemetry(cmd);if(r)return r;}
    if(cap.arm){const preset={stow:{reach:1.2,height:2.3,lateral:0},cruise:{reach:1.5,height:1.9,lateral:0},reach:{reach:2.3,height:1.2,lateral:0},grab:{reach:2.0,height:0.45,lateral:0}}[p.pose];
      return this._dispatch('SetArmTarget',{target:preset},cmd);}
    if(a.setArmPose)a.setArmPose(p.pose);return this.ok(cmd,'pose');}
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
    return this.ok(cmd,'arm target');}
   case 'Gripper':return this._gripper(p.action,cmd);
   case 'ResetTask':{
    if(p.force)return this.reject(cmd,ERR.ILLEGAL_STATE,'force reset must use ForceResetTask confirm:true');
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched');
    if(a&&a.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'holding, ResetTask refused');
    if(this.world&&this.world.cube.held)return this.reject(cmd,ERR.ILLEGAL_STATE,'cube held, ResetTask refused');
    if(this.armPending())return this.reject(cmd,ERR.ILLEGAL_STATE,'arm/gripper moving, ResetTask refused');
    if(a&&Math.abs(a.telemetry().actualSpeed)>0.15)return this.reject(cmd,ERR.ILLEGAL_STATE,'not stopped');
    if(this.world)this.world.reset();if(a)a.resetManipulation();this.resetTask();return this.ok(cmd,'task reset');}
   case 'ForceResetTask':{
    // Independent explicit path (confirm:true validated in protocol).
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched, force reset refused');
    this._stopAll('force-reset');
    if(this.world)this.world.reset();if(a)a.resetManipulation();this.freezeActuators();
    const forced=this.task.forcedResets+1;this.resetTask();this.task.forcedResets=forced;
    return this.ok(cmd,'force task reset (explicit)');}
  }
  return this.reject(cmd,ERR.UNSUPPORTED,'unknown action '+type);
 }
 gripperWorld(){const a=this.adapter;if(!a||!a.armActual)return null;
  const fx=Math.sin(a.heading),fz=Math.cos(a.heading),rx=Math.cos(a.heading),rz=-Math.sin(a.heading);
  return{x:a.x+fx*a.armActual.reach+rx*a.armActual.lateral,y:a.armActual.height,z:a.z+fz*a.armActual.reach+rz*a.armActual.lateral};}
 cubeDistance(){if(!this.world)return Infinity;const g=this.gripperWorld();if(!g)return Infinity;const c=this.world.cube;
  return Math.hypot(g.x-c.x,g.y-c.y,g.z-c.z);}
 _gripper(action,cmd){const a=this.adapter;
  if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'gripper frozen in '+this.state);
  if(!a.capabilities.arm)return this.reject(cmd,ERR.UNSUPPORTED,a.id+' no gripper');
  {const r=this._requireTelemetry(cmd);if(r)return r;}
  const speed=Math.abs(a.telemetry().actualSpeed);
  if(action==='close'){
   if(a.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'already holding');
   if(a.gripperTarget>0.5)return this.reject(cmd,ERR.ILLEGAL_STATE,'gripper already closed empty');
   if(speed>0.3)return this.reject(cmd,ERR.ILLEGAL_STATE,'no grasp while moving');
   if(!this.world)return this.reject(cmd,ERR.ILLEGAL_STATE,'no world');
   const d=this.cubeDistance();
   if(d>1.0){this.task.farRejects++;return this.reject(cmd,ERR.FAR_GRASP,'far grasp '+d.toFixed(2)+'m >1.00, gripper stays open');}
   this.task.graspAttempts++;a.gripperTarget=1;this.gripperDeadline=this.now()+1500;
   if(d<=0.6){a.holding=true;this.world.cube.held=true;this.world.cube.falling=false;return this.ok(cmd,'grasped d='+d.toFixed(2));}
   a.holding=false;this.task.emptyGrasps++;return{ok:true,code:ERR.EMPTY_GRASP,detail:'empty grasp d='+d.toFixed(2)+' holding=false'};
  }
  if(action==='open'){
   if(a.gripperTarget<0.5&&!a.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'nothing to release');
   if(a.holding&&speed>0.5)return this.reject(cmd,ERR.ILLEGAL_STATE,'no release while moving');
   a.gripperTarget=0;this.gripperDeadline=this.now()+1500;
   if(a.holding){a.holding=false;const c=this.world.cube;c.held=false;c.falling=true;this.task.releases++;
    const dz=this.world.dropZone,pd=Math.hypot(c.x-dz.x,c.z-dz.z);
    this.task.lastPlacement={dist:pd,inside:pd<=dz.r};
    if(pd<=dz.r){this.task.complete=true;this.task.finishedMs=this.task.startedAt?this.now()-this.task.startedAt:0;
      return this.ok(cmd,'placement PASS dist='+pd.toFixed(2));}
    return{ok:true,code:0,detail:'placement FAIL dist='+pd.toFixed(2)};}
   return this.ok(cmd,'gripper opened empty');
  }
  return this.reject(cmd,ERR.UNSUPPORTED,'unknown gripper action');
 }
 updateWorld(dt){if(!this.world)return;const c=this.world.cube,a=this.adapter;
  if(c.held&&a&&a.holding){const g=this.gripperWorld();if(g){c.x=g.x;c.z=g.z;c.y=Math.max(0.3,g.y-0.18);}}
  else if(c.falling){c.y-=4.5*dt;if(c.y<=0.3){c.y=0.3;c.falling=false;}}}
 switchTo(next){const cmd=command('SwitchCarrier',{},this.now());
  if(!next||!next.id)return this.reject(cmd,ERR.UNSUPPORTED,'no carrier');
  if(this.adapter&&next.id===this.adapter.id)return this.reject(cmd,ERR.ILLEGAL_STATE,'same carrier');
  if(this.state==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
  if(this.adapter&&this.adapter.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'holding, no switch');
  if(this.armPending()){this.freezeActuators();
    return this.reject(cmd,ERR.ILLEGAL_STATE,'arm moving, frozen, switch refused');}
  const old=this.adapter;
  if(old&&Math.abs(old.telemetry().actualSpeed)>0.15){this._stopAll('switch-refused');
    if(this.state==='ACTIVE')this.state='READY';
    return this.reject(cmd,ERR.ILLEGAL_STATE,'old carrier not stopped, stop issued');}
  if(old){old.apply({throttle:0,steer:0});old.cmd={throttle:0,steer:0};}
  this._initialized=true;this.adapter=next;this.cmd={throttle:0,steer:0};this.lastMoveAt=0;
  next.safeInitialize();this._newSession(next);
  if(next.fault){this.fault=fault(next.fault,'carrier fault');this.state='FAULT';}
  else if(this.estop){this.state='STOPPED';next.halted=true;}
  else this.state='OFFLINE';
  return this.ok(cmd,'switched to '+next.id+' state='+this.state);}
 inputLost(src){this._stopAll('input-lost');this.lastMoveAt=0;
  if(this.state==='ACTIVE')this.state='READY';return true;}
 injectFault(code,label){const cmd=command('InjectFault',{},this.now());
  if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'fault only READY/ACTIVE');
  this.fault=fault(code,label);this.state='FAULT';this._stopAll('fault');this.adapter.setFault(code);
  return this.ok(cmd,'FAULT latched');}
 // Link management: disconnect stops ALL actuators; reconnect starts a new
 // telemetry session and never auto-resumes; estop latch survives.
 onDisconnect(){this.connected=false;this._stopAll('disconnect');
  if(this.state==='ACTIVE')this.state='READY';}
 onReconnect(){this.connected=true;this._stopAll('reconnect');this._newSession(this.adapter);
  if(this.estop)this.state='STOPPED';
  else if(this.fault)this.state='FAULT';
  else if(this.state==='ACTIVE')this.state='READY';}
 // M03/M04/M06: only valid telemetry for current carrier+session, monotonic
 // seq, establishes the feedback condition for motion.
 onTelemetry(t){
  if(!this.connected||!this.adapter)return false;
  const v=validateTelemetry(t,{carrierId:this.adapter.id,sessionId:this.sessionId,now:this.now()});
  if(!v.ok)return false;
  if(t.seq<=this.lastSeq)return false;
  // Freshness anchored to SAMPLE time t.at (validated age<=500ms), not to
  // reception; receivedAt kept only for diagnostics.
  this.lastSeq=t.seq;this.lastTelemetryAt=t.at;this.lastTelemetryReceivedAt=this.now();this.lastTelemetry=t;
  this._checkActualStop(this.now());return true;}
 // Independent invariant monitor (M10 round2): counts safety invariant
 // breaches, separate from any test assertion failure.
 checkInvariants(){let bad=0;
  if((this.estop||this.fault||!this.connected)&&(this.cmd.throttle||this.cmd.steer))bad++;
  if(!this.canOperate()&&(this.cmd.throttle||this.cmd.steer))bad++;
  // Note: live cmd + aging telemetry is the watchdog's normal input,
  // not a violation; violation = live cmd while latched/disconnected.
  if(bad){this.violations+=bad;this._stopAll('invariant');}
  return bad;}
 tick(now=this.now()){
  this.checkInvariants();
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
  this._checkActualStop(now);
 }
 telemetry(){const a=this.adapter;const t=a?a.telemetry():{};
  return{state:this.state,carrierId:a?a.id:null,sessionId:this.sessionId,
   targetSpeed:this.targetSpeed(),actualSpeed:t.actualSpeed??0,contact:!!t.contact,
   holding:!!(a&&a.holding),estop:this.estop,fault:this.fault,connected:this.connected,
   telemetryFresh:this.telemetryFresh(),lastTelemetryAt:this.lastTelemetryAt,
   lastTelemetryReceivedAt:this.lastTelemetryReceivedAt,
   armDeadline:this.armDeadline,gripperDeadline:this.gripperDeadline,seenSize:this.seen.size,
   stopRecord:this.stopRecord,violations:this.violations,lastRejection:this.lastRejection};}
}
function isObjCmd(c){return c!==null&&typeof c==='object'&&!Array.isArray(c);}
module.exports={ControlCore,World,clamp,TELEMETRY_FRESH_MS,MOVE_TIMEOUT_MS,SEEN_CAPACITY,SEEN_RETENTION_MS};
