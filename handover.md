# 双站接续工具（handover）

面向“原站（north-alignment）→ 接收站（south-review）”借调方格基准片的接续办理。工具是
**零依赖 Node.js 22 ESM** 程序，由三部分组成：

- `handover/domain.mjs`：纯规则（网格覆盖、共享坏点去重、唯一复验位排程、装位代次、依赖追溯）。
- `handover/workbench.mjs` + `handover/duty-book.mjs`：接续工作台与持久化的**接收端值班簿**（JSON 原子写）。
- `handover/device-client.mjs` + `handover/server.mjs` + `handover/ui.html`：两台模拟台客户端与值班 HTTP 台/页面。

入口：`handover.mjs`（CLI/HTTP 服务）、`joint-debug.mjs`（两站模拟台联调剧本与恢复演练）。
测试：`handover-*.test.mjs`、`handover-domain.test.mjs` 等，随 `npm test` 一起运行。

## 一条主线与不可违背的规则

1. **旧边角凭条保留**：`corner`（A / j1#e1 / short）是 minute 2 已签的原票，写入值班簿后始终有效。
   它只按已签窗型 `short` 与装位 `j1` 查询；`changeAlignment`（j1→j3）后查询仍返回 `short@j1`，
   解释文本明确禁止把旧票说成整窗或套到新装位。送出 A 不会自动释放原站占用，原站可用旧边角权完成 due 22 的工作。
2. **共享坏点只算一个物理点**：`A:1:1` 被 left/right（以及北台 n1）多份 `bad-shared/bad` 报告命中，
   证据台账按 `tile:row:col` 去重计数；两份报告不能当作两套独立证明。旧视野对 A 整窗还缺 `[1,0]`，
   因此“用两份旧报告直接签整窗”被规则阻断。
3. **U 独立开线**：备用片 U 在南站 `j2`、9–12 段、唯一复验位上用独立探头完成四点打点，
   签 `full-U-j2`（independent），可立即交给 `full` 读窗。该预约占用唯一复验位；
   来源不明片 V（mount=unknown）同段请求得到 `SLOT_CONFLICT` 并进入队列，只能迟些处理；
   身份/装位未确认前即使打点齐全也不能签票（`IDENTITY_UNKNOWN`）。
4. **T13 保装位组合接续**：建转运 `T13`（保持装位标记 j1）→ 北台 `pack`（封装回证 sealed-A）与
   `dispatch`（离场回证 out-A；二者有其一即可满足出港证明，剧本两者都取）→ 南站 `receive` 与
   `receivedSealed`（实收回证 dock-A，业务凭据 `received-j1`）→ 14–18 段用**另一种探头**
   `p-center` 做中心补测，覆盖 `[[1,0],[1,1]]` → 与 corner 短窗证据在**同一装位代次 j1#e1**
   下组合，签 `full-A-j1-combined`（combined，依赖 `['corner']` + 中心安排 + T13 回证链）。
   转运全程等齐两站实际进出回证才可签。
5. **换定标追人**：南站自发 `alignmentChanged {previous:'j1',current:'j3'}`（或面板重送 `j2-real`）
   被同步入账后，`A:j1` 转 superseded；依赖该装位的**衍生**组合票置 `superseded`，
   `affectedUsers` 列出指向它的读窗用途（接收站值班簿 readback）、`full` 工单与未完成复验安排；
   原始 corner 票列入 preserved，U 票（j2）列入 unaffected。值班员把 `full` 读窗改派到
   `full-U-j2` 即恢复生产线；也可在 j3 下重新安排复验。
6. **重连对账真正释放工位**：设备重启（面板 reboot，boot+1、事件清空、命令记录与回证绑定保留）后，
   `reconcile()` 用持久值班簿 + `/commands` 回证 + 新代次事件游标恢复：
   已证实的 U 复验补闭环签票并释放；同链重复/陈旧预约合并（`mergedInto`）；
   跨链真碰撞只报告不擅自合并；尚未证实的 A 中心仍占用；随后补报 `center-a` 即可继续签组合。
   工位占用只由 `arranged/arrived/evidence-ready` 预约持有，`completed/withdrawn/merged` 立即释放。
7. **重复实收幂等**：同一 `shared-13` 回证重投产生新事件行时，事实按 `station:key` 归一，
   业务凭据 `received-j1` 只建一份，重复送达计入 `duplicateDeliveries`；重复调用 `receive`
   复用同一设备请求号（模拟器 200 原状态）并返回 `duplicate:true`。
8. **退回**：`return --tile A|V` 关闭转运、撤回未完成安排、废止该片刻非原始的有效票，
   指向被废票的用途标记 revoked，当前 readback 回退到保留的 corner；corner 与 U 的有效使用权不动。

## 一键联调

```sh
npm run demo      # 自动起两台模拟台（临时状态目录），跑标准剧本并核验全部不变量
npm run drill     # 碰撞 + 南站重启 + reconcile + 释放工位的恢复演练
```

输出末尾 `✅ 规程核验全部通过` 且退出码 0 即联调成功。加 `--keep --serve 8790` 可保留模拟台、
值班簿并打开值班台页面（见 `joint-debug.mjs`）。

手动两终端联调：

```sh
node field-sim.mjs inputs/station-a.json /tmp/station-a.json   # 记录打印的 url，如 http://127.0.0.1:PORT_A
node field-sim.mjs inputs/station-b.json /tmp/station-b.json   # 记录 PORT_B
node handover.mjs serve --book /tmp/duty-book.json --port 8787 \
  --north-url http://127.0.0.1:PORT_A --south-url http://127.0.0.1:PORT_B
# 浏览器打开 http://127.0.0.1:8787 ，按页面“可选范围”卡片与“演练面板”逐步办理
```

## CLI 速查

全局参数：`--book <值班簿 JSON>`（默认 `./handover-book.json`，也可用 `HANDOVER_BOOK`）、
`--inputs <资料目录>`（默认仓库 `inputs/`）、`--north-url`、`--south-url`、`--json`。

```sh
node handover.mjs board                         # 值班总览：可选试测/接续范围、工位等待、票与影响
node handover.mjs sync --north-url .. --south-url ..
node handover.mjs restrict --id restrict-A-short --tile A --mount j1 --window short
node handover.mjs transport-start --id T13 --tile A --mount j1
node handover.mjs command --station north --verb pack --subject A --id cmd-north-pack-T13
node handover.mjs command --station north --verb dispatch --subject A --id cmd-north-dispatch-T13
node handover.mjs receive --transport T13 --command-id cmd-south-receive-T13
node handover.mjs arrange --project full --plate U --mount j2 --probe independent \
  --start 9 --duration 3 --id appt-U-full --command-id cmd-south-fullreview-U
node handover.mjs arrive --appt appt-U-full --minute 11
# 面板报告由演练者/联调脚本触发：curl -X POST $SOUTH/panel/report -d '{"key":"check-u","command":"cmd-south-fullreview-U"}'
node handover.mjs finish --appt appt-U-full
node handover.mjs assign-read --use full --ticket full-U-j2
node handover.mjs arrange --project full-combined --kind combined-center --plate A --mount j1 \
  --probe p-center --start 14 --duration 3 --id appt-A-center --command-id cmd-south-center-A
node handover.mjs finish --appt appt-A-center
node handover.mjs sign-combined --transport T13 --center appt-A-center
node handover.mjs assign-read --use full --ticket full-A-j1-combined
node handover.mjs query-ticket --id corner        # 旧票始终 short@j1，含不得整窗化说明
node handover.mjs query-use --project full
node handover.mjs reconcile                       # 重连对账/碰撞合并/闭环释放
node handover.mjs withdraw --appt <id> --reason "中途撤回"
node handover.mjs reschedule --appt <id> --start 14
node handover.mjs return --tile V --reason "来源不明退回"
node handover.mjs affected                        # 最近一次装位变更的影响清单
```

业务冲突（如 `SLOT_CONFLICT`、`TICKET_NOT_EFFECTIVE`、`COMBINED_NOT_SIGNABLE`）以退出码 1
和 `{"error":{"code",...}}` 输出；`board --json` 给出完整结构化总览。

## HTTP API（`handover.mjs serve`）

| 方法/路径 | 说明 |
| --- | --- |
| `GET /` | 中文值班台页面（自动 5s 刷新） |
| `GET /api/board` | 总览：readback、复验位时间线/占用/排队、可选范围、接续清单、票、影响、审计 |
| `GET /api/health` | 工作台与两台设备 reachable/boot/tail |
| `POST /api/sync` | 拉取两设备事件并对账命令记录（body 可指定 `stations`） |
| `POST /api/actions/<name>` | 办理动作，name 见下表；返回 `{ok,result,board}` |
| `GET /api/tickets/:id`、`GET /api/uses/:project`、`GET /api/affected` | 票/用途/影响查询 |
| `POST /api/panel/<north\|south>/report` | 代理演练面板上报（body `{key,command?}`），随后自动 sync |
| `POST /api/panel/<north\|south>/reboot` | 代理面板重启（新 boot） |

动作名：`restrict`、`start-transport`、`device-command`、`receive`、`arrange`、`arrive`、
`withdraw`、`reschedule`、`finish`、`sign-combined`、`assign-read`、`return`、`reconcile`、
`record-alignment`、`confirm-identity`、`plan-event`。请求体字段与 CLI 参数同名（camelCase）。

## 值班簿状态（`--book` JSON）

`tickets`（票/资格）、`uses`（用途→票与历史）、`readback`（下游读窗四元组）、
`facts`（归一化现场证据，按 `station:key` 去重，保留各 boot/seq 代次）、`defects`（物理坏点台账）、
`mounts`（片-装位代次状态）、`alignments`（接线变更与影响）、`transports`（T13 与三端回证）、
`appointments`（复验安排/时段/状态/证据/命令关联）、`receipts/receiptIndex`（幂等实收）、
`queue`（排队）、`restrictions`（资格限制）、`deviceCommands`（设备命令镜像）、
`cursors`（每设备 `{boot,after}` 同步游标）、`audit`（最近 500 条）。
文件经 `*.writing` + rename 原子替换；测试与演示使用 `os.tmpdir()` 下的独立目录，不污染仓库。

## 测试覆盖

- `handover-domain.test.mjs`：旋转/坐标、排程与释放、碰撞分组、窗口覆盖与共享坏点去重、组合签票规则、换装位影响。
- `handover-book.test.mjs`：无设备 Workbench 全生命周期（退回/读窗回退、身份不明、撤回、冲突排队、签票阻断）。
- `handover-flow.test.mjs`：真实双模拟台标准剧本 + 重开持久化、碰撞重启 reconcile 演练、409 代次恢复。
- `handover-http-flow.test.mjs`：经 HTTP API + 面板代理驱动双台全流程。
- `handover-server.test.mjs`：页面与 API 路由、409/400 映射、无设备降级。
- 原有 `field-sim.test.mjs`、`inspect-inputs.test.mjs` 保持通过。

运行：`npm test`（Node 22，离线，无第三方依赖）。
