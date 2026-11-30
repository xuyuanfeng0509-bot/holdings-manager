# vendor

| 文件 | 说明 | 许可 |
|---|---|---|
| `echarts.min.js` | Apache ECharts 5 | Apache-2.0，版权归 Apache 软件基金会 |
| `workbuddy-cloud-sdk.js` | WorkBuddy 云服务前端 SDK（账号 / 数据库 / 存储） | 归其提供方所有；如需替换后端，可整份换掉 |

不想用这套云服务，把 `cloud.js` 换成就行 —— 页面只依赖它导出的
`Cloud.select / Cloud.upsert / Cloud.auth` 这几个方法。
