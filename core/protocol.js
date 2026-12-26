'use strict';
// Unified protocol: units m, m/s, ms; version 3
const VERSION=3;
const ERR={OK:0,EXPIRED:1001,DUPLICATE:1002,UNSUPPORTED:1003,ILLEGAL_STATE:1004,LATCHED:1005,OUT_OF_WORKSPACE:1006,FAR_GRASP:1007,EMPTY_GRASP:1008,DISCONNECTED:1009,STALE_TELEMETRY:1010};
let _id=0;
function command(action,params={},now=0,ttlMs=300,id){return{kind:'Command',version:VERSION,id:id??('cmd-'+(++_id)),action,params,issuedAt:now,expiry:now+ttlMs};}
function telemetry(seq,state,pos,holding,extra={}){return{kind:'Telemetry',version:VERSION,seq,state,pos,holding,...extra};}
function capability(carrierId,caps){return{kind:'Capability',version:VERSION,carrierId,...caps};}
function fault(code,reason){return{kind:'Fault',version:VERSION,code,reason};}
function event(type,commandId,detail){return{kind:'Event',version:VERSION,type,commandId:commandId||null,detail};}
module.exports={VERSION,ERR,command,telemetry,capability,fault,event};
