'use strict';
// M08: real Web adapter evidence without a browser. Extracts the page's own
// Intent/plugin/adapter code from index.html (lines between the Intent layer
// marker and the Three.js presentation marker) and runs it in a vm sandbox
// with a controllable performance.now. The page's SixWheelArmAdapter (real
// page physics: accel 2.7, arm rate 1.05 m/s, maxSpeed 4.6, start z=13
// heading pi) is then driven by the SAME canonical core/control-core.js
// through a thin protocol wrapper (adds seq/session/carrierId/at). This is
// not a SimCarrier subclass and shares no physics code with the simulator.
const fs=require('fs'),path=require('path'),vm=require('vm');
function loadPageAdapters(clock){
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 const start=html.indexOf('var _intentSeq=0;');
 const end=html.indexOf('/* ---------------- 表现层');
 if(start<0||end<0||end<=start)throw new Error('page adapter markers not found');
 const src=html.slice(start,end);
 const sandbox={performance:{now:()=>clock.now},console};
 vm.createContext(sandbox);
 vm.runInContext(src+'\n;this.__exports={Intent,CubeWorld,ControlCore,WheeledAdapter,SixWheelArmAdapter,SurveyAdapter,ARM_POSES,installTransportPlugins,createCubeWorldPlugin,createManipulationPlugin,createTransportTaskPlugin,transportTaskInfo};',sandbox);
 return sandbox.__exports;
}
// Protocol wrapper around the page adapter for the canonical core.
class WebPageCarrier{
 constructor(page,clock){this.inner=new page.SixWheelArmAdapter();this.clock=clock;
  this.id=this.inner.id;this.kind='web-page-adapter';this.seq=0;this.sessionId=null;this.nowFn=null;
  this.capabilities={...this.inner.capabilities,armRate:1.05};}
 get x(){return this.inner.x;} get z(){return this.inner.z;} get heading(){return this.inner.heading;}
 get holding(){return this.inner.holding;} set holding(v){this.inner.holding=v;}
 get halted(){return this.inner.halted;} set halted(v){this.inner.halted=v;}
 get fault(){return this.inner.fault;}
 get armActual(){return this.inner.armActual;} get armTarget(){return this.inner.armTarget;}
 set armTarget(v){this.inner.armTarget=v;}
 get gripper(){return this.inner.gripper;} get gripperTarget(){return this.inner.gripperTarget;}
 set gripperTarget(v){this.inner.gripperTarget=v;}
 get cmd(){return this.inner.cmd;} set cmd(v){this.inner.cmd=v;}
 get stopAckNonce(){return this.inner.stopAckNonce;} set stopAckNonce(v){this.inner.stopAckNonce=v;}
 apply(cmd){this.inner.apply(cmd);}
 setArmPose(p){this.inner.setArmPose(p);}
 setFault(c){this.inner.setFault(c);} clearFault(){this.inner.clearFault();}
 safeInitialize(){this.inner.safeInitialize();}
 resetActuators(){this.inner.resetActuators();}
 poseTarget(p){return this.inner.poseTarget?this.inner.poseTarget(p):null;}
 freezeActuators(){this.inner.armTarget={...this.inner.armActual};this.inner.gripperTarget=this.inner.gripper;}
 step(dt){this.inner.step(dt,[]);}
 telemetry(){const t=this.inner.telemetry();
  return{kind:'Telemetry',version:3,seq:++this.seq,state:'web',
   pos:{x:t.x,z:t.z,heading:this.inner.heading},holding:this.inner.holding,
   carrierId:this.id,sessionId:this.sessionId,at:this.nowFn?this.nowFn():this.clock.now,
   actualSpeed:t.actualSpeed,targetSpeed:t.targetSpeed,contact:t.contact,
   gripper:this.inner.gripper,armActual:{...this.inner.armActual},
   stopAck:this.inner.stopAckNonce??null};}
}
module.exports={loadPageAdapters,WebPageCarrier};
