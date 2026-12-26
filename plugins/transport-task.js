'use strict';
// V0.5 业务插件：搬运任务。状态/计数/完成判定/任务重置归本插件；
// 重置守卫读受控快照，停止与执行器复位经 ctx 请求核心裁决执行。
const ILLEGAL_STATE=1004,LATCHED=1005,INVALID=1011;
function freshState(){return{complete:false,startedAt:0,finishedMs:0,
 graspAttempts:0,emptyGrasps:0,farRejects:0,releases:0,forcedResets:0,
 lastPlacement:null,lastEvent:'任务待开始'};}
function createTransportTaskPlugin({world}={}){
 if(!world)throw new Error('transport-task plugin needs cube world');
 const plugin={name:'transport-task',state:freshState(),
  requires:cap=>!!(cap&&cap.arm&&cap.gripper!==false),
  snapshot:()=>({...plugin.state,
   lastPlacement:plugin.state.lastPlacement?{...plugin.state.lastPlacement}:null}),
  // manipulation 插件事件 -> 任务计数与放置判定
  record(e){const t=plugin.state;
   switch(e.type){
    case 'farReject':t.farRejects++;
     t.lastEvent='远距拒绝（距离 '+e.dist.toFixed(2)+' m），夹爪保持张开';break;
    case 'graspAttempt':t.graspAttempts++;break;
    case 'grasped':
     t.lastEvent='抓取成功（距离 '+e.dist.toFixed(2)+' m），方块已持有';break;
    case 'emptyGrasp':t.emptyGrasps++;
     t.lastEvent='抓空（距离 '+e.dist.toFixed(2)+' m），未持有';break;
    case 'openedEmpty':t.lastEvent='空夹爪已松开，可重新对准';break;
    case 'release':{t.releases++;
     const dz=world.dropZone,pd=Math.hypot(e.x-dz.x,e.z-dz.z);
     t.lastPlacement={dist:pd,inside:pd<=dz.r};
     if(pd<=dz.r){t.complete=true;
      t.finishedMs=t.startedAt?e.now-t.startedAt:0;
      t.lastEvent='放置成功，任务完成';
      return{ok:true,code:0,detail:'placement PASS dist='+pd.toFixed(2)};}
     t.lastEvent='放置偏差 '+pd.toFixed(2)+' m，未进放置区';
     return{ok:true,code:0,detail:'placement FAIL dist='+pd.toFixed(2)};}
   }
   return undefined;},
  onEvent(type,ctx){if(type==='enabled'&&!plugin.state.startedAt)
   plugin.state.startedAt=ctx.now;},
  actions:{
   ResetTask:{
    validate:p=>(p.force===undefined||typeof p.force==='boolean')
     ?{ok:true}:{ok:false,code:INVALID,reason:'force must be boolean'},
    execute(ctx,p){const snap=ctx.snapshot(),t=plugin.state;
     if(p.force)return ctx.reject(ILLEGAL_STATE,
      'force reset must use ForceResetTask confirm:true');
     if(snap.state==='STOPPED'||snap.state==='FAULT')
      return ctx.reject(LATCHED,'latched');
     if(snap.carrier&&snap.carrier.holding)
      return ctx.reject(ILLEGAL_STATE,'holding, ResetTask refused');
     if(world.cube.held)
      return ctx.reject(ILLEGAL_STATE,'cube held, ResetTask refused');
     if(snap.armPending)
      return ctx.reject(ILLEGAL_STATE,'arm/gripper moving, ResetTask refused');
     if(snap.carrier&&Math.abs(snap.carrier.actualSpeed)>0.15)
      return ctx.reject(ILLEGAL_STATE,'not stopped');
     // 复位与作废旧停止确认是核心单次原子提交：确定可提交并
     // 复位成功后才作废；复位被拒时未确认停止记录仍可接收
     // 后续反馈。核心成功后才提交世界/任务重置。
     const rst=ctx.requestActuatorReset(
      {supersedeStopReason:'plugin-reset'});
     if(!rst.ok)return{...rst,reason:(rst.reason||'actuator reset rejected')+
      '; world/task unchanged'};
     world.reset();
     plugin.state=freshState();
     return ctx.ok('task reset');}},
   ForceResetTask:{
    validate:p=>p.confirm===true?{ok:true}
     :{ok:false,code:INVALID,reason:'ForceResetTask requires confirm:true'},
    execute(ctx){const snap=ctx.snapshot();
     if(snap.state==='STOPPED'||snap.state==='FAULT')
      return ctx.reject(LATCHED,'latched, force reset refused');
     // 多步失败状态明确：安全停止失败则什么都不提交；停止成功但
     // 执行器复位被拒时载体保持已停/冻结，世界与任务不重置、
     // forcedResets 不计数，返回拒绝而非成功。强制路径的安全
     // 停止（含作废旧停止确认）单独处理，不因复位失败回滚停止。
     const stop=ctx.requestSafetyStop('force-reset');
     if(!stop.ok)return stop;
     const rst=ctx.requestActuatorReset({freeze:true});
     if(!rst.ok)return{...rst,reason:(rst.reason||'actuator reset rejected')+
      '; carrier safety-stopped, world/task unchanged'};
     world.reset();
     const forced=plugin.state.forcedResets+1;
     plugin.state=freshState();plugin.state.forcedResets=forced;
     return ctx.ok('force task reset (explicit)');}},
  }};
 return plugin;
}
module.exports={createTransportTaskPlugin,freshState};
