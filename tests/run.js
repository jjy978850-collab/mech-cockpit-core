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
const allCores=[];const pageCores=[];const cmdResponseMs=[];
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
    // Operator issuing Reset now binds to the current latch (R5);
    // explicit params (stale/expired crafted cases) are left untouched.
    if(a==='Reset'&&p.resetNonce===undefined)p={...core.resetParams(),...p};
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

// ===== Round3 re-review fixes =====
// R3-1 future-dated telemetry must not extend permit (Node + page)
{const v=P.validateTelemetry(P.telemetry(1,'s',{x:0,z:0},false,
  {carrierId:'R',sessionId:'s',at:11000,actualSpeed:0}),{carrierId:'R',sessionId:'s',now:10000});
 const v2=P.validateTelemetry(P.telemetry(1,'s',{x:0,z:0},false,
  {carrierId:'R',sessionId:'s',at:11001,actualSpeed:0}),{carrierId:'R',sessionId:'s',now:10000});
 check('R3-FUTURE','validator permit anchor=min(sample,receive), >1000ms future rejected',
  v.ok&&v.permitAt===10000&&v.sampleAgeMs===-1000&&!v2.ok);}
{const r=rig();r.send('Enable');r.advance(10000);
 const fed=r.core.onTelemetry(tele(r,999,{at:11000}));
 const anchor=r.core.lastTelemetryAt;const mv=r.send('Move',{throttle:0.8,steer:0});
 r.advance(501);
 const freshAfter=r.core.telemetryFresh();const mv2=r.send('Move',{throttle:0.8,steer:0});
 check('R3-FUTURE','future sample +1000ms: permit expires 500ms after reception, not sample',
  fed&&anchor===10000&&mv.ok&&!freshAfter&&!mv2.ok&&mv2.code===P.ERR.NO_TELEMETRY&&r.core.cmd.throttle===0,
  'anchor='+anchor+' now='+r.now);}
{const r=rig();r.send('Enable');r.advance(10000);
 const tooFuture=r.core.onTelemetry(tele(r,999,{at:11001}));
 const sameSeq=r.core.onTelemetry(tele(r,999,{at:10000}));
 check('R3-FUTURE','future beyond skew rejected, seq not consumed',!tooFuture&&sameSeq);}
{let now=10000;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 const send=(a,p={})=>core.dispatchCommand(P.command(a,p,now,1000));
 send('Enable');const mv=send('Move',{throttle:0.8,steer:0});
 now=9000;core.tick(now); // clock rollback
 const mv2=send('Move',{throttle:0.8,steer:0});
 check('R3-FUTURE','clock rollback: telemetry not fresh, motion stopped+refused',
  mv.ok&&!core.telemetryFresh()&&core.cmd.throttle===0&&!mv2.ok);}
{const clock={now:10000};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);
 const t=b.telemetry();t.at=11000;t.seq=9999;
 const fed=c.onTelemetry(t);const anchor=c.lastTelemetryAt;
 c.dispatch(page.Intent.simple('Enable'));
 const mv=c.dispatch(page.Intent.move(0.8,0));
 clock.now=10501;c.tick(clock.now);
 const mv2=c.dispatch(page.Intent.move(0.8,0));
 check('R3-FUTURE','page future sample: anchor=receive, expires +500ms',
  fed&&anchor===10000&&mv&&!c.telemetryFresh()&&!mv2&&c.cmd.throttle===0,
  'anchor='+anchor,'page-extracted');}
{const clock={now:10000};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const mv=c.dispatch(page.Intent.move(0.8,0));
 clock.now=9000;c.tick(clock.now);
 const mv2=c.dispatch(page.Intent.move(0.8,0));
 check('R3-FUTURE','page clock rollback fails closed',
  mv&&!c.telemetryFresh()&&c.cmd.throttle===0&&!mv2,'','page-extracted');}
// R3-2 dedup capacity: never evict protected ids; full rejects new (EStop exempt)
{let now=0;const core=new ControlCore({now:()=>now,seenCapacity:3,seenRetentionMs:60000});
 const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
 core.onTelemetry(sim.telemetry());
 const send=(a,id)=>core.dispatchCommand(P.command(a,
   a==='Reset'?core.resetParams():{},now,1000,id));
 send('Enable','e1');send('Stop','a');send('Stop','b');
 const dup=send('Stop','a');
 const full=send('Stop','c');const cConsumed=core.seen.has('c');
 let allFull=true;for(let i=0;i<5;i++)allFull=allFull&&send('Stop','x'+i).code===P.ERR.DEDUP_FULL;
 const dupAfter=send('Stop','a');
 const estop=send('EStop','estop1');
 now=61000;const atBoundary=send('Reset','c'); // retainUntil inclusive: still protected
 now=61001;core.onTelemetry(sim.telemetry());
 const reuseC=send('Reset','c');
 check('R3-DEDUP','full cache: duplicate rejected, new DEDUP_FULL not consumed, EStop exempt, bound Reset recovers, successful Reset replay rejected (R5)',
  !dup.ok&&dup.code===P.ERR.DUPLICATE&&!full.ok&&full.code===P.ERR.DEDUP_FULL&&!cConsumed&&
  allFull&&!dupAfter.ok&&dupAfter.code===P.ERR.DUPLICATE&&estop.ok&&atBoundary.ok&&
  !reuseC.ok&&reuseC.code===P.ERR.DUPLICATE&&core.state==='OFFLINE',
  'seen='+core.seen.size);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.seenCapacity=3;c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 const mk=(type,id)=>{const i=page.Intent.simple(type);i.id=id;return i;};
 c.dispatch(mk('Enable','e1'));c.dispatch(mk('Stop','a'));c.dispatch(mk('Stop','b'));
 const dup=c.dispatch(mk('Stop','a'));
 const full=c.dispatch(mk('Stop','c'));const reason=c.lastRejection.reason;
 const estop=c.dispatch(mk('EStop','estop1'));
 check('R3-DEDUP','page full cache: duplicate rejected, new rejected, EStop exempt',
  !dup&&!full&&/缓存已满/.test(reason)&&estop&&c.state==='STOPPED'&&c.seen.size===3&&!c.seen.has('c'),
  reason,'page-extracted');}
// R3-3 Node/Web consistency: same input sequence, same outcomes
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attachWorld(new World());ncore.attach(nsim);
 const page=loadPageAdapters(clock);
 const pcore=new page.ControlCore(()=>{});pageCores.push(pcore);
 const pad=new page.SixWheelArmAdapter();
 pcore.attachWorld(new page.ManipulationWorld());pcore.attach(pad);
 const nfeed=()=>ncore.onTelemetry(nsim.telemetry());
 const pfeed=()=>pcore.feedTelemetry();
 nfeed();pfeed();
 let seq=0;const nOut=[],pOut=[];
 const step=(action,params,pageIntent)=>{
  clock.now+=10;seq++;
  nOut.push(ncore.dispatchCommand(P.command(action,params,clock.now,1000,'seq-'+seq)).ok);
  pageIntent.id='seq-'+seq;pageIntent.issuedAt=clock.now;pageIntent.expiry=clock.now+1000;
  pOut.push(pcore.dispatch(pageIntent));};
 step('Enable',{},page.Intent.simple('Enable'));
 nfeed();pfeed();step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 step('Stop',{},page.Intent.simple('Stop'));
 nfeed();pfeed();step('SetArmTarget',{target:{reach:2,height:0.45,lateral:0}},
  page.Intent.armTarget({reach:2,height:0.45,lateral:0}));
 step('SetArmTarget',{target:{reach:9,height:1,lateral:0}},
  page.Intent.armTarget({reach:9,height:1,lateral:0}));
 step('Gripper',{action:'close'},page.Intent.gripper('close'));
 step('ResetTask',{},page.Intent.simple('ResetTask'));
 step('ForceResetTask',{confirm:true},page.Intent.forceResetTask());
 nfeed();pfeed();step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 step('EStop',{},page.Intent.simple('EStop'));
 step('Enable',{},page.Intent.simple('Enable'));
 step('Reset',ncore.resetParams(),page.Intent.reset(pcore));
 step('Enable',{},page.Intent.simple('Enable'));
 ncore.onDisconnect();pcore.onDisconnect();
 step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 ncore.onReconnect();pcore.onReconnect();
 step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 nfeed();pfeed();step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 ncore.tick(clock.now);pcore.tick(clock.now);
 check('R3-CONSIST','same input sequence Node/page outcomes+state identical',
  JSON.stringify(nOut)===JSON.stringify(pOut)&&ncore.state===pcore.state&&
  ncore.task.forcedResets===1&&pcore.task.forcedResets===1&&
  ncore.violations===0&&pcore.violations===0,
  'node='+JSON.stringify(nOut)+' page='+JSON.stringify(pOut));}
{const clock={now:10000};
 const ncore=new ControlCore({now:()=>clock.now});
 const nsim=new SimCarrier('R-02');ncore.attachWorld(new World());ncore.attach(nsim);
 ncore.onTelemetry(nsim.telemetry());
 const page=loadPageAdapters(clock);
 const pcore=new page.ControlCore(()=>{});const pad=new page.SixWheelArmAdapter();
 pcore.attachWorld(new page.ManipulationWorld());pcore.attach(pad);pcore.feedTelemetry();
 const base=()=>({kind:'Telemetry',version:3,seq:100,state:'s',pos:{x:0,z:0,heading:0},
  holding:false,carrierId:'R-02',sessionId:'sess-1',at:10000,actualSpeed:0,
  targetSpeed:0,gripper:0,armActual:{reach:1.2,height:2.3,lateral:0}});
 const muts=[t=>t.state='',t=>t.pos.x=NaN,t=>t.holding='yes',t=>t.actualSpeed=Infinity,
  t=>t.targetSpeed=99,t=>t.gripper=2,t=>t.armActual.reach=NaN,
  t=>t.at=11001,t=>t.at=9499,t=>t.pos.z=99999];
 const nRes=muts.map(m=>{const t=base();m(t);return ncore.onTelemetry(t);});
 const pRes=muts.map(m=>{const t=base();m(t);return pcore.onTelemetry(t);});
 const nValid=ncore.onTelemetry(base()),pValid=pcore.onTelemetry(base());
 check('R3-CONSIST','invalid telemetry field validation Node/page identical, seq not consumed',
  nRes.every(x=>x===false)&&pRes.every(x=>x===false)&&nValid&&pValid,
  'node='+JSON.stringify(nRes)+' page='+JSON.stringify(pRes));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter(),w=new page.ManipulationWorld();
 c.attachWorld(w);c.attach(b);c.feedTelemetry();c.dispatch(page.Intent.simple('Enable'));
 b.holding=true;w.cube.held=true;
 const rt=c.dispatch(page.Intent.simple('ResetTask'));
 const forced=c.dispatch(page.Intent.forceResetTask());
 check('R3-CONSIST','page ForceResetTask: holding ResetTask refused, explicit force resets',
  !rt&&forced&&!b.holding&&!w.cube.held&&c.task.forcedResets===1,'','page-extracted');}
// R3-4 stop history anti-overwrite + feedback confirmation basis
{const r=rig();r.send('Enable');
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('Stop');r.stepUntilStopped();
 const first=r.core.stopRecord;const firstMs=first.actualStopMs;
 const firstFeedback=first.feedbackStopMs;
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('Stop');r.stepUntilStopped();
 check('R3-STOP','stop history preserved across stops, feedback confirmed by telemetry',
  r.core.stopHistory.length>=2&&r.core.stopHistory.includes(first)&&
  first.actualStopMs===firstMs&&firstMs>0&&firstFeedback!==null&&
  r.core.stopRecord!==first&&r.core.stopRecord.reason==='stop',
  'hist='+r.core.stopHistory.length+' firstMs='+firstMs+' feedbackMs='+firstFeedback);}
{const r=rig();r.send('Enable');
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('SetArmTarget',{target:{reach:2.3,height:1.2,lateral:0}});
 r.send('Stop');const first=r.core.stopRecord;
 r.send('EStop');
 check('R3-STOP','incomplete stop superseded not overwritten',
  r.core.stopHistory.includes(first)&&first.reason==='stop'&&
  first.supersededBy==='estop'&&r.core.stopRecord.reason==='estop'&&
  r.core.stopHistory.length>=2);}
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.steps(3);r.send('Stop');const rec=r.core.stopRecord;
 const basisBefore=rec.actuatorStopBasis,fbBefore=rec.feedbackConfirmedAt;
 r.feed();
 check('R3-STOP','simulated instant freeze labelled, telemetry feedback separate',
  basisBefore==='simulated-instant-freeze'&&fbBefore===null&&
  rec.feedbackConfirmedAt!==null&&rec.feedbackStopMs===0&&
  /telemetry-confirmed/.test(rec.actuatorStopBasis),
  'basis='+rec.actuatorStopBasis);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 c.dispatch(page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}));
 for(let i=0;i<10;i++){b.step(0.016,[]);clock.now+=16;c.feedTelemetry();}
 c.dispatch(page.Intent.simple('Stop'));
 const rec=c.stopRecord;const basisBefore=rec.actuatorStopBasis,fbBefore=rec.feedbackConfirmedAt;
 clock.now+=16;b.step(0.016,[]);c.feedTelemetry();
 check('R3-STOP','page stop record: simulated freeze vs telemetry feedback + history',
  basisBefore==='simulated-instant-freeze'&&fbBefore===null&&
  rec.feedbackConfirmedAt!==null&&c.stopHistory.includes(rec),
  'basis='+rec.actuatorStopBasis,'page-extracted');}
// R3-5 invariant monitor categories (tamper standalone cores)
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.lastTelemetryAt=now+1000;
 const first=core.checkInvariants(now);const again=core.checkInvariants(now);
 core.lastTelemetryAt=now;core.checkInvariants(now);
 core.lastTelemetryAt=now+1000;const rebreach=core.checkInvariants(now);
 check('R3-INVARIANT','telemetry permit anomaly counted once per episode',
  first===1&&again===0&&rebreach===1&&core.violations===2&&
  core.invariantBreachLog[0].breach==='telemetry-permit-future-anchor');}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000,'e1'));
 const stop=P.command('Stop',{},now,1000,'s1');
 core.dispatchCommand(stop);core.seen.delete('s1'); // simulate dedup bypass bug
 core.dispatchCommand(stop);
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','duplicate execution detected by monitor',
  n>=1&&core.lastInvariantBreaches.some(b=>b.startsWith('duplicate-execution')),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 sim.armActual.reach=99;
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','actuator out-of-bounds detected',
  n>=1&&core.lastInvariantBreaches.includes('actuator-out-of-bounds:armActual'),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attachWorld(new World());core.attach(sim);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.dispatchCommand(P.command('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}},now,1000));
 core.armDeadline=now-1000;
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','actuator deadline overdue detected',
  n>=1&&core.lastInvariantBreaches.includes('actuator-overdue:arm'),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 const world=new World();core.attachWorld(world);core.attach(sim);core.onTelemetry(sim.telemetry());
 sim.holding=true; // world cube not held
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','holding/world inconsistency detected',
  n>=1&&core.lastInvariantBreaches.includes('holding-world-mismatch'),
  JSON.stringify(core.lastInvariantBreaches));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});const b=new page.SixWheelArmAdapter();
 const w=new page.ManipulationWorld();
 c.attachWorld(w);c.attach(b);c.feedTelemetry();c.dispatch(page.Intent.simple('Enable'));
 b.holding=true;b.armActual.reach=99;
 const n=c.checkInvariants(clock.now);
 check('R3-INVARIANT','page invariant monitor: holding mismatch + actuator OOB',
  n>=2&&c.violations>=2&&c.lastInvariantBreaches.includes('holding-world-mismatch')&&
  c.lastInvariantBreaches.includes('actuator-out-of-bounds:armActual'),
  JSON.stringify(c.lastInvariantBreaches),'page-extracted');}


{const clock={now:10000};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const mv=page.Intent.move(0.8,0);mv.issuedAt=11000;mv.expiry=11300;
 const ok=c.dispatch(mv);
 check('R3-FUTURE','page future issuedAt does not extend move timeout anchor',
  ok&&c.lastMoveAt===10000,'lastMoveAt='+c.lastMoveAt,'page-extracted');}
{const r=rig();r.send('Enable');r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.steps(3);r.advance(100);r.send('Stop');const rec=r.core.stopRecord;
 const preSample=r.core.onTelemetry(tele(r,9998,{at:r.now-50,
  armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget}));
 const fbAfterPre=rec.feedbackConfirmedAt;
 r.core.onTelemetry(tele(r,9999,{at:r.now,
  armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget}));
 const fbNoNonce=rec.feedbackConfirmedAt;
 r.core.onTelemetry(tele(r,10000,{at:r.now,stopAck:rec.stopNonce,
  armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget}));
 check('R3-STOP','pre-request/no-nonce sample does not confirm, nonce echo does (R4 causal)',
  preSample&&fbAfterPre===null&&fbNoNonce===null&&rec.feedbackConfirmedAt!==null);}


// ===== Round4 re-review fixes =====
// R4-1 EStop safety channel: ordinary dedup never blocks it (Node + page)
{const r=rig();r.send('Enable');r.feed();
 const mv=r.send('Move',{throttle:0.8,steer:0},1000,'shared-1');r.steps(5);
 const es=r.send('EStop',{},1000,'shared-1');
 check('R4-ESTOP','Move+EStop same id: estop latches, not DUPLICATE',
  mv.ok&&es.ok&&r.core.state==='STOPPED'&&r.core.estop&&r.core.cmd.throttle===0,
  JSON.stringify(es));}
{let now=0;const core=new ControlCore({now:()=>now,seenCapacity:3});
 const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
 core.onTelemetry(sim.telemetry());
 const send=(a,p,id)=>core.dispatchCommand(P.command(a,p,now,1000,id));
 send('Enable',{},'e1');send('Move',{throttle:0.8,steer:0},'shared-1');send('Stop',{},'b');
 const fullNew=send('Stop',{},'c');
 const es=send('EStop',{},'shared-1');
 check('R4-ESTOP','full cache + same id: estop still latches',
  fullNew.code===P.ERR.DEDUP_FULL&&es.ok&&core.state==='STOPPED'&&core.estop,
  JSON.stringify(es));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const mv=page.Intent.move(0.8,0);mv.id='shared-1';
 const mvOk=c.dispatch(mv);
 const es=page.Intent.simple('EStop');es.id='shared-1';
 const esOk=c.dispatch(es);
 check('R4-ESTOP','page Move+EStop same id: estop latches',
  mvOk&&esOk&&c.state==='STOPPED'&&c.estop&&c.cmd.throttle===0,'','page-extracted');}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.seenCapacity=3;c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 const mk=(type,id)=>{const i=page.Intent.simple(type);i.id=id;return i;};
 c.dispatch(mk('Enable','e1'));
 const mv=page.Intent.move(0.8,0);mv.id='shared-1';c.dispatch(mv);
 c.dispatch(mk('Stop','b'));
 const fullNew=c.dispatch(mk('Stop','c'));
 const es=c.dispatch(mk('EStop','shared-1'));
 check('R4-ESTOP','page full cache + same id: estop still latches',
  !fullNew&&es&&c.state==='STOPPED'&&c.estop,'','page-extracted');}
// R4-4 EStop replay policy: full cache -> estop -> reset -> replay rejected
{let now=0;const core=new ControlCore({now:()=>now,seenCapacity:3});
 const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
 core.onTelemetry(sim.telemetry());
 const send=(a,id,issued=now,ttl=1000)=>core.dispatchCommand(P.command(a,
   a==='Reset'?core.resetParams():{},issued,ttl,id));
 send('Enable','e1');send('Stop','a');send('Stop','b');
 const es=send('EStop','estop-1');
 for(let i=0;i<20;i++){now+=50;sim.step(0.05);core.tick(now);core.onTelemetry(sim.telemetry());}
 const reset=send('Reset','r1');
 const replay=send('EStop','estop-1',now-10000,300); // expired envelope too
 const stateAfterReplay=core.state;
 const fresh=send('EStop','estop-2');
 check('R4-REPLAY','full-cache estop recorded; reset+replay (expired) rejected, new estop latches',
  es.ok&&reset.ok&&!replay.ok&&replay.code===P.ERR.DUPLICATE&&
  stateAfterReplay==='OFFLINE'&&fresh.ok&&core.state==='STOPPED',
  'replay='+JSON.stringify(replay));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.seenCapacity=3;c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 const mk=(type,id)=>{const i=type==='Reset'?page.Intent.reset(c):page.Intent.simple(type);i.id=id;return i;};
 c.dispatch(mk('Enable','e1'));c.dispatch(mk('Stop','a'));c.dispatch(mk('Stop','b'));
 const es=c.dispatch(mk('EStop','estop-1'));
 for(let i=0;i<40;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const reset=c.dispatch(mk('Reset','r1'));
 const replayIntent=mk('EStop','estop-1');
 replayIntent.issuedAt=clock.now-10000;replayIntent.expiry=clock.now-9000;
 const replay=c.dispatch(replayIntent);const reason=c.lastRejection.reason;
 const stateAfterReplay=c.state;
 const fresh=c.dispatch(mk('EStop','estop-2'));
 check('R4-REPLAY','page full-cache estop recorded; reset+replay rejected, new estop latches',
  es&&reset&&!replay&&/重放/.test(reason)&&stateAfterReplay==='OFFLINE'&&
  fresh&&c.state==='STOPPED',reason,'page-extracted');}
// R4-2 forged future-timestamp stop feedback (causal nonce barrier)
{const r=rig();r.send('Enable');
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 // Sample "generated" before the stop request, future-dated, stopped values.
 const forged=tele(r,r.core.lastSeq+1,{at:r.now+1000,actualSpeed:0,
  armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget});
 r.send('Stop');const rec=r.core.stopRecord;
 const accepted=r.core.onTelemetry(forged);
 const fbForged=rec.feedbackConfirmedAt;
 const wrongNonce=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {at:r.now,actualSpeed:0,stopAck:'stop-999-forged',
   armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget}));
 const fbWrong=rec.feedbackConfirmedAt;
 r.sim.seq=r.core.lastSeq;r.stepUntilStopped();r.feed();
 check('R4-FEEDBACK','future-dated pre-request sample + wrong nonce cannot confirm; adapter nonce echo does',
  accepted&&fbForged===null&&wrongNonce&&fbWrong===null&&
  rec.feedbackConfirmedAt!==null&&rec.feedbackConfirmedSeq>r.core.lastSeq-3,
  'nonce='+rec.stopNonce+' fb='+rec.feedbackConfirmedAt);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<30;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const forged={...b.telemetry(),seq:c.lastSeq+1,at:clock.now+1000,actualSpeed:0,
  armActual:{...b.armTarget},gripper:b.gripperTarget,stopAck:null};
 c.dispatch(page.Intent.simple('Stop'));const rec=c.stopRecord;
 const accepted=c.onTelemetry(forged);
 const fbForged=rec.feedbackConfirmedAt;
 b.seq=c.lastSeq;
 for(let i=0;i<200&&Math.abs(b.speed)>0.05;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 c.feedTelemetry();
 check('R4-FEEDBACK','page future-dated pre-request sample cannot confirm; adapter nonce echo does',
  accepted&&fbForged===null&&rec.feedbackConfirmedAt!==null,
  'nonce='+rec.stopNonce,'page-extracted');}
// R4-3 strict telemetry validation differential Node vs page (same inputs)
// R5 fix: every group runs on a FRESH core (no seq:100 reuse pollution)
// and asserts the EXPECTED accept/reject per input, not only Node===page.
// Legal boundary values must explicitly accept (true).
{const clock={now:10000};
 const page=loadPageAdapters(clock);
 const base=()=>({kind:'Telemetry',version:3,seq:100,state:'s',pos:{x:0,z:0,heading:0},
  holding:false,carrierId:'R-02',sessionId:'sess-1',at:10000,actualSpeed:0,
  targetSpeed:0,gripper:0,armActual:{reach:1.2,height:2.3,lateral:0},stopAck:null});
 const muts=[
  ['valid',t=>{},true],['at string',t=>t.at='10000',false],['at bool',t=>t.at=true,false],
  ['at null',t=>t.at=null,false],['actualSpeed string',t=>t.actualSpeed='0',false],
  ['pos.x string',t=>t.pos.x='0',false],
  ['pos array',t=>{t.pos=[0,0];t.pos.x=0;t.pos.z=0;},false],
  ['armActual array',t=>{t.armActual=[];t.armActual.reach=1;t.armActual.height=2;t.armActual.lateral=0;},false],
  ['gripper string',t=>t.gripper='0.5',false],['gripper 1',t=>t.gripper=1,true],
  ['gripper >1',t=>t.gripper=1.0001,false],['gripper <0',t=>t.gripper=-0.1,false],
  ['actualSpeed 50',t=>t.actualSpeed=50,true],['actualSpeed >50',t=>t.actualSpeed=50.1,false],
  ['pos.x 1000',t=>t.pos.x=1000,true],['pos.x >1000',t=>t.pos.x=1000.1,false],
  ['heading string',t=>t.pos.heading='0',false],['holding string',t=>t.holding='false',false],
  ['seq float',t=>t.seq=100.5,false],['seq string',t=>t.seq='100',false],
  ['at age 500',t=>t.at=9500,true],['at age 501',t=>t.at=9499,false],
  ['at future 1000',t=>t.at=11000,true],['at future 1001',t=>t.at=11001,false],
  ['stopAck number',t=>t.stopAck=42,false],['stopAck empty',t=>t.stopAck='',false],
  ['stopAck ok',t=>t.stopAck='stop-1-x',true],['grip ignored invalid (R6 not normalized)',t=>t.grip='bad',true],
  ['targetSpeed string',t=>t.targetSpeed='0',false],
  ['armActual.reach string',t=>t.armActual.reach='1.2',false],
 ];
 const runNode=m=>{const core=new ControlCore({now:()=>clock.now});
  const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
  const t=base();m(t);return core.onTelemetry(t);};
 const runPage=m=>{const core=new page.ControlCore(()=>{});
  const ad=new page.SixWheelArmAdapter();
  core.attachWorld(new page.ManipulationWorld());core.attach(ad);
  const t=base();m(t);return core.onTelemetry(t);};
 const nRes=muts.map(([,m])=>runNode(m));
 const pRes=muts.map(([,m])=>runPage(m));
 const bad=muts.filter(([, ,exp],i)=>nRes[i]!==exp||pRes[i]!==exp).map(([n])=>n);
 const legalTrue=muts.filter(([, ,exp])=>exp).length;
 check('R4-VALIDATE','telemetry strict validation differential fresh-core per group, expected values ('+muts.length+' inputs, '+legalTrue+' legal accept)',
  bad.length===0&&legalTrue===8,
  'bad='+JSON.stringify(bad)+' node='+JSON.stringify(nRes)+' page='+JSON.stringify(pRes));}

// ===== Round5 re-review fixes =====
// R5 P0: expired/old-generation/unconfirmed Reset never clears a new latch
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.send('EStop');r.steps(20);const gen1=r.core.latchGeneration;
 const oldReset=r.core.makeResetCommand('old-reset',60000); // bound to gen1, long TTL
 const reset1=r.send('Reset');r.feed();r.send('Enable');
 r.send('Move',{throttle:0.8,steer:0});r.steps(5);r.send('EStop');r.steps(20);
 const gen2=r.core.latchGeneration;
 const delayed=r.core.dispatchCommand(oldReset); // old gen, not expired
 const stateAfterDelayed=r.core.state;
 const unconfirmed=r.core.dispatchCommand(P.command('Reset',{},r.now,1000,'plain-reset'));
 const fresh=r.send('Reset');
 check('R5-RESET','old-generation delayed Reset + unconfirmed Reset cannot clear new latch; bound fresh Reset does',
  reset1.ok&&gen2===gen1+1&&!delayed.ok&&delayed.code===P.ERR.LATCHED&&
  stateAfterDelayed==='STOPPED'&&!unconfirmed.ok&&fresh.ok&&r.core.state==='OFFLINE',
  'gen1='+gen1+' gen2='+gen2+' delayed='+JSON.stringify(delayed));}
{const r=rig();r.send('Enable');r.send('EStop');r.steps(5);
 const expired=r.core.dispatchCommand(P.command('Reset',r.core.resetParams(),r.now-10000,300,'exp-reset'));
 const latchKept=r.core.state==='STOPPED'&&r.core.estop;
 const freshSameId=r.core.dispatchCommand(r.core.makeResetCommand('exp-reset'));
 const replay=r.core.dispatchCommand(r.core.makeResetCommand('exp-reset'));
 check('R5-RESET','expired Reset first presentation rejected, latch kept, id not consumed; same-id fresh succeeds, replay DUPLICATE',
  !expired.ok&&expired.code===P.ERR.EXPIRED&&latchKept&&freshSameId.ok&&
  !replay.ok&&replay.code===P.ERR.DUPLICATE&&r.core.state==='OFFLINE',
  'expired='+JSON.stringify(expired));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<30;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 c.dispatch(page.Intent.simple('EStop'));
 for(let i=0;i<60;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const oldReset=page.Intent.reset(c);oldReset.id='old-reset';oldReset.expiry=clock.now+60000;
 const reset1=c.dispatch(page.Intent.reset(c));
 c.feedTelemetry();c.dispatch(page.Intent.simple('Enable'));
 c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<30;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 c.dispatch(page.Intent.simple('EStop'));
 for(let i=0;i<60;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const delayed=c.dispatch(oldReset);const stateAfterDelayed=c.state;
 const unconfirmed=c.dispatch(page.Intent.simple('Reset'));
 const expiredIntent=page.Intent.reset(c);
 expiredIntent.id='exp-reset';expiredIntent.issuedAt=clock.now-10000;expiredIntent.expiry=clock.now-9000;
 const expired=c.dispatch(expiredIntent);
 const fresh=c.dispatch(page.Intent.reset(c));
 check('R5-RESET','page old-generation/expired/unconfirmed Reset cannot clear new latch; bound fresh does',
  reset1&&!delayed&&stateAfterDelayed==='STOPPED'&&!unconfirmed&&!expired&&
  fresh&&c.state==='OFFLINE','','page-extracted');}
// R5 P1-2: failed Reset (not stopped) does not consume safety id; retry same id
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(10);
 const speedAt=r.sim.actualSpeed;r.send('EStop');
 const early=r.core.dispatchCommand(r.core.makeResetCommand('retry-reset'));
 r.steps(20);
 const retry=r.core.dispatchCommand(r.core.makeResetCommand('retry-reset'));
 check('R5-RESET','Reset while not stopped rejected, same id retry after stop succeeds (not DUPLICATE)',
  speedAt>0.15&&!early.ok&&early.code===P.ERR.ILLEGAL_STATE&&retry.ok&&r.core.state==='OFFLINE',
  'early='+JSON.stringify(early)+' retry='+JSON.stringify(retry));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<60;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const speedAt=Math.abs(b.speed);
 c.dispatch(page.Intent.simple('EStop'));
 const earlyIntent=page.Intent.reset(c);earlyIntent.id='retry-reset';
 const early=c.dispatch(earlyIntent);
 for(let i=0;i<80;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 const retryIntent=page.Intent.reset(c);retryIntent.id='retry-reset';
 const retry=c.dispatch(retryIntent);
 check('R5-RESET','page Reset while not stopped rejected, same id retry succeeds',
  speedAt>0.15&&!early&&retry&&c.state==='OFFLINE',
  'speedAt='+speedAt.toFixed(2),'page-extracted');}
// R5 P1-3: stop feedback verifies initially-static actuators too
{const r=rig();r.send('Enable');
 for(let i=0;i<10;i++){r.send('Move',{throttle:0.8,steer:0});r.step();}
 r.send('Stop');const rec=r.core.stopRecord;
 const deviating=r.core.onTelemetry(tele(r,r.core.lastSeq+1,{stopAck:rec.stopNonce,
  armActual:{reach:r.sim.armTarget.reach+0.5,height:r.sim.armTarget.height,lateral:0},
  gripper:1}));
 const fbDeviating=rec.feedbackConfirmedAt;
 const missing=r.core.onTelemetry(tele(r,r.core.lastSeq+1,{stopAck:rec.stopNonce}));
 const fbMissing=rec.feedbackConfirmedAt;
 const correct=r.core.onTelemetry(tele(r,r.core.lastSeq+1,{stopAck:rec.stopNonce,
  armActual:{...r.sim.armTarget},gripper:r.sim.gripperTarget}));
 check('R5-FEEDBACK','initially-static arm/gripper: deviating or missing nonce feedback does not confirm; correct does',
  rec.initialArmPending===false&&rec.initialGripperPending===false&&
  deviating&&fbDeviating===null&&missing&&fbMissing===null&&
  correct&&rec.feedbackConfirmedAt!==null,
  'initialArmPending='+rec.initialArmPending);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<30;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 c.dispatch(page.Intent.simple('Stop'));const rec=c.stopRecord;
 const deviating=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec.stopNonce,
  armActual:{reach:b.armTarget.reach+0.5,height:b.armTarget.height,lateral:0},gripper:1});
 const fbDeviating=rec.feedbackConfirmedAt;
 const correct=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec.stopNonce,
  armActual:{...b.armTarget},gripper:b.gripperTarget});
 check('R5-FEEDBACK','page initially-static actuators: deviating nonce feedback does not confirm; correct does',
  rec.initialArmPending===false&&rec.initialGripperPending===false&&
  deviating&&fbDeviating===null&&correct&&rec.feedbackConfirmedAt!==null,
  '','page-extracted');}

// ===== Round6 re-review fixes =====
// R6-01 stop snapshot + motion-resumed lifecycle (Node arm + gripper)
{const r=rig();r.send('Enable');
 r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.sim.step(0.05); // arm travelling; no feed, confirmation stays open
 const armAtStop={...r.sim.armActual};
 r.send('Stop');const rec=r.core.stopRecord;
 const snap={...rec.frozenArmTarget},snapGrip=rec.frozenGripperTarget;
 let immutable=Object.isFrozen(rec.frozenArmTarget);
 try{rec.frozenArmTarget={reach:9,height:9,lateral:9};}catch(e){}
 immutable=immutable&&rec.frozenArmTarget.reach===snap.reach;
 const resumed=r.send('SetArmTarget',{target:{reach:1.5,height:1.9,lateral:0}});
 const supersededBy=rec.supersededBy;
 const forgedNew=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {stopAck:rec.stopNonce,armActual:{reach:1.5,height:1.9,lateral:0},
   gripper:r.sim.gripperTarget}));
 const fbNew=rec.feedbackConfirmedAt;
 const forgedSnap=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {stopAck:rec.stopNonce,armActual:{...snap},gripper:snapGrip}));
 const g=rig();g.send('Enable');g.sim.gripper=0.8;g.sim.gripperTarget=1;
 g.send('Stop');const grec=g.core.stopRecord;
 const opened=g.send('Gripper',{action:'open'});
 const gForged=g.core.onTelemetry(tele(g,g.core.lastSeq+1,
  {stopAck:grec.stopNonce,armActual:{...grec.frozenArmTarget},gripper:0}));
 const m=rig();m.send('Enable');m.send('Stop');const mrec=m.core.stopRecord;
 const moved=m.send('Move',{throttle:0.5,steer:0});
 const mForged=m.core.onTelemetry(tele(m,m.core.lastSeq+1,
  {stopAck:mrec.stopNonce,armActual:{...mrec.frozenArmTarget},
   gripper:mrec.frozenGripperTarget}));
 const moveOk=moved.ok&&mrec.supersededBy==='motion-resumed:Move'&&
  mForged&&mrec.feedbackConfirmedAt===null;
 const t2=rig();t2.send('Enable');t2.send('Stop');const trec=t2.core.stopRecord;
 t2.sim.armTarget={reach:2,height:1,lateral:0};t2.sim.gripperTarget=1;
 const tNew=t2.core.onTelemetry(tele(t2,t2.core.lastSeq+1,
  {stopAck:trec.stopNonce,armActual:{reach:2,height:1,lateral:0},gripper:1}));
 const tFbNew=trec.feedbackConfirmedAt;
 const tSnap=t2.core.onTelemetry(tele(t2,t2.core.lastSeq+1,
  {stopAck:trec.stopNonce,armActual:{...trec.frozenArmTarget},
   gripper:trec.frozenGripperTarget}));
 const tamperOk=tNew&&tFbNew===null&&tSnap&&trec.feedbackConfirmedAt!==null;
 const f=rig();f.send('Enable');f.send('Stop');const frec=f.core.stopRecord;
 const forced=f.send('ForceResetTask',{confirm:true});
 const fForged=f.core.onTelemetry(tele(f,f.core.lastSeq+1,
  {stopAck:frec.stopNonce,armActual:{...frec.frozenArmTarget},
   gripper:frec.frozenGripperTarget}));
 const forceOk=forced.ok&&frec.supersededBy==='task-reset'&&fForged&&
  frec.feedbackConfirmedAt===null;
 check('R6-01','Node frozen snapshot immutable; resumed arm/gripper/Move supersedes, old nonce vs new/snapshot target never confirms; tampered target confirms only at snapshot; ForceReset terminates',
  rec.carrierId==='R-02'&&rec.sessionId===r.core.sessionId&&
  JSON.stringify(snap)===JSON.stringify(armAtStop)&&immutable&&resumed.ok&&
  supersededBy==='motion-resumed:SetArmTarget'&&forgedNew&&fbNew===null&&
  forgedSnap&&rec.feedbackConfirmedAt===null&&r.sim.armTarget.reach===1.5&&
  grec.frozenGripperTarget===0.8&&opened.ok&&g.sim.gripperTarget===0&&
  grec.supersededBy==='motion-resumed:Gripper'&&gForged&&
  grec.feedbackConfirmedAt===null&&moveOk&&tamperOk&&forceOk,
  'snap='+JSON.stringify(snap)+' supersededBy='+supersededBy);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 c.dispatch(page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}));
 b.step(0.016,[]);
 const armAtStop={...b.armActual};
 c.dispatch(page.Intent.simple('Stop'));const rec=c.stopRecord;
 const snap={...rec.frozenArmTarget},snapGrip=rec.frozenGripperTarget;
 let immutable=Object.isFrozen(rec.frozenArmTarget);
 try{rec.frozenArmTarget={reach:9,height:9,lateral:9};}catch(e){}
 immutable=immutable&&rec.frozenArmTarget.reach===snap.reach;
 const resumed=c.dispatch(page.Intent.armTarget({reach:1.5,height:1.9,lateral:0}));
 const supersededBy=rec.supersededBy;
 const forgedNew=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec.stopNonce,
  armActual:{reach:1.5,height:1.9,lateral:0},gripper:b.gripperTarget});
 const fbNew=rec.feedbackConfirmedAt;
 const forgedSnap=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec.stopNonce,armActual:{...snap},gripper:snapGrip});
 const c2=new page.ControlCore(()=>{});pageCores.push(c2);
 const b2=new page.SixWheelArmAdapter();
 c2.attachWorld(new page.ManipulationWorld());c2.attach(b2);c2.feedTelemetry();
 c2.dispatch(page.Intent.simple('Enable'));
 b2.gripper=0.8;b2.gripperTarget=1;
 c2.dispatch(page.Intent.simple('Stop'));const grec=c2.stopRecord;
 const opened=c2.dispatch(page.Intent.gripper('open'));
 const gForged=c2.onTelemetry({...b2.telemetry(),seq:c2.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:grec.stopNonce,
  armActual:{...grec.frozenArmTarget},gripper:0});
 check('R6-02','page frozen snapshot immutable; resumed arm/gripper supersedes, old nonce never confirms',
  rec.carrierId===b.id&&rec.sessionId===c.sessionId&&
  JSON.stringify(snap)===JSON.stringify(armAtStop)&&immutable&&resumed&&
  supersededBy==='motion-resumed:SetArmTarget'&&forgedNew&&fbNew===null&&
  forgedSnap&&rec.feedbackConfirmedAt===null&&b.armTarget.reach===1.5&&
  grec.frozenGripperTarget===0.8&&opened&&b2.gripperTarget===0&&
  grec.supersededBy==='motion-resumed:Gripper'&&gForged&&
  grec.feedbackConfirmedAt===null,
  'snap='+JSON.stringify(snap)+' supersededBy='+supersededBy,'page-extracted');}
// R6-03/04 stationary + consecutive Stop: independent records
{const r=rig();r.send('Enable');
 const s1=r.send('Stop');const rec1=r.core.stopRecord;
 const s2=r.send('Stop');const rec2=r.core.stopRecord;
 const firstSuperseded=rec1.supersededBy;
 r.feed(); // adapter echoes rec2 nonce at snapshot
 const s3=r.send('Stop');const rec3=r.core.stopRecord;
 const n=rig(new SimCarrier('R-01',{arm:false}));n.send('Enable');
 const ns=n.send('Stop');const nrec=n.core.stopRecord;n.feed();
 const noArmOk=ns.ok&&nrec.alreadyStopped&&nrec.hasArm===false&&
  nrec.frozenArmTarget===null&&nrec.frozenGripperTarget===null&&
  nrec.feedbackConfirmedAt!==null;
 check('R6-03','Node stationary/consecutive Stop each independent ALREADY_STOPPED record; unconfirmed superseded, confirmed kept; no-arm snapshot null confirms on chassis+nonce',
  s1.ok&&/ALREADY_STOPPED/.test(s1.detail)&&rec1.alreadyStopped&&
  rec1.actualStopMs===0&&s2.ok&&rec2!==rec1&&
  rec2.stopNonce!==rec1.stopNonce&&rec2.alreadyStopped&&
  firstSuperseded==='stop'&&rec1.feedbackConfirmedAt===null&&
  rec2.feedbackConfirmedAt!==null&&s3.ok&&rec3!==rec2&&rec3.alreadyStopped&&
  rec2.supersededAt===null&&r.core.stopHistory.length===3&&noArmOk,
  'hist='+r.core.stopHistory.length);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const s1=c.dispatch(page.Intent.simple('Stop'));const rec1=c.stopRecord;
 const s2=c.dispatch(page.Intent.simple('Stop'));const rec2=c.stopRecord;
 const firstSuperseded=rec1.supersededBy;
 c.feedTelemetry();
 const s3=c.dispatch(page.Intent.simple('Stop'));const rec3=c.stopRecord;
 check('R6-04','page stationary/consecutive Stop each independent alreadyStopped record; unconfirmed superseded, confirmed kept',
  s1&&rec1.alreadyStopped&&rec1.actualStopMs===0&&s2&&rec2!==rec1&&
  rec2.stopNonce!==rec1.stopNonce&&rec2.alreadyStopped&&
  firstSuperseded==='stop'&&rec1.feedbackConfirmedAt===null&&
  rec2.feedbackConfirmedAt!==null&&s3&&rec3!==rec2&&rec3.alreadyStopped&&
  rec2.supersededAt===null&&c.stopHistory.length===3,
  'hist='+c.stopHistory.length,'page-extracted');}
// R6-05 Reset session isolation (Node)
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.send('EStop');const rec=r.core.stopRecord;
 const oldSession=r.core.sessionId,oldNonce=rec.stopNonce;
 const snap={...rec.frozenArmTarget},snapGrip=rec.frozenGripperTarget;
 for(let i=0;i<20;i++)r.sim.step(0.05); // decay, no feed: stays unconfirmed
 const reset=r.send('Reset');
 const forged=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {stopAck:oldNonce,armActual:{...snap},gripper:snapGrip}));
 const w=rig();w.send('Enable');w.send('Stop');const wrec=w.core.stopRecord;
 const wOldSession=w.core.sessionId;
 const sw=w.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const wForged=w.core.onTelemetry(P.telemetry(w.core.lastSeq+1,'sim',
  {x:0,z:0,heading:0},false,{carrierId:'R-01',sessionId:w.core.sessionId,
   at:w.now,actualSpeed:0,stopAck:wrec.stopNonce,
   armActual:{...wrec.frozenArmTarget},gripper:wrec.frozenGripperTarget}));
 const switchOk=sw.ok&&wrec.supersededBy==='session-ended:switch'&&
  w.core.sessionId!==wOldSession&&wForged&&wrec.feedbackConfirmedAt===null;
 check('R6-05','Node Reset/switch ends session: old record bound carrier/session, superseded session-ended:reset/switch, nonce cleared, new-session old-nonce sample cannot confirm',
  rec.carrierId==='R-02'&&rec.sessionId===oldSession&&reset.ok&&
  r.core.state==='OFFLINE'&&r.core.sessionId!==oldSession&&
  rec.supersededBy==='session-ended:reset'&&r.sim.stopAckNonce===null&&
  forged&&rec.feedbackConfirmedAt===null&&switchOk,
  'oldSession='+oldSession+' newSession='+r.core.sessionId);}
// R6-06 Reconnect session isolation (page)
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.move(0.8,0));
 for(let i=0;i<30;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}
 c.dispatch(page.Intent.simple('Stop'));const rec1=c.stopRecord;
 const oldSession=c.sessionId;
 c.onDisconnect();const rec2=c.stopRecord;
 for(let i=0;i<100;i++){clock.now+=16;b.step(0.016,[]);}
 c.onReconnect();
 const nonceCleared=b.stopAckNonce===null;
 c.feedTelemetry();
 const forged2=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec2.stopNonce,
  armActual:{...rec2.frozenArmTarget},gripper:rec2.frozenGripperTarget});
 const forged1=c.onTelemetry({...b.telemetry(),seq:c.lastSeq+1,at:clock.now,
  actualSpeed:0,stopAck:rec1.stopNonce,
  armActual:{...rec1.frozenArmTarget},gripper:rec1.frozenGripperTarget});
 check('R6-06','page Reconnect ends session: disconnect record superseded session-ended:reconnect, nonce cleared, new-session old-nonce samples cannot confirm',
  rec1.sessionId===oldSession&&rec1.supersededBy==='disconnect'&&
  rec2.reason==='disconnect'&&rec2.sessionId===oldSession&&
  rec2.supersededBy==='session-ended:reconnect'&&c.sessionId!==oldSession&&
  nonceCleared&&forged2&&forged1&&
  rec1.feedbackConfirmedAt===null&&rec2.feedbackConfirmedAt===null,
  'oldSession='+oldSession+' newSession='+c.sessionId,'page-extracted');}
// R6-07 legacy grip unified ignore (differential + confirmation)
{const clock={now:10000};const page=loadPageAdapters(clock);
 const base=()=>({kind:'Telemetry',version:3,seq:100,state:'s',
  pos:{x:0,z:0,heading:0},holding:false,carrierId:'R-02',sessionId:'sess-1',
  at:10000,actualSpeed:0,targetSpeed:0,gripper:0,
  armActual:{reach:1.2,height:2.3,lateral:0},stopAck:null});
 const cases=[
  ['grip bad + gripper 0',t=>t.grip='bad',true,0],
  ['grip bad, no gripper',t=>{delete t.gripper;t.grip='bad';},true,undefined],
  ['grip valid, no gripper',t=>{delete t.gripper;t.grip=0.5;},true,undefined],
  ['gripper bad + grip 0',t=>{t.gripper='bad';t.grip=0;},false,undefined]];
 const runNode=m=>{const core=new ControlCore({now:()=>clock.now});
  const sim=new SimCarrier('R-02');core.attachWorld(new World());core.attach(sim);
  const t=base();m(t);const ok=core.onTelemetry(t);
  return{ok,gripper:core.lastTelemetry?core.lastTelemetry.gripper:undefined,
   grip:core.lastTelemetry?core.lastTelemetry.grip:undefined};};
 const runPage=m=>{const core=new page.ControlCore(()=>{});
  const ad=new page.SixWheelArmAdapter();
  core.attachWorld(new page.ManipulationWorld());core.attach(ad);
  const t=base();m(t);const ok=core.onTelemetry(t);
  return{ok,gripper:core.lastTelemetry?core.lastTelemetry.gripper:undefined,
   grip:core.lastTelemetry?core.lastTelemetry.grip:undefined};};
 const bad=cases.filter(([,m,exp,expGrip])=>{
  const n=runNode(m),pg=runPage(m);
  return n.ok!==exp||pg.ok!==exp||n.gripper!==expGrip||pg.gripper!==expGrip||
   n.grip!==undefined||pg.grip!==undefined;
 }).map(([n])=>n);
 const r=rig();r.send('Enable');r.send('Stop');const rec=r.core.stopRecord;
 const gripOnly=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {stopAck:rec.stopNonce,armActual:{...rec.frozenArmTarget},
   grip:rec.frozenGripperTarget}));
 const fbGripOnly=rec.feedbackConfirmedAt;
 const gripperOk=r.core.onTelemetry(tele(r,r.core.lastSeq+1,
  {stopAck:rec.stopNonce,armActual:{...rec.frozenArmTarget},
   gripper:rec.frozenGripperTarget}));
 const pclock={now:0};const ppage=loadPageAdapters(pclock);
 const pc=new ppage.ControlCore(()=>{});pageCores.push(pc);
 const pb=new ppage.SixWheelArmAdapter();
 pc.attachWorld(new ppage.ManipulationWorld());pc.attach(pb);pc.feedTelemetry();
 pc.dispatch(ppage.Intent.simple('Enable'));
 pc.dispatch(ppage.Intent.simple('Stop'));const prec=pc.stopRecord;
 const pGripSample={...pb.telemetry(),seq:pc.lastSeq+1,at:pclock.now,
  actualSpeed:0,stopAck:prec.stopNonce,
  armActual:{...prec.frozenArmTarget},grip:prec.frozenGripperTarget};
 delete pGripSample.gripper;
 const pGripOnly=pc.onTelemetry(pGripSample);
 const pFbGripOnly=prec.feedbackConfirmedAt;
 const pGripperOk=pc.onTelemetry({...pb.telemetry(),seq:pc.lastSeq+1,
  at:pclock.now,actualSpeed:0,stopAck:prec.stopNonce,
  armActual:{...prec.frozenArmTarget},gripper:prec.frozenGripperTarget});
 check('R6-07','grip unified ignore Node/page: never normalized into stored gripper, grip-only nonce sample cannot confirm, canonical gripper does; gripper bad rejected both',
  bad.length===0&&gripOnly&&fbGripOnly===null&&gripperOk&&
  rec.feedbackConfirmedAt!==null&&pGripOnly&&pFbGripOnly===null&&
  pGripperOk&&prec.feedbackConfirmedAt!==null,
  'bad='+JSON.stringify(bad));}


// ===== R7 carrier-switch precondition unification (Node + page) =====
// Unified semantics: arm OR gripper pending (target-actual>0.02) refuses
// the switch AND freezes BOTH actuators at actual + zeroes chassis cmd
// (_stopAll 'switch-refused', ACTIVE->READY); carrier/session unchanged.
// Retry after freeze succeeds only once chassis actual speed <=0.15.
// Successful handover quiesces the OLD carrier before the swap (targets
// frozen to actual incl. sub-eps residual, cmd zero, deadlines cleared,
// parked halted until re-attach safeInitialize), so stepping the old
// carrier afterwards executes no legacy target.
function r7Page(){
 const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter(),a=new page.WheeledAdapter();
 c.attachWorld(new page.ManipulationWorld());c.attach(b);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const stepB=(n)=>{for(let i=0;i<n;i++){clock.now+=16;b.step(0.016,[]);c.feedTelemetry();}};
 return{clock,page,c,b,a,stepB};
}
const r7Frozen=(ad)=>JSON.stringify(ad.armTarget)===JSON.stringify(ad.armActual)&&
 ad.gripperTarget===ad.gripper;
// R7-01 arm travelling -> switch refused + frozen (Node + page)
{const r=rig();r.send('Enable');
 r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});r.steps(3);
 const sess=r.core.sessionId,armAt={...r.sim.armActual};
 const pendingBefore=r.core.armOnlyPending();
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const nodeOk=pendingBefore&&!sw.ok&&r.core.adapter===r.sim&&
  r.core.sessionId===sess&&r.core.state==='READY'&&
  JSON.stringify(r.sim.armTarget)===JSON.stringify(armAt)&&
  JSON.stringify(r.sim.armActual)===JSON.stringify(armAt)&&r7Frozen(r.sim)&&
  r.core.armDeadline===0&&r.core.gripperDeadline===0&&
  r.core.cmd.throttle===0&&r.sim.cmd.throttle===0&&
  r.core.stopRecord&&r.core.stopRecord.reason==='switch-refused'&&
  r.core.lastRejection.type==='SwitchCarrier';
 const p=r7Page();
 p.c.dispatch(p.page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}));
 p.stepB(3);
 const psess=p.c.sessionId,parmAt={...p.b.armActual};
 const pPending=p.c._armOnlyPending();
 const psw=p.c.switchTo(p.a);
 const pageOk=pPending&&psw===false&&p.c.adapter===p.b&&
  p.c.sessionId===psess&&p.c.state==='READY'&&
  JSON.stringify(p.b.armTarget)===JSON.stringify(parmAt)&&
  JSON.stringify(p.b.armActual)===JSON.stringify(parmAt)&&r7Frozen(p.b)&&
  p.c.armDeadline===0&&p.c.gripperDeadline===0&&
  p.c.cmd.throttle===0&&p.b.cmd.throttle===0&&
  p.c.stopRecord&&p.c.stopRecord.reason==='switch-refused'&&
  p.c.lastRejection.type==='SwitchCarrier';
 check('R7-01','arm travelling switch refused Node+page: both actuators frozen at actual, deadlines/cmd zero, carrier/session/state unchanged, switch-refused record',
  nodeOk&&pageOk,'node='+nodeOk+' page='+pageOk+' pageAdapter='+(p.c.adapter&&p.c.adapter.id));}
// R7-02 gripper travelling (+arm offset) -> switch refused, BOTH frozen
{const r=rig();r.send('Enable');
 r.sim.armTarget={reach:2,height:1.2,lateral:0};
 r.sim.gripper=0.2;r.sim.gripperTarget=1;
 r.core.armDeadline=r.now+1500;r.core.gripperDeadline=r.now+1500;
 const sess=r.core.sessionId,armAt={...r.sim.armActual};
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const nodeOk=!sw.ok&&r.core.adapter===r.sim&&r.core.sessionId===sess&&
  r.core.state==='READY'&&JSON.stringify(r.sim.armTarget)===JSON.stringify(armAt)&&
  r.sim.gripperTarget===0.2&&r.sim.gripper===0.2&&!r.sim.holding&&
  r.core.armDeadline===0&&r.core.gripperDeadline===0&&
  r.core.stopRecord&&r.core.stopRecord.reason==='switch-refused';
 const p=r7Page();
 p.b.armTarget={reach:2,height:1.2,lateral:0};
 p.b.gripper=0.2;p.b.gripperTarget=1;
 p.c.armDeadline=p.clock.now+1500;p.c.gripperDeadline=p.clock.now+1500;
 const psess=p.c.sessionId,parmAt={...p.b.armActual};
 const psw=p.c.switchTo(p.a);
 const pageOk=psw===false&&p.c.adapter===p.b&&p.c.sessionId===psess&&
  p.c.state==='READY'&&JSON.stringify(p.b.armTarget)===JSON.stringify(parmAt)&&
  p.b.gripperTarget===0.2&&p.b.gripper===0.2&&!p.b.holding&&
  p.c.armDeadline===0&&p.c.gripperDeadline===0&&
  p.c.stopRecord&&p.c.stopRecord.reason==='switch-refused';
 check('R7-02','gripper travelling switch refused Node+page: arm+gripper both frozen at actual (gripper 0.2), holding untouched, carrier/session unchanged',
  nodeOk&&pageOk,'node='+nodeOk+' page='+pageOk+' pageAdapter='+(p.c.adapter&&p.c.adapter.id));}
// R7-03 freeze then retry: chassis still fast -> refused again; stopped -> ok
{const r=rig();r.send('Enable');
 r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});
 r.send('Move',{throttle:0.8,steer:0});r.step();
 const speedBefore=Math.abs(r.sim.actualSpeed);
 const next=new SimCarrier('R-01',{arm:false});
 const sw1=r.core.switchTo(next);
 const stateAfter1=r.core.state,cmdAfter1=r.core.cmd.throttle;
 const frozen1=r7Frozen(r.sim),adapterAfter1=r.core.adapter===r.sim;
 const sw2=r.core.switchTo(next); // chassis actual still >0.15
 const adapterAfter2=r.core.adapter===r.sim;
 r.steps(20);
 const speedStopped=Math.abs(r.sim.actualSpeed);
 const sessBefore=r.core.sessionId;
 const sw3=r.core.switchTo(next);
 const nodeOk=speedBefore>0.15&&!sw1.ok&&stateAfter1==='READY'&&
  cmdAfter1===0&&frozen1&&adapterAfter1&&!sw2.ok&&adapterAfter2&&
  speedStopped<=0.15&&sw3.ok&&r.core.adapter===next&&
  r.core.state==='OFFLINE'&&r.core.sessionId!==sessBefore&&
  r.sim.halted===true&&r7Frozen(r.sim)&&r.sim.cmd.throttle===0&&
  r.core.armDeadline===0&&r.core.gripperDeadline===0&&next.cmd.throttle===0;
 const p=r7Page();
 p.c.dispatch(p.page.Intent.move(0.8,0));p.stepB(30);
 p.c.dispatch(p.page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}));
 p.c.dispatch(p.page.Intent.move(0.8,0));p.stepB(1);
 const pSpeedBefore=Math.abs(p.b.speed);
 const psw1=p.c.switchTo(p.a);
 const pStateAfter1=p.c.state,pCmdAfter1=p.c.cmd.throttle;
 const pFrozen1=r7Frozen(p.b),pAdapterAfter1=p.c.adapter===p.b;
 const psw2=p.c.switchTo(p.a);
 const pAdapterAfter2=p.c.adapter===p.b;
 for(let i=0;i<200&&Math.abs(p.b.speed)>0.15;i++)p.stepB(1);
 const pSpeedStopped=Math.abs(p.b.speed);
 const psessBefore=p.c.sessionId;
 const psw3=p.c.switchTo(p.a);
 const pageOk=pSpeedBefore>0.15&&psw1===false&&pStateAfter1==='READY'&&
  pCmdAfter1===0&&pFrozen1&&pAdapterAfter1&&psw2===false&&pAdapterAfter2&&
  pSpeedStopped<=0.15&&psw3===true&&p.c.adapter===p.a&&
  p.c.state==='OFFLINE'&&p.c.sessionId!==psessBefore&&
  p.b.halted===true&&r7Frozen(p.b)&&p.b.cmd.throttle===0&&
  p.c.armDeadline===0&&p.c.gripperDeadline===0&&p.a.cmd.throttle===0;
 check('R7-03','freeze-then-retry Node+page: arm+chassis moving refused/frozen ACTIVE->READY, immediate retry refused (actual>0.15), after stopping retry succeeds OFFLINE, old parked halted+frozen',
  nodeOk&&pageOk,'node='+nodeOk+' page='+pageOk+
  ' speeds='+speedBefore.toFixed(2)+'/'+pSpeedBefore.toFixed(2));}
// R7-04 after handover old carrier executes no legacy target
{const r=rig();r.send('Enable');
 r.sim.armTarget={reach:r.sim.armActual.reach+0.015,
  height:r.sim.armActual.height,lateral:0};
 r.sim.gripper=0.5;r.sim.gripperTarget=0.515;
 r.core.armDeadline=r.now+1500;r.core.gripperDeadline=r.now+1500;
 r.core.cmd={throttle:0.2,steer:0.1};r.sim.cmd={throttle:0.2,steer:0.1};
 const sw=r.core.switchTo(new SimCarrier('R-01',{arm:false}));
 const frozenAtHandover=r7Frozen(r.sim)&&r.sim.cmd.throttle===0&&
  r.sim.halted===true&&r.core.armDeadline===0&&r.core.gripperDeadline===0;
 const armAt={...r.sim.armActual},gripAt=r.sim.gripper,xAt=r.sim.x,zAt=r.sim.z;
 r.sim.armTarget={reach:2.3,height:0.45,lateral:0};r.sim.gripperTarget=1;
 for(let i=0;i<40;i++)r.sim.step(0.05);
 const nodeOk=sw.ok&&frozenAtHandover&&
  JSON.stringify(r.sim.armActual)===JSON.stringify(armAt)&&
  r.sim.gripper===gripAt&&r.sim.x===xAt&&r.sim.z===zAt;
 const p=r7Page();
 p.b.armTarget={reach:p.b.armActual.reach+0.015,
  height:p.b.armActual.height,lateral:0};
 p.b.gripper=0.5;p.b.gripperTarget=0.515;
 p.c.armDeadline=p.clock.now+1500;p.c.gripperDeadline=p.clock.now+1500;
 p.c.cmd={throttle:0.2,steer:0.1};p.b.cmd={throttle:0.2,steer:0.1};
 const psw=p.c.switchTo(p.a);
 const pFrozenAtHandover=r7Frozen(p.b)&&p.b.cmd.throttle===0&&
  p.b.halted===true&&p.c.armDeadline===0&&p.c.gripperDeadline===0;
 const parmAt={...p.b.armActual},pgripAt=p.b.gripper,pxAt=p.b.x,pzAt=p.b.z;
 p.b.armTarget={reach:2.3,height:0.45,lateral:0};p.b.gripperTarget=1;
 for(let i=0;i<100;i++)p.b.step(0.016,[]);
 const pageOk=psw===true&&pFrozenAtHandover&&
  JSON.stringify(p.b.armActual)===JSON.stringify(parmAt)&&
  p.b.gripper===pgripAt&&p.b.x===pxAt&&p.b.z===pzAt;
 check('R7-04','handover quiesces old carrier Node+page: sub-eps residual frozen to actual, cmd/deadlines zero, parked halted; stepping old carrier (even with tampered far target) moves nothing',
  nodeOk&&pageOk,'node='+nodeOk+' page='+pageOk);}
 // R7-05 Node/HTML differential: same sequence, same results+side effects
{const r=rig();r.send('Enable');
 const sess0=r.core.sessionId;
 r.send('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}});r.steps(3);
 const next=new SimCarrier('R-01',{arm:false});
 const sw1=r.core.switchTo(next);
 const v1=[sw1.ok,r.core.adapter===r.sim,r.core.state,
  r.core.sessionId===sess0,r7Frozen(r.sim),
  r.core.armDeadline===0&&r.core.gripperDeadline===0,
  r.core.cmd.throttle===0&&r.sim.cmd.throttle===0,
  r.core.stopRecord&&r.core.stopRecord.reason];
 const sw2=r.core.switchTo(next);
 const v2=[sw2.ok,r.core.state,r.core.sessionId!==sess0,
  r.sim.halted===true,r7Frozen(r.sim),r.sim.cmd.throttle===0,
  r.core.cmd.throttle===0,next.cmd.throttle===0];
 r.feed();const en=r.send('Enable');
 const sw3=r.core.switchTo(r.sim);
 const nodeVec=[...v1,...v2,en.ok,sw3.ok,r.core.state,
  r.sim.halted===false,r7Frozen(r.sim),next.halted===true];
 const p=r7Page();
 const psess0=p.c.sessionId;
 p.c.dispatch(p.page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}));
 p.stepB(3);
 const psw1=p.c.switchTo(p.a);
 const pv1=[psw1,p.c.adapter===p.b,p.c.state,
  p.c.sessionId===psess0,r7Frozen(p.b),
  p.c.armDeadline===0&&p.c.gripperDeadline===0,
  p.c.cmd.throttle===0&&p.b.cmd.throttle===0,
  p.c.stopRecord&&p.c.stopRecord.reason];
 const psw2=p.c.switchTo(p.a);
 const pv2=[psw2,p.c.state,p.c.sessionId!==psess0,
  p.b.halted===true,r7Frozen(p.b),p.b.cmd.throttle===0,
  p.c.cmd.throttle===0,p.a.cmd.throttle===0];
 p.c.feedTelemetry();
 const pen=p.c.dispatch(p.page.Intent.simple('Enable'));
 const psw3=p.c.switchTo(p.b);
 const pageVec=[...pv1,...pv2,pen,psw3,p.c.state,
  p.b.halted===false,r7Frozen(p.b),p.a.halted===true];
 const expected=[false,true,'READY',true,true,true,true,'switch-refused',
  true,'OFFLINE',true,true,true,true,true,true,
  true,true,'OFFLINE',true,true,true];
 check('R7-05','Node/HTML switch differential: refuse+freeze -> retry success -> Enable new -> switch back (parked old un-halted by safeInitialize, other parked) identical results/side effects',
  JSON.stringify(nodeVec)===JSON.stringify(expected)&&
  JSON.stringify(pageVec)===JSON.stringify(expected),
  'node='+JSON.stringify(nodeVec)+' page='+JSON.stringify(pageVec));}

// ===== M10 metrics integrity =====
const invariantViolations=allCores.concat(pageCores).reduce((a,c)=>a+c.violations,0);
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
 invariantViolations===0,'invariantViolations='+invariantViolations+' cores='+(allCores.length+pageCores.length));
metrics.pass=pass;metrics.fail=fail;metrics.invariantViolations=invariantViolations;
metrics.byEnv={};for(const r of rows){metrics.byEnv[r.env]=metrics.byEnv[r.env]||{pass:0,fail:0};r.ok?metrics.byEnv[r.env].pass++:metrics.byEnv[r.env].fail++;}
console.log(JSON.stringify(metrics,null,1));
const byAc={};for(const r of rows){byAc[r.ac]=byAc[r.ac]||{p:0,f:0};r.ok?byAc[r.ac].p++:byAc[r.ac].f++;}
for(const k of Object.keys(byAc).sort())console.log(k,byAc[k].p+' pass',byAc[k].f+' fail');
if(process.argv.includes('--json'))fs.writeFileSync(path.join(__dirname,'last-run.json'),JSON.stringify({rows,metrics,coreHash:hash},null,1));
process.exit(fail?1:0);
