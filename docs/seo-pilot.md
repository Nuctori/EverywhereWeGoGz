# 周边跟团游 SEO 试点

## 发布与内容规则

生产入口：[老广去边度](https://nuctori.github.io/EverywhereWeGoGz/)。Pages 构建使用现有的线路列表快照，在 Vite 构建后生成首页静态介绍、五座城市的对比页以及 sitemap。React 搜索、AI、地图和 `?tour=` / `?sourceId=` 详情入口保持原样；新城市页通过首页 `#tour?…` 片段打开详情，不生成独立可抓取 URL。旧详情参数页仍可用，沿用首页 canonical，不列入 sitemap；canonical 是去重信号，不是禁止收录。

试点城市：惠州、佛山、韶关、珠海、江门。按现有目的地字段筛选 0.5–3 天短途线路，剔除无未来班期的过期条目、明确外地始发、地理信息冲突、纯住宿套餐和风险数据；使用现有 7 天可用性缓存排除近期已知失效链接，不在构建时实时爬取。对标记为不可靠的班期不展示具体日期。城市页至少有三条可用目录记录、来自至少两个供应商，才进入首页推荐和 sitemap。不满足时仍保留直达页面，但标记 `noindex,follow`。未公布班期或未标出广州始发的记录明确提示核实，不承诺成团、余位或实时价格。

本地验证：`npm run test:seo`；设置 `APP_BASE=EverywhereWeGoGz` 后运行 `npm run build:pages` 可生成生产路径的产物。未指定生产 base 的本地构建不会生成 sitemap。项目位于 `github.io` 的子路径，不在项目目录下伪造域名根级 robots 规则。

## 搜索与转化测量

试点发布状态：本次未验证 Search Console 属性，也未激活外部事件接收端。

1. 用有站点权限的 Google 账户，在 [Search Console](https://search.google.com/search-console) 验证 `https://nuctori.github.io/EverywhereWeGoGz/` URL 前缀属性，提交 [sitemap](https://nuctori.github.io/EverywhereWeGoGz/sitemap.xml)，抽查首页与 1–2 个城市的 URL 检查结果。
2. 城市页发出 `seo_tour_detail_click` 和 `seo_supplier_outbound_click`，包含 `destination`（固定 slug），通过 `window.dataLayer` 及 `tour-analytics` 事件暴露。默认不发送请求、不设置 Cookie、不记录搜索词、用户标识或外链 URL。
3. 若接入已批准的统计接收端，只订阅一种事件入口，避免双计。验证供应商出站事件在导航后能到达采集端，再按自然会话与落地页归因；两种点击都不是订单，也不能直接相除当成严格漏斗。未接收前不要报转化或 ROI。
4. 上线后先看抓取和收录，6–8 周再按城市看非品牌曝光、自然点击及有效供应商出站点击；有曝光无点击先复查搜索意图和页面标题，有点击无出站再补价格、班期和站点。用累计投入 ÷ 增量自然出站点击估算获客成本。
