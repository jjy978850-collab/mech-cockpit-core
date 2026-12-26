'use strict';
// Node simulator adapter. Stop semantics (M07): normal stop = zero target,
// actual speed decays at brake decel; EStop (halted) = power cut, actual
// speed decays at emergency decel while arm/gripper freeze in place;
// fault = power cut at fault decel, arm/gripper freeze. Actual speed is
// never teleported to zero except collision contact.
const {capability,telemetry}=require('../core/protocol');
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
class SimCarrier{
 constructor(id,opts={}){this.id=id;this.kind=opts.kind||'node-sim';
  this.obstacles=opts.obstacles||[{x:0,z:8,r:1.2}];
  // V0.4 能力缺失型载体：capabilities 如实声明 arm/gripper/poses/
  // workspace/maxSpeed，中枢只读能力、不按 id 特判。
  this.capabilities=capability(id,{label:opts.label||id,maxSpeed:opts.maxSpeed||7.5,
   arm:opts.arm!==false,gripper:opts.gripper!==undefined?opts.gripper:opts.arm!==false,
   armRate:opts.armRate||1.5,actuator:opts.actuator||(opts.arm===false?'wheels':'arm'),
   poses:opts.poses||(opts.arm===false?['stow','cruise']:['stow','cruise','reach','grab']),
   workspace:opts.workspace!==undefined?opts.workspace:{reach:[0.8,2.6],height:[0.3,2.6],lateral:[-1.2,1.2]}});
  this.startX=opts.startX||0;this.startZ=opts.startZ??-12;this.startHeading=opts.startHeading||0;
  this.seq=0;this.sessionId=null;this.nowFn=null;this.safeInitialize();}
 safeInitialize(){this.x=this.startX;this.z=this.startZ;this.heading=this.startHeading;
  this.cmd={throttle:0,steer:0};
  this.actualSpeed=0;this.contact=false;this.holding=false;
  if(this.capabilities.arm){this.gripperTarget=0;this.gripper=0;
   this.armTarget={reach:1.2,height:2.3,lateral:0};this.armActual={...this.armTarget};}
  else{delete this.gripperTarget;delete this.gripper;delete this.armTarget;delete this.armActual;}
  this.halted=false;this.fault=null;this.pose=this.capabilities.poses[0];}
 apply(cmd){this.cmd={...cmd};}
 setArmPose(p){this.pose=p;}
 setFault(c){this.fault=c;} clearFault(){this.fault=null;}
 freezeActuators(){if(this.capabilities.arm){this.armTarget={...this.armActual};this.gripperTarget=this.gripper;}}
 // 姿态预设归载体适配器（能力声明），核心只按名查目标。
 poseTarget(pose){return{stow:{reach:1.2,height:2.3,lateral:0},
  cruise:{reach:1.5,height:1.9,lateral:0},reach:{reach:2.3,height:1.2,lateral:0},
  grab:{reach:2.0,height:0.45,lateral:0}}[pose]||null;}
 resetActuators(){this.holding=false;
  if(this.capabilities.arm){this.gripperTarget=0;this.gripper=0;
   this.armTarget={reach:1.2,height:2.3,lateral:0};}}
 step(dt){
  if(this.halted||this.fault){
   // Power cut: chassis decays (emergency 20 / fault 8 m/s^2), arm frozen.
   const decel=(this.halted?20:8)*dt;
   this.actualSpeed+=clamp(0-this.actualSpeed,-decel,decel);
   if(Math.abs(this.actualSpeed)<0.005)this.actualSpeed=0;
   this._integrate(dt);return;
  }
  const target=this.cmd.throttle*this.capabilities.maxSpeed;
  this.actualSpeed+=clamp(target-this.actualSpeed,-8*dt,5*dt);
  if(Math.abs(this.actualSpeed)<0.005&&target===0)this.actualSpeed=0;
  this.heading+=this.cmd.steer*0.9*dt*(this.actualSpeed>=0?1:-1);
  this._integrate(dt);
  if(this.capabilities.arm){
   for(const k of['reach','height','lateral'])
     this.armActual[k]+=clamp(this.armTarget[k]-this.armActual[k],-1.5*dt,1.5*dt);
   this.gripper+=clamp(this.gripperTarget-this.gripper,-3*dt,3*dt);}
 }
 _integrate(dt){
  let nx=this.x+Math.sin(this.heading)*this.actualSpeed*dt;
  let nz=this.z+Math.cos(this.heading)*this.actualSpeed*dt;
  this.contact=false;
  for(const o of this.obstacles){if(Math.hypot(nx-o.x,nz-o.z)<o.r+0.6){this.contact=true;nx=this.x;nz=this.z;this.actualSpeed=0;}}
  this.x=nx;this.z=nz;
 }
 telemetry(){const extra={carrierId:this.id,sessionId:this.sessionId,
   at:this.nowFn?this.nowFn():0,actualSpeed:this.actualSpeed,
   targetSpeed:this.cmd.throttle*this.capabilities.maxSpeed,
   contact:this.contact,stopAck:this.stopAckNonce??null,pose:this.pose};
  if(this.capabilities.arm){extra.gripper=this.gripper;extra.armActual={...this.armActual};}
  return telemetry(++this.seq,'sim',{x:this.x,z:this.z,heading:this.heading},this.holding,extra);}
}
if(require.main===module){
 const {ControlCore}=require('../core/control-core');
 const {installTransportPlugins}=require('../plugins/compose');
 const {command}=require('../core/protocol');
 let now=0;const core=new ControlCore({now:()=>now});
 const sim=new SimCarrier('R-02');core.attach(sim);
 const plugins=installTransportPlugins(core,undefined,{obstacles:sim.obstacles});
 core.onTelemetry(sim.telemetry());
 const send=(a,p={},ttl=1000)=>core.dispatchCommand(command(a,p,now,ttl));
 send('Enable');
 // V0.6 巡逻演示：插件给期望 Move，宿主经核心裁决下发。
 console.log('simulator demo: patrol 2 waypoints');
 console.log(send('StartPatrol',{waypoints:[{x:0,z:-4},{x:4,z:0}],speed:0.4}));
 for(let i=0;i<1200&&plugins.patrol.state.status==='running';i++){
  now+=50;core.tick(now); // 宿主契约：先 tick 终止检查，再读期望
  const mv=plugins.patrol.desiredMove();
  if(mv)send('Move',mv,300);
  sim.step(0.05);core.onTelemetry(sim.telemetry());}
 console.log('patrol',JSON.stringify(plugins.patrol.snapshot()),
  'pos',sim.x.toFixed(2),sim.z.toFixed(2));
 for(let i=0;i<40;i++){now+=50;sim.step(0.05);core.tick(now);core.onTelemetry(sim.telemetry());}
 console.log('stopped actual',sim.actualSpeed.toFixed(2));
}
// V0.4 第三种载体：巡检 R-03，无臂无夹爪、慢速、park/scan 姿态、无工作空间。
function surveyCarrier(){return new SimCarrier('R-03',{arm:false,gripper:false,
 maxSpeed:2.2,actuator:'gimbal',label:'R-03 survey',poses:['park','scan'],
 workspace:null,startX:8,startZ:-12,startHeading:0});}
module.exports={SimCarrier,surveyCarrier};
