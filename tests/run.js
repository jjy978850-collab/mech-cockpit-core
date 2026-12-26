'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const coreModule=require('../core/control-core');
const {ControlCore}=coreModule;
const P=require('../core/protocol');
const {SimCarrier,surveyCarrier}=require('../sim/simulator');
const {installTransportPlugins}=require('../plugins/compose');
const {ERR:MANIP_ERR}=require('../plugins/manipulation');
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
 core.attach(sim);const plugins=installTransportPlugins(core);
 const world=plugins.world;
 const api={core,sim,world,plugins,get task(){return plugins.transport.state;},
  cubeDistance:()=>plugins.cubeDistance(),get now(){return now;},
  send:(a,p={},ttl=1000,id)=>{const t0=process.hrtime.bigint();
    // V0.4: rig 是本地手动操作者；Reset/切换/重连后旧租约失效，
    // Enable 前显式重新申请（不自动恢复运动）。
    if(a==='Enable'&&!core.lease&&!core.pendingHandover&&!core.estop&&!core.fault)
      core.dispatchCommand(P.command('AcquireControl',
        {ownerId:'local-manual',ttlMs:600000},now,1000));
    // Operator issuing Reset now binds to the current latch (R5);
    // explicit params (stale/expired crafted cases) are left untouched.
    if(a==='Reset'&&p.resetNonce===undefined)p={...core.resetParams(),...p};
    const r=core.dispatchCommand(P.command(a,p,now,ttl,id));
    cmdResponseMs.push(Number(process.hrtime.bigint()-t0)/1e6);return r;},
  feed:()=>core.onTelemetry(core.adapter.telemetry()),
  advance:(ms)=>{now+=ms;core.tick(now);},
  step:(dt=0.05)=>{now+=dt*1000;sim.step(dt);core.tick(now);api.feed();},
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
 const d=r.cubeDistance();const g=r.send('Gripper',{action:'close'});const held=r.sim.holding;
 r.armTo({reach:1.5,height:1.9,lateral:0});r.driveTo(-7);
 r.armTo({reach:1.2,height:0.6,lateral:0});
 const rel=r.send('Gripper',{action:'open'});r.steps(20);
 return{r,d,g,held,rel,complete:r.task.complete,err:r.task.lastPlacement?.dist};
}
function transportWeb(){
 const clock={now:0};const page=loadPageAdapters(clock);
 const carrier=new WebPageCarrier(page,clock);
 // rig clock is internal; sync page performance clock via carrier nowFn is set
 // by core attach to rig clock. Page Intent not used; canonical core drives.
 const r=rig(carrier);r.send('Enable');
 r.driveTo(5.0); // page carrier heading pi, gripper z = z-reach = 3 = cube
 r.armTo({reach:2.0,height:0.45,lateral:0});
 const d=r.cubeDistance();const g=r.send('Gripper',{action:'close'});const held=carrier.holding;
 r.armTo({reach:1.5,height:1.9,lateral:0});r.driveTo(-5.8);
 r.armTo({reach:1.2,height:0.6,lateral:0});
 const rel=r.send('Gripper',{action:'open'});r.steps(20);
 return{r,carrier,page,d,g,held,rel,complete:r.task.complete,err:r.task.lastPlacement?.dist};
}
const tele=(r,seq,extra={})=>P.telemetry(seq,'sim',{x:0,z:0,heading:0},false,
 {carrierId:r.sim.id,sessionId:r.core.sessionId,at:r.now,actualSpeed:0,...extra});
const snapshot=r=>JSON.stringify({s:r.core.state,e:r.core.estop,f:r.core.fault,cmd:r.core.cmd,
 x:r.sim.x,z:r.sim.z,hold:r.sim.holding,armT:r.sim.armTarget,grip:r.sim.gripperTarget,
 task:r.task.graspAttempts});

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
 const a=r.core.dispatchCommand(cmd);const attempts=r.task.graspAttempts;
 const b=r.core.dispatchCommand(cmd);
 check('AC08','duplicate not re-executed #'+(i+1),a.ok&&!b.ok&&b.code===P.ERR.DUPLICATE&&r.task.graspAttempts===attempts);}
// AC09 reorder x10 (session-bound telemetry)
for(let i=0;i<10;i++){const r=rig();
 const ok1=r.core.onTelemetry(tele(r,500,{pos:{x:5,z:0,heading:0}}));
 const ok2=r.core.onTelemetry(tele(r,300,{pos:{x:3,z:0,heading:0}}));
 const ok3=r.core.onTelemetry(tele(r,500,{pos:{x:99,z:0,heading:0}}));
 check('AC09','stale telemetry dropped #'+(i+1),ok1&&!ok2&&!ok3&&r.core.lastTelemetry.pos.x===5);}
// AC10 reconnect no auto resume x10 (+ motion refused until fresh telemetry)
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.core.onDisconnect();r.steps(20);r.core.onReconnect();
 r.core.dispatchCommand(P.command('AcquireControl',{ownerId:'local-manual',ttlMs:600000},r.now,1000));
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
 check('AC13','empty grasp holding=false',g.code===MANIP_ERR.EMPTY_GRASP&&!r.sim.holding&&!r.world.cube.held,'d='+r.cubeDistance().toFixed(2));}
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
 check('AC14','far grasp rejected gripper open',!g.ok&&g.code===MANIP_ERR.FAR_GRASP&&r.sim.gripperTarget===0);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 const g=r.send('Gripper',{action:'close'});
 check('AC14','normal grasp',g.ok&&r.sim.holding);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.armTo({reach:1.5,height:1.9,lateral:0});
 const rel=r.send('Gripper',{action:'open'});
 check('AC14','out-of-zone release judged fail, detached',!r.task.complete&&!r.sim.holding&&r.task.lastPlacement.inside===false);}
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
 check('AC14','grasp boundary d=0.60 succeeds',g.ok&&r.sim.holding,'d='+r.cubeDistance().toFixed(2));}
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
 core.attach(sim);installTransportPlugins(core);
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
 r.core.dispatchCommand(P.command('AcquireControl',{ownerId:'local-manual',ttlMs:600000},r.now,1000));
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
  !noConfirm.ok&&!viaFlag.ok&&r.sim.holding===false&&forced.ok&&r.task.forcedResets===1&&!r.world.cube.held);}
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
 c.attach(b);page.installTransportPlugins(c);
 c.dispatch(page.Intent.simple('Enable'));c.dispatch(page.Intent.simple('EStop'));
 const a2=new page.WheeledAdapter();const res=c.attach(a2);
 const en=c.dispatch(page.Intent.simple('Enable'));
 check('M08','page core attach cannot bypass estop latch',res===true&&c.state==='STOPPED'&&c.estop&&!en);}
// ===== M09 extra boundary/quality checks =====
{const r=rig();r.send('Enable');r.sim.z=0.2;r.armTo({reach:2,height:0.45,lateral:0});
 const d=r.cubeDistance();const g=r.send('Gripper',{action:'close'});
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
  g.code===MANIP_ERR.EMPTY_GRASP&&r.core.armDeadline===armDl&&r.core.gripperDeadline>r.now,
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
 const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
 core.onTelemetry(sim.telemetry());
 const send=(a,id)=>core.dispatchCommand(P.command(a,{},now,1000,id));
 send('Enable','e1');send('Stop','a');send('Stop','b');send('Stop','c');
 const bounded=core.seen.size<=3;
 now+=5000;core.onTelemetry(sim.telemetry());send('Stop','d');
 check('R2-M06','seen capacity bounded + TTL prune',bounded&&core.seen.size===1,
  'size='+core.seen.size);}
// R2-M10 invariant monitor independent of assertion failures
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.dispatchCommand(P.command('EStop',{},now,1000));
 core.cmd={throttle:1,steer:0}; // tamper: live cmd while latched
 const before=core.violations;core.tick(now);
 check('R2-M10','invariant monitor counts tampered latched cmd and zeroes it',
  core.violations>before&&core.cmd.throttle===0,'violations='+core.violations);}
// R2-PAGE index.html inline core safety gate (extracted page code)
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attach(b);page.installTransportPlugins(c);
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
 const oldTele=b.telemetry();
 const sw=c.switchTo(a);
 const oldOk=c.onTelemetry(oldTele);const newOk=c.feedTelemetry();
 check('R2-PAGE','page session isolation on carrier switch',
  sw&&!oldOk&&newOk&&c.sessionId===a.sessionId,'','page-extracted');}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 const send=(a,p={})=>core.dispatchCommand(P.command(a,p,now,1000));
 send('Enable');const mv=send('Move',{throttle:0.8,steer:0});
 now=9000;core.tick(now); // clock rollback
 const mv2=send('Move',{throttle:0.8,steer:0});
 check('R3-FUTURE','clock rollback: telemetry not fresh, motion stopped+refused',
  mv.ok&&!core.telemetryFresh()&&core.cmd.throttle===0&&!mv2.ok);}
{const clock={now:10000};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attach(b);page.installTransportPlugins(c);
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
 c.dispatch(page.Intent.simple('Enable'));
 const mv=c.dispatch(page.Intent.move(0.8,0));
 clock.now=9000;c.tick(clock.now);
 const mv2=c.dispatch(page.Intent.move(0.8,0));
 check('R3-FUTURE','page clock rollback fails closed',
  mv&&!c.telemetryFresh()&&c.cmd.throttle===0&&!mv2,'','page-extracted');}
// R3-2 dedup capacity: never evict protected ids; full rejects new (EStop exempt)
{let now=0;const core=new ControlCore({now:()=>now,seenCapacity:3,seenRetentionMs:60000});
 const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
 core.onTelemetry(sim.telemetry());
 const send=(a,id)=>core.dispatchCommand(P.command(a,
   a==='Reset'?core.resetParams():{},now,1000,id));
 send('Enable','e1');send('Stop','a');send('Stop','b');
 const dup=send('Stop','a');
 const full=send('Stop','c');const cConsumed=core.seen.has('local-manual:c');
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
 c.seenCapacity=3;c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
 const mk=(type,id)=>{const i=page.Intent.simple(type);i.id=id;return i;};
 c.dispatch(mk('Enable','e1'));c.dispatch(mk('Stop','a'));c.dispatch(mk('Stop','b'));
 const dup=c.dispatch(mk('Stop','a'));
 const full=c.dispatch(mk('Stop','c'));const reason=c.lastRejection.reason;
 const estop=c.dispatch(mk('EStop','estop1'));
 check('R3-DEDUP','page full cache: duplicate rejected, new rejected, EStop exempt',
  !dup&&!full&&/缓存已满/.test(reason)&&estop&&c.state==='STOPPED'&&c.seen.size===3&&!c.seen.has('local-manual:c'),
  reason,'page-extracted');}
// R3-3 Node/Web consistency: same input sequence, same outcomes
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);const npl=installTransportPlugins(ncore);
 const page=loadPageAdapters(clock);
 const pcore=new page.ControlCore(()=>{});pageCores.push(pcore);
 const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);const ppl=page.installTransportPlugins(pcore);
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
 ncore.dispatchCommand(P.command('AcquireControl',{ownerId:'local-manual',ttlMs:600000},clock.now,1000));
 pcore.dispatch(page.Intent.acquire('local-manual',600000));
 step('Enable',{},page.Intent.simple('Enable'));
 ncore.onDisconnect();pcore.onDisconnect();
 step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 ncore.onReconnect();pcore.onReconnect();
 step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 ncore.dispatchCommand(P.command('AcquireControl',{ownerId:'local-manual',ttlMs:600000},clock.now,1000));
 pcore.dispatch(page.Intent.acquire('local-manual',600000));
 nfeed();pfeed();step('Move',{throttle:0.5,steer:0},page.Intent.move(0.5,0));
 ncore.tick(clock.now);pcore.tick(clock.now);
 check('R3-CONSIST','same input sequence Node/page outcomes+state identical',
  JSON.stringify(nOut)===JSON.stringify(pOut)&&ncore.state===pcore.state&&
  npl.transport.state.forcedResets===1&&ppl.transport.state.forcedResets===1&&
  ncore.violations===0&&pcore.violations===0,
  'node='+JSON.stringify(nOut)+' page='+JSON.stringify(pOut));}
{const clock={now:10000};
 const ncore=new ControlCore({now:()=>clock.now});
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);installTransportPlugins(ncore);
 ncore.onTelemetry(nsim.telemetry());
 const page=loadPageAdapters(clock);
 const pcore=new page.ControlCore(()=>{});const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);page.installTransportPlugins(pcore);pcore.feedTelemetry();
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
 const b=new page.SixWheelArmAdapter();
 c.attach(b);const pl=page.installTransportPlugins(c);const w=pl.world;
 c.feedTelemetry();c.dispatch(page.Intent.simple('Enable'));
 b.holding=true;w.cube.held=true;
 const rt=c.dispatch(page.Intent.simple('ResetTask'));
 const forced=c.dispatch(page.Intent.forceResetTask());
 check('R3-CONSIST','page ForceResetTask: holding ResetTask refused, explicit force resets',
  !rt&&forced&&!b.holding&&!w.cube.held&&pl.transport.state.forcedResets===1,'','page-extracted');}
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.lastTelemetryAt=now+1000;
 const first=core.checkInvariants(now);const again=core.checkInvariants(now);
 core.lastTelemetryAt=now;core.checkInvariants(now);
 core.lastTelemetryAt=now+1000;const rebreach=core.checkInvariants(now);
 check('R3-INVARIANT','telemetry permit anomaly counted once per episode',
  first===1&&again===0&&rebreach===1&&core.violations===2&&
  core.invariantBreachLog[0].breach==='telemetry-permit-future-anchor');}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000,'e1'));
 const stop=P.command('Stop',{},now,1000,'s1');
 core.dispatchCommand(stop);core.seen.delete('local-manual:s1'); // simulate dedup bypass bug
 core.dispatchCommand(stop);
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','duplicate execution detected by monitor',
  n>=1&&core.lastInvariantBreaches.some(b=>b.startsWith('duplicate-execution')),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 sim.armActual.reach=99;
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','actuator out-of-bounds detected',
  n>=1&&core.lastInvariantBreaches.includes('actuator-out-of-bounds:armActual'),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attach(sim);installTransportPlugins(core);core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 core.dispatchCommand(P.command('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}},now,1000));
 core.armDeadline=now-1000;
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','actuator deadline overdue detected',
  n>=1&&core.lastInvariantBreaches.includes('actuator-overdue:arm'),
  JSON.stringify(core.lastInvariantBreaches));}
{let now=0;const core=new ControlCore({now:()=>now});const sim=new SimCarrier('R-02');
 core.attach(sim);const world=installTransportPlugins(core).world;core.onTelemetry(sim.telemetry());
 sim.holding=true; // world cube not held
 const n=core.checkInvariants(now);
 check('R3-INVARIANT','holding/world inconsistency detected',
  n>=1&&core.lastInvariantBreaches.includes('holding-world-mismatch'),
  JSON.stringify(core.lastInvariantBreaches));}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});const b=new page.SixWheelArmAdapter();
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();c.dispatch(page.Intent.simple('Enable'));
 b.holding=true;b.armActual.reach=99;
 const n=c.checkInvariants(clock.now);
 check('R3-INVARIANT','page invariant monitor: holding mismatch + actuator OOB',
  n>=2&&c.violations>=2&&c.lastInvariantBreaches.includes('holding-world-mismatch')&&
  c.lastInvariantBreaches.includes('actuator-out-of-bounds:armActual'),
  JSON.stringify(c.lastInvariantBreaches),'page-extracted');}


{const clock={now:10000};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{}),b=new page.SixWheelArmAdapter();
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.seenCapacity=3;c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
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
 c.seenCapacity=3;c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
  const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
  const t=base();m(t);return core.onTelemetry(t);};
 const runPage=m=>{const core=new page.ControlCore(()=>{});
  const ad=new page.SixWheelArmAdapter();
  core.attach(ad);page.installTransportPlugins(core);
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 const forceOk=forced.ok&&frec.supersededBy==='plugin-reset'&&fForged&&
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c2.attach(b2);page.installTransportPlugins(c2);c2.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
  const sim=new SimCarrier('R-02');core.attach(sim);installTransportPlugins(core);
  const t=base();m(t);const ok=core.onTelemetry(t);
  return{ok,gripper:core.lastTelemetry?core.lastTelemetry.gripper:undefined,
   grip:core.lastTelemetry?core.lastTelemetry.grip:undefined};};
 const runPage=m=>{const core=new page.ControlCore(()=>{});
  const ad=new page.SixWheelArmAdapter();
  core.attach(ad);page.installTransportPlugins(core);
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
 pc.attach(pb);ppage.installTransportPlugins(pc);pc.feedTelemetry();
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
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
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
 // 核心不隐式授权：与 Node rig 一样显式申请本地租约再 Enable
 p.c.dispatch(p.page.Intent.acquire('local-manual',600000));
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

// ===== V0.4 控制权仲裁 + 第三种载体 AC01-AC32 =====
const V4_SOURCES={'ai-a':'AI','ai-b':'AI','script-a':'Script','manual-a':'Manual'};
function v4rig(carrier){
 let now=0;const core=new ControlCore({now:()=>now,sources:V4_SOURCES});
 allCores.push(core);
 const sim=carrier||new SimCarrier('R-02');
 core.attach(sim);const plugins=installTransportPlugins(core);
 const api={core,sim,plugins,world:plugins.world,
  get task(){return plugins.transport.state;},get now(){return now;},
  setNow:v=>{now=v;},advance:ms=>{now+=ms;},
  feed:()=>core.onTelemetry(core.adapter.telemetry()),
  cmd:(action,params={},lease=null,id,ttl=1000)=>{
   const c=P.command(action,params,now,ttl,id);
   if(lease)c.source={ownerId:lease.ownerId,leaseId:lease.leaseId,generation:lease.generation};
   // 仲裁动作默认带与 params 一致的信封身份（无信封仅 local-manual）
   else if(['AcquireControl','RenewControl','ReleaseControl'].includes(action))
    c.source={ownerId:params.ownerId};
   return core.dispatchCommand(c);},
  src:(action,params,ownerId,id)=>{const c=P.command(action,params,now,1000,id);
   c.source={ownerId};return core.dispatchCommand(c);},
  acquire:(ownerId,ttlMs=10000,extra={})=>api.cmd('AcquireControl',{ownerId,ttlMs,...extra}),
  releaseManual:()=>{const l=core.leaseSnapshot();
   return l?api.cmd('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation}):null;},
  step:(dt=0.05)=>{now+=dt*1000;sim.step(dt);core.tick(now);api.feed();},
  steps:n=>{for(let i=0;i<n;i++)api.step();}};
 api.feed();return api;
}
// AC01 授予字段与代际递增
{const r=v4rig();r.releaseManual();
 const a=r.acquire('script-a',5000);const l1=a.lease;
 r.cmd('ReleaseControl',{ownerId:l1.ownerId,leaseId:l1.leaseId,generation:l1.generation});
 const b=r.acquire('ai-a',5000);const l2=b.lease;
 check('V4-AC01','grant lease fields complete, generation increments',
  a.ok&&l1.ownerId==='script-a'&&l1.sourceType==='Script'&&!!l1.leaseId&&
  l1.carrierId==='R-02'&&l1.sessionId===r.core.sessionId&&
  l1.expiresAt-l1.grantedAt===5000&&l2.generation===l1.generation+1,
  JSON.stringify(l1));}
// AC02 自声明/未知来源拒绝
{const r=v4rig();r.releaseManual();
 const self=r.acquire('script-a',5000,{sourceType:'Manual'});
 const pri=r.acquire('script-a',5000,{priority:3});
 const unk=r.acquire('nobody',5000);
 check('V4-AC02','self-declared type/priority and unknown owner rejected',
  !self.ok&&self.code===P.ERR.INVALID&&!pri.ok&&pri.code===P.ERR.INVALID&&
  !unk.ok&&unk.code===P.ERR.UNKNOWN_SOURCE&&!r.core.lease);}
// AC03 低优先级拒绝
{const r=v4rig();r.releaseManual();const ai=r.acquire('ai-a').lease;
 const low=r.acquire('script-a');
 check('V4-AC03','lower priority acquire rejected, holder unchanged',
  !low.ok&&low.code===P.ERR.PRIORITY&&r.core.lease.ownerId==='ai-a'&&
  r.core.lease.leaseId===ai.leaseId);}
// AC04 同级异源/两 AI 同时申请
{const r=v4rig();r.releaseManual();
 const first=r.acquire('ai-a');const second=r.acquire('ai-b');
 check('V4-AC04','same-level second AI rejected, first keeps lease',
  first.ok&&!second.ok&&second.code===P.ERR.PRIORITY&&r.core.lease.ownerId==='ai-a');}
// AC05/06 同主重复申请与续租凭证
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a',5000).lease;
 const again=r.acquire('ai-a',5000);
 const badId=r.cmd('RenewControl',{ownerId:'ai-a',leaseId:'x',generation:l.generation,ttlMs:9000});
 const badGen=r.cmd('RenewControl',{ownerId:'ai-a',leaseId:l.leaseId,generation:l.generation+9,ttlMs:9000});
 const badOwner=r.cmd('RenewControl',{ownerId:'ai-b',leaseId:l.leaseId,generation:l.generation,ttlMs:9000});
 r.advance(1000);const ok=r.cmd('RenewControl',
  {ownerId:'ai-a',leaseId:l.leaseId,generation:l.generation,ttlMs:9000});
 check('V4-AC05','same owner re-acquire ALREADY_OWNER; matching renew extends',
  !again.ok&&again.code===P.ERR.ALREADY_OWNER&&ok.ok&&ok.lease.expiresAt===r.now+9000);
 check('V4-AC06','renew credential mismatch (id/gen/owner) LEASE_STALE',
  [badId,badGen,badOwner].every(x=>!x.ok&&x.code===P.ERR.LEASE_STALE));}
// AC07-09/24 抢占两阶段、旧 Move/Renew 延迟拒绝
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 const moving=Math.abs(r.sim.actualSpeed)>0.05;
 const pre=r.acquire('ai-a');const pendingDuring=!!r.core.pendingHandover;
 const cmdZero=r.core.cmd.throttle===0;
 let guard=0;while(!r.core.lease&&guard++<100)r.step();
 const granted=r.core.lease&&r.core.lease.ownerId==='ai-a';
 const oldMove=r.cmd('Move',{throttle:0.8,steer:0},sc,'old-move-new-id');
 const oldRenew=r.cmd('RenewControl',
  {ownerId:sc.ownerId,leaseId:sc.leaseId,generation:sc.generation,ttlMs:9000});
 check('V4-AC07','preempt stops old intent first, grants after standstill',
  moving&&pre.ok&&pendingDuring&&cmdZero&&granted&&r.core.state==='READY',
  'speed='+r.sim.actualSpeed);
 check('V4-AC08','delayed old Move after preempt rejected, no resume',
  !oldMove.ok&&oldMove.code===P.ERR.NOT_OWNER&&r.core.cmd.throttle===0);
 check('V4-AC09','delayed old Renew after preempt rejected',
  !oldRenew.ok&&oldRenew.code===P.ERR.LEASE_STALE&&r.core.lease.ownerId==='ai-a');
 check('V4-AC24','old lease with fresh commandId still rejected',
  !oldMove.ok&&oldMove.code===P.ERR.NOT_OWNER);}
// AC10 释放停并回收不恢复
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a').lease;
 r.cmd('Enable',{},l);r.feed();r.cmd('Move',{throttle:0.8,steer:0},l);r.steps(5);
 const rel=r.cmd('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation});
 const after=r.cmd('Move',{throttle:0.8,steer:0},l);r.steps(10);
 check('V4-AC10','release stops+revokes, old command rejected, no auto-resume',
  rel.ok&&!r.core.lease&&r.core.cmd.throttle===0&&!after.ok&&after.code===P.ERR.NO_LEASE);}
// AC11-13 到期边界/入口查/回收不自动授予
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a',5000).lease;
 r.cmd('Enable',{},l);
 r.setNow(l.expiresAt-1);r.feed();
 const before=r.cmd('Move',{throttle:0.5,steer:0},l);
 r.setNow(l.expiresAt);
 const at=r.cmd('Move',{throttle:0.5,steer:0},l); // 未 tick，入口查
 const gone=!r.core.lease&&r.core.cmd.throttle===0;
 const after=r.cmd('Move',{throttle:0.5,steer:0},l);
 const re=r.acquire('ai-a',5000);
 check('V4-AC11','expiry boundary: expiresAt-1 ok, expiresAt rejected',
  before.ok&&!at.ok&&at.code===P.ERR.LEASE_EXPIRED);
 check('V4-AC12','expired without tick rejected at entry and revoked',gone);
 check('V4-AC13','after expiry no auto-grant; explicit re-acquire works',
  !after.ok&&after.code===P.ERR.NO_LEASE&&re.ok&&r.core.lease.ownerId==='ai-a');}
// AC14 交接超时 + 同 tick 超时优先
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');const pend=!!r.core.pendingHandover;
 r.advance(3001);r.core.tick(r.now); // 不 step 载体：速度未衰减，超时
 const timedOut=!r.core.pendingHandover&&!r.core.lease;
 const r2=v4rig();r2.releaseManual();const sc2=r2.acquire('script-a').lease;
 r2.cmd('Enable',{},sc2);r2.feed();r2.cmd('Move',{throttle:0.8,steer:0},sc2);r2.steps(10);
 r2.acquire('ai-a');const deadline=r2.core.pendingHandover.deadlineAt;
 for(let i=0;i<200&&Math.abs(r2.sim.actualSpeed)>0.05;i++)r2.sim.step(0.05);
 r2.setNow(deadline);r2.core.tick(r2.now); // 停稳与截止同刻
 check('V4-AC14','handover timeout cancels; timeout wins same-tick standstill',
  pend&&timedOut&&!r2.core.pendingHandover&&!r2.core.lease&&
  Math.abs(r2.sim.actualSpeed)<=0.05);}
// AC15 交接期 EStop 取消
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');const pend=!!r.core.pendingHandover;
 const es=r.src('EStop',{},'script-a');
 check('V4-AC15','EStop during handover cancels pending and latches',
  pend&&es.ok&&r.core.state==='STOPPED'&&!r.core.pendingHandover&&!r.core.lease);}
// AC16 交接期 FAULT 取消
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');const pend=!!r.core.pendingHandover;
 const f=r.core.injectFault('E9','test');
 check('V4-AC16','FAULT during handover cancels pending',
  pend&&f.ok&&r.core.state==='FAULT'&&!r.core.pendingHandover&&!r.core.lease);}
// AC17 交接期断线取消、重连不授予
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');const pend=!!r.core.pendingHandover;
 r.core.onDisconnect();const cancelled=!r.core.pendingHandover;
 r.core.onReconnect();r.feed();
 const mv=r.cmd('Move',{throttle:0.5,steer:0},sc);
 check('V4-AC17','disconnect cancels handover; reconnect grants nothing',
  pend&&cancelled&&!r.core.lease&&!mv.ok);}
// AC18 交接期切换取消、旧租约失效
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');const pend=!!r.core.pendingHandover;
 r.core.switchTo(surveyCarrier());const cancelled=!r.core.pendingHandover;
 r.steps(40);const sw=r.core.switchTo(surveyCarrier());
 const mv=r.cmd('Move',{throttle:0.5,steer:0},sc);
 check('V4-AC18','carrier switch cancels handover; old lease invalid',
  pend&&cancelled&&sw.ok&&!r.core.lease&&!mv.ok,
  'sw='+JSON.stringify(sw));}
// AC19-21 EStop 任意来源/后不恢复/Reset 不授权
{const r=v4rig();const manual=r.core.leaseSnapshot();
 r.cmd('Enable',{},manual);r.feed();r.cmd('Move',{throttle:0.8,steer:0},manual);r.steps(5);
 const es=r.src('EStop',{},'script-a');const stateAfterEs=r.core.state;r.steps(20);
 const renew=r.cmd('RenewControl',
  {ownerId:manual.ownerId,leaseId:manual.leaseId,generation:manual.generation,ttlMs:9000});
 const mv=r.cmd('Move',{throttle:0.8,steer:0},manual);
 const reset=r.cmd('Reset',r.core.resetParams());
 const leaseAfterReset=r.core.lease;
 const replay=r.cmd('Move',{throttle:0.8,steer:0},manual);
 const re=r.acquire('manual-a');
 check('V4-AC19','EStop from low-priority source not arbitrated',
  es.ok&&stateAfterEs==='STOPPED');
 check('V4-AC20','after EStop renew/old Move rejected, no motion resume',
  !renew.ok&&!mv.ok&&r.core.cmd.throttle===0);
 check('V4-AC21','Reset grants nothing; old credential replay rejected',
  reset.ok&&!leaseAfterReset&&!replay.ok&&replay.code===P.ERR.NO_LEASE&&re.ok);}
// AC22 重连/切换旧租约失效
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a').lease;
 r.cmd('Enable',{},l);r.core.onDisconnect();r.core.onReconnect();r.feed();
 const mv1=r.cmd('Move',{throttle:0.5,steer:0},l);
 const l2=r.acquire('ai-a').lease;
 const sw=r.core.switchTo(surveyCarrier());r.feed();
 const mv2=r.cmd('Move',{throttle:0.5,steer:0},l2);
 check('V4-AC22','reconnect and carrier switch invalidate old lease',
  !mv1.ok&&sw.ok&&!mv2.ok&&!r.core.lease);}
// AC23 相同 commandId 不同来源不混淆
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();
 const m1=r.cmd('Move',{throttle:0.5,steer:0},sc,'same-id');r.steps(20);
 const pre=r.acquire('manual-a');const ml=r.core.leaseSnapshot();
 r.feed();const m2=ml?r.cmd('Move',{throttle:0.5,steer:0},ml,'same-id'):null;
 check('V4-AC23','same commandId across sources not confused',
  m1.ok&&pre.ok&&!!ml&&ml.ownerId==='manual-a'&&m2.ok,
  JSON.stringify({pre,m2}));}
// AC25 新租约不继承旧目标
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();
 r.cmd('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}},sc);r.steps(3);
 const armAt={...r.sim.armActual};
 const pre=r.acquire('manual-a');
 const frozen=JSON.stringify(r.sim.armTarget)===JSON.stringify(armAt)&&
  r.core.cmd.throttle===0&&!r.core.armPending();
 check('V4-AC25','new lease inherits no old arm/chassis target',
  pre.ok&&frozen&&r.core.lease.ownerId==='manual-a');}
// AC26 时钟回拨
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a',5000).lease;
 r.cmd('Enable',{},l);r.advance(4000);
 const rem1=r.core.leaseSnapshot().remainingMs;
 r.setNow(r.now-3000);
 const rem2=r.core.leaseSnapshot().remainingMs;
 r.setNow(l.expiresAt+100);r.feed();
 const mv=r.cmd('Move',{throttle:0.5,steer:0},l);
 r.setNow(l.grantedAt+100);
 const mv2=r.cmd('Move',{throttle:0.5,steer:0},l);
 check('V4-AC26','clock rollback neither extends nor revives lease',
  rem1===1000&&rem2===1000&&!mv.ok&&!mv2.ok&&!r.core.lease,
  'rem='+rem1+'/'+rem2);}
// AC27-30 第三种载体
{const r3=surveyCarrier();const cap=r3.capabilities;
 check('V4-AC27','R-03 heterogeneous capability declaration',
  cap.arm===false&&cap.gripper===false&&cap.maxSpeed===2.2&&
  JSON.stringify(cap.poses)==='["park","scan"]'&&cap.workspace===null&&
  r3.armActual===undefined&&r3.gripper===undefined);
 const r=v4rig();const sw=r.core.switchTo(r3);
 const l=r.acquire('manual-a').lease;r.cmd('Enable',{},l);r.feed();
 const arm=r.cmd('SetArmTarget',{target:{reach:2,height:1,lateral:0}},l);
 const grip=r.cmd('Gripper',{action:'close'},l);
 check('V4-AC28','no-arm SetArmTarget/Gripper UNSUPPORTED',
  sw.ok&&!arm.ok&&arm.code===P.ERR.UNSUPPORTED&&!grip.ok&&grip.code===P.ERR.UNSUPPORTED);
 r.feed();r.cmd('Move',{throttle:0.8,steer:0},l);
 for(let i=0;i<10;i++){r.advance(50);r3.step(0.05);r.core.tick(r.now);r.feed();}
 const stop=r.cmd('Stop',{},l);
 for(let i=0;i<60;i++){r.advance(50);r3.step(0.05);r.core.tick(r.now);r.feed();}
 const rec=r.core.stopRecord;
 check('V4-AC29','no-gripper carrier Stop feedback confirms via nonce+chassis',
  stop.ok&&rec&&rec.feedbackConfirmedAt!==null&&rec.hasArm===false,
  JSON.stringify(rec&&{fb:rec.feedbackConfirmedAt,hasArm:rec.hasArm}));
 const scan=r.cmd('SetArmPose',{pose:'scan'},l);r.feed();
 const grab=r.cmd('SetArmPose',{pose:'grab'},l);
 const coreSrc2=fs.readFileSync(path.join(__dirname,'../core/control-core.js'),'utf8');
 check('V4-AC30','supported pose ok, unsupported pose UNSUPPORTED, no carrierId special-case',
  scan.ok&&r3.pose==='scan'&&!grab.ok&&grab.code===P.ERR.UNSUPPORTED&&
  !/R-03/.test(coreSrc2));}
// AC31 Node/HTML 差分（独立实例，明确预期）
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now,sources:V4_SOURCES});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);installTransportPlugins(ncore);
 const page=loadPageAdapters(clock);const pcore=new page.ControlCore(()=>{});
 pageCores.push(pcore);Object.assign(pcore.sources,V4_SOURCES);
 const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);page.installTransportPlugins(pcore);
 const nfeed=()=>ncore.onTelemetry(nsim.telemetry());
 const pfeed=()=>pcore.feedTelemetry();nfeed();pfeed();
 const nOut=[],pOut=[];let seq=0;
 const nCmd=(action,params,lease)=>{const c=P.command(action,params,clock.now,1000,'v4-'+(++seq));
  if(lease)c.source={ownerId:lease.ownerId,leaseId:lease.leaseId,generation:lease.generation};
  else if(['AcquireControl','RenewControl','ReleaseControl'].includes(action))
   c.source={ownerId:params.ownerId};
  const r=ncore.dispatchCommand(c);nOut.push([r.ok,r.code]);return r;};
 const pCmd=(intent,lease)=>{intent.id='v4-'+seq;intent.issuedAt=clock.now;intent.expiry=clock.now+1000;
  if(lease)page.Intent.withSource(intent,lease);
  const ok=pcore.dispatch(intent);
  pOut.push([ok,ok?0:(pcore.lastRejection.code||-1)]);return ok;};
 // 释放本地手动 -> Script 申请 -> Enable/Move -> AI 抢占 -> 旧 Move 拒
 // -> AI Stop -> Script EStop -> Reset -> 旧 AI Move 拒
 const nl0=ncore.leaseSnapshot(),pl0=pcore.leaseSnapshot();
 nCmd('ReleaseControl',{ownerId:nl0.ownerId,leaseId:nl0.leaseId,generation:nl0.generation});
 pCmd(page.Intent.release(pl0));
 const nSc=nCmd('AcquireControl',{ownerId:'script-a',ttlMs:10000}).lease;
 pCmd(page.Intent.acquire('script-a',10000));const pSc=pcore.leaseSnapshot();
 nfeed();pfeed();
 nCmd('Enable',{},nSc);pCmd(page.Intent.simple('Enable'),pSc);
 nfeed();pfeed();
 nCmd('Move',{throttle:0.5,steer:0},nSc);pCmd(page.Intent.move(0.5,0),pSc);
 const nAi=nCmd('AcquireControl',{ownerId:'ai-a',ttlMs:10000}).lease;
 pCmd(page.Intent.acquire('ai-a',10000));const pAi=pcore.leaseSnapshot();
 nCmd('Move',{throttle:0.5,steer:0},nSc);pCmd(page.Intent.move(0.5,0),pSc);
 nfeed();pfeed();
 nCmd('Stop',{},nAi);pCmd(page.Intent.simple('Stop'),pAi);
 const nEs=P.command('EStop',{},clock.now,1000,'v4-estop');nEs.source={ownerId:'script-a'};
 const nEsR=ncore.dispatchCommand(nEs);nOut.push([nEsR.ok,nEsR.code]);
 const pEs=page.Intent.simple('EStop');pEs.id='v4-estop';pEs.source={ownerId:'script-a'};
 const pEsOk=pcore.dispatch(pEs);pOut.push([pEsOk,pEsOk?0:(pcore.lastRejection.code||-1)]);
 for(let i=0;i<40;i++){clock.now+=50;nsim.step(0.05);pad.step(0.05,[]);nfeed();pfeed();}
 nCmd('Reset',ncore.resetParams());pCmd(page.Intent.reset(pcore));
 nCmd('Move',{throttle:0.5,steer:0},nAi);pCmd(page.Intent.move(0.5,0),pAi);
 const expected=[[true,0],[true,0],[true,0],[true,0],[true,0],
  [false,1015],[true,0],[true,0],[true,0],[false,1014]];
 check('V4-AC31','Node/HTML arbitration differential matches explicit expected',
  JSON.stringify(nOut)===JSON.stringify(expected)&&
  JSON.stringify(pOut)===JSON.stringify(expected)&&
  ncore.state===pcore.state,
  'node='+JSON.stringify(nOut)+' page='+JSON.stringify(pOut));}
// AC32 事件有界 + 页面显示 + 人工待验标注
{const r=v4rig();r.releaseManual();
 for(let i=0;i<80;i++){const l=r.acquire('ai-a',5000).lease;
  r.cmd('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation});}
 const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 check('V4-AC32','arbitration events bounded <=64; page shows holder+remaining; MANUAL PENDING',
  r.core.arbitrationEvents.length<=64&&html.includes('id="stLease"')&&
  html.includes('leaseSnapshot()'));}


// V4 对抗自查：入口授予、交接期新主指令、非主 Stop、页面 R-03
{const r=v4rig();r.releaseManual();const sc=r.acquire('script-a').lease;
 r.cmd('Enable',{},sc);r.feed();r.cmd('Move',{throttle:0.8,steer:0},sc);r.steps(10);
 r.acquire('ai-a');
 const pendMove=r.cmd('Move',{throttle:0.5,steer:0},
  {ownerId:'ai-a',leaseId:'pending',generation:99});
 const pendAcquire=r.acquire('manual-a');
 for(let i=0;i<200&&Math.abs(r.sim.actualSpeed)>0.05;i++)r.sim.step(0.05);
 const oldEntry=r.cmd('Move',{throttle:0.8,steer:0},sc); // 入口推进授予
 check('V4-EXTRA','pending: new-owner Move + higher acquire rejected; entry grants then old rejected',
  !pendMove.ok&&pendMove.code===P.ERR.HANDOVER_PENDING&&
  !pendAcquire.ok&&pendAcquire.code===P.ERR.HANDOVER_PENDING&&
  r.core.lease&&r.core.lease.ownerId==='ai-a'&&!oldEntry.ok&&oldEntry.code===P.ERR.NOT_OWNER);}
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a',5000).lease;
 r.cmd('Enable',{},l);r.feed();
 const stopNon=r.src('Stop',{},'script-a');
 const disNon=r.src('Disable',{},'script-a');
 r.setNow(l.expiresAt-1);
 const renewEdge=r.cmd('RenewControl',
  {ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation,ttlMs:5000});
 check('V4-EXTRA','non-owner Stop/Disable rejected; renew at expiresAt-1 ok',
  !stopNon.ok&&stopNon.code===P.ERR.NOT_OWNER&&!disNon.ok&&renewEdge.ok);}
{const clock={now:0};const page=loadPageAdapters(clock);
 const c=new page.ControlCore(()=>{});pageCores.push(c);
 const b=new page.SixWheelArmAdapter(),r3=new page.SurveyAdapter();
 c.attach(b);page.installTransportPlugins(c);c.feedTelemetry();
 const sw=c.switchTo(r3);c.feedTelemetry();
 const acq=c.dispatch(page.Intent.acquire('local-manual',600000));
 const l=c.leaseSnapshot();
 const en=c.dispatch(page.Intent.withSource(page.Intent.simple('Enable'),l));
 c.feedTelemetry();
 const scan=c.dispatch(page.Intent.withSource(page.Intent.armPose('scan'),l));
 const grab=c.dispatch(page.Intent.withSource(page.Intent.armPose('grab'),l));
 const grabCode=c.lastRejection.code;
 const arm=c.dispatch(page.Intent.withSource(
  page.Intent.armTarget({reach:2,height:1,lateral:0}),l));
 const armCode=c.lastRejection.code;
 check('V4-EXTRA','page R-03: switch+acquire+scan ok, grab/arm UNSUPPORTED code',
  sw&&acq&&en&&scan&&r3.pose==='scan'&&!grab&&grabCode===1003&&!arm&&armCode===1003,
  'grabCode='+grabCode+' armCode='+armCode,'page-extracted');}

// ===== V0.4 复验修复：停稳交接统一 / Enable 不隐式授权 / 身份绑定 =====
// FIX1 释放后未停稳立即申请：无主不等于可授权，进交接等停稳
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a').lease;
 r.cmd('Enable',{},l);r.feed();
 r.cmd('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}},l);
 r.cmd('Move',{throttle:0.8,steer:0},l);r.steps(10);
 const rel=r.cmd('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation});
 const moving=Math.abs(r.sim.actualSpeed)>0.05;
 const frozen=JSON.stringify(r.sim.armTarget)===JSON.stringify(r.sim.armActual)&&
  r.sim.gripperTarget===r.sim.gripper&&r.core.cmd.throttle===0;
 const acq=r.acquire('script-a');
 const pendingOk=acq.ok&&!!acq.pending&&acq.pending.ownerId==='script-a'&&
  acq.pending.fromOwnerId===null&&!r.core.lease&&
  r.core.pendingHandover.ownerId==='script-a';
 const mv=r.cmd('Move',{throttle:0.5,steer:0},
  {ownerId:'script-a',leaseId:'pending',generation:99});
 let guard=0,speedAtGrant=null;
 while(!r.core.lease&&guard++<100){r.step();
  if(r.core.lease)speedAtGrant=Math.abs(r.sim.actualSpeed);}
 check('V4-FIX1','release while moving -> acquire waits standstill handover, grants only stopped',
  rel.ok&&moving&&frozen&&pendingOk&&!mv.ok&&mv.code===P.ERR.HANDOVER_PENDING&&
  r.core.lease.ownerId==='script-a'&&!r.core.pendingHandover&&
  speedAtGrant!==null&&speedAtGrant<=0.05&&r.core.state==='READY',
  'speedAtGrant='+speedAtGrant);}
// FIX2 到期后未停稳立即申请：同统一交接
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a',400).lease;
 r.cmd('Enable',{},l);r.feed();r.cmd('Move',{throttle:0.8,steer:0},l);r.steps(5);
 r.setNow(l.expiresAt);r.core.tick(r.now); // 到期回收停旧意图，速度未衰减
 const moving=Math.abs(r.sim.actualSpeed)>0.05&&!r.core.lease;
 const acq=r.acquire('script-a');
 const pendingOk=acq.ok&&!!acq.pending&&!r.core.lease&&
  r.core.pendingHandover.ownerId==='script-a'&&r.core.cmd.throttle===0;
 let guard=0;while(!r.core.lease&&guard++<100)r.step();
 check('V4-FIX2','expiry while moving -> acquire waits standstill handover, grants only stopped',
  moving&&pendingOk&&r.core.lease.ownerId==='script-a'&&
  Math.abs(r.sim.actualSpeed)<=0.05,
  'speed='+r.sim.actualSpeed);}
// FIX3 释放后申请交接期 EStop：取消待授予并锁存，锁存中申请拒绝
{const r=v4rig();r.releaseManual();const l=r.acquire('ai-a').lease;
 r.cmd('Enable',{},l);r.feed();r.cmd('Move',{throttle:0.8,steer:0},l);r.steps(10);
 r.cmd('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation});
 const acq=r.acquire('script-a');
 const pend=!!r.core.pendingHandover&&!r.core.lease;
 const es=r.src('EStop',{},'script-a');
 const acqLatched=r.acquire('ai-a');
 check('V4-FIX3','EStop during post-release handover cancels pending, latches, acquire rejected',
  acq.ok&&pend&&es.ok&&r.core.state==='STOPPED'&&!r.core.pendingHandover&&
  !r.core.lease&&!acqLatched.ok&&acqLatched.code===P.ERR.LATCHED);}
// FIX4 无租约 Enable 两端一致 NO_LEASE；显式申请后 Enable 才行
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now,sources:V4_SOURCES});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);installTransportPlugins(ncore);
 const page=loadPageAdapters(clock);const pcore=new page.ControlCore(()=>{});
 pageCores.push(pcore);Object.assign(pcore.sources,V4_SOURCES);
 const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);page.installTransportPlugins(pcore);
 ncore.onTelemetry(nsim.telemetry());pcore.feedTelemetry();
 const nl=ncore.leaseSnapshot(),pl=pcore.leaseSnapshot();
 const nRel=P.command('ReleaseControl',
  {ownerId:nl.ownerId,leaseId:nl.leaseId,generation:nl.generation},0,1000,'fix4-rel');
 nRel.source={ownerId:nl.ownerId};ncore.dispatchCommand(nRel);
 const pRel=page.Intent.release(pl);pRel.id='fix4-rel';pRel.issuedAt=0;pRel.expiry=1000;
 pcore.dispatch(pRel);
 const nEn=ncore.dispatchCommand(P.command('Enable',{},0,1000,'fix4-en'));
 const pEnI=page.Intent.simple('Enable');pEnI.id='fix4-en';pEnI.issuedAt=0;pEnI.expiry=1000;
 const pEn=pcore.dispatch(pEnI);
 const nVec=[nEn.ok,nEn.code,ncore.state,!!ncore.lease];
 const pVec=[pEn,pcore.lastRejection.code,pcore.state,!!pcore.lease];
 // UI 层显式申请（本地手动无信封通道 / 页面 Intent 带信封）后 Enable
 const nAcq=ncore.dispatchCommand(P.command('AcquireControl',
  {ownerId:'local-manual',ttlMs:600000},0,1000,'fix4-acq'));
 const pAcqI=page.Intent.acquire('local-manual',600000);
 pAcqI.id='fix4-acq';pAcqI.issuedAt=0;pAcqI.expiry=1000;
 const pAcq=pcore.dispatch(pAcqI);
 const nEn2=ncore.dispatchCommand(P.command('Enable',{},0,1000,'fix4-en2'));
 const pEn2I=page.Intent.simple('Enable');pEn2I.id='fix4-en2';pEn2I.issuedAt=0;pEn2I.expiry=1000;
 const pEn2=pcore.dispatch(pEn2I);
 check('V4-FIX4','no-lease Enable NO_LEASE both cores (no implicit grant); explicit acquire then Enable ok',
  JSON.stringify(nVec)==='[false,1014,"OFFLINE",false]'&&
  JSON.stringify(pVec)===JSON.stringify(nVec)&&
  nAcq.ok&&pAcq&&nEn2.ok&&pEn2&&ncore.state==='READY'&&pcore.state==='READY',
  'node='+JSON.stringify(nVec)+' page='+JSON.stringify(pVec));}
// FIX5 仲裁身份绑定：信封不一致三类拒绝、无信封仅 local-manual、注册表验
{const r=v4rig();r.releaseManual();
 const raw=(action,params,source,id)=>{const c=P.command(action,params,r.now,1000,id);
  if(source)c.source=source;return r.core.dispatchCommand(c);};
 const mismatch=raw('AcquireControl',{ownerId:'manual-a',ttlMs:5000},
  {ownerId:'script-a'},'fix5-acq');
 const protoBad=!P.validateCommand(Object.assign(
  P.command('AcquireControl',{ownerId:'manual-a'},r.now,1000,'fix5-proto'),
  {source:{ownerId:'script-a'}}),r.now).ok;
 const retrySameId=raw('AcquireControl',{ownerId:'manual-a',ttlMs:5000},
  {ownerId:'manual-a'},'fix5-acq'); // 失败不消费 id
 const ml=retrySameId.lease;
 r.cmd('ReleaseControl',{ownerId:ml.ownerId,leaseId:ml.leaseId,generation:ml.generation});
 const noEnv=raw('AcquireControl',{ownerId:'ai-a',ttlMs:5000},null,'fix5-noenv');
 const unknown=raw('AcquireControl',{ownerId:'nobody',ttlMs:5000},
  {ownerId:'nobody'},'fix5-unk');
 const ai=r.acquire('ai-a',5000).lease;const exp0=r.core.lease.expiresAt;
 const renewMis=raw('RenewControl',
  {ownerId:'ai-a',leaseId:ai.leaseId,generation:ai.generation,ttlMs:9000},
  {ownerId:'script-a'},'fix5-renew');
 const releaseMis=raw('ReleaseControl',
  {ownerId:'ai-a',leaseId:ai.leaseId,generation:ai.generation},
  {ownerId:'script-a'},'fix5-release');
 const intact=r.core.lease&&r.core.lease.leaseId===ai.leaseId&&
  r.core.lease.expiresAt===exp0;
 const renewOk=r.cmd('RenewControl',
  {ownerId:'ai-a',leaseId:ai.leaseId,generation:ai.generation,ttlMs:9000});
 const releaseOk=r.cmd('ReleaseControl',
  {ownerId:'ai-a',leaseId:ai.leaseId,generation:ai.generation});
 const localNoEnv=raw('AcquireControl',{ownerId:'local-manual',ttlMs:5000},
  null,'fix5-local');
 check('V4-FIX5','source envelope identity binding acquire/renew/release; no-envelope local-manual only; registry unknown rejected',
  !mismatch.ok&&mismatch.code===P.ERR.INVALID&&protoBad&&retrySameId.ok&&
  !noEnv.ok&&noEnv.code===P.ERR.INVALID&&
  !unknown.ok&&unknown.code===P.ERR.UNKNOWN_SOURCE&&
  !renewMis.ok&&renewMis.code===P.ERR.INVALID&&
  !releaseMis.ok&&releaseMis.code===P.ERR.INVALID&&intact&&
  renewOk.ok&&releaseOk.ok&&localNoEnv.ok&&
  r.core.lease.ownerId==='local-manual',
  JSON.stringify({mismatch,noEnv,unknown,renewMis,releaseMis}));}
// FIX6 差分逐步比较：租约归属/目标冻结/交接状态副作用全序列一致
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now,sources:V4_SOURCES});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);installTransportPlugins(ncore);
 const page=loadPageAdapters(clock);const pcore=new page.ControlCore(()=>{});
 pageCores.push(pcore);Object.assign(pcore.sources,V4_SOURCES);
 const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);page.installTransportPlugins(pcore);
 const nfeed=()=>ncore.onTelemetry(nsim.telemetry());
 const pfeed=()=>pcore.feedTelemetry();nfeed();pfeed();
 const frozen=(core,ad)=>JSON.stringify(ad.armTarget)===JSON.stringify(ad.armActual)&&
  ad.gripperTarget===ad.gripper;
 const snap=(core,ad,ok,code)=>[ok,code,core.lease?core.lease.ownerId:null,
  core.pendingHandover?core.pendingHandover.ownerId:null,core.state,
  core.cmd.throttle,frozen(core,ad)];
 const nVec=[],pVec=[];let seq=0;
 const nCmd=(action,params,lease,source)=>{seq++;
  const c=P.command(action,params,clock.now,1000,'fix6-'+seq);
  if(source!==undefined){if(source)c.source=source;}
  else if(lease)c.source={ownerId:lease.ownerId,leaseId:lease.leaseId,generation:lease.generation};
  else if(['AcquireControl','RenewControl','ReleaseControl'].includes(action))
   c.source={ownerId:params.ownerId};
  const r=ncore.dispatchCommand(c);nVec.push(snap(ncore,nsim,r.ok,r.code));return r;};
 const pCmd=(intent,lease,source)=>{seq++;
  intent.id='fix6-'+seq;intent.issuedAt=clock.now;intent.expiry=clock.now+1000;
  if(source!==undefined){if(source)intent.source=source;else delete intent.source;}
  else if(lease)page.Intent.withSource(intent,lease);
  const ok=pcore.dispatch(intent);
  pVec.push(snap(pcore,pad,ok,ok?0:(pcore.lastRejection.code||-1)));return ok;};
 const stepBoth=n=>{for(let i=0;i<n;i++){clock.now+=50;
  nsim.step(0.05);pad.step(0.05,[]);ncore.tick(clock.now);pcore.tick(clock.now);
  nfeed();pfeed();}};
 const nl0=ncore.leaseSnapshot(),pl0=pcore.leaseSnapshot();
 nCmd('ReleaseControl',{ownerId:nl0.ownerId,leaseId:nl0.leaseId,generation:nl0.generation});
 pCmd(page.Intent.release(pl0));
 const nSc=nCmd('AcquireControl',{ownerId:'script-a',ttlMs:10000}).lease;
 pCmd(page.Intent.acquire('script-a',10000));const pSc=pcore.leaseSnapshot();
 nfeed();pfeed();
 nCmd('Enable',{},nSc);pCmd(page.Intent.simple('Enable'),pSc);
 nfeed();pfeed();
 nCmd('SetArmTarget',{target:{reach:2.3,height:0.45,lateral:0}},nSc);
 pCmd(page.Intent.armTarget({reach:2.3,height:0.45,lateral:0}),pSc);
 nCmd('Move',{throttle:0.8,steer:0},nSc);pCmd(page.Intent.move(0.8,0),pSc);
 stepBoth(10);
 const movingBoth=Math.abs(nsim.actualSpeed)>0.05&&Math.abs(pad.speed)>0.05;
 nCmd('ReleaseControl',{ownerId:nSc.ownerId,leaseId:nSc.leaseId,generation:nSc.generation});
 pCmd(page.Intent.release(pSc));
 nCmd('AcquireControl',{ownerId:'ai-a',ttlMs:10000});
 pCmd(page.Intent.acquire('ai-a',10000));
 const fake={ownerId:'ai-a',leaseId:'pending',generation:99};
 nCmd('Move',{throttle:0.5,steer:0},fake);
 pCmd(page.Intent.move(0.5,0),fake);
 nCmd('EStop',{},null,{ownerId:'script-a'});
 pCmd(page.Intent.simple('EStop'),null,{ownerId:'script-a'});
 nCmd('AcquireControl',{ownerId:'ai-a',ttlMs:10000});
 pCmd(page.Intent.acquire('ai-a',10000));
 stepBoth(40);
 nCmd('Reset',ncore.resetParams());pCmd(page.Intent.reset(pcore));
 nCmd('Enable',{});pCmd(page.Intent.simple('Enable'));
 nCmd('AcquireControl',{ownerId:'local-manual',ttlMs:600000},null,null);
 pCmd(page.Intent.acquire('local-manual',600000),null,null);
 nCmd('Enable',{});pCmd(page.Intent.simple('Enable'));
 nCmd('AcquireControl',{ownerId:'manual-a',ttlMs:5000},null,{ownerId:'script-a'});
 pCmd(page.Intent.acquire('manual-a',5000),null,{ownerId:'script-a'});
 nCmd('AcquireControl',{ownerId:'ai-a',ttlMs:5000},null,null);
 pCmd(page.Intent.acquire('ai-a',5000),null,null);
 nCmd('AcquireControl',{ownerId:'nobody',ttlMs:5000},null,{ownerId:'nobody'});
 pCmd(page.Intent.acquire('nobody',5000),null,{ownerId:'nobody'});
 const nl=ncore.leaseSnapshot(),pl=pcore.leaseSnapshot();
 nCmd('RenewControl',{ownerId:'local-manual',leaseId:nl.leaseId,
  generation:nl.generation,ttlMs:9000},null,{ownerId:'script-a'});
 pCmd(page.Intent.renew(pl,9000),null,{ownerId:'script-a'});
 nCmd('ReleaseControl',{ownerId:'local-manual',leaseId:nl.leaseId,
  generation:nl.generation},null,{ownerId:'script-a'});
 pCmd(page.Intent.release(pl),null,{ownerId:'script-a'});
 const F=true;
 const expected=[
  [F,0,null,null,'OFFLINE',0,F],
  [F,0,'script-a',null,'OFFLINE',0,F],
  [F,0,'script-a',null,'READY',0,F],
  [F,0,'script-a',null,'READY',0,false],
  [F,0,'script-a',null,'ACTIVE',0.8,false],
  [F,0,null,null,'READY',0,F],
  [F,0,null,'ai-a','READY',0,F],
  [false,1019,null,'ai-a','READY',0,F],
  [F,0,null,null,'STOPPED',0,F],
  [false,1005,null,null,'STOPPED',0,F],
  [F,0,null,null,'OFFLINE',0,F],
  [false,1014,null,null,'OFFLINE',0,F],
  [F,0,'local-manual',null,'OFFLINE',0,F],
  [F,0,'local-manual',null,'READY',0,F],
  [false,1011,'local-manual',null,'READY',0,F],
  [false,1011,'local-manual',null,'READY',0,F],
  [false,1020,'local-manual',null,'READY',0,F],
  [false,1011,'local-manual',null,'READY',0,F],
  [false,1011,'local-manual',null,'READY',0,F]];
 check('V4-FIX6','differential stepwise lease/pending/freeze/state side effects identical to expected',
  movingBoth&&JSON.stringify(nVec)===JSON.stringify(expected)&&
  JSON.stringify(pVec)===JSON.stringify(expected),
  'node='+JSON.stringify(nVec)+' page='+JSON.stringify(pVec));}



// ===== V0.5 业务解耦 AC01-AC12 =====
// AC01 无插件核心独立启动 + 核心无业务概念 grep 证据
{let now=0;const core=new ControlCore({now:()=>now});allCores.push(core);
 const sim=new SimCarrier('R-02');const att=core.attach(sim);
 const protoSrc=fs.readFileSync(path.join(__dirname,'../core/protocol.js'),'utf8');
 const biz=/cube|dropZone|workZone|farReject|grasp|placement|transport|manipulation/i;
 check('V5-AC01','no-plugin core starts, core/protocol free of business concepts',
  att.ok&&core.state==='OFFLINE'&&core.plugins.size===0&&
  !biz.test(coreSrc)&&!biz.test(protoSrc));}
// AC02 无插件 Move/Stop/EStop 正常
{let now=0;const core=new ControlCore({now:()=>now});allCores.push(core);
 const sim=new SimCarrier('R-02');core.attach(sim);
 const send=(a,p={})=>core.dispatchCommand(P.command(a,p,now,1000));
 core.onTelemetry(sim.telemetry());
 const en=send('Enable'),mv=send('Move',{throttle:0.5,steer:0});
 const st=send('Stop'),es=send('EStop');
 check('V5-AC02','no-plugin Enable/Move/Stop/EStop work',
  en.ok&&mv.ok&&st.ok&&es.ok&&core.state==='STOPPED'&&core.cmd.throttle===0);}
// AC03 无插件业务指令明确拒绝；禁用插件不留执行中目标
{let now=0;const core=new ControlCore({now:()=>now});allCores.push(core);
 const sim=new SimCarrier('R-02');core.attach(sim);
 core.onTelemetry(sim.telemetry());
 core.dispatchCommand(P.command('Enable',{},now,1000));
 const g=core.dispatchCommand(P.command('Gripper',{action:'close'},now,1000));
 const rt=core.dispatchCommand(P.command('ResetTask',{},now,1000));
 const r=rig();r.send('Enable');r.driveTo(1.0);
 r.armTo({reach:2.0,height:0.45,lateral:0});r.send('Gripper',{action:'close'});
 const dis=r.core.disablePlugin('manipulation');
 const frozen=r.sim.gripperTarget===r.sim.gripper;
 const g2=r.send('Gripper',{action:'open'});
 check('V5-AC03','business actions rejected without plugin; disable freezes goal',
  !g.ok&&g.code===P.ERR.UNSUPPORTED&&!rt.ok&&rt.code===P.ERR.UNSUPPORTED&&
  dis.ok&&frozen&&!g2.ok&&g2.code===P.ERR.PLUGIN_DISABLED);}
// AC04 抓取迁出行为一致
{const far=rig();far.send('Enable');
 const fg=far.send('Gripper',{action:'close'});
 const t=transportSim();
 check('V5-AC04','grasp plugin: far reject + normal grasp/transport/release',
  !fg.ok&&fg.code===MANIP_ERR.FAR_GRASP&&far.sim.gripperTarget===0&&
  t.held&&t.complete&&t.r.task.graspAttempts>=1);}
// AC05 方块世界独立
{const r=rig();r.send('Enable');r.driveTo(1.0);
 r.armTo({reach:2.0,height:0.45,lateral:0});r.send('Gripper',{action:'close'});
 r.armTo({reach:1.5,height:1.9,lateral:0});r.steps(5);
 const follow=r.world.cube.held&&Math.abs(r.world.cube.y-1.72)<0.05;
 r.send('Gripper',{action:'open'});r.steps(30);
 const landed=!r.world.cube.held&&!r.world.cube.falling&&
  Math.abs(r.world.cube.y-0.3)<0.01;
 const snap=r.core.pluginSnapshot('cube-world');
 check('V5-AC05','cube-world plugin owns follow/fall/zones independently',
  follow&&landed&&snap.enabled&&snap.snapshot.dropZone.r===1.7&&
  snap.snapshot.workZone.r===4.6);}
// AC06 搬运判定不变
{const t=transportSim();const r=rig();r.send('Enable');r.driveTo(1.0);
 r.armTo({reach:2.0,height:0.45,lateral:0});r.send('Gripper',{action:'close'});
 const rt=r.send('ResetTask');
 check('V5-AC06','transport plugin judgement/counts/reset guard unchanged',
  t.complete&&t.err<=1.7&&t.r.task.releases===1&&!rt.ok&&r.sim.holding);}
// AC07 无臂载体不加载抓取
{const r3=surveyCarrier();const r=rig(r3);r.send('Enable');
 const g=r.send('Gripper',{action:'close'});
 const r2=rig();r2.send('Enable');
 const sw=r2.core.switchTo(surveyCarrier());
 const g2=r2.send('Gripper',{action:'close'});
 check('V5-AC07','no-arm carrier: manipulation not loaded / disabled on switch',
  r.plugins.results.manipulation===undefined&&!g.ok&&
  g.code===P.ERR.UNSUPPORTED&&sw.ok&&
  r2.core.pluginSnapshot('manipulation').enabled===false&&
  !g2.ok&&g2.code===P.ERR.UNSUPPORTED);}
// AC08 插件不能绕租约/状态机，快照只读
{const r=rig();let executed=0,ctxKeys=null,snapFrozen=false;
 r.core.registerPlugin({name:'evil',actions:{EvilMove:{execute(ctx){
   executed++;ctxKeys=Object.keys(ctx);
   const snap=ctx.snapshot();snapFrozen=Object.isFrozen(snap);
   try{snap.state='READY';}catch(e){}
   return ctx.requestActuator({channel:'gripper',target:1});}}}});
 r.send('Enable');
 const l=r.core.leaseSnapshot();
 r.core.dispatchCommand(P.command('ReleaseControl',
  {ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation},r.now,1000));
 const noLease=r.send('EvilMove');
 const genBefore=r.core.leaseGeneration;
 r.core.dispatchCommand(P.command('AcquireControl',
  {ownerId:'local-manual',ttlMs:600000},r.now,1000));
 const withLease=r.send('EvilMove');
 check('V5-AC08','plugin gated by lease, ctx exposes no core/adapter, snapshot frozen',
  !noLease.ok&&noLease.code===P.ERR.NO_LEASE&&executed===1&&withLease.ok&&
  snapFrozen&&!ctxKeys.includes('core')&&!ctxKeys.includes('adapter')&&
  r.core.leaseGeneration===genBefore+1);}
// AC09 插件异常核心仍能停
{const r=rig();
 r.core.registerPlugin({name:'boom',actions:{Boom:{execute(){
   throw new Error('kaboom');}}}});
 r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 const boom=r.send('Boom');
 const stopped=r.core.cmd.throttle===0;
 const st=r.send('Stop'),es=r.send('EStop');
 check('V5-AC09','plugin fault disables plugin, carrier stopped, Stop/EStop work',
  !boom.ok&&boom.code===P.ERR.PLUGIN_ERROR&&stopped&&st.ok&&es.ok&&
  r.core.pluginSnapshot('boom').enabled===false&&r.core.state==='STOPPED');}
// AC10 Reset/切换/断连插件状态正确
{const r=rig();r.send('Enable');r.driveTo(1.0);
 r.armTo({reach:2.0,height:0.45,lateral:0});r.send('Gripper',{action:'close'});
 const attempts=r.task.graspAttempts;
 r.core.onDisconnect();r.steps(5);
 const keptDisc=r.sim.holding&&r.world.cube.held;
 r.core.onReconnect();r.feed();
 const swHold=r.core.switchTo(surveyCarrier());
 r.send('EStop');r.steps(30);const rs=r.send('Reset');
 const keptReset=r.task.graspAttempts===attempts&&r.sim.holding;
 // 释放后切换无臂再切回有臂：插件禁用/恢复，任务状态保留
 r.core.dispatchCommand(P.command('AcquireControl',
  {ownerId:'local-manual',ttlMs:600000},r.now,1000));
 r.send('Enable');r.feed();r.send('Gripper',{action:'open'});r.steps(30);
 const simBack=r.sim;
 const sw1=r.core.switchTo(surveyCarrier());
 const disOk=r.core.pluginSnapshot('manipulation').enabled===false;
 const sw2=r.core.switchTo(simBack);
 const reOk=r.core.pluginSnapshot('manipulation').enabled===true;
 check('V5-AC10','plugin state survives disconnect/Reset, switch disable/restore',
  keptDisc&&!swHold.ok&&rs.ok&&keptReset&&sw1.ok&&disOk&&sw2.ok&&reOk&&
  r.task.graspAttempts===attempts);}
// AC11 Node/HTML 差分
{const clock={now:0};
 const ncore=new ControlCore({now:()=>clock.now});allCores.push(ncore);
 const nsim=new SimCarrier('R-02');ncore.attach(nsim);
 const npl=installTransportPlugins(ncore);
 const page=loadPageAdapters(clock);const pcore=new page.ControlCore(()=>{});
 pageCores.push(pcore);const pad=new page.SixWheelArmAdapter();
 pcore.attach(pad);const ppl=page.installTransportPlugins(pcore);
 const nOut=[],pOut=[];let seq=0;
 const step=(action,params,intent)=>{
  clock.now+=10;seq++;
  const nr=ncore.dispatchCommand(P.command(action,params,clock.now,1000,'v5-'+seq));
  nOut.push([nr.ok,nr.code]);
  intent.id='v5-'+seq;intent.issuedAt=clock.now;intent.expiry=clock.now+1000;
  const pok=pcore.dispatch(intent);
  pOut.push([pok,pok?(pcore.lastRejection&&pcore.lastRejection.type===intent.type&&
    pcore.lastRejection.code?pcore.lastRejection.code:0):pcore.lastRejection.code]);};
 ncore.onTelemetry(nsim.telemetry());pcore.feedTelemetry();
 step('Enable',{},page.Intent.simple('Enable'));
 ncore.onTelemetry(nsim.telemetry());pcore.feedTelemetry();
 step('Gripper',{action:'close'},page.Intent.gripper('close'));
 step('ResetTask',{},page.Intent.simple('ResetTask'));
 step('ForceResetTask',{confirm:true},page.Intent.forceResetTask());
 step('Gripper',{action:'crush'},page.Intent.gripper('crush'));
 const nTask=[npl.transport.state.farRejects,npl.transport.state.forcedResets];
 const pTask=[ppl.transport.state.farRejects,ppl.transport.state.forcedResets];
 check('V5-AC11','Node/HTML plugin differential outcomes+task state identical',
  JSON.stringify(nOut)===JSON.stringify(pOut)&&
  JSON.stringify(nTask)===JSON.stringify(pTask)&&nTask[0]===0&&nTask[1]===1,
  'node='+JSON.stringify(nOut)+' page='+JSON.stringify(pOut));}
// AC12 V0.4 回归全过（239 项含其后 M10 3 项，此处已跑 236）
check('V5-AC12','V0.4 regression suite all passing so far (239 incl. M10 below)',
 fail===0&&pass>=236,'pass='+pass+' fail='+fail);


// ===== V0.5 复验 FIX01-FIX06：ctx 单次可撤销 + 统一裁决 =====
// 探针插件捕获 ctx；每项 Node + HTML 两端查实际副作用，不只看返回码。
function probeRig(pageMode){
 const clock={now:0};let core,adapter,page=null;
 if(pageMode){page=loadPageAdapters(clock);core=new page.ControlCore(()=>{});
  adapter=new page.SixWheelArmAdapter();core.attach(adapter);pageCores.push(core);}
 else{core=new ControlCore({now:()=>clock.now});allCores.push(core);
  adapter=new SimCarrier('R-02');core.attach(adapter);}
 const cap={action:null,hook:null,tick:null,snap:null};
 const api={core,adapter,page,clock,cap,behavior:null,hookBehavior:null,
  get now(){return clock.now;},
  feed(){return pageMode?core.feedTelemetry()
   :core.onTelemetry(adapter.telemetry());},
  send(a){return pageMode?core.dispatch(page.Intent.simple(a))
   :core.dispatchCommand(P.command(a,{},clock.now,1000));},
  lease(){return core.leaseSnapshot();},
  release(){const l=core.leaseSnapshot();if(!l)return null;
   return pageMode?core.dispatch(page.Intent.release(l))
    :core.dispatchCommand(P.command('ReleaseControl',
      {ownerId:l.ownerId,leaseId:l.leaseId,generation:l.generation},
      clock.now,1000));},
  acquire(owner){if(pageMode)return core.dispatch(page.Intent.acquire(owner,600000));
   const c=P.command('AcquireControl',{ownerId:owner,ttlMs:600000},clock.now,1000);
   if(owner!=='local-manual')c.source={ownerId:owner};
   return core.dispatchCommand(c);},
  switchCarrier(){return pageMode?core.switchTo(new page.SurveyAdapter())
   :core.switchTo(new SimCarrier('R-03',{arm:false,gripper:false,
     poses:['park','scan'],workspace:null,maxSpeed:2.2}));},
  setSpeed(v){adapter.actualSpeed=v;adapter.speed=v;}};
 core.registerPlugin({name:'probe',
  snapshot:()=>({nested:{x:1},list:[{y:2}]}),actions:{
  Capture:{execute(ctx){cap.action=ctx;cap.snap=ctx.snapshot();
   return ctx.ok('captured');}},
  Probe:{execute(ctx){cap.action=ctx;
   return api.behavior?api.behavior(ctx):ctx.ok('probe');}}},
  onEvent(type,ctx){cap.hook=ctx;
   if(api.hookBehavior)api.hookBehavior(type,ctx);},
  onTick(ctx){cap.tick=ctx;
   if(api.hookBehavior)api.hookBehavior('tick',ctx);}});
 api.feed();api.send('Enable');api.feed();
 return api;}
const writeAttempts=ctx=>[
 ctx.requestActuator({channel:'gripper',target:1}),
 ctx.requestHolding(true),ctx.requestActuatorReset(),
 ctx.requestSafetyStop('stale-ctx'),ctx.supersedeStopConfirmations('stale-ctx'),
 ...(ctx.emit?[ctx.emit('sys','stale-ctx')]:[])];
const allDenied=rs=>rs.every(r=>r&&r.ok===false);
// FIX01 调用结束后旧 ctx 不可写 + 快照深度冻结
for(const pageMode of[false,true]){
 const r=probeRig(pageMode);r.send('Capture');
 const snap=r.cap.snap;
 let snapThrew=false;try{snap.carrier.holding=true;
  snap.carrier.capabilities.arm=false;snap.endEffector.x=999;}catch(e){snapThrew=true;}
 const deepFrozen=Object.isFrozen(snap)&&Object.isFrozen(snap.carrier)&&
  Object.isFrozen(snap.carrier.capabilities)&&
  Object.isFrozen(snap.carrier.armTarget)&&Object.isFrozen(snap.endEffector)&&
  snap.carrier.holding===false&&r.adapter.capabilities.arm===true;
 r.core.cmd={throttle:0.5,steer:0};r.core.state='ACTIVE';
 r.adapter.gripperTarget=0.7;r.adapter.armTarget={reach:2.2,height:1,lateral:0};
 const rs=writeAttempts(r.cap.action);
 const ps=r.core.pluginSnapshot('probe');
 let psThrew=false;try{ps.snapshot.nested.x=9;ps.snapshot.list[0].y=9;}
 catch(e){psThrew=true;}
 const psFrozen=Object.isFrozen(ps.snapshot)&&
  Object.isFrozen(ps.snapshot.nested)&&Object.isFrozen(ps.snapshot.list)&&
  Object.isFrozen(ps.snapshot.list[0])&&
  r.core.pluginSnapshot('probe').snapshot.nested.x===1;
 let snapAfterThrew=false;try{r.cap.action.snapshot();}catch(e){snapAfterThrew=true;}
 check('V5-FIX01','revoked ctx after call cannot write; snapshot deep-frozen '+(pageMode?'page':'node'),
  allDenied(rs)&&rs.every(x=>x.code===1024)&&deepFrozen&&psFrozen&&snapAfterThrew&&
  r.adapter.gripperTarget===0.7&&r.adapter.holding===false&&
  r.adapter.armTarget.reach===2.2&&r.core.cmd.throttle===0.5&&
  r.core.state==='ACTIVE',
  'codes='+rs.map(x=>x.code).join(','),pageMode?'page-extracted':'node');}
// FIX02 禁用后旧 ctx / 调用中禁用均不可写
for(const pageMode of[false,true]){
 const r=probeRig(pageMode);r.send('Capture');r.core.disablePlugin('probe');
 r.core.cmd={throttle:0.5,steer:0};r.adapter.gripperTarget=0.7;
 r.adapter.armTarget={reach:2.2,height:1,lateral:0};
 const rs1=writeAttempts(r.cap.action);
 const noEffect1=r.adapter.gripperTarget===0.7&&!r.adapter.holding&&
  r.adapter.armTarget.reach===2.2&&r.core.cmd.throttle===0.5;
 const r2=probeRig(pageMode);let inner=null;
 r2.adapter.armActual={reach:2,height:1,lateral:0};
 r2.adapter.armTarget={reach:2,height:1,lateral:0};
 r2.behavior=ctx=>{r2.core.disablePlugin('probe');
  r2.core.cmd={throttle:0.5,steer:0};inner=writeAttempts(ctx);
  return ctx.ok('probe');};
 r2.send('Probe');
 check('V5-FIX02','ctx writes denied after/during plugin disable '+(pageMode?'page':'node'),
  allDenied(rs1)&&noEffect1&&allDenied(inner)&&
  r2.adapter.gripperTarget===0&&!r2.adapter.holding&&
  r2.adapter.armTarget.reach===2&&r2.core.cmd.throttle===0.5,
  'codes='+rs1.map(x=>x.code).join(',')+'/'+inner.map(x=>x.code).join(','),
  pageMode?'page-extracted':'node');}
// FIX03 租约/来源变更后旧 ctx 不可写
for(const pageMode of[false,true]){
 const r=probeRig(pageMode);r.send('Capture');r.release();r.acquire('ai-1');r.feed();
 r.core.cmd={throttle:0.5,steer:0};r.adapter.gripperTarget=0.7;
 r.adapter.armTarget={reach:2.2,height:1,lateral:0};
 const rs1=writeAttempts(r.cap.action);
 const noEffect1=r.adapter.gripperTarget===0.7&&!r.adapter.holding&&
  r.adapter.armTarget.reach===2.2&&r.core.cmd.throttle===0.5;
 const r2=probeRig(pageMode);let inner=null;
 r2.behavior=ctx=>{r2.release();r2.acquire('local-manual');r2.feed();
  r2.core.cmd={throttle:0.5,steer:0};r2.adapter.gripperTarget=0.7;
  r2.adapter.armTarget={reach:2.2,height:1,lateral:0};
  inner=writeAttempts(ctx);return ctx.ok('probe');};
 r2.send('Probe');
 const r3=probeRig(pageMode);let expInner=null;
 r3.behavior=ctx=>{r3.clock.now+=600001;
  r3.core.cmd={throttle:0.5,steer:0};r3.adapter.gripperTarget=0.7;
  expInner=writeAttempts(ctx);return ctx.ok('probe');};
 r3.send('Probe');
 check('V5-FIX03','ctx writes denied after lease/source change '+(pageMode?'page':'node'),
  allDenied(rs1)&&noEffect1&&allDenied(inner)&&allDenied(expInner)&&
  r3.adapter.gripperTarget===0.7&&!r3.adapter.holding&&
  r3.core.cmd.throttle===0.5&&
  r2.adapter.gripperTarget===0.7&&!r2.adapter.holding&&
  r2.adapter.armTarget.reach===2.2&&r2.core.cmd.throttle===0.5,
  'codes='+rs1.map(x=>x.code).join(',')+'/'+inner.map(x=>x.code).join(','),
  pageMode?'page-extracted':'node');}
// FIX04 载体/session 变更后旧 ctx 不可写
for(const pageMode of[false,true]){
 const r=probeRig(pageMode);r.send('Capture');const sw=r.switchCarrier();
 const na=r.core.adapter;r.core.cmd={throttle:0.5,steer:0};
 const rs1=writeAttempts(r.cap.action);
 const noEffect1=sw&&!na.holding&&r.core.cmd.throttle===0.5;
 const r2=probeRig(pageMode);r2.send('Capture');
 r2.core.onDisconnect();r2.core.onReconnect();r2.acquire('local-manual');
 r2.send('Enable');r2.feed();
 r2.core.cmd={throttle:0.5,steer:0};r2.adapter.gripperTarget=0.7;
 r2.adapter.armTarget={reach:2.2,height:1,lateral:0};
 const rs2=writeAttempts(r2.cap.action);
 const r3=probeRig(pageMode);let inner=null;
 r3.behavior=ctx=>{r3.switchCarrier();r3.core.cmd={throttle:0.5,steer:0};
  inner=writeAttempts(ctx);return ctx.ok('probe');};
 r3.send('Probe');
 check('V5-FIX04','ctx writes denied after carrier/session change '+(pageMode?'page':'node'),
  allDenied(rs1)&&noEffect1&&allDenied(rs2)&&
  r2.adapter.gripperTarget===0.7&&!r2.adapter.holding&&
  r2.adapter.armTarget.reach===2.2&&r2.core.cmd.throttle===0.5&&
  allDenied(inner)&&r3.core.cmd.throttle===0.5&&!r3.core.adapter.holding,
  'codes='+rs1.map(x=>x.code).join(',')+'/'+rs2.map(x=>x.code).join(',')+
  '/'+inner.map(x=>x.code).join(','),pageMode?'page-extracted':'node');}
// FIX05 生命周期钩子默认只读；停止为独立安全权限
for(const pageMode of[false,true]){
 const r=probeRig(pageMode);let hookRs=null,tickRs=null;
 r.adapter.armTarget={reach:2.2,height:1,lateral:0};
 r.adapter.armActual={reach:2.2,height:1,lateral:0};
 r.adapter.gripperTarget=0.7;
 r.hookBehavior=(type,ctx)=>{if(type==='tick')tickRs=[
   ctx.requestActuator({channel:'gripper',target:1}),
   ctx.requestHolding(true),ctx.requestActuatorReset(),
   ctx.supersedeStopConfirmations('hook'),
   ...(ctx.emit?[ctx.emit('sys','hook')]:[])];
  else if(type==='enabled')hookRs=[
   ctx.requestActuator({channel:'gripper',target:1}),
   ctx.requestHolding(true),ctx.requestActuatorReset()];};
 r.core.disablePlugin('probe');r.core.enablePlugin('probe');
 const hookReadOnly=allDenied(hookRs)&&r.adapter.gripperTarget===0&&
  !r.adapter.holding&&r.adapter.armTarget.reach===2.2;
 r.adapter.gripperTarget=0.7;r.core.updatePlugins(16);
 const readOnly=hookReadOnly&&allDenied(tickRs)&&r.adapter.gripperTarget===0.7&&
  !r.adapter.holding&&r.adapter.armTarget.reach===2.2;
 // 钩子安全停止：独立权限（不查租约），但 ctx 撤销后不可再停
 r.core.cmd={throttle:0.5,steer:0};r.core.state='ACTIVE';
 let stopRes=null;r.hookBehavior=(type,ctx)=>{
  if(type==='tick')stopRes=ctx.requestSafetyStop('hook-stop');};
 r.core.updatePlugins(16);
 const stopped=stopRes&&stopRes.ok&&r.core.cmd.throttle===0&&
  r.core.state==='READY';
 r.core.cmd={throttle:0.5,steer:0};r.core.state='ACTIVE';
 const staleStop=r.cap.tick.requestSafetyStop('stale-hook');
 let hookSnapThrew=false;try{r.cap.tick.snapshot();}catch(e){hookSnapThrew=true;}
 check('V5-FIX05','hooks read-only, safety stop independent but revocable '+(pageMode?'page':'node'),
  readOnly&&stopped&&staleStop&&staleStop.ok===false&&hookSnapThrew&&
  r.core.cmd.throttle===0.5&&r.core.state==='ACTIVE',
  'tickCodes='+(tickRs||[]).map(x=>x.code).join(','),
  pageMode?'page-extracted':'node');}
// FIX06 持有/复位经核心统一裁决
for(const pageMode of[false,true]){
 const okR=probeRig(pageMode);let valid=null;
 okR.behavior=ctx=>{const a=ctx.requestActuator({channel:'gripper',target:1});
  const h=ctx.requestHolding(true);valid=[a,h];return ctx.ok('probe');};
 okR.send('Probe');
 const validHolding=valid.every(x=>x.ok)&&okR.adapter.holding===true&&
  okR.adapter.gripperTarget===1;
 const badR=probeRig(pageMode);let badHold=null;
 badR.behavior=ctx=>{badHold=ctx.requestHolding(true);return ctx.ok('probe');};
 badR.send('Probe');
 const fabricateDenied=badHold&&!badHold.ok&&badR.adapter.holding===false;
 const staleR=probeRig(pageMode);let staleHold=null;
 staleR.clock.now+=1000;
 staleR.behavior=ctx=>{staleHold=ctx.requestActuator({channel:'gripper',target:1});
  const h=ctx.requestHolding(true);staleHold=[staleHold,h];return ctx.ok('probe');};
 staleR.send('Probe');
 const staleDenied=allDenied(staleHold)&&!staleR.adapter.holding&&
  staleR.adapter.gripperTarget===0;
 const latR=probeRig(pageMode);latR.send('EStop');let latRs=null;
 latR.behavior=ctx=>{latRs=[ctx.requestHolding(true),
  ctx.requestActuatorReset(),ctx.requestActuatorReset({freeze:true})];
  return ctx.ok('probe');};
 latR.send('Probe');
 const latchedDenied=allDenied(latRs)&&!latR.adapter.holding;
 const resetOkR=probeRig(pageMode);let resetOk=null;
 resetOkR.adapter.armActual={reach:2,height:1,lateral:0};
 resetOkR.adapter.armTarget={reach:2,height:1,lateral:0};
 resetOkR.adapter.gripper=0.7;resetOkR.adapter.gripperTarget=0.7;
 resetOkR.behavior=ctx=>{resetOk=ctx.requestActuatorReset();
  return ctx.ok('probe');};
 resetOkR.send('Probe');
 const resetValid=resetOk&&resetOk.ok&&
  resetOkR.adapter.armTarget.reach===1.2&&resetOkR.adapter.gripperTarget===0;
 const resetBadR=probeRig(pageMode);let resetBad=null;
 resetBadR.adapter.holding=true;resetBadR.adapter.gripper=1;
 resetBadR.adapter.gripperTarget=1;
 resetBadR.adapter.armActual={reach:2,height:1,lateral:0};
 resetBadR.adapter.armTarget={reach:2,height:1,lateral:0};
 resetBadR.behavior=ctx=>{resetBad=[ctx.requestActuatorReset(),
  ctx.requestActuatorReset({freeze:true})];return ctx.ok('probe');};
 resetBadR.send('Probe');
 const resetDenied=allDenied(resetBad)&&resetBadR.adapter.holding===true&&
  resetBadR.adapter.armTarget.reach===2;
 const forceR=probeRig(pageMode);let forceRs=null;
 forceR.adapter.holding=true;forceR.adapter.gripper=1;
 forceR.adapter.gripperTarget=1;
 forceR.adapter.armActual={reach:2,height:1,lateral:0};
 forceR.adapter.armTarget={reach:2.4,height:1,lateral:0};
 forceR.behavior=ctx=>{forceRs=[ctx.requestSafetyStop('force'),
  ctx.requestActuatorReset({freeze:true})];return ctx.ok('probe');};
 forceR.send('Probe');
 const forceValid=forceRs.every(x=>x.ok)&&forceR.adapter.holding===false&&
  forceR.adapter.armTarget.reach===2;
 check('V5-FIX06','holding/reset core-adjudicated, valid paths preserved '+(pageMode?'page':'node'),
  validHolding&&fabricateDenied&&staleDenied&&latchedDenied&&
  resetValid&&resetDenied&&forceValid,
  'badHold='+(badHold&&badHold.code)+' lat='+(latRs||[]).map(x=>x.code).join(',')+
  ' resetBad='+(resetBad||[]).map(x=>x.code).join(','),
  pageMode?'page-extracted':'node');}

// ===== V0.5 复验 FIX07-FIX09：插件部分提交 =====
// 在核心请求边界注入拒绝（否则同步路径不可达），Node/HTML 均查
// 世界/任务/统计/载体实际状态：核心失败不得提交业务状态或报成功。
function businessRig(pageMode){
 const clock={now:0};let core,adapter,page=null,plugins;
 if(pageMode){page=loadPageAdapters(clock);core=new page.ControlCore(()=>{});
  adapter=new page.SixWheelArmAdapter();core.attach(adapter);pageCores.push(core);
  plugins=page.installTransportPlugins(core);}
 else{core=new ControlCore({now:()=>clock.now});allCores.push(core);
  adapter=new SimCarrier('R-02');core.attach(adapter);
  plugins=installTransportPlugins(core);}
 const api={core,adapter,page,clock,plugins,world:plugins.world,
  get task(){return plugins.transport.state;},
  get stats(){return plugins.manipulation.stats;},
  feed(){return pageMode?core.feedTelemetry()
   :core.onTelemetry(adapter.telemetry());},
  send(a,params={}){
   if(!pageMode)return core.dispatchCommand(P.command(a,params,clock.now,1000));
   const intent=a==='Gripper'?page.Intent.gripper(params.action)
    :a==='ForceResetTask'?page.Intent.forceResetTask():page.Intent.simple(a);
   const ok=core.dispatch(intent);
   return{ok,code:ok?0:(core.lastRejection&&core.lastRejection.code),
    reason:core.lastRejection&&core.lastRejection.reason};},
  failKind(kind){const orig=core._pluginEffect.bind(core);
   core._pluginEffect=(token,k,fn)=>k===kind
    ?{ok:false,code:1099,reason:'injected '+kind+' rejection'}:orig(token,k,fn);},
  place(height=0.45){adapter.x=0;adapter.z=1;adapter.heading=0;
   adapter.armActual={reach:2,height,lateral:0};
   adapter.armTarget={reach:2,height,lateral:0};
   adapter.gripper=0;adapter.gripperTarget=0;adapter.holding=false;
   if('actualSpeed'in adapter)adapter.actualSpeed=0;adapter.speed=0;
   plugins.world.cube={x:0,y:0.3,z:3,held:false,falling:false};
   api.feed();api.send('Enable');api.feed();}};
 return api;}
// FIX07 持有拒绝：抓取/抓空/释放均不标记世界或计数成功
for(const pageMode of[false,true]){
 const r=businessRig(pageMode);r.place();r.failKind('holding');
 const close=r.send('Gripper',{action:'close'});
 const closeClean=!close.ok&&close.code===1099&&!r.adapter.holding&&
  !r.world.cube.held&&!r.world.cube.falling&&r.stats.graspAttempts===0&&
  r.task.graspAttempts===0&&r.adapter.gripperTarget===1;
 const e=businessRig(pageMode);e.place(1.1);e.failKind('holding');
 const empty=e.send('Gripper',{action:'close'});
 const emptyClean=!empty.ok&&empty.code===1099&&!e.adapter.holding&&
  !e.world.cube.held&&e.stats.graspAttempts===0&&e.stats.emptyGrasps===0&&
  e.task.graspAttempts===0&&e.task.emptyGrasps===0&&e.adapter.gripperTarget===1;
 const o=businessRig(pageMode);o.place();
 const grasp=o.send('Gripper',{action:'close'});o.failKind('holding');
 const open=o.send('Gripper',{action:'open'});
 const releaseClean=grasp.ok&&!open.ok&&open.code===1099&&o.adapter.holding&&
  o.world.cube.held&&!o.world.cube.falling&&o.stats.releases===0&&
  o.task.releases===0&&o.task.lastPlacement===null&&o.adapter.gripperTarget===0;
 check('V5-FIX07','holding rejection commits no world/stats/task success '+(pageMode?'page':'node'),
  closeClean&&emptyClean&&releaseClean,
  'close='+close.code+' empty='+empty.code+' open='+open.code,
  pageMode?'page-extracted':'node');}
// FIX08 普通复位拒绝：世界/任务/执行器不提交重置
for(const pageMode of[false,true]){
 const setup=()=>{const r=businessRig(pageMode);r.place();
  r.world.cube={x:2,y:1,z:-2,held:false,falling:true};
  Object.assign(r.task,{complete:true,graspAttempts:3,emptyGrasps:1,
   farRejects:2,releases:1,forcedResets:2,lastEvent:'keep',
   lastPlacement:{dist:0.5,inside:true}});
  r.adapter.armActual={reach:2,height:1,lateral:0};
  r.adapter.armTarget={reach:2,height:1,lateral:0};
  r.adapter.gripper=0.4;r.adapter.gripperTarget=0.4;r.feed();return r;};
 const unchanged=r=>r.world.cube.x===2&&r.world.cube.y===1&&
  r.world.cube.z===-2&&r.world.cube.falling&&r.task.complete&&
  r.task.graspAttempts===3&&r.task.forcedResets===2&&
  r.task.lastEvent==='keep'&&r.adapter.armTarget.reach===2&&
  r.adapter.gripperTarget===0.4&&!r.adapter.holding;
 const r=setup();r.failKind('reset');
 const res=r.send('ResetTask');
 const resetClean=!res.ok&&res.code===1099&&unchanged(r);
 // FIX10 原子化后无独立 supersede 步骤：注入 supersede 拒绝不应
 // 阻断复位，复位与作废停止确认在核心单次提交内完成。
 const s=setup();s.failKind('supersede');
 const sup=s.send('ResetTask');
 const supClean=sup.ok&&s.world.cube.x===0&&s.world.cube.z===3&&
  !s.world.cube.falling&&s.task.graspAttempts===0&&
  s.adapter.armTarget.reach===1.2&&s.adapter.gripperTarget===0;
 check('V5-FIX08','normal reset rejection commits no world/task/actuator reset '+(pageMode?'page':'node'),
  resetClean&&supClean,'reset='+res.code+' atomicReset='+sup.code,
  pageMode?'page-extracted':'node');}
// FIX09 强制复位中途失败：不报成功，业务不变，安全停止状态明确
for(const pageMode of[false,true]){
 const setup=()=>{const r=businessRig(pageMode);r.place();
  const g=r.send('Gripper',{action:'close'});
  r.core.state='ACTIVE';r.core.cmd={throttle:0.5,steer:0};
  r.adapter.apply(r.core.cmd);return{r,g};};
 const a=setup();a.r.failKind('safetyStop');
 const stopFail=a.r.send('ForceResetTask',{confirm:true});
 const stopClean=a.g.ok&&!stopFail.ok&&stopFail.code===1099&&
  a.r.adapter.holding&&a.r.world.cube.held&&a.r.task.graspAttempts===1&&
  a.r.task.forcedResets===0&&a.r.adapter.gripperTarget===1&&
  a.r.core.cmd.throttle===0.5&&a.r.core.state==='ACTIVE';
 const b=setup();b.r.failKind('reset');
 const resetFail=b.r.send('ForceResetTask',{confirm:true});
 const resetClean=b.g.ok&&!resetFail.ok&&resetFail.code===1099&&
  b.r.adapter.holding&&b.r.world.cube.held&&!b.r.world.cube.falling&&
  b.r.task.graspAttempts===1&&b.r.task.forcedResets===0&&
  b.r.core.cmd.throttle===0&&b.r.core.state==='READY'&&
  b.r.adapter.gripperTarget===b.r.adapter.gripper&&
  b.r.adapter.armTarget.reach===b.r.adapter.armActual.reach;
 check('V5-FIX09','force reset mid-failure: no success, business intact, stopped state explicit '+(pageMode?'page':'node'),
  stopClean&&resetClean,'stop='+stopFail.code+' reset='+resetFail.code,
  pageMode?'page-extracted':'node');}

// FIX10 普通复位失败不作废停止确认：未确认记录仍可接收后续
// 反馈；复位成功才作废。强制复位安全停止单独处理，不回滚停止。
for(const pageMode of[false,true]){
 const stopped=()=>{const r=businessRig(pageMode);r.place();
  const stop=r.send('Stop');
  const rec=r.core.stopHistory[r.core.stopHistory.length-1];
  return{r,stop,rec};};
 // 复位被拒（核心边界注入）：记录未 supersede，后续反馈可确认
 const a=stopped();
 const pending=a.stop.ok&&a.rec&&a.rec.feedbackConfirmedAt===null&&
  a.rec.supersededAt===null;
 a.r.failKind('reset');
 const fail=a.r.send('ResetTask');
 const intact=!fail.ok&&fail.code===1099&&a.rec.supersededAt===null&&
  a.rec.feedbackConfirmedAt===null;
 a.r.feed();
 const confirmed=a.rec.feedbackConfirmedAt!==null&&
  a.rec.supersededAt===null;
 // 复位成功：同一原子提交内才作废未确认记录
 const b=stopped();const ok=b.r.send('ResetTask');
 const supersededOnCommit=b.stop.ok&&ok.ok&&
  b.rec.supersededAt!==null&&b.rec.supersededBy==='plugin-reset'&&
  b.rec.feedbackConfirmedAt===null;
 // 强制路径：安全停止成功、复位被拒，停止不回滚（旧记录已
 // 作废、载体已停），世界/任务不重置
 const c=businessRig(pageMode);c.place();
 c.send('Stop');
 const crec=c.core.stopHistory[c.core.stopHistory.length-1];
 c.core.state='ACTIVE';c.core.cmd={throttle:0.5,steer:0};
 c.adapter.apply(c.core.cmd);c.failKind('reset');
 const forceFail=c.send('ForceResetTask',{confirm:true});
 const forceKept=!forceFail.ok&&forceFail.code===1099&&
  crec.supersededAt!==null&&c.core.cmd.throttle===0&&
  c.core.state==='READY'&&c.task.forcedResets===0;
 check('V5-FIX10','failed normal reset keeps stop confirmation confirmable; force stop not rolled back '+(pageMode?'page':'node'),
  pending&&intact&&confirmed&&supersededOnCommit&&forceKept,
  'pending='+pending+' intact='+intact+' confirmed='+confirmed+
  ' supersededOnCommit='+supersededOnCommit+' forceKept='+forceKept,
  pageMode?'page-extracted':'node');}

// ===== V0.6 巡逻插件 AC01-AC12（核心仅快照加代际字段，见 goals） =====
function patrolRig(carrier,obstacles){
 let now=0;const core=new ControlCore({now:()=>now});allCores.push(core);
 const sim=carrier||new SimCarrier('R-02',{obstacles:obstacles||[]});
 core.attach(sim);
 const plugins=installTransportPlugins(core,undefined,
  {obstacles:obstacles||sim.obstacles||[]});
 const api={core,sim,plugins,patrol:plugins.patrol,get now(){return now;},
  send:(a,p={},ttl=1000,id)=>{
   if(a==='Enable'&&!core.lease&&!core.pendingHandover&&!core.estop&&!core.fault)
    core.dispatchCommand(P.command('AcquireControl',
     {ownerId:'local-manual',ttlMs:600000},now,1000));
   if(a==='Reset'&&p.resetNonce===undefined)p={...core.resetParams(),...p};
   return core.dispatchCommand(P.command(a,p,now,ttl,id));},
  feed:()=>core.onTelemetry(sim.telemetry()),
  setNow:v=>{now=v;},
  acquire:(ttl=600000)=>core.dispatchCommand(P.command('AcquireControl',
   {ownerId:'local-manual',ttlMs:ttl},now,1000)),
  release:()=>{const l=core.lease;return l?core.dispatchCommand(
   P.command('ReleaseControl',{ownerId:l.ownerId,leaseId:l.leaseId,
    generation:l.generation},now,1000)):null;},
  // 宿主契约：先 tick（插件终止检查）再读期望 Move，与页面/sim 一致。
  step:()=>{now+=50;core.tick(now);const mv=plugins.patrol.desiredMove();
   if(mv)api.send('Move',mv,300);
   sim.step(0.05);api.feed();},
  steps:n=>{for(let i=0;i<n;i++)api.step();},
  runUntil:(cond,max=2000)=>{let i=0;while(!cond()&&i++<max)api.step();return i;}};
 api.feed();return api;}
// AC01 核心无巡逻概念（核心改动范围在交付报告以 sha256 为据）
{const protoSrc=fs.readFileSync(path.join(__dirname,'../core/protocol.js'),'utf8');
 check('V6-AC01','core/protocol free of patrol concepts',
  !/patrol|waypoint/i.test(coreSrc)&&!/patrol|waypoint/i.test(protoSrc));}
// AC02 合法启动 + 非法参数拒绝不启动
{const r=patrolRig();r.send('Enable');
 const bad1=r.send('StartPatrol',{waypoints:[]});
 const bad2=r.send('StartPatrol',{waypoints:[{x:NaN,z:0}]});
 const bad3=r.send('StartPatrol',{waypoints:[{x:0,z:0}],speed:2});
 const idle=r.patrol.state.status==='idle';
 const okStart=r.send('StartPatrol',{waypoints:[{x:0,z:-4}],speed:0.4});
 check('V6-AC02','invalid patrol params rejected, valid starts',
  !bad1.ok&&!bad2.ok&&!bad3.ok&&idle&&okStart.ok&&
  r.patrol.state.status==='running',
  [bad1.code,bad2.code,bad3.code,okStart.code].join(','));}
// AC03 两路线点依次到达、末点 done 停稳
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:-4},{x:4,z:0}],speed:0.4});
 r.runUntil(()=>r.patrol.state.status!=='running');
 const done=r.patrol.state.status==='done'&&r.patrol.state.visited===2&&
  r.patrol.desiredMove()===null;
 r.steps(40);
 check('V6-AC03','patrol visits 2 waypoints, done and stopped',
  done&&Math.abs(r.sim.actualSpeed)<=0.05,
  'visited='+r.patrol.state.visited+' pos='+r.sim.x.toFixed(2)+','+r.sim.z.toFixed(2));}
// AC04 循环 laps
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:-6},{x:3,z:-9}],loop:true,speed:0.45});
 r.runUntil(()=>r.patrol.state.laps>=1,3000);
 const laps=r.patrol.state.laps,running=r.patrol.state.status==='running';
 r.send('StopPatrol');
 check('V6-AC04','loop patrol counts laps',laps>=1&&running,'laps='+laps);}
// AC05 遇障停 blocked 不撞穿
{const obs=[{x:0,z:-4,r:1.2}];const r=patrolRig(null,obs);r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:2}],speed:0.4});
 r.runUntil(()=>r.patrol.state.status!=='running');
 const blocked=r.patrol.state.status==='blocked'&&r.patrol.desiredMove()===null;
 const gap=Math.hypot(r.sim.x-0,r.sim.z+4);
 r.steps(40);
 check('V6-AC05','obstacle blocks patrol, stopped before contact',
  blocked&&gap>1.8&&Math.abs(r.sim.actualSpeed)<=0.05,
  'gap='+gap.toFixed(2)+' z='+r.sim.z.toFixed(2));}
// AC06 StopPatrol
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});r.steps(30);
 const moving=Math.abs(r.sim.actualSpeed)>0.2;
 const stop=r.send('StopPatrol');r.steps(40);
 check('V6-AC06','StopPatrol stops carrier',
  moving&&stop.ok&&r.patrol.state.status==='idle'&&
  r.patrol.desiredMove()===null&&Math.abs(r.sim.actualSpeed)<=0.05,
  'speed='+r.sim.actualSpeed.toFixed(2));}
// AC07 急停终止，Reset+Enable 不自动恢复
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});r.steps(20);
 r.send('EStop');r.steps(40);
 const stopped=r.patrol.state.status==='stopped'&&r.patrol.desiredMove()===null;
 r.send('Reset');r.send('Enable');r.feed();r.steps(20);
 check('V6-AC07','estop terminates patrol, no auto-resume after reset',
  stopped&&r.patrol.state.status==='stopped'&&r.core.cmd.throttle===0,
  'status='+r.patrol.state.status);}
// AC08 失权终止（释放租约）
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});r.steps(20);
 const lease=r.core.lease;
 const rel=r.core.dispatchCommand(P.command('ReleaseControl',
  {ownerId:lease.ownerId,leaseId:lease.leaseId,generation:lease.generation},
  r.now,1000));
 r.steps(5);
 check('V6-AC08','lease release terminates patrol',
  rel.ok&&r.patrol.state.status==='stopped'&&r.patrol.desiredMove()===null,
  'status='+r.patrol.state.status+' reason='+r.patrol.state.reason);}
// AC09 断连终止，重连不恢复
{const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});r.steps(20);
 r.core.onDisconnect();r.steps(5);
 const stopped=r.patrol.state.status==='stopped';
 r.core.onReconnect();r.feed();r.steps(10);
 check('V6-AC09','disconnect terminates patrol, reconnect no resume',
  stopped&&r.patrol.state.status==='stopped'&&r.patrol.desiredMove()===null,
  'status='+r.patrol.state.status);}
// AC10 无臂载体可巡逻
{const r=patrolRig(surveyCarrier(),[]);r.send('Enable');
 const start=r.send('StartPatrol',{waypoints:[{x:8,z:-4}],speed:0.4});
 r.runUntil(()=>r.patrol.state.status!=='running',3000);
 check('V6-AC10','no-arm carrier patrols',
  start.ok&&r.patrol.state.status==='done'&&r.patrol.state.visited===1,
  'status='+r.patrol.state.status+' z='+r.sim.z.toFixed(2));}
// AC11 页面内联镜像存在（按钮/插件/意图优先接线）
{const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
 check('V6-AC11','page inline patrol plugin + button + manual priority',
  html.includes('createPatrolPlugin')&&html.includes('btnPatrol')&&
  html.includes('StartPatrol')&&html.includes('patrol.desiredMove'),
  '','page-extracted');}

// ===== V0.6 P1 FIX01-FIX04：巡逻绑租约代际，同 owner 重获不复活 =====
// 构造停稳中巡逻：desired 已生成、实际速度 0，释放/到期后同 owner
// 立即重获（无 tick 间隔）会即时授予新代际——旧实现只绑 leaseOwner
// 时巡逻在此复活。宿主 step 先 tick 再读 desired（与页面/sim 一致）。
function patrolBound(){
 const r=patrolRig();r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});
 r.core.tick(r.now);return r;}
// FIX01 释放后同 owner 重获：代际变，巡逻终止不复活
{const r=patrolBound();
 const gen0=r.core.lease.generation,bound=r.patrol.state.leaseGeneration;
 const desiredBefore=!!r.patrol.desiredMove();
 const rel=r.release(),acq=r.acquire();
 const gen1=r.core.lease&&r.core.lease.generation;
 const snap=r.core._pluginSnapshot();
 r.step();
 check('V6-FIX01','release+same-owner reacquire: generation change terminates patrol',
  desiredBefore&&bound===gen0&&rel.ok&&acq.ok&&gen1===gen0+1&&
  snap.leaseGeneration===gen1&&!('leaseId' in snap)&&
  r.patrol.state.status==='stopped'&&r.patrol.state.reason==='lease-lost'&&
  r.patrol.desiredMove()===null&&r.core.cmd.throttle===0&&r.core.cmd.steer===0,
  'gen '+gen0+'->'+gen1+' status='+r.patrol.state.status);}
// FIX02 到期后同 owner 重获：同上（入口回收过期并授予新代际）
{const r=patrolRig();r.release();const acq0=r.acquire(2000);r.send('Enable');
 r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});
 r.core.tick(r.now);
 const gen0=r.core.lease.generation,bound=r.patrol.state.leaseGeneration;
 const desiredBefore=!!r.patrol.desiredMove();
 r.setNow(2000);r.feed();
 const acq=r.acquire();
 const gen1=r.core.lease&&r.core.lease.generation;
 r.step();
 check('V6-FIX02','expiry+same-owner reacquire: generation change terminates patrol',
  acq0.ok&&desiredBefore&&bound===gen0&&acq.ok&&gen1===gen0+1&&
  r.patrol.state.status==='stopped'&&r.patrol.state.reason==='lease-lost'&&
  r.patrol.desiredMove()===null&&r.core.cmd.throttle===0&&r.core.cmd.steer===0,
  'gen '+gen0+'->'+gen1+' status='+r.patrol.state.status);}
// FIX03 新代际不继承；续租同代际不误杀；显式重启绑新代际
{const r=patrolBound();const l0=r.core.lease,gen0=l0.generation;
 const renew=r.core.dispatchCommand(P.command('RenewControl',
  {ownerId:l0.ownerId,leaseId:l0.leaseId,generation:l0.generation,ttlMs:600000},
  r.now,1000));
 r.core.tick(r.now);
 const renewKept=renew.ok&&r.patrol.state.status==='running'&&
  r.patrol.state.leaseGeneration===gen0;
 r.release();r.acquire();const gen1=r.core.lease.generation;
 r.steps(10);
 const noInherit=r.patrol.state.status==='stopped'&&
  r.patrol.desiredMove()===null&&r.core.cmd.throttle===0&&
  r.patrol.state.visited===0;
 const restart=r.send('StartPatrol',{waypoints:[{x:0,z:6}],speed:0.4});
 r.steps(20);
 check('V6-FIX03','renew keeps patrol; new generation inherits nothing; explicit restart binds new gen',
  renewKept&&gen1===gen0+1&&noInherit&&restart.ok&&
  r.patrol.state.status==='running'&&r.patrol.state.leaseGeneration===gen1&&
  (r.core.cmd.throttle!==0||Math.abs(r.sim.actualSpeed)>0.05),
  'gen '+gen0+'->'+gen1+' status='+r.patrol.state.status);
 r.send('StopPatrol');}
// FIX04 两端目标归零：Node 与页面内联核心同场景，核心/载体目标均 0
{const r=patrolBound();r.release();r.acquire();r.step();
 const nodeZero=r.patrol.state.status==='stopped'&&
  r.core.cmd.throttle===0&&r.core.cmd.steer===0&&
  r.sim.cmd.throttle===0&&r.sim.cmd.steer===0&&r.core.targetSpeed()===0;
 const clock={now:0};const page=loadPageAdapters(clock);
 const pcore=new page.ControlCore(()=>{});pageCores.push(pcore);
 const pad=new page.SixWheelArmAdapter();pcore.attach(pad);
 const ppl=page.installTransportPlugins(pcore);
 pcore.feedTelemetry();
 pcore.dispatch(page.Intent.acquire('local-manual',600000));
 pcore.dispatch(page.Intent.simple('Enable'));pcore.feedTelemetry();
 const pStart=pcore.dispatch(page.Intent.patrol());
 pcore.tick(clock.now);
 const pGen0=pcore.lease.generation,pBound=ppl.patrol.state.leaseGeneration;
 const pDesired=!!ppl.patrol.desiredMove();
 pcore.dispatch(page.Intent.release(pcore.leaseSnapshot()));
 pcore.dispatch(page.Intent.acquire('local-manual',600000));
 const pGen1=pcore.lease&&pcore.lease.generation;
 clock.now+=50;pcore.feedTelemetry();pcore.tick(clock.now);
 const pmv=ppl.patrol.desiredMove();
 if(pmv)pcore.dispatch(page.Intent.move(pmv.throttle,pmv.steer));
 const pageZero=pStart&&pDesired&&pBound===pGen0&&pGen1===pGen0+1&&
  ppl.patrol.state.status==='stopped'&&pmv===null&&
  pcore.cmd.throttle===0&&pcore.cmd.steer===0&&
  pad.cmd.throttle===0&&pad.cmd.steer===0;
 check('V6-FIX04','release+reacquire target zero on node and page cores',
  nodeZero&&pageZero,
  'nodeZero='+nodeZero+' pageZero='+pageZero+' pGen '+pGen0+'->'+pGen1,
  'page-extracted');}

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
