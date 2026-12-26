'use strict';
// V0.5 业务插件：方块世界。方块位置/跟随/下落/作业与投放区域
// 全部归本插件，核心不认识这些概念。更新经核心 tick 钩子，
// 只读受控快照（末端位置、持有标志），维护自己状态。
class CubeWorld{
 constructor(){this.cubeStart={x:0,z:3};this.workZone={x:0,z:3,r:4.6};
  this.dropZone={x:0,z:-7,r:1.7};this.reset();}
 reset(){this.cube={x:this.cubeStart.x,y:0.3,z:this.cubeStart.z,
  held:false,falling:false};}
 update(dt,snap){const c=this.cube;
  if(c.held&&snap.carrier&&snap.carrier.holding&&snap.endEffector){
   const g=snap.endEffector;c.x=g.x;c.z=g.z;c.y=Math.max(0.3,g.y-0.18);}
  else if(c.falling){c.y-=4.5*dt;if(c.y<=0.3){c.y=0.3;c.falling=false;}}}
}
function createCubeWorldPlugin(world=new CubeWorld()){
 let lastTick=null;
 return{name:'cube-world',world,actions:{},
  snapshot:()=>({cube:{...world.cube},cubeStart:{...world.cubeStart},
   workZone:{...world.workZone},dropZone:{...world.dropZone}}),
  onTick(ctx,dtSec){const snap=ctx.snapshot();
   const dt=dtSec!==undefined?dtSec
    :(lastTick===null?0:Math.max(0,(ctx.now-lastTick)/1000));
   lastTick=ctx.now;if(dt>0)world.update(dt,snap);}};
}
module.exports={CubeWorld,createCubeWorldPlugin};
