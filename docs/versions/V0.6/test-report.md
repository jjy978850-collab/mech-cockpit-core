# V0.6 巡逻插件测试报告

- `node tests/run.js`：**282 pass / 0 fail**（node 249 + page-extracted 33），
  invariantViolations=0。既有 271 项回归全过，新增 V6-AC01–AC11 共 11 项。
- 核心零改动证据：开工前与完工后 `sha256sum core/*` 一致——
  `core/control-core.js` c725ddda…b1b54、`core/protocol.js` 36261cb0…83b4，
  diff 为空（本工作区无 git，以哈希比对代 git diff）。
- `node sim/simulator.js`：巡逻 2 路线点 done、visited=2、停稳 0.00。
- 页面脚本 `node --check` 通过；巡逻按钮/内联插件/手动优先接线
  由 V6-AC11 静态断言覆盖，真实浏览器人工实操 MANUAL PENDING。

失败记录：首跑页面抽取环境无 `obstacles` 全局致 install 抛错，
已加 typeof 守卫（抽取环境障碍表为空，真实页面传场景障碍表）。
