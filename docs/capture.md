# 采集资料

coverage 是设备报告的可信覆盖比例。更换校准后若没有等价关系，就只能保留观察，不能对新旧深度直接作差。同一交回的手持检查可核实使用部位的当前状况。历史照片只引用合成索引。柜台可以确认合同金额或由复核员登记争议金额，不依据测距直接定价。

每行一个传输封装。 `deliveryId` 标识投递，`receivedAtMs` 是站点接收时刻。原始 `frame` 由 `source`、`boot` 与 `seq` 标识，重传可换投递编号而保留原帧。`observedAtMs` 是来源已知或估计的观察时刻，设备载荷若包含原始 tick 或范围，应以该设备规约解释。两种时间都是场景基准之后的毫秒。区间采用左闭右开，null 代表未报告或尚无终点。

| 消息 | 载荷示例字段 |
| --- | --- |
| `customer-statement` | `area`、`disputed`、`photo`、`rental` |
| `handover` | `keys`、`scan`、`vehicle` |
| `scan-area` | `area`、`calibration`、`coverage`、`depthMm`、`occluder`、`photo`、`scan`、`vehicle` |
| `hold-decision` | `area`、`amountMinor`、`basis`、`rental`（复核员登记的争议预留，非测距定价） |
| `counter-charge` | `amountMinor`、`reason`、`rental`（柜台确认费用） |
| `area-resolution` | `area`、`decision`（`liable`/`released`）、`rental`（人工复核结论） |
| `wash` | `vehicle`（触发清洗前证据封存） |
| `dispatch-action` | `vehicle`、`action`（`hold-supplement`/`swap`/`release`）、`swapVehicle` |
| `next-handover` | `vehicle`、`toRental`、`restrictions`（下一单交付及随附限制） |

身份绑定规则：`scan-area` 必须同时满足车辆等于本单车辆、扫描会话等于本单出库或入库会话，否则进入隔离区（`foreign-vehicle` / `foreign-session`）；`customer-statement`、`hold-decision` 等单据事件按 `rental` 绑定，跨单进隔离区（`foreign-rental`）。观察时刻晚于订单 `evidenceUntilMs` 的扫描不参与覆盖合成，单独登记为逾期证据。
