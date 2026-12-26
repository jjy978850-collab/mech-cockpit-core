'use strict';
// V0.6 业务插件：路线巡逻。插件是意图源——只经 ctx 注册指令、
// 读受控快照、请求安全停止；期望 Move 由宿主循环作为普通指令
// 经核心裁决下发（ctx 无底盘通道；核心仅快照暴露租约代际，见 goals）。
const INVALID=1011,ILLEGAL_STATE=1004,LATCHED=1005,NO_TELEMETRY=1012;
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const wrapAngle=a=>Math.atan2(Math.sin(a),Math.cos(a));
function validateRoute(p){
 if(!p||typeof p!=='object'||Array.isArray(p))
  return{ok:false,code:INVALID,reason:'StartPatrol params must be object'};
 const w=p.waypoints;
 if(!Array.isArray(w)||w.length<1||w.length>32)
  return{ok:false,code:INVALID,reason:'waypoints must be array of 1..32 points'};
 for(const pt of w){
  if(!pt||typeof pt!=='object'||Array.isArray(pt)||
     typeof pt.x!=='number'||!Number.isFinite(pt.x)||Math.abs(pt.x)>1000||
     typeof pt.z!=='number'||!Number.isFinite(pt.z)||Math.abs(pt.z)>1000)
   return{ok:false,code:INVALID,reason:'waypoint x/z must be finite numbers'};}
 if(p.loop!==undefined&&typeof p.loop!=='boolean')
  return{ok:false,code:INVALID,reason:'loop must be boolean'};
 if(p.speed!==undefined&&!(typeof p.speed==='number'&&
    Number.isFinite(p.speed)&&p.speed>0&&p.speed<=0.6))
  return{ok:false,code:INVALID,reason:'speed must be in (0,0.6]'};
 if(p.arriveRadius!==undefined&&!(typeof p.arriveRadius==='number'&&
    Number.isFinite(p.arriveRadius)&&p.arriveRadius>=0.2&&p.arriveRadius<=3))
  return{ok:false,code:INVALID,reason:'arriveRadius must be in [0.2,3]'};
 return{ok:true};}
function createPatrolPlugin(opts={}){
 // 障碍表是业务世界知识，宿主装配时传入（数组引用，页面场景后填亦可）。
 const obstacles=opts.obstacles||[];
 const plugin={name:'patrol',
  state:{status:'idle',waypoints:[],index:0,loop:false,speed:0.35,
   arriveRadius:0.8,visited:0,laps:0,reason:null,ownerId:null,
   leaseGeneration:null,carrierId:null,desired:null},
  snapshot(){const s=plugin.state;
   return{status:s.status,index:s.index,visited:s.visited,laps:s.laps,
    loop:s.loop,reason:s.reason,
    waypoint:s.waypoints[s.index]?{...s.waypoints[s.index]}:null};},
  desiredMove(){const s=plugin.state;
   return s.status==='running'&&s.desired?{...s.desired}:null;},
  _terminate(status,reason){const s=plugin.state;
   s.status=status;s.reason=reason;s.desired=null;},
  onEvent(type){
   if(plugin.state.status!=='running')return;
   if(['estop','disconnect','carrier-switch','reset','disabled']
      .includes(type))
    plugin._terminate('stopped',type);},
  onTick(ctx){
   const s=plugin.state;if(s.status!=='running')return;
   const snap=ctx.snapshot(),c=snap.carrier;
   // 急停/故障/断连/失权/换载体：立即终止，不自动恢复。
   if(!snap.connected||snap.estop||snap.fault||!snap.canOperate||!c)
    return plugin._terminate('stopped',
     !snap.connected?'disconnect':snap.estop?'estop':
     snap.fault?'fault':'not-operable');
   if(snap.leaseOwner!==s.ownerId||
      snap.leaseGeneration!==s.leaseGeneration||c.id!==s.carrierId)
    return plugin._terminate('stopped','lease-lost');
   if(!snap.telemetryFresh){s.desired=null;return;}
   const wp=s.waypoints[s.index];
   const dx=wp.x-c.x,dz=wp.z-c.z,dist=Math.hypot(dx,dz);
   if(dist<=s.arriveRadius){
    s.visited++;
    if(s.index+1<s.waypoints.length)s.index++;
    else if(s.loop){s.index=0;s.laps++;}
    else return plugin._terminate('done','route-complete');
    s.desired=null;return;}
   // 遇障停：前方障碍进入安全距，请求安全停止后置 blocked。
   const fx=Math.sin(c.heading),fz=Math.cos(c.heading);
   for(const o of obstacles){
    const ox=o.x-c.x,oz=o.z-c.z,od=Math.hypot(ox,oz);
    if(od<o.r+1.7&&od>0.001&&(fx*ox+fz*oz)/od>0.35){
     const stop=ctx.requestSafetyStop('patrol-obstacle');
     return plugin._terminate('blocked',
      stop.ok?'obstacle':'obstacle; safety stop refused: '+(stop.reason||stop.code));}}
   const err=wrapAngle(Math.atan2(dx,dz)-c.heading);
   const steer=clamp(err*1.4,-1,1);
   // 大角度先慢速转向，近点减速；期望值仍经核心限速/过期裁决。
   let throttle=s.speed*clamp(Math.cos(err),0.15,1);
   throttle*=clamp(dist/3,0.35,1);
   s.desired={throttle,steer};},
  actions:{
   StartPatrol:{
    validate:validateRoute,
    execute(ctx,p){const snap=ctx.snapshot(),s=plugin.state;
     if(snap.estop||snap.fault||snap.state==='STOPPED'||snap.state==='FAULT')
      return ctx.reject(LATCHED,'latched, patrol refused');
     if(!snap.canOperate)
      return ctx.reject(ILLEGAL_STATE,'patrol requires READY/ACTIVE, now '+snap.state);
     if(!snap.telemetryFresh)
      return ctx.reject(NO_TELEMETRY,'no fresh telemetry, patrol refused');
     if(s.status==='running')
      return ctx.reject(ILLEGAL_STATE,'patrol already running, StopPatrol first');
     s.waypoints=p.waypoints.map(pt=>({x:pt.x,z:pt.z}));
     s.index=0;s.loop=!!p.loop;s.speed=p.speed??0.35;
     s.arriveRadius=p.arriveRadius??0.8;
     s.visited=0;s.laps=0;s.reason=null;s.desired=null;
     s.ownerId=snap.leaseOwner;s.leaseGeneration=snap.leaseGeneration;
     s.carrierId=snap.carrier?snap.carrier.id:null;
     s.status='running';
     return ctx.ok('patrol started: '+s.waypoints.length+' waypoints'+
      (s.loop?' (loop)':''));}},
   StopPatrol:{
    validate:p=>(!p||typeof p==='object')?{ok:true}
     :{ok:false,code:INVALID,reason:'StopPatrol params must be object'},
    execute(ctx){const s=plugin.state;
     if(s.status!=='running')return ctx.ok('patrol not running ('+s.status+')');
     // 核心拒绝则不提交状态变更（与 V0.5 部分提交教训一致）。
     const stop=ctx.requestSafetyStop('patrol-stop');
     if(!stop.ok)return stop;
     plugin._terminate('idle','stopped-by-operator');
     return ctx.ok('patrol stopped');}},
  }};
 return plugin;
}
module.exports={createPatrolPlugin,validateRoute};
