'use strict';
// V0.5 组合入口（宿主装配，不在核心）：按载体能力装插件。
// 无臂载体不加载抓取/搬运（AC07）；无载体时全注册，核心在
// attach/switch 时按能力禁用不符插件。
const {CubeWorld,createCubeWorldPlugin}=require('./cube-world');
const {createManipulationPlugin}=require('./manipulation');
const {createTransportTaskPlugin}=require('./transport-task');
function installTransportPlugins(core,world=new CubeWorld()){
 const cubeWorld=createCubeWorldPlugin(world);
 let transport=null;
 const manipulation=createManipulationPlugin({world,
  record:e=>transport?transport.record(e):undefined});
 transport=createTransportTaskPlugin({world});
 const cap=core.adapter&&core.adapter.capabilities;
 const armCapable=!cap||(cap.arm&&cap.gripper!==false);
 const results={cubeWorld:core.registerPlugin(cubeWorld)};
 if(armCapable){
  results.manipulation=core.registerPlugin(manipulation);
  results.transport=core.registerPlugin(transport);}
 return{world,cubeWorld,manipulation,transport,results,
  task:()=>transport.state,
  cubeDistance:()=>manipulation.cubeDistance(core._pluginSnapshot())};
}
module.exports={installTransportPlugins};
