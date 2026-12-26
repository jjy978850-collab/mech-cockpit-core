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
  this.capabilities=capability(id,{label:id,maxSpeed:opts.maxSpeed||7.5,arm:opts.arm!==false,
   armRate:1.5,actuator:opts.arm===false?'wheels':'arm',
   poses:opts.arm===false?['stow','cruise']:['stow','cruise','reach','grab'],
   workspace:{reach:[0.8,2.6],height:[0.3,2.6],lateral:[-1.2,1.2]}});
  this.seq=0;this.sessionId=null;this.nowFn=null;this.safeInitialize();}
 safeInitialize(){this.x=0;this.z=-12;this.heading=0;this.cmd={throttle:0,steer:0};
  this.actualSpeed=0;this.contact=false;this.holding=false;this.gripperTarget=0;this.gripper=0;
  this.armTarget={reach:1.2,height:2.3,lateral:0};this.armActual={...this.armTarget};
  this.halted=false;this.fault=null;this.pose='stow';}
 apply(cmd){this.cmd={...cmd};}
 setArmPose(p){this.pose=p;}
 setFault(c){this.fault=c;} clearFault(){this.fault=null;}
 freezeActuators(){this.armTarget={...this.armActual};this.gripperTarget=this.gripper;}
 resetManipulation(){this.holding=false;this.gripperTarget=0;this.gripper=0;
  this.armTarget={reach:1.2,height:2.3,lateral:0};}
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
  for(const k of['reach','height','lateral'])
    this.armActual[k]+=clamp(this.armTarget[k]-this.armActual[k],-1.5*dt,1.5*dt);
  this.gripper+=clamp(this.gripperTarget-this.gripper,-3*dt,3*dt);
 }
 _integrate(dt){
  let nx=this.x+Math.sin(this.heading)*this.actualSpeed*dt;
  let nz=this.z+Math.cos(this.heading)*this.actualSpeed*dt;
  this.contact=false;
  for(const o of this.obstacles){if(Math.hypot(nx-o.x,nz-o.z)<o.r+0.6){this.contact=true;nx=this.x;nz=this.z;this.actualSpeed=0;}}
  this.x=nx;this.z=nz;
 }
 telemetry(){return telemetry(++this.seq,'sim',{x:this.x,z:this.z,heading:this.heading},this.holding,
  {carrierId:this.id,sessionId:this.sessionId,at:this.nowFn?this.nowFn():0,
   actualSpeed:this.actualSpeed,targetSpeed:this.cmd.throttle*this.capabilities.maxSpeed,
   contact:this.contact,gripper:this.gripper,armActual:{...this.armActual},
   stopAck:this.stopAckNonce??null});}
}
if(require.main===module){
 const {ControlCore,World}=require('../core/control-core');
 const {command}=require('../core/protocol');
 let now=0;const core=new ControlCore({now:()=>now});
 const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
 core.onTelemetry(sim.telemetry());
 const send=(a,p={},ttl=1000)=>core.dispatchCommand(command(a,p,now,ttl));
 send('Enable');
 console.log('simulator demo: drive forward 2s');
 for(let i=0;i<40;i++){now+=50;send('Move',{throttle:0.6,steer:0});sim.step(0.05);core.tick(now);core.updateWorld(0.05);core.onTelemetry(sim.telemetry());}
 console.log(JSON.stringify(core.telemetry()),'pos',sim.x.toFixed(2),sim.z.toFixed(2));
 send('Stop');for(let i=0;i<20;i++){now+=50;sim.step(0.05);core.tick(now);core.onTelemetry(sim.telemetry());}
 console.log('stopped actual',sim.actualSpeed.toFixed(2),'stopRecord',JSON.stringify(core.stopRecord));
}
module.exports={SimCarrier};
