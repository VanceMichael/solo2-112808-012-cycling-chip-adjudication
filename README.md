# 团体骑行的芯片借换与分段认定

多站共用的 Node.js 演练服务，处理设备交割、分段证明和团体完赛。
原始资料来自 `samples/`，服务在只追加的本地状态上补充补证、裁决和更正记录。

## 运行

准备 Node.js 22.23.4 与 npm 后：

```sh
npm ci --offline
npm test
npm run service     # 状态写入 var/service-state.json，端口默认 8040
npm run sources     # 只读原始资料接口，端口默认 8040
```

`DATA_FILE` 可改用别的状态文件，`DATA_FILE=memory` 为纯内存演练。
`npm run sources` 与 `npm run service` 都占用 8040，二者不要同时启动。

## 资料约定

courses 的 checkpoint_order 用逗号列出必经站，team_rule 给出可用于团体的线路。decoder_batches 的 correction_ms 加到本地观测时间上，不确定度为向前向后各 uncertainty_ms。reads 的 sequence 在同一采集器内唯一，received_at 为资料送达时间。lease 的 returned_at 为空时实物归还尚无记载，accepted swap 引用两枚设备，骑手编号不接续芯片编号。team_members 声明须计入的成员。witness_notes 用 station 提供地面旁证，adjudicator 为空时仅为待审。release_codes 的 issued 表示已向个人或团体公开发出完赛码。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

`course_changes` origin_station 是接到声明的补给站，effective_at 是办理时刻，received_at 是终点收到时间。裁判认定用章程版本以外的路线时由赛事总台另行确认。

## 判定规则

- **分段证明**：线路要求的点必须按实际顺序、在关门前经过，且归属于本人。同站扫码与旁证覆盖同一次到点时合并为一段。
- **换芯片**：按 `swaps.effective_at` 交割。观测区间跨过交割时刻时，不自动归属，列入待补证，由交割方或裁判补证后才进入成绩。
- **旧芯片外借**：`returned_at` 未确认前，或交割后回收未确认时，芯片停留在更换站，拒绝再次外借。
- **校时**：裁判台更新校正值与误差，原始批次不改。误差令先后或是否关门无法确定时，只报原始记录和待补证区间。
- **见证**：志愿者提交的见证须裁判接收后才进入成绩，未裁定的只列为待审。
- **转线**：以办理站办理时刻为界。办理前真实经过的点保留；办理后按新线路继续。
- **团体完赛**：`team_members.required` 全部计入且线路与章程相容才可发布。
- **入围资格**：`team_rule` 为 `individual` 的线路不计入团体。
- **发码与更正**：已发出的完赛码保留原核验结果；更正另记一条，裁判采纳后另发重签码，不覆盖原码，也不改写已公开的团体成绩。
- **发布隔离**：团体发布时冻结结果快照。此后到达的补传资料只标记“待更正”，现场显示维持发布版本。
- **共享芯片**：同一芯片同一次经过被两位骑手引用时，`/judge/shared-reads` 报出，等待裁定。

## 接口

原始资料：

- `GET /feeds` 与 `GET /feeds/资料名`：返回资料清单与原始记录。
- `POST /feeds/资料名`：站点补传记录（数组或 `{ rows }`）。同编号同内容幂等；不同内容返回 409，须走更正流程。

发放站（芯片位置）：

- `GET /station/chips/:chip[?now=时点]`：芯片在骑手处、回收点还是等待确认。
- `POST /station/leases`、`POST /station/swaps`、`POST /station/returns`：借出、换芯片、回收确认。
- `POST /station/witness-notes`：志愿者提交见证。

裁判席（需证明区间）：

- `GET /judge/riders/:rider`：分段证明与待补证摘要。
- `GET /judge/riders/:rider/raw`：原始过点、校正值、误差范围与待补证区间。
- `GET /judge/teams/:team`、`GET /judge/shared-reads`。
- `POST /judge/attestations` 与 `POST /judge/attestations/:id/decision`：补证提交与裁定。
- `POST /judge/clocks`：更新采集器校正值与误差。
- `POST /judge/witness-notes/:id/review`：接收或退回见证。

结果：

- `POST /results/teams/:team/publish`、`GET /results/teams/:team/board`（仅已发布团体）、`GET /results/teams/:team/snapshots`。
- `GET /results/riders/:rider`、`GET /release-codes/verify?code=…|ref=…`。
- `POST /corrections`、`POST /corrections/:id/decision`、`POST /appeals`。

测试检查资料契约、分段判定、交割与外借闸门、校时、见证、转线、团体发布、更正留痕和两个办事入口的边界。
