# 租赁车辆还车验收与下单占用

虚构的租赁合同、扫描台能力及还车记录。照片只保留合成索引，测量单位为毫米，不提供自动定损结论。

本地资料使用 Node.js 22 或更新版本，无第三方依赖。

- `npm run check` 检视默认采集文件的消息类型与数量，可传入另一个 NDJSON 文件。
- `npm test` 运行输入资料测试。

`fixtures/profiles.json` 保存合成档案和规则，`fixtures/capture.ndjson` 记录采集原件。字段约定见 [采集资料](docs/capture.md)。
