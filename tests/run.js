'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const coreModule=require('../core/control-core');
const {ControlCore,World}=coreModule;
const P=require('../core/protocol');
const {SimCarrier}=require('../sim/simulator');
const {loadPageAdapters,WebPageCarrier}=require('./web-adapter');
let pass=0,fail=0;const rows=[];
// M10 round2: violations come ONLY from cores' independent invariant
// monitor (registered cores), never from assertion failures.
const allCores=[];const cmdResponseMs=[];
const stopActualMs=[],watchdogMs=[],watchdogTotalMs=[],estopStopMs=[],placeErrs=[];
const actualStopByReason={disconnect:[],watchdog:[],estop:[],stop:[],fault:[]};
function check(ac,name,cond,detail='',env='node'){rows.push({ac,name,ok:!!cond,detail,env});cond?pass++:fail++;
  if(!cond)console.log('FAIL',ac,name,detail);}
function rig(carrier){
 let now=0;const core=new ControlCore({now:()=>now});allCores.push(core);
 const sim=carrier||new SimCarrier('R-02');
 const world=new World();core.attachWorld(world);core.attach(sim);
 const api={core,sim,world,get now(){return now;},
  send:(a,p={},ttl=1000,id)=>{const t0=process.hrtime.bigint();
    const r=core.dispatchCommand(P.command(a,p,now,ttl,id));
    cmdResponseMs.push(Number(process.hrtime.bigint()-t0)/1e6);return r;},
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
 const ms=r.stepUntilStopped();stopActualMs.push(ms);actualStopByReason.disconnect.push(r.core.stopRecord.actualStopMs);
 check('AC06','disconnect stop actual #'+(i+1),targetZero&&armFrozen&&speedAt>0.5&&Math.abs(r.sim.actualSpeed)<=0.05&&ms>0&&ms<=1500,
  'speedAt='+speedAt.toFixed(2)+' actualStopMs='+ms);}
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 const lastTele=r.core.lastTelemetryAt;let waited=0;
 while(r.core.cmd.throttle!==0&&waited<2000){r.send('Move',{throttle:0.8,steer:0});r.sim.step(0.05);r.advance(50);waited+=50;}
 watchdogMs.push(r.now-lastTele);
 const stoppedCmd=r.core.cmd.throttle===0&&r.core.targetSpeed()===0;
 const ms=r.stepUntilStopped();watchdogTotalMs.push(r.now-lastTele);
 actualStopByReason.watchdog.push(r.core.stopRecord.actualStopMs);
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
  r.core.stopRecord.actualStopMs>0&&Math.abs(r.sim.actualSpeed)<=0.05,'actualStopMs='+r.core.stopRecord.actualStopMs);
 actualStopByReason.stop.push(r.core.stopRecord.actualStopMs);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});for(let i=0;i<20;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 const speedAt=Math.abs(r.sim.actualSpeed);r.send('EStop');
 const notInstant=Math.abs(r.sim.actualSpeed)>0.05;
 const ms=r.stepUntilStopped();estopStopMs.push(r.core.stopRecord.actualStopMs);actualStopByReason.estop.push(r.core.stopRecord.actualStopMs);
 check('M07','estop: power-cut decay (not teleport zero), arm frozen, measured',
  speedAt>1&&notInstant&&r.core.stopRecord.actualStopMs>0&&r.core.stopRecord.actualStopMs<=600,
  'estopActualStopMs='+r.core.stopRecord.actualStopMs);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});for(let i=0;i<20;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.core.injectFault('E2','test');const ms=r.stepUntilStopped();
 check('M07','fault: decay stop measured, latch kept',r.core.state==='FAULT'&&Math.abs(r.sim.actualSpeed)<=0.05&&ms>0);
 actualStopByReason.fault.push(r.core.stopRecord.actualStopMs);}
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
// ===== Round2 re-review fixes =====
// R2-M03 stale SAMPLE (not receive time) must not refresh motion permit
{const r=rig();r.send('Enable');r.advance(10000);
 const stale=r.core.onTelemetry(tele(r,999,{at:0}));
 const mv=r.send('Move',{throttle:0.8,steer:0});const cmdAfterRefused=r.sim.cmd.throttle;
 const freshSameSeq=r.core.onTelemetry(tele(r,999,{at:r.now}));
 const mv2=r.send('Move',{throttle:0.8,steer:0});
 check('R2-M03','stale sample at=0 now=10000 rejected, Move refused, seq not consumed',
  !stale&&!mv.ok&&mv.code===P.ERR.NO_TELEMETRY&&cmdAfterRefused===0&&freshSameSeq&&mv2.ok,
  'stale='+stale+' mv='+JSON.stringify(mv)+' fresh='+freshSameSeq+' mv2='+JSON.stringify(mv2)+' cmd='+r.sim.cmd.throttle);}
{const base={carrierId:'R',sessionId:'s',now:10000};
 const at500=P.validateTelemetry(P.telemetry(1,'s',{x:0,z:0},false,{carrierId:'R',sessionId:'s',at:9500,actualSpeed:0}),base);
 const at501=P.validateTelemetry(P.telemetry(1,'s',{x:0,z:0},false,{carrierId:'R',sessionId:'s',at:9499,actualSpeed:0}),base);
 check('R2-M03','sample age boundary 500 ok / 501 stale',at500.ok&&!at501.ok&&at501.code===P.ERR.STALE_TELEMETRY);}
// R2-M02 independent arm/gripper deadlines, concurrent ops
{const r=rig();r.send('Enable');r.sim.z=1.8;r.armTo({reach:2,height:0.45,lateral:0});
 r.send('SetArmTarget',{target:{reach:2.3,height:1.9,lateral:0}});
 const armDl=r.core.armDeadline;
 const g=r.send('Gripper',{action:'close'}); // empty grasp d~0.8
 check('R2-M02','gripper op does not overwrite arm deadline',
  g.code===P.ERR.EMPTY_GRASP&&r.core.armDeadline===armDl&&r.core.gripperDeadline>r.now,
  'armDl='+armDl+' gripDl='+r.core.gripperDeadline);
 const gripDl=r.core.gripperDeadline;
 r.send('SetArmTarget',{target:{reach:1.5,height:1.9,lateral:0}});
 check('R2-M02','arm op does not overwrite gripper deadline',r.core.gripperDeadline===gripDl);}
{const r=rig();r.send('Enable');r.sim.z=1.8;r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'}); // gripper deadline +1500, target 1
 r.send('SetArmTarget',{target:{reach:1.5,height:1.9,lateral:0}});
 // stuck gripper (actual pinned 0), arm free: gripper expiry freezes only gripper
 for(let i=0;i<40;i++){r.sim.gripper=0;r.step();}
 check('R2-M02','gripper deadline freezes gripper only, arm completes',
  r.core.gripperDeadline===0&&r.sim.gripperTarget<0.2&&Math.abs(r.sim.armActual.height-1.9)<0.05,
  'armH='+r.sim.armActual.height.toFixed(2));}
{const r=rig();r.send('Enable');r.sim.z=1.8;r.armTo({reach:2,height:0.45,lateral:0});
 r.send('SetArmTarget',{target:{reach:2.3,height:1.9,lateral:0}});
 r.send('Gripper',{action:'close'});
 const start={...r.sim.armActual};
 for(let i=0;i<80;i++){r.sim.armActual={...start};r.step();}
 check('R2-M02','arm deadline freezes arm only, gripper completes',
  r.core.armDeadline===0&&!r.core.armOnlyPending()&&r.sim.gripper>0.9&&r.sim.gripperTarget===1,
  'gripper='+r.sim.gripper.toFixed(2));}
// R2-M07 pure-arm stop record + split fields
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.steps(3);const pending=r.core.armOnlyPending();r.send('Stop');
 const rec=r.core.stopRecord;
 check('R2-M07','pure arm motion Stop generates split stop record',
  pending&&rec&&rec.reason==='stop'&&rec.initialArmPending&&rec.chassisActualStopMs===0&&
  rec.targetZeroAt>=rec.requestedAt&&rec.actuatorsActualStoppedAt!==null&&rec.actualStopMs!==null,
  JSON.stringify(rec));}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('SetArmTarget',{target:{reach:2.3,height:1.2,lateral:0}});r.core.onDisconnect();
 const atReq={...r.core.stopRecord};r.stepUntilStopped();const rec=r.core.stopRecord;
 check('R2-M07','disconnect record splits request/target-zero/chassis/actuators/all',
  atReq.actuatorsActualStopMs===0&&atReq.chassisActualStoppedAt===null&&
  rec.chassisActualStopMs>0&&rec.actualStopMs===rec.chassisActualStopMs&&rec.targetZeroAt===rec.requestedAt,
  JSON.stringify(rec));}
// R2-M06 seen lifecycle: expired id reusable, TTL prune, capacity bound
{const r=rig();r.send('Enable');
 const expired=r.core.dispatchCommand(P.command('Move',{throttle:1,steer:0},r.now-1000,300,'reuse-1'));
 const fresh=r.core.dispatchCommand(P.command('Move',{throttle:0,steer:0},r.now,300,'reuse-1'));
 const dup=r.core.dispatchCommand(P.command('Move',{throttle:0,steer:0},r.now,300,'reuse-1'));
 check('R2-M06','expired command does not consume id; fresh same id ok, then duplicate rejected',
  !expired.ok&&expired.code===P.ERR.EXPIRED&&fresh.ok&&!dup.ok&&dup.code===P.ERR.DUPLICATE);}
{let now=0;const core=new ControlCore({now:()=>now,seenCapacity:3,seenRetentionMs:1000});
 const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
 core.onTelemetry(sim.telemetry());
 const send=(a,id)=>core.dispatchCommand(P.command(a,{},now,1000,id));
 send('Enable','e1');send('Stop','a');send('Stop','b');send('Stop','c');
 const bounded=core.seen.size<=3;
 now+=5000;core.onTelemetry(sim.telemetry());send('Stop','d');
 check('R2-M06','seen capacity bounded + TTL prune',bounded&&core.seen.size===1,
  'size='+core.seen.size);}
// R2-M10 invariant monitor independent of assertion failures
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.dispatchCommand(P.command('EStop',{},now,1000));
 core.cmd={throttle:1,steer:0}; // tamper: live cmd while latched
 const before=core.violations;core.tick(now);
 check('R2-M10','invariant monitor counts tampered latched cmd and zeroes it',
  core.violations>before&&core.cmd.throttle===0,'violations='+core.violations);}
// R2-PAGE index.html inline core safety gate (extracted page code)
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);
 c.dispatch(page.Intent.simple('Enable'));
 const mvNoTele=c.dispatch(page.Intent.move(1,0));
 const fed=c.feedTelemetry();const mvOk=c.dispatch(page.Intent.move(1,0));
 clock.now=10000;
 const staleTele={...b.telemetry(),at:0,seq:9999};
 const staleOk=c.onTelemetry(staleTele);
 const mvStale=c.dispatch(page.Intent.move(1,0));
 const fed2=c.feedTelemetry();const mvOk2=c.dispatch(page.Intent.move(1,0));
 check('R2-PAGE','page core telemetry gate: no/stale sample refused, fresh allowed',
  !mvNoTele&&fed&&mvOk&&!staleOk&&!mvStale&&fed2&&mvOk2&&c.cmd.throttle>0,
  'session='+c.sessionId,'page-extracted');}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const invalid=c.dispatch({type:'Move',throttle:1,steer:0});
 const intent=page.Intent.move(0.5,0);
 const first=c.dispatch(intent);const dup=c.dispatch(intent);
 const expired=page.Intent.move(0.5,0);expired.issuedAt=-5000;expired.expiry=-4000;
 const expRes=c.dispatch(expired);
 const retry=page.Intent.move(0.5,0);retry.id=expired.id;
 const retryRes=c.dispatch(retry);
 check('R2-PAGE','page protocol validation + dedup + expired id reusable',
  !invalid&&first&&!dup&&!expRes&&retryRes,'','page-extracted');}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter(),a=new page.WheeledAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 const oldTele=b.telemetry();
 const sw=c.switchTo(a);
 const oldOk=c.onTelemetry(oldTele);const newOk=c.feedTelemetry();
 check('R2-PAGE','page session isolation on carrier switch',
  sw&&!oldOk&&newOk&&c.sessionId===a.sessionId,'','page-extracted');}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 b.x=0;b.z=5.65;b.heading=Math.PI;
 c.dispatch(page.Intent.armTarget({reach:2,height:0.45,lateral:0}));
 for(let i=0;i<220;i++){b.step(0.016,[]);c.feedTelemetry();}
 c.dispatch(page.Intent.armTarget({reach:2.3,height:1.9,lateral:0}));
 const armDl=c.armDeadline;
 const g=c.dispatch(page.Intent.gripper('close'));
 check('R2-PAGE','page arm/gripper deadlines independent',
  g&&c.armDeadline===armDl&&c.gripperDeadline>clock.now,
  'armDl='+armDl+' gripDl='+c.gripperDeadline,'page-extracted');}
// ===== M10 metrics integrity =====
const invariantViolations=allCores.reduce((a,c)=>a+c.violations,0);
const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:0;
const byEnv={};for(const r of rows){byEnv[r.env]=byEnv[r.env]||{pass:0,fail:0};r.ok?byEnv[r.env].pass++:byEnv[r.env].fail++;}
const metrics={pass,fail,invariantViolations,byEnv,
 cmdResponseMs:{n:cmdResponseMs.length,max:Math.max(...cmdResponseMs,0),avg:avg(cmdResponseMs)},
 actualStopMaxMs:Math.max(...stopActualMs,0),actualStopAvgMs:avg(stopActualMs),
 watchdogRequestMs:{max:Math.max(...watchdogMs,0),avg:avg(watchdogMs)},
 watchdogActualStopTotalMs:{max:Math.max(...watchdogTotalMs,0),avg:avg(watchdogTotalMs)},
 actualStopByReason:Object.fromEntries(Object.entries(actualStopByReason)
  .map(([k,v])=>[k,{n:v.length,max:Math.max(...v,0),avg:avg(v),values:v}])),
 estopActualStopMs:estopStopMs,placeErrMax:Math.max(...placeErrs.filter(x=>x!=null))};
check('M10','actual stop times measured with advancing clock (>0, not fabricated 0)',
 stopActualMs.length===10&&stopActualMs.every(x=>x>0)&&watchdogMs.every(x=>x>500)&&
 watchdogTotalMs.every((x,i)=>x>watchdogMs[i]),
 JSON.stringify({stopActualMs,watchdogMs,watchdogTotalMs}));
check('M10','cmd response measured (not hardcoded 0), watchdog request != actual total',
 cmdResponseMs.length>100&&metrics.cmdResponseMs.max>0&&metrics.watchdogActualStopTotalMs.max>metrics.watchdogRequestMs.max,
 JSON.stringify(metrics.cmdResponseMs));
check('M10','invariant violations (monitor only) zero across registered cores',
 invariantViolations===0,'invariantViolations='+invariantViolations+' cores='+allCores.length);
metrics.pass=pass;metrics.fail=fail;metrics.invariantViolations=invariantViolations;
metrics.byEnv={};for(const r of rows){metrics.byEnv[r.env]=metrics.byEnv[r.env]||{pass:0,fail:0};r.ok?metrics.byEnv[r.env].pass++:metrics.byEnv[r.env].fail++;}
console.log(JSON.stringify(metrics,null,1));
const byAc={};for(const r of rows){byAc[r.ac]=byAc[r.ac]||{p:0,f:0};r.ok?byAc[r.ac].p++:byAc[r.ac].f++;}
for(const k of Object.keys(byAc).sort())console.log(k,byAc[k].p+' pass',byAc[k].f+' fail');
if(process.argv.includes('--json'))fs.writeFileSync(path.join(__dirname,'last-run.json'),JSON.stringify({rows,metrics,coreHash:hash},null,1));
process.exit(fail?1:0);
