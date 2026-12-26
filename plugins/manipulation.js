'use strict';
// V0.5 业务插件：抓取/释放判定。夹爪开合是载体能力（核心通用
// 执行器通道），抓哪个、距离门槛、抓空/远距、释放结果是业务，
// 只在本插件。执行经 ctx 提交请求，仍受核心租约/状态机/遥测门裁决。
const ERR={FAR_GRASP:1007,EMPTY_GRASP:1008};
const ILLEGAL_STATE=1004,UNSUPPORTED=1003,NO_TELEMETRY=1012;
function createManipulationPlugin({world,record}={}){
 if(!world)throw new Error('manipulation plugin needs cube world');
 const stats={graspAttempts:0,emptyGrasps:0,farRejects:0,releases:0};
 const emit=e=>{if(record)record(e);};
 function cubeDistance(snap){const g=snap.endEffector;if(!g)return Infinity;
  const c=world.cube;return Math.hypot(g.x-c.x,g.y-c.y,g.z-c.z);}
 return{name:'manipulation',stats,cubeDistance,
  requires:cap=>!!(cap&&cap.arm&&cap.gripper!==false),
  snapshot:()=>({...stats}),
  invariantBreaches(snap){const out=[];
   if(snap.carrier){
    if(!!snap.carrier.holding!==!!world.cube.held)out.push('holding-world-mismatch');
    if(snap.carrier.holding&&world.cube.falling)out.push('holding-world-falling');}
   return out;},
  actions:{Gripper:{
   validate:p=>(p.action==='close'||p.action==='open')
    ?{ok:true}:{ok:false,code:1011,reason:'gripper action must be close|open'},
   execute(ctx,p){
    const snap=ctx.snapshot(),cap=snap.carrier&&snap.carrier.capabilities;
    if(!snap.canOperate)
     return ctx.reject(ILLEGAL_STATE,'gripper frozen in '+snap.state);
    if(!cap||!cap.arm||cap.gripper===false)
     return ctx.reject(UNSUPPORTED,(snap.carrier?snap.carrier.id:'?')+' no gripper');
    if(!snap.telemetryFresh)
     return ctx.reject(NO_TELEMETRY,'no fresh valid telemetry, motion refused');
    const speed=Math.abs(snap.carrier.actualSpeed);
    if(p.action==='close'){
     if(snap.carrier.holding)return ctx.reject(ILLEGAL_STATE,'already holding');
     if(snap.carrier.gripperTarget>0.5)
      return ctx.reject(ILLEGAL_STATE,'gripper already closed empty');
     if(speed>0.3)return ctx.reject(ILLEGAL_STATE,'no grasp while moving');
     const d=cubeDistance(snap);
     if(d>1.0){stats.farRejects++;emit({type:'farReject',dist:d});
      return ctx.reject(ERR.FAR_GRASP,
       'far grasp '+d.toFixed(2)+'m >1.00, gripper stays open');}
     // 部分提交防护：核心请求全部成功后才写世界/统计/任务事件；
     // 持有被拒时明确返回拒绝（夹爪目标已闭合、持有与世界不变）。
     const r=ctx.requestActuator({channel:'gripper',target:1});
     if(!r.ok)return r;
     const h=ctx.requestHolding(d<=0.6);
     if(!h.ok)return{...h,reason:(h.reason||'holding rejected')+
      '; gripper target closed, holding/world/stats unchanged'};
     stats.graspAttempts++;emit({type:'graspAttempt',dist:d});
     if(d<=0.6){world.cube.held=true;world.cube.falling=false;
      emit({type:'grasped',dist:d});
      return ctx.ok('grasped d='+d.toFixed(2));}
     stats.emptyGrasps++;
     emit({type:'emptyGrasp',dist:d});
     return{ok:true,code:ERR.EMPTY_GRASP,
      detail:'empty grasp d='+d.toFixed(2)+' holding=false'};
    }
    // open / release
    if(snap.carrier.gripperTarget<0.5&&!snap.carrier.holding)
     return ctx.reject(ILLEGAL_STATE,'nothing to release');
    if(snap.carrier.holding&&speed>0.5)
     return ctx.reject(ILLEGAL_STATE,'no release while moving');
    const r=ctx.requestActuator({channel:'gripper',target:0});
    if(!r.ok)return r;
    if(snap.carrier.holding){
     const h=ctx.requestHolding(false);
     if(!h.ok)return{...h,reason:(h.reason||'holding rejected')+
      '; gripper target open, holding/world/stats unchanged'};
     const c=world.cube;c.held=false;c.falling=true;stats.releases++;
     const res=emit({type:'release',x:c.x,z:c.z,now:ctx.now});
     if(res&&typeof res.ok==='boolean')return res;
     return ctx.ok('released');}
    emit({type:'openedEmpty'});
    return ctx.ok('gripper opened empty');
   }}}};
}
module.exports={createManipulationPlugin,ERR};
