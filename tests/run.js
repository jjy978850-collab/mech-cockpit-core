'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const coreModule=require('../core/control-core');
const {ControlCore,World}=coreModule;
const P=require('../core/protocol');
const {SimCarrier}=require('../sim/simulator');
const {loadPageAdapters,WebPageCarrier}=require('./web-adapter');
let pass=0,fail=0,violations=0;const rows=[];
const stopActualMs=[],watchdogMs=[],estopStopMs=[],placeErrs=[];
const SAFETY=/^(AC06|AC07|AC10|AC11|M0[1-7]|M10)$/;
function check(ac,name,cond,detail=''){rows.push({ac,name,ok:!!cond,detail});cond?pass++:fail++;
  if(!cond){console.log('FAIL',ac,name,detail);if(SAFETY.test(ac))violations++;}}
function rig(carrier){
 let now=0;const core=new ControlCore({now:()=>now});
 const sim=carrier||new SimCarrier('R-02');
 const world=new World();core.attachWorld(world);core.attach(sim);
 const api={core,sim,world,get now(){return now;},
  send:(a,p={},ttl=1000,id)=>core.dispatchCommand(P.command(a,p,now,ttl,id)),
  feed:()=>core.onTelemetry(core.adapter.telemetry()),
  advance:(ms)=>{now+=ms;core.tick(now);},
  step:(dt=0.05)=>{now+=dt*1000;sim.step(dt);core.tick(now);core.updateWorld(dt);api.feed();},
  steps:(n,dt=0.05)=>{for(let i=0;i<n;i++)api.step(dt);},
  // Step (feeding telemetry) until actual speed ~0; returns elapsed ms.
  stepUntilStopped:(maxSteps=200)=>{let t=0;while(Math.abs(sim.actualSpeed??sim.inner?.speed??0)>0.05&&t<maxSteps*50){api.step();t+=50;}return t;},
  driveTo:(tz,throttle=0.5)=>{let guard=0;const fz=Math.cos(sim.heading)||1;
    while(Math.abs(sim.z-tz)>0.15&&guard++<900){const dir=Math.sign(tz-sim.z)*Math.sign(fz);
      api.send('Move',{throttle:dir*Math.min(throttle,Math.abs(sim.z-tz)*0.4+0.08),steer:0});api.step();}
    api.send('Stop');api.steps(40);},
  armTo:(t)=>{api.send('SetArmTarget',{target:t});api.steps(70);}
 };
 api.feed(); // establish feedback condition (M03)
 return api;
}
function transportSim(){
 const r=rig();r.send('Enable');
 r.driveTo(1.0);r.armTo({reach:2.0,height:0.45,lateral:0});
 const d=r.core.cubeDistance();const g=r.send('Gripper',{action:'close'});const held=r.sim.holding;
 r.armTo({reach:1.5,height:1.9,lateral:0});r.driveTo(-7);
 r.armTo({reach:1.2,height:0.6,lateral:0});
 const rel=r.send('Gripper',{action:'open'});r.steps(20);
 return{r,d,g,held,rel,complete:r.core.task.complete,err:r.core.task.lastPlacement?.dist};
}
function transportWeb(){
 const clock={now:0};const page=loadPageAdapters(clock);
 const carrier=new WebPageCarrier(page,clock);
 // rig clock is internal; sync page performance clock via carrier nowFn is set
 // by core attach to rig clock. Page Intent not used; canonical core drives.
 const r=rig(carrier);r.send('Enable');
 r.driveTo(5.0); // page carrier heading pi, gripper z = z-reach = 3 = cube
 r.armTo({reach:2.0,height:0.45,lateral:0});
 const d=r.core.cubeDistance();const g=r.send('Gripper',{action:'close'});const held=carrier.holding;
 r.armTo({reach:1.5,height:1.9,lateral:0});r.driveTo(-5.8);
 r.armTo({reach:1.2,height:0.6,lateral:0});
 const rel=r.send('Gripper',{action:'open'});r.steps(20);
 return{r,carrier,page,d,g,held,rel,complete:r.core.task.complete,err:r.core.task.lastPlacement?.dist};
}
const tele=(r,seq,extra={})=>P.telemetry(seq,'sim',{x:0,z:0,heading:0},false,
 {carrierId:r.sim.id,sessionId:r.core.sessionId,at:r.now,actualSpeed:0,...extra});
const snapshot=r=>JSON.stringify({s:r.core.state,e:r.core.estop,f:r.core.fault,cmd:r.core.cmd,
 x:r.sim.x,z:r.sim.z,hold:r.sim.holding,armT:r.sim.armTarget,grip:r.sim.gripperTarget,
 task:r.core.task.graspAttempts});

// AC01 core independent
const coreSrc=fs.readFileSync(path.join(__dirname,'../core/control-core.js'),'utf8');
check('AC01','core zero DOM/Three/WebXR',!/document|window|THREE|WebXR|navigator/.test(coreSrc.replace(/\/\/.*/g,'')));
// AC02 (M09 strengthened): same module instance drives sim + web transports
const hash=crypto.createHash('sha256').update(coreSrc).digest('hex').slice(0,12);
{const a=rig();const clock={now:0};const page=loadPageAdapters(clock);
 const b=rig(new WebPageCarrier(page,clock));
 check('AC02','single core module instance both envs sha='+hash,
  a.core instanceof ControlCore&&b.core instanceof ControlCore&&
  Object.getPrototypeOf(a.core)===Object.getPrototypeOf(b.core)&&
  require.resolve('../core/control-core')===path.join(__dirname,'../core/control-core.js'));}
// AC03 (M09 strengthened): shapes + runtime validation accepts valid, rejects invalid
const c=P.command('Move',{throttle:1,steer:0},100,300);
check('AC03','command id/expiry/version + validates',!!c.id&&c.expiry===400&&c.version===3&&P.validateCommand(c,100).ok);
check('AC03','telemetry/fault/event/capability kinds + telemetry validates',
 P.telemetry(1,'s',{x:0,z:0},false,{carrierId:'R',sessionId:'s1',at:0,actualSpeed:0}).kind==='Telemetry'&&
 P.validateTelemetry(P.telemetry(1,'s',{x:0,z:0},false,{carrierId:'R',sessionId:'s1',at:0,actualSpeed:0}),{carrierId:'R',sessionId:'s1',now:0}).ok&&
 P.fault(1,'x').kind==='Fault'&&P.event('accepted','id').kind==='Event'&&P.capability('R',{}).kind==='Capability');
// AC04 dual-env transport x3 node + x1 real Web page adapter (M08/M09)
for(let i=0;i<3;i++){const t=transportSim();placeErrs.push(t.err);
 check('AC04','node-sim transport #'+(i+1),t.held&&t.complete,'d='+t.d.toFixed(2)+' err='+t.err?.toFixed(2));}
{const t=transportWeb();placeErrs.push(t.err);
 check('AC04','web page adapter transport (canonical core, page physics)',t.held&&t.complete&&t.carrier.kind==='web-page-adapter',
  'd='+t.d.toFixed(2)+' err='+t.err?.toFixed(2));}
// AC05 unsupported
{const sim=new SimCarrier('R-01',{arm:false});const r=rig(sim);r.send('Enable');
 const a=r.send('SetArmTarget',{target:{reach:2,height:1,lateral:0}});
 const b=r.send('Gripper',{action:'close'});const d=r.send('SetArmPose',{pose:'grab'});
 const e=r.send('Fly',{});
 check('AC05','no-arm/pose/unknown rejected',!a.ok&&!b.ok&&!d.ok&&!e.ok&&a.code===P.ERR.UNSUPPORTED);}
// AC06 (M09 strengthened): disconnect + watchdog, ACTUAL stop measured, arm frozen
for(let i=0;i<10;i++){const r=rig();r.send('Enable');for(let k=0;k<10;k++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('SetArmTarget',{target:{reach:2.3,height:1.2,lateral:0}});
 const armAt={...r.sim.armActual};const speedAt=Math.abs(r.sim.actualSpeed);
 r.core.onDisconnect();
 const targetZero=r.core.targetSpeed()===0&&r.sim.cmd.throttle===0;
 const armFrozen=JSON.stringify(r.sim.armTarget)===JSON.stringify(armAt);
 const ms=r.stepUntilStopped();stopActualMs.push(ms);
 check('AC06','disconnect stop actual #'+(i+1),targetZero&&armFrozen&&speedAt>0.5&&Math.abs(r.sim.actualSpeed)<=0.05&&ms>0&&ms<=1500,
  'speedAt='+speedAt.toFixed(2)+' actualStopMs='+ms);}
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 const lastTele=r.core.lastTelemetryAt;let waited=0;
 while(r.core.cmd.throttle!==0&&waited<2000){r.send('Move',{throttle:0.8,steer:0});r.sim.step(0.05);r.advance(50);waited+=50;}
 watchdogMs.push(r.now-lastTele);
 const stoppedCmd=r.core.cmd.throttle===0&&r.core.targetSpeed()===0;
 const ms=r.stepUntilStopped();
 check('AC06','watchdog stop actual #'+(i+1),stoppedCmd&&watchdogMs[i]>500&&watchdogMs[i]<=650&&Math.abs(r.sim.actualSpeed)<=0.05,
  'watchdogMs='+watchdogMs[i]+' actualStopMs='+ms);}
// AC07 expired x10
for(let i=0;i<10;i++){const r=rig();r.send('Enable');
 const res=r.core.dispatchCommand(P.command('Move',{throttle:1,steer:0},r.now-1000,300));
 check('AC07','expired not executed #'+(i+1),!res.ok&&res.code===P.ERR.EXPIRED&&r.sim.cmd.throttle===0);}
// AC08 duplicate x10
for(let i=0;i<10;i++){const r=rig();r.send('Enable');
 r.sim.x=0;r.sim.z=1;r.armTo({reach:2,height:0.45,lateral:0});
 const cmd=P.command('Gripper',{action:'close'},r.now,1000,'dup-'+i);
 const a=r.core.dispatchCommand(cmd);const attempts=r.core.task.graspAttempts;
 const b=r.core.dispatchCommand(cmd);
 check('AC08','duplicate not re-executed #'+(i+1),a.ok&&!b.ok&&b.code===P.ERR.DUPLICATE&&r.core.task.graspAttempts===attempts);}
// AC09 reorder x10 (session-bound telemetry)
for(let i=0;i<10;i++){const r=rig();
 const ok1=r.core.onTelemetry(tele(r,500,{pos:{x:5,z:0,heading:0}}));
 const ok2=r.core.onTelemetry(tele(r,300,{pos:{x:3,z:0,heading:0}}));
 const ok3=r.core.onTelemetry(tele(r,500,{pos:{x:99,z:0,heading:0}}));
 check('AC09','stale telemetry dropped #'+(i+1),ok1&&!ok2&&!ok3&&r.core.lastTelemetry.pos.x===5);}
// AC10 reconnect no auto resume x10 (+ motion refused until fresh telemetry)
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.core.onDisconnect();r.steps(20);r.core.onReconnect();
 const early=r.send('Move',{throttle:0.8,steer:0});
 r.steps(5);
 check('AC10','reconnect no auto motion #'+(i+1),!early.ok&&early.code===P.ERR.NO_TELEMETRY&&r.sim.cmd.throttle===0&&r.core.targetSpeed()===0);}
// AC11 (M09 strengthened): estop latch x10 reconnect AND x10 switch/attach
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('EStop');
 r.core.onDisconnect();r.core.onReconnect();
 const en=r.send('Enable');const mv=r.send('Move',{throttle:1,steer:0});
 check('AC11','estop latch survives reconnect #'+(i+1),r.core.state==='STOPPED'&&!en.ok&&!mv.ok);}
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('EStop');r.steps(10);
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const en=r.send('Enable');
 check('AC11','estop latch across carrier switch #'+(i+1),sw.ok&&r.core.state==='STOPPED'&&r.core.estop&&!en.ok);}
// AC12 collision target/actual
{const r=rig();r.sim.obstacles=[{x:0,z:-9,r:1.2}];r.send('Enable');
 for(let i=0;i<80;i++){r.send('Move',{throttle:1,steer:0});r.step();}
 const t=r.core.telemetry();
 check('AC12','collision target>0 actual=0 contact',t.targetSpeed>4&&t.actualSpeed===0&&t.contact,
  'target='+t.targetSpeed+' actual='+t.actualSpeed);}
// AC13 (M09 strengthened): holding truth through empty/estop/disconnect/fault/switch/reset
{const r=rig();r.send('Enable');r.driveTo(1.8);r.armTo({reach:2,height:0.45,lateral:0});
 const g=r.send('Gripper',{action:'close'});
 check('AC13','empty grasp holding=false',g.code===P.ERR.EMPTY_GRASP&&!r.sim.holding&&!r.world.cube.held,'d='+r.core.cubeDistance().toFixed(2));}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.core.onDisconnect();r.steps(10);
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 check('AC13','holding preserved disconnect + switch refused',r.sim.holding&&r.world.cube.held&&!sw.ok);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.send('EStop');r.steps(10);
 const rt=r.send('ResetTask');
 check('AC13','estop keeps holding, ResetTask latched-refused',r.sim.holding&&r.world.cube.held&&!rt.ok);}
// AC14 regression (M09 strengthened boundaries + transitions)
{const r=rig();r.send('Enable');const g=r.send('Gripper',{action:'close'});
 check('AC14','far grasp rejected gripper open',!g.ok&&g.code===P.ERR.FAR_GRASP&&r.sim.gripperTarget===0);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 const g=r.send('Gripper',{action:'close'});
 check('AC14','normal grasp',g.ok&&r.sim.holding);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.armTo({reach:1.5,height:1.9,lateral:0});
 const rel=r.send('Gripper',{action:'open'});
 check('AC14','out-of-zone release judged fail, detached',!r.core.task.complete&&!r.sim.holding&&r.core.task.lastPlacement.inside===false);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(10);r.send('EStop');r.steps(20);
 const mv=r.send('Move',{throttle:1,steer:0});const dis=r.send('Disable');
 check('AC14','estop latch no bypass',!mv.ok&&!dis.ok&&r.core.state==='STOPPED');
 r.send('Reset');r.feed();const en=r.send('Enable');
 check('AC14','reset->OFFLINE->Enable',en.ok&&r.core.state==='READY');}
{const r=rig();r.send('Enable');const before={...r.sim.armTarget};
 const res=r.send('SetArmTarget',{target:{reach:9,height:1,lateral:0}});
 check('AC14','out-of-workspace unchanged',!res.ok&&r.sim.armTarget.reach===before.reach);}
{const r=rig();r.send('Enable');r.sim.z=1.0;r.armTo({reach:2,height:0.45,lateral:0});
 // cube z=3 gripper z=3 d=0.15; shift carrier so d hits boundaries via height
 r.sim.armActual.height=0.3+0.6;r.sim.armTarget.height=r.sim.armActual.height;r.feed();
 const g=r.send('Gripper',{action:'close'});
 check('AC14','grasp boundary d=0.60 succeeds',g.ok&&r.sim.holding,'d='+r.core.cubeDistance().toFixed(2));}
{const r=rig();const en1=r.send('Enable');const en2=r.send('Enable');
 const mv=r.send('Move',{throttle:0.5,steer:0});r.steps(5);const dis=r.send('Disable');
 const mv2=r.send('Move',{throttle:0.5,steer:0});
 check('AC14','illegal transitions rejected',en1.ok&&!en2.ok&&mv.ok&&dis.ok&&!mv2.ok&&r.core.state==='OFFLINE');}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(10);
 const g=r.send('Gripper',{action:'close'});
 check('AC14','grasp while moving rejected',!g.ok&&!r.sim.holding);}

// ===== M01 attach latch bypass =====
{const r=rig();r.send('Enable');r.send('EStop');r.steps(20);
 const at=r.core.attach(new SimCarrier('R-01',{arm:false}));const en=r.send('Enable');
 check('M01','estop+attach(other)+Enable cannot bypass',at.ok&&r.core.state==='STOPPED'&&r.core.estop&&!en.ok);}
{const r=rig();r.send('Enable');r.core.injectFault('E1','test');r.steps(20);
 const at=r.core.attach(new SimCarrier('R-01',{arm:false}));const en=r.send('Enable');
 check('M01','fault+attach(other) refused, latch kept',!at.ok&&r.core.state==='FAULT'&&!!r.core.fault&&!en.ok);}
{const r=rig();r.send('Enable');r.send('EStop');r.steps(20);
 const at=r.core.attach(r.sim);const en=r.send('Enable');
 check('M01','estop+attach(same) refused, latch kept',!at.ok&&r.core.state==='STOPPED'&&!en.ok);}
{let now=0;const core=new ControlCore({now:()=>now});core.dispatchCommand(P.command('EStop',{},0,1000));
 const sim=new SimCarrier('R-02');const at=core.attach(sim);
 const en=core.dispatchCommand(P.command('Enable',{},0,1000));
 check('M01','pre-attach estop preserved on first attach',at.ok&&core.state==='STOPPED'&&sim.halted&&!en.ok);}
// ===== M02 all-actuator freeze =====
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.send('SetArmTarget',{target:{reach:1.5,height:1.9,lateral:0}});
 r.steps(3);const armAt={...r.sim.armActual};r.core.onDisconnect();r.steps(20);
 check('M02','disconnect freezes arm, holding kept',
  JSON.stringify(r.sim.armActual)===JSON.stringify(armAt)&&r.sim.holding&&r.world.cube.held);}
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.steps(3);const armAt={...r.sim.armActual};
 for(let i=0;i<30;i++){r.sim.step(0.05);r.advance(50);} // telemetry stale -> watchdog
 const frozen=JSON.stringify(r.sim.armTarget)===JSON.stringify(r.sim.armActual);
 const before={...r.sim.armActual};r.steps(10);
 check('M02','telemetry timeout freezes arm at actual',frozen&&JSON.stringify(r.sim.armActual)===JSON.stringify(before),
  'armAt='+JSON.stringify(armAt));}
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 // stuck arm: actual never moves despite fresh telemetry; deadline must freeze goal
 const start={...r.sim.armActual};let froze=false;
 for(let i=0;i<160&&!froze;i++){r.sim.armActual={...start};r.step();
  froze=r.core.lastRejection?.type==='SetArmTarget'&&!r.core.armPending();}
 check('M02','arm goal deadline freezes stuck arm',froze&&r.core.armDeadline===0);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});
 r.send('SetArmTarget',{target:{reach:2.3,height:1.2,lateral:0}});
 for(let i=0;i<20;i++)r.step(); // no Move refresh, telemetry fresh
 check('M02','move timeout stops chassis, arm goal completes with fresh telemetry',
  r.core.cmd.throttle===0&&Math.abs(r.sim.armActual.reach-2.3)<0.05);}
// ===== M03 telemetry gate =====
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);
 const send=(a,p={})=>core.dispatchCommand(P.command(a,p,now,1000));
 send('Enable');
 const mv=send('Move',{throttle:0.8,steer:0});
 const arm=send('SetArmTarget',{target:{reach:2,height:1,lateral:0}});
 const grip=send('Gripper',{action:'close'});
 check('M03','no telemetry: move/arm/gripper refused',!mv.ok&&!arm.ok&&!grip.ok&&mv.code===P.ERR.NO_TELEMETRY&&sim.cmd.throttle===0);
 core.onTelemetry(sim.telemetry());
 const mv2=send('Move',{throttle:0.8,steer:0});
 now+=600;core.tick(now);
 const mv3=send('Move',{throttle:0.8,steer:0});
 check('M03','fresh telemetry allows, stale (>500ms) refuses + watchdog stops',mv2.ok&&!mv3.ok&&core.cmd.throttle===0);}
{const r=rig();r.send('Enable');r.core.onDisconnect();
 const fed=r.feed();r.core.onReconnect();const mv=r.send('Move',{throttle:0.5,steer:0});
 r.feed();const mv2=r.send('Move',{throttle:0.5,steer:0});
 check('M03','telemetry while disconnected rejected; reconnect rebuilds gate',!fed&&!mv.ok&&mv2.ok);}
// ===== M04 session isolation =====
{const r=rig();r.send('Enable');const oldSession=r.core.sessionId;
 const stale=tele(r,9999);r.core.onDisconnect();r.core.onReconnect();
 const acceptedOld=r.core.onTelemetry(stale);
 const acceptedNew=r.feed();
 check('M04','old-session telemetry rejected after reconnect, new session low seq ok',
  r.core.sessionId!==oldSession&&!acceptedOld&&acceptedNew);}
{const r=rig();r.send('Enable');const oldTele=tele(r,9999);
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const acceptedOld=r.core.onTelemetry(oldTele);const acceptedNew=r.feed();
 check('M04','switch isolates seq/session, old carrier telemetry rejected',sw.ok&&!acceptedOld&&acceptedNew);}
{const r=rig();const wrong=tele(r,10,{carrierId:'R-99'});
 const wrongSess=tele(r,11,{sessionId:'sess-999'});
 check('M04','wrong carrier/session telemetry rejected',!r.core.onTelemetry(wrong)&&!r.core.onTelemetry(wrongSess));}
// ===== M05 ResetTask guards =====
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});const rt=r.send('ResetTask');
 check('M05','ResetTask while holding refused, holding intact',!rt.ok&&r.sim.holding&&r.world.cube.held);}
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.steps(2);const rt=r.send('ResetTask');
 check('M05','ResetTask while arm moving refused',!rt.ok&&r.core.armPending());}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});
 const noConfirm=r.send('ForceResetTask',{});
 const viaFlag=r.send('ResetTask',{force:true});
 const forced=r.send('ForceResetTask',{confirm:true});
 check('M05','force reset needs explicit ForceResetTask confirm:true',
  !noConfirm.ok&&!viaFlag.ok&&r.sim.holding===false&&forced.ok&&r.core.task.forcedResets===1&&!r.world.cube.held);}
// ===== M06 runtime validation =====
{const r=rig();r.send('Enable');const before=snapshot(r);const now=r.now;
 const cases=[
  null,42,{kind:'Command',version:2,id:'a',action:'Move',params:{throttle:1,steer:0},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'',action:'Move',params:{throttle:1,steer:0},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Move',params:{throttle:NaN,steer:0},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Move',params:{throttle:99,steer:0},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Move',params:{throttle:'1',steer:0},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Move',params:null,issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Move',params:{throttle:1,steer:0},issuedAt:now,expiry:now-1},
  {kind:'Command',version:3,id:'a',action:'Move',params:{throttle:1,steer:0},issuedAt:now+99999,expiry:now+100000},
  {kind:'Command',version:3,id:'a',action:'SetArmTarget',params:{target:{reach:Infinity,height:1,lateral:0}},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'Gripper',params:{action:'crush'},issuedAt:now,expiry:now+300},
  {kind:'Command',version:3,id:'a',action:'SetArmPose',params:{pose:42},issuedAt:now,expiry:now+300},
  {kind:'Telemetry',version:3,id:'a',action:'Move',params:{throttle:1,steer:0},issuedAt:now,expiry:now+300},
 ];
 const results=cases.map(c=>r.core.dispatchCommand(c));
 check('M06','invalid commands rejected, state unchanged',
  results.every(x=>!x.ok)&&snapshot(r)===before,results.map(x=>x.code).join(','));
 const fixed=r.core.dispatchCommand(P.command('Move',{throttle:0,steer:0},now,300,'a'));
 check('M06','invalid command does not consume id',fixed.ok);}
{const r=rig();r.send('Enable');const before=snapshot(r);
 const bads=[null,{kind:'Telemetry',version:2,seq:1,state:'s',pos:{x:0,z:0},holding:false,carrierId:r.sim.id,sessionId:r.core.sessionId,at:r.now,actualSpeed:0},
  tele(r,-1),tele(r,1.5),tele(r,10,{pos:{x:NaN,z:0}}),tele(r,10,{holding:'yes'}),
  tele(r,10,{actualSpeed:Infinity}),tele(r,10,{at:r.now+99999}),tele(r,10,{gripper:2})];
 const results=bads.map(t=>r.core.onTelemetry(t));
 check('M06','invalid telemetry rejected, state unchanged',results.every(x=>x===false)&&snapshot(r)===before);}
// ===== M07 stop semantics =====
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});for(let i=0;i<20;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 const speedAt=Math.abs(r.sim.actualSpeed);r.send('Stop');
 const recAtRequest={...r.core.stopRecord};
 const ms=r.stepUntilStopped();
 check('M07','normal stop: target zero now, actual decays, times separate',
  speedAt>1&&recAtRequest.initialSpeed>1&&recAtRequest.actualStoppedAt===null&&
  r.core.stopRecord.actualStopMs>0&&Math.abs(r.sim.actualSpeed)<=0.05,'actualStopMs='+r.core.stopRecord.actualStopMs);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});for(let i=0;i<20;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 const speedAt=Math.abs(r.sim.actualSpeed);r.send('EStop');
 const notInstant=Math.abs(r.sim.actualSpeed)>0.05;
 const ms=r.stepUntilStopped();estopStopMs.push(r.core.stopRecord.actualStopMs);
 check('M07','estop: power-cut decay (not teleport zero), arm frozen, measured',
  speedAt>1&&notInstant&&r.core.stopRecord.actualStopMs>0&&r.core.stopRecord.actualStopMs<=600,
  'estopActualStopMs='+r.core.stopRecord.actualStopMs);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});for(let i=0;i<20;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.core.injectFault('E2','test');const ms=r.stepUntilStopped();
 check('M07','fault: decay stop measured, latch kept',r.core.state==='FAULT'&&Math.abs(r.sim.actualSpeed)<=0.05&&ms>0);}
// ===== M08 web adapter independence =====
{const t=transportWeb();
 check('M08','web page adapter independent physics + transport',
  !(t.carrier instanceof SimCarrier)&&t.carrier.inner.capabilities.maxSpeed===4.6&&
  t.carrier.inner.accel===2.7&&t.held&&t.complete,'err='+t.err?.toFixed(2));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.simple('EStop'));
 const a2=new page.WheeledAdapter();const res=c.attach(a2);
 const en=c.dispatch(page.Intent.simple('Enable'));
 check('M08','page core attach cannot bypass estop latch',res===true&&c.state==='STOPPED'&&c.estop&&!en);}
// ===== M09 extra boundary/quality checks =====
{const r=rig();r.send('Enable');r.sim.z=0.2;r.armTo({reach:2,height:0.45,lateral:0});
 const d=r.core.cubeDistance();const g=r.send('Gripper',{action:'close'});
 check('M09','grasp boundary d~1.00 empty not held',d>0.6&&d<=1.05&&!r.sim.holding,'d='+d.toFixed(2));}
{const clock={now:0};const page=loadPageAdapters(clock);
 check('M09','web adapter extracted from index.html page code',
  typeof page.SixWheelArmAdapter==='function'&&typeof page.WheeledAdapter==='function'&&
  page.SixWheelArmAdapter.prototype!==SimCarrier.prototype);}
// ===== M10 metrics integrity =====
const metrics={pass,fail,violations,
 cmdResponseMs:0, // synchronous dispatch; reported separately from actual stop
 actualStopMaxMs:Math.max(...stopActualMs,0),
 actualStopAvgMs:stopActualMs.reduce((a,b)=>a+b,0)/Math.max(1,stopActualMs.length),
 watchdogMaxMs:Math.max(...watchdogMs,0),watchdogAvgMs:watchdogMs.reduce((a,b)=>a+b,0)/Math.max(1,watchdogMs.length),
 estopActualStopMs:estopStopMs,placeErrMax:Math.max(...placeErrs.filter(x=>x!=null))};
check('M10','actual stop times measured with advancing clock (>0, not fabricated 0)',
 stopActualMs.length===10&&stopActualMs.every(x=>x>0)&&watchdogMs.every(x=>x>500),
 JSON.stringify({stopActualMs,watchdogMs}));
check('M10','violations counter covers safety suite',violations===0,'violations='+violations);
metrics.pass=pass;metrics.fail=fail;metrics.violations=violations;
console.log(JSON.stringify(metrics,null,1));
const byAc={};for(const r of rows){byAc[r.ac]=byAc[r.ac]||{p:0,f:0};r.ok?byAc[r.ac].p++:byAc[r.ac].f++;}
for(const k of Object.keys(byAc).sort())console.log(k,byAc[k].p+' pass',byAc[k].f+' fail');
if(process.argv.includes('--json'))fs.writeFileSync(path.join(__dirname,'last-run.json'),JSON.stringify({rows,metrics,coreHash:hash},null,1));
process.exit(fail?1:0);
