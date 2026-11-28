# 团体骑行的芯片借换与分段认定

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 资料约定

courses 的 checkpoint_order 用逗号列出必经站，team_rule 给出可用于团体的线路。decoder_batches 的 correction_ms 加到本地观测时间上，不确定度为向前向后各 uncertainty_ms。reads 的 sequence 在同一采集器内唯一，received_at 为资料送达时间。lease 的 returned_at 为空时实物归还尚无记载，accepted swap 引用两枚设备，骑手编号不接续芯片编号。team_members 声明须计入的成员。witness_notes 用 station 提供地面旁证，adjudicator 为空时仅为待审。release_codes 的 issued 表示已向个人或团体公开发出完赛码。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `courses` 包含 `id`、`checkpoint_order`、`team_rule`。
- `riders` 包含 `id`、`team`、`course`、`wave`。
- `decoder_batches` 包含 `id`、`station`、`correction_ms`、`uncertainty_ms`、`cutoff`。
- `leases` 包含 `id`、`chip`、`rider`、`from`、`returned_at`。
- `swaps` 包含 `id`、`station`、`rider`、`old_chip`、`new_chip`、`effective_at`。
- `reads` 包含 `id`、`decoder`、`chip`、`sequence`、`local_at`、`received_at`。
- `team_members` 包含 `id`、`team`、`rider`、`required`。
- `witness_notes` 包含 `id`、`station`、`rider`、`note_at`、`adjudicator`。
- `release_codes` 包含 `id`、`ref`、`kind`、`published_at`。

`course_changes` origin_station 是接到声明的补给站，effective_at 是办理时刻，received_at 是终点收到时间。裁判认定用章程版本以外的路线时由赛事总台另行确认。
- `course_changes` 包含 `id`、`rider`、`origin_station`、`old_course`、`new_course`、`effective_at`、`received_at`。
