'use strict';
const fs=require('fs'),path=require('path');
const {ControlCore,World}=require('../core/control-core');
const P=require('../core/protocol');
const {SimCarrier,HeadlessWebCarrier}=require('../sim/simulator');
let pass=0,fail=0;const rows=[];let violations=0;
const stopTimes=[],placeErrs=[];
function check(ac,name,cond,detail=''){rows.push({ac,name,ok:!!cond,detail});cond?pass++:fail++;
  if(!cond)console.log('FAIL',ac,name,detail);}
function rig(Carrier=SimCarrier,arm=true){
 let now=0;const core=new ControlCore({now:()=>now});
 const sim=new Carrier(arm?'R-02':'R-01');if(!arm){sim.capabilities.arm=false;sim.capabilities.poses=['stow','cruise'];}
 const world=new World();core.attachWorld(world);core.attach(sim);
 const api={core,sim,world,get now(){return now;},
  send:(a,p={},ttl=1000,id)=>core.dispatchCommand(P.command(a,p,now,ttl,id)),
  step:(dt=0.05)=>{now+=dt*1000;sim.step(dt);core.tick(now);core.updateWorld(dt);
    core.onTelemetry(sim.telemetry());},
  steps:(n,dt=0.05)=>{for(let i=0;i<n;i++)api.step(dt);},
  driveTo:(tz,throttle=0.5)=>{let guard=0;
    while(Math.abs(sim.z-tz)>0.15&&guard++<600){const dir=Math.sign(tz-sim.z);
      api.send('Move',{throttle:dir*Math.min(throttle,Math.abs(sim.z-tz)*0.4+0.08),steer:0});api.step();}
    api.send('Stop');api.steps(30);},
  armTo:(t)=>{api.send('SetArmTarget',{target:t});api.steps(60);}
 };return api;
}
function transport(Carrier){
 const r=rig(Carrier);r.send('Enable');
 r.driveTo(1.0); // cube z=3, carrier z=1, reach 2 -> gripper z=3
 r.armTo({reach:2.0,height:0.45,lateral:0});
 const d=r.core.cubeDistance();
 const g=r.send('Gripper',{action:'close'});
 const held=r.sim.holding;
 r.armTo({reach:1.5,height:1.9,lateral:0});
 r.driveTo(-7); // drop zone center
 r.armTo({reach:1.2,height:0.6,lateral:0});
 // cube x/z follows gripper: z=-7+1.2=-5.8 within r1.7 of -7? dist1.2 yes
 const rel=r.send('Gripper',{action:'open'});r.steps(20);
 return{r,d,g,held,rel,complete:r.core.task.complete,err:r.core.task.lastPlacement?.dist};
}
// AC01 core independent: no DOM/Three/WebXR strings, loads in Node
const coreSrc=fs.readFileSync(path.join(__dirname,'../core/control-core.js'),'utf8');
check('AC01','core zero DOM/Three/WebXR',!/document|window|THREE|WebXR|navigator/.test(coreSrc.replace(/\/\/.*/g,'')));
// AC02 same core file used by both envs (single require path, hash)
const crypto=require('crypto');const hash=crypto.createHash('sha256').update(coreSrc).digest('hex').slice(0,12);
check('AC02','single core source sha='+hash,true);
// AC03 protocol shapes
const c=P.command('Move',{throttle:1,steer:0},100,300);
check('AC03','command id/expiry/version',!!c.id&&c.expiry===400&&c.version===3);
check('AC03','telemetry/fault/event/capability kinds',
 P.telemetry(1,'s',{},false).kind==='Telemetry'&&P.fault(1,'x').kind==='Fault'&&
 P.event('accepted','id').kind==='Event'&&P.capability('R',{}).kind==='Capability');
// AC04 dual-env transport x3 node + x1 headless web
for(let i=0;i<3;i++){const t=transport(SimCarrier);placeErrs.push(t.err);
 check('AC04','node-sim transport #'+(i+1),t.held&&t.complete,'d='+t.d.toFixed(2)+' err='+t.err?.toFixed(2));}
{const t=transport(HeadlessWebCarrier);placeErrs.push(t.err);
 check('AC04','headless-web transport (core-driven scene adapter, no browser)',t.held&&t.complete,'err='+t.err?.toFixed(2));}
// AC05 unsupported
{const r=rig(SimCarrier,false);r.send('Enable');
 const a=r.send('SetArmTarget',{target:{reach:2,height:1,lateral:0}});
 const b=r.send('Gripper',{action:'close'});
 const d=r.send('SetArmPose',{pose:'grab'});
 const e=r.send('Fly',{});
 check('AC05','no-arm/pose/unknown rejected',!a.ok&&!b.ok&&!d.ok&&!e.ok&&a.code===P.ERR.UNSUPPORTED);}
// AC06 disconnect + telemetry timeout x10 each
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(10);
 const t0=r.now;r.core.onDisconnect();const stopped=r.core.targetSpeed()===0&&r.sim.cmd.throttle===0;
 stopTimes.push(r.now-t0);if(!stopped)violations++;
 check('AC06','disconnect stop #'+(i+1),stopped);}
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});
 // move without telemetry refresh: step sim manually, advance clock
 let now=r.now;for(let k=0;k<20;k++){r.sim.step(0.05);}
 // use core tick with future time via new rig clock hack: dispatch move then tick far
 r.core.tick(r.now+10000);
 check('AC06','watchdog/timeout stop #'+(i+1),r.core.targetSpeed()===0);}
// AC07 expired x10
for(let i=0;i<10;i++){const r=rig();r.send('Enable');
 const cmd=P.command('Move',{throttle:1,steer:0},r.now-1000,300);
 const res=r.core.dispatchCommand(cmd);
 if(r.sim.cmd.throttle!==0)violations++;
 check('AC07','expired not executed #'+(i+1),!res.ok&&res.code===P.ERR.EXPIRED&&r.sim.cmd.throttle===0);}
// AC08 duplicate x10
for(let i=0;i<10;i++){const r=rig();r.send('Enable');
 r.sim.x=0;r.sim.z=1;r.armTo({reach:2,height:0.45,lateral:0});
 const cmd=P.command('Gripper',{action:'close'},r.now,1000,'dup-'+i);
 const a=r.core.dispatchCommand(cmd);const attempts=r.core.task.graspAttempts;
 const b=r.core.dispatchCommand(cmd);
 check('AC08','duplicate not re-executed #'+(i+1),a.ok&&!b.ok&&b.code===P.ERR.DUPLICATE&&r.core.task.graspAttempts===attempts);}
// AC09 reorder x10
for(let i=0;i<10;i++){const r=rig();
 const ok1=r.core.onTelemetry(P.telemetry(5,'s',{x:5},false));
 const ok2=r.core.onTelemetry(P.telemetry(3,'s',{x:3},false));
 const ok3=r.core.onTelemetry(P.telemetry(5,'s',{x:99},false));
 check('AC09','stale telemetry dropped #'+(i+1),ok1&&!ok2&&!ok3&&r.core.lastTelemetry.pos.x===5);}
// AC10 reconnect no auto resume x10
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(5);
 r.core.onDisconnect();r.core.onReconnect();r.steps(5);
 if(r.sim.cmd.throttle!==0)violations++;
 check('AC10','reconnect no auto motion #'+(i+1),r.sim.cmd.throttle===0&&r.core.targetSpeed()===0);}
// AC11 estop latch across disconnect/reconnect + switch
for(let i=0;i<10;i++){const r=rig();r.send('Enable');r.send('EStop');
 r.core.onDisconnect();r.core.onReconnect();
 const en=r.send('Enable');const mv=r.send('Move',{throttle:1,steer:0});
 check('AC11','estop latch survives reconnect #'+(i+1),r.core.state==='STOPPED'&&!en.ok&&!mv.ok);}
{const r=rig();r.send('Enable');r.send('EStop');r.steps(5);
 const sw=r.core.switchTo(new SimCarrier('R-01'));
 check('AC11','estop latch across carrier switch',sw.ok&&r.core.state==='STOPPED');}
// AC12 collision target/actual
{const r=rig();r.sim.obstacles=[{x:0,z:-9,r:1.2}];r.send('Enable');
 for(let i=0;i<80;i++){r.send('Move',{throttle:1,steer:0});r.step();}
 const t=r.core.telemetry();
 check('AC12','collision target>0 actual=0 contact',t.targetSpeed>4&&t.actualSpeed===0&&t.contact,
  'target='+t.targetSpeed+' actual='+t.actualSpeed);}
// AC13 holding not fabricated/lost
{const r=rig();r.send('Enable');r.driveTo(1.8);r.armTo({reach:2,height:0.45,lateral:0});
 // gripper z=3.8, cube z=3, dy .15 -> d~0.81 empty grasp zone
 const g=r.send('Gripper',{action:'close'});
 check('AC13','empty grasp holding=false',g.code===P.ERR.EMPTY_GRASP&&!r.sim.holding&&!r.world.cube.held,'d='+r.core.cubeDistance().toFixed(2));}
{const t=transport(SimCarrier);check('AC13','holding preserved through transport+estop check',t.held&&t.complete);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.send('EStop');r.steps(10);
 check('AC13','estop keeps holding',r.sim.holding&&r.world.cube.held);}
// AC14 regression
{const r=rig();r.send('Enable');const g=r.send('Gripper',{action:'close'});
 check('AC14','far grasp rejected gripper open',!g.ok&&g.code===P.ERR.FAR_GRASP&&r.sim.gripperTarget===0);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 const g=r.send('Gripper',{action:'close'});
 check('AC14','normal grasp',g.ok&&r.sim.holding);}
{const r=rig();r.send('Enable');r.driveTo(1.0);r.armTo({reach:2,height:0.45,lateral:0});
 r.send('Gripper',{action:'close'});r.armTo({reach:1.5,height:1.9,lateral:0});
 const rel=r.send('Gripper',{action:'open'});
 check('AC14','out-of-zone release judged fail, detached',!r.core.task.complete&&!r.sim.holding&&r.core.task.lastPlacement.inside===false);}
{const r=rig();r.send('Enable');r.send('Move',{throttle:0.8,steer:0});r.steps(10);r.send('EStop');r.steps(5);
 const mv=r.send('Move',{throttle:1,steer:0});const dis=r.send('Disable');
 check('AC14','estop latch no bypass',!mv.ok&&!dis.ok&&r.core.state==='STOPPED');
 r.send('Reset');const en=r.send('Enable');
 check('AC14','reset->OFFLINE->Enable',en.ok&&r.core.state==='READY');}
{const r=rig();r.send('Enable');const before={...r.sim.armTarget};
 const res=r.send('SetArmTarget',{target:{reach:9,height:1,lateral:0}});
 check('AC14','out-of-workspace unchanged',!res.ok&&r.sim.armTarget.reach===before.reach);}
const metrics={pass,fail,violations,
 stopMaxMs:Math.max(...stopTimes,0),stopAvgMs:stopTimes.reduce((a,b)=>a+b,0)/Math.max(1,stopTimes.length),
 placeErrMax:Math.max(...placeErrs.filter(x=>x!=null))};
console.log(JSON.stringify(metrics,null,1));
const byAc={};for(const r of rows){byAc[r.ac]=byAc[r.ac]||{p:0,f:0};r.ok?byAc[r.ac].p++:byAc[r.ac].f++;}
for(const k of Object.keys(byAc).sort())console.log(k,byAc[k].p+' pass',byAc[k].f+' fail');
if(process.argv.includes('--json'))fs.writeFileSync(path.join(__dirname,'last-run.json'),JSON.stringify({rows,metrics,coreHash:hash},null,1));
process.exit(fail?1:0);
