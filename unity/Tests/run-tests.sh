#!/bin/sh
# 纯 C# 层编译+测试（mono 或 dotnet 任一即可；本机用 mono）。
# UnityEngine 层不在此编译——编辑器实测 MANUAL PENDING。
set -e
cd "$(dirname "$0")/.."
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
mcs -langversion:7.2 -out:"$OUT/Tests.exe" \
  Runtime/Protocol/Json.cs Runtime/Protocol/Protocol.cs \
  Runtime/Protocol/Units.cs \
  Runtime/Adapter/ICarrierAdapter.cs Runtime/Adapter/R03Carrier.cs \
  Tests/Program.cs
mono "$OUT/Tests.exe" "$OUT/samples"
# AC10：C# 生成的报文过 JS validate
if command -v node >/dev/null 2>&1; then
  SAMPLES="$OUT/samples" node -e '
const fs=require("fs"),p=require("../core/protocol");
const dir=process.env.SAMPLES;
let fail=0;
for(const f of ["move.json","reset.json"]){
  const c=JSON.parse(fs.readFileSync(dir+"/"+f,"utf8"));
  const v=p.validateCommand(c,1000);
  console.log((v.ok?"PASS":"FAIL")+" JS validates C# "+f, v.ok?"":v.reason);
  if(!v.ok)fail++;
}
const t=JSON.parse(fs.readFileSync(dir+"/telemetry.json","utf8"));
const tv=p.validateTelemetry(t,{carrierId:"R-03",sessionId:"s-1",now:5100});
console.log((tv.ok?"PASS":"FAIL")+" JS validates C# telemetry.json",tv.ok?"":tv.reason);
if(!tv.ok)fail++;
const cap=JSON.parse(fs.readFileSync(dir+"/capability.json","utf8"));
const capOk=cap.kind==="Capability"&&cap.version===3&&cap.arm===false;
console.log((capOk?"PASS":"FAIL")+" JS reads C# capability.json");
if(!capOk)fail++;
process.exit(fail?1:0);'
fi
echo "ALL GREEN"
