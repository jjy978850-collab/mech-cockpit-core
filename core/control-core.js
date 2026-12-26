'use strict';
// Pure JS control core: no DOM/Three/WebXR. Adapter interface:
// {id,capabilities:{maxSpeed,arm,poses,workspace,actuator,label},apply(cmd),telemetry(),safeInitialize(),setFault(),clearFault(),resetManipulation(),x,z,heading,armActual,armTarget,gripperTarget,holding,halted,fault}
const {ERR,command,fault,event}=require('./protocol');
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
class World{constructor(){this.cubeStart={x:0,z:3};this.workZone={x:0,z:3,r:4.6};this.dropZone={x:0,z:-7,r:1.7};this.reset();}
 reset(){this.cube={x:0,y:0.3,z:3,held:false,falling:false};}}
class ControlCore{
 constructor(opts={}){this.now=opts.now||(()=>Date.now());this.onEvent=opts.onEvent||(()=>{});
  this.state='OFFLINE';this.adapter=null;this.fault=null;this.estop=false;this.cmd={throttle:0,steer:0};
  this.lastMoveAt=0;this.lastRejection=null;this.world=null;this.seen=new Set();this.lastSeq=-1;
  this.connected=true;this.lastTelemetryAt=0;this.violations=0;this.resetTask();}
 resetTask(){this.task={complete:false,startedAt:0,finishedMs:0,graspAttempts:0,emptyGrasps:0,farRejects:0,releases:0,lastPlacement:null};}
 attachWorld(w){this.world=w;}
 attach(a){this.adapter=a;this.state='OFFLINE';this.fault=null;this.estop=false;this.cmd={throttle:0,steer:0};a.safeInitialize();}
 canOperate(){return this.state==='READY'||this.state==='ACTIVE';}
 targetSpeed(){return this.canOperate()?this.cmd.throttle*(this.adapter?this.adapter.capabilities.maxSpeed:0):0;}
 _zero(){this.cmd={throttle:0,steer:0};if(this.adapter)this.adapter.apply(this.cmd);}
 reject(cmd,code,reason){this.lastRejection={type:cmd.action||cmd.type,code,reason,at:this.now()};this.onEvent(event('rejected',cmd.id,reason));return{ok:false,code,reason};}
 ok(cmd,detail){this.onEvent(event('accepted',cmd.id,detail));return{ok:true,code:0,detail};}
 // Protocol entry: dedup + expiry + disconnect gate. EStop/Reset always allowed through.
 dispatchCommand(cmd){
  if(!cmd||!cmd.action)return this.reject(cmd||{},ERR.ILLEGAL_STATE,'empty command');
  if(cmd.id&&this.seen.has(cmd.id))return this.reject(cmd,ERR.DUPLICATE,'duplicate command id');
  if(cmd.id)this.seen.add(cmd.id);
  const now=this.now();
  if(cmd.expiry!=null&&now>cmd.expiry&&cmd.action!=='EStop')return this.reject(cmd,ERR.EXPIRED,'expired command');
  if(!this.connected&&!['EStop','Reset'].includes(cmd.action))return this.reject(cmd,ERR.DISCONNECTED,'disconnected');
  return this._dispatch(cmd.action,cmd.params||{},cmd);
 }
 // Legacy intent entry (Web page compatibility)
 dispatch(intent){const c=command(intent.type,intent,this.now(),intent.ttlMs??300);c.params=intent;return this.dispatchCommand(c).ok;}
 _dispatch(type,p,cmd){
  const s=this.state,a=this.adapter;
  switch(type){
   case 'Enable':
    if(s==='STOPPED'||this.estop)return this.reject(cmd,ERR.LATCHED,'estop latched');
    if(s==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
    if(s!=='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'Enable only OFFLINE->READY');
    this.state='READY';this._zero();if(!this.task.startedAt)this.task.startedAt=this.now();return this.ok(cmd,'READY');
   case 'Disable':
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched, no bypass');
    if(s==='OFFLINE')return this.reject(cmd,ERR.ILLEGAL_STATE,'already OFFLINE');
    this._zero();this.state='OFFLINE';return this.ok(cmd,'OFFLINE');
   case 'Stop':
    if(s==='ACTIVE'||s==='READY'){this._zero();this.state='READY';return this.ok(cmd,'READY');}
    return this.reject(cmd,ERR.ILLEGAL_STATE,'cannot Stop in '+s);
   case 'EStop':
    if(s==='STOPPED')return this.reject(cmd,ERR.LATCHED,'already latched');
    this.estop=true;this.state='STOPPED';this._zero();if(a)a.halted=true;return this.ok(cmd,'STOPPED latched, holding preserved');
   case 'Reset':
    if(s!=='FAULT'&&s!=='STOPPED')return this.reject(cmd,ERR.ILLEGAL_STATE,'nothing latched');
    if(a&&Math.abs(a.telemetry().actualSpeed)>0.15)return this.reject(cmd,ERR.ILLEGAL_STATE,'not stopped');
    if(a){a.clearFault();a.halted=false;}this.fault=null;this.estop=false;this._zero();this.state='OFFLINE';return this.ok(cmd,'OFFLINE, re-Enable required');
   case 'Move':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'Move rejected in '+s);
    if(!isFinite(p.throttle)||!isFinite(p.steer))return this.reject(cmd,ERR.ILLEGAL_STATE,'non-finite');
    this.cmd={throttle:clamp(p.throttle,-0.55,1),steer:clamp(p.steer,-1,1)};
    this.lastMoveAt=this.now();a.apply(this.cmd);
    this.state=(Math.abs(this.cmd.throttle)>0.02||Math.abs(this.cmd.steer)>0.02)?'ACTIVE':'READY';
    return this.ok(cmd,'move');}
   case 'SetArmPose':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'pose rejected in '+s);
    const cap=a.capabilities;
    if(!cap.poses.includes(p.pose))return this.reject(cmd,ERR.UNSUPPORTED,a.id+' unsupported pose '+p.pose);
    if(cap.arm){const preset={stow:{reach:1.2,height:2.3,lateral:0},cruise:{reach:1.5,height:1.9,lateral:0},reach:{reach:2.3,height:1.2,lateral:0},grab:{reach:2.0,height:0.45,lateral:0}}[p.pose];
      return this._dispatch('SetArmTarget',{target:preset},cmd);}
    if(a.setArmPose)a.setArmPose(p.pose);return this.ok(cmd,'pose');}
   case 'SetArmTarget':{
    if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'arm rejected in '+s);
    if(!a.capabilities.arm)return this.reject(cmd,ERR.UNSUPPORTED,a.id+' no arm');
    const t=p.target||{},ws=a.capabilities.workspace;
    if(![t.reach,t.height,t.lateral].every(isFinite))return this.reject(cmd,ERR.ILLEGAL_STATE,'non-finite target');
    if(t.reach<ws.reach[0]||t.reach>ws.reach[1]||t.height<ws.height[0]||t.height>ws.height[1]||t.lateral<ws.lateral[0]||t.lateral>ws.lateral[1])
      return this.reject(cmd,ERR.OUT_OF_WORKSPACE,'target outside workspace, unchanged');
    a.armTarget={...t};return this.ok(cmd,'arm target');}
   case 'Gripper':return this._gripper(p.action,cmd);
   case 'ResetTask':
    if(s==='STOPPED'||s==='FAULT')return this.reject(cmd,ERR.LATCHED,'latched');
    if(a&&Math.abs(a.telemetry().actualSpeed)>0.15)return this.reject(cmd,ERR.ILLEGAL_STATE,'not stopped');
    if(this.world)this.world.reset();if(a)a.resetManipulation();this.resetTask();return this.ok(cmd,'task reset');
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
  const speed=Math.abs(a.telemetry().actualSpeed);
  if(action==='close'){
   if(a.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'already holding');
   if(a.gripperTarget>0.5)return this.reject(cmd,ERR.ILLEGAL_STATE,'gripper already closed empty');
   if(speed>0.3)return this.reject(cmd,ERR.ILLEGAL_STATE,'no grasp while moving');
   if(!this.world)return this.reject(cmd,ERR.ILLEGAL_STATE,'no world');
   const d=this.cubeDistance();
   if(d>1.0){this.task.farRejects++;return this.reject(cmd,ERR.FAR_GRASP,'far grasp '+d.toFixed(2)+'m >1.00, gripper stays open');}
   this.task.graspAttempts++;a.gripperTarget=1;
   if(d<=0.6){a.holding=true;this.world.cube.held=true;this.world.cube.falling=false;return this.ok(cmd,'grasped d='+d.toFixed(2));}
   a.holding=false;this.task.emptyGrasps++;return{ok:true,code:ERR.EMPTY_GRASP,detail:'empty grasp d='+d.toFixed(2)+' holding=false'};
  }
  if(action==='open'){
   if(a.gripperTarget<0.5&&!a.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'nothing to release');
   if(a.holding&&speed>0.5)return this.reject(cmd,ERR.ILLEGAL_STATE,'no release while moving');
   a.gripperTarget=0;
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
  if(!next)return this.reject(cmd,ERR.UNSUPPORTED,'no carrier');
  if(this.adapter&&next.id===this.adapter.id)return this.reject(cmd,ERR.ILLEGAL_STATE,'same carrier');
  if(this.state==='FAULT'||this.fault)return this.reject(cmd,ERR.LATCHED,'fault latched');
  if(this.adapter&&this.adapter.holding)return this.reject(cmd,ERR.ILLEGAL_STATE,'holding, no switch');
  const old=this.adapter;
  if(old&&Math.abs(old.telemetry().actualSpeed)>0.15){this._zero();if(this.state==='ACTIVE')this.state='READY';
    return this.reject(cmd,ERR.ILLEGAL_STATE,'old carrier not stopped, stop issued');}
  if(old){old.apply({throttle:0,steer:0});old.cmd={throttle:0,steer:0};}
  this.adapter=next;this.cmd={throttle:0,steer:0};this.lastMoveAt=0;next.safeInitialize();
  if(next.fault){this.fault=fault(next.fault,'carrier fault');this.state='FAULT';}
  else if(this.estop){this.state='STOPPED';}
  else this.state='OFFLINE';
  return this.ok(cmd,'switched to '+next.id+' state='+this.state);}
 inputLost(src){this._zero();this.lastMoveAt=0;if(this.state==='ACTIVE')this.state='READY';return true;}
 injectFault(code,label){const cmd=command('InjectFault',{},this.now());
  if(!this.canOperate())return this.reject(cmd,ERR.ILLEGAL_STATE,'fault only READY/ACTIVE');
  this.fault=fault(code,label);this.state='FAULT';this._zero();this.adapter.setFault(code);return this.ok(cmd,'FAULT latched');}
 // Link management (V0.3): disconnect stops; reconnect never auto-resumes; estop latch survives.
 onDisconnect(){this.connected=false;this._zero();if(this.state==='ACTIVE')this.state='READY';}
 onReconnect(){this.connected=true;this._zero();if(this.estop)this.state='STOPPED';
   else if(this.state==='ACTIVE')this.state='READY'; /* no auto motion: cmd stays zero, fresh Move required */}
 onTelemetry(t){ // returns false for stale/out-of-order
  if(t.seq<=this.lastSeq)return false;
  this.lastSeq=t.seq;this.lastTelemetryAt=this.now();this.lastTelemetry=t;return true;}
 tick(now=this.now()){
  if(!this.canOperate()&&(this.cmd.throttle||this.cmd.steer))this._zero();
  if(this.canOperate()&&(this.cmd.throttle||this.cmd.steer)&&now-this.lastMoveAt>300){
    this._zero();this.state='READY';}
  // telemetry watchdog: >500ms stale while moving -> stop
  if(this.canOperate()&&(this.cmd.throttle||this.cmd.steer)&&this.lastTelemetryAt&&now-this.lastTelemetryAt>500){
    this._zero();this.state='READY';}
 }
 telemetry(){const a=this.adapter;const t=a?a.telemetry():{};
  return{state:this.state,carrierId:a?a.id:null,targetSpeed:this.targetSpeed(),
   actualSpeed:t.actualSpeed??0,contact:!!t.contact,holding:!!(a&&a.holding),
   estop:this.estop,fault:this.fault,connected:this.connected,lastRejection:this.lastRejection};}
}
module.exports={ControlCore,World,clamp};
