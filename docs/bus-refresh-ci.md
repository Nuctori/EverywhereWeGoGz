# 巴士更新与发布

`Refresh Bus Routes` 每天北京时间 05:17 运行。手动 `workflow_dispatch` 默认只校验，取消 `dry_run` 才写库。共享 `tour-data-writes` 锁，按最新 main 执行；只有白名单文件有变化才推送并显式触发 Pages。部署失败可重跑 `Deploy GitHub Pages`，无需重复拉取。

无需凭据的部分：只读取广州、江门两个既有出发城市的滴滴站点目录。此目录不含班次。车盈网、智惠大巴按上海日期从已归档 schedule 选择当天或下一个有记录的日期；过期线路保留最后有记录的日期。不会修改原始采集时间、生成不存在的班次或代表实时可售状态。

## 补充班次

仅使用获准公开的脱敏数据。以下 GitHub Actions repository secrets 是可选的 HTTPS **数据文件直链**，不支持跳转，不是小程序登录凭据。不要上传账号、聊天记录、抓包、用户令牌或带个人信息的响应。未配置则不会从平台自动抓班次。每个文件限 96 MiB，压缩源使用可信导出服务。

| Secret | 文件格式 | 拉取策略 |
|---|---|---|
| `BUS_QBS_EXPORT_URL` | 乔巴士已补坐标的 `raw_qbs_bus_lines.json`，`pulled_at` 为采集日 | 每日 |
| `BUS_DIDI_EXPORT_URL` | 滴滴 `raw_didi_routes_full.json`，含 `routes`、`shifts`、`pulled_at` | 每日读取已授权导出，不扫城市对 |
| `BUS_CX_EXPORT_URL` | 创想 `raw_cx_lines.json`，含 `date`、完整 `routes` 及 `trips` | 每日 |
| `BUS_CYW_EXPORT_URL` | 车盈网 `records.jsonl.gz` 归档 | 快照生成满 14 天或手动 |
| `BUS_ZHD_EXPORT_URL` | 智惠 `zhihuiba.jsonl.gz` 归档 | 快照生成满 14 天或手动 |

按批次日期去重：前三种必须推进日期，后两种必须推进日期窗口。外部源逐个临时构建、检查覆盖率与现有契约，失败保留旧数据并写入 Actions 摘要；没有外部源成功时不提交。未配置或已过期不等于更新成功，请核对摘要中的来源和覆盖数。手动试跑对下载和校验异常严格失败。可在 Node 24 下运行 `node --test scripts/test_refresh_bus_data.mjs` 和 `node scripts/refresh_bus_data.mjs --dry-run`。
