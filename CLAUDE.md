# DealRadar — 给 Claude 的项目说明

个人自用的法国折扣监控系统。运行完全依赖免费层，不能引入任何需要信用卡的服务。和用户交流用中文。

- 每日推送：`radar/`（Python 3.12），由 `.github/workflows/daily.yml` 定时运行。cron 按 UTC 写，程序按巴黎时间只放行 7 点和 19 点两个时段。
- Telegram 机器人：`worker/`（Cloudflare Worker，JS），由 `deploy-worker.yml` 部署。
- 数据库：Neon Postgres，表结构在 `schema.sql`（必须能重复执行）。
- 价格曲线网页：`dashboard/app.py`（Streamlit）。
- 评论旧价提取：`radar/comments.py`，只处理“数据不足”的条目，失败必须静默跳过。
- 备用通道：Worker 的 `/rss/<feed>?key=WEBHOOK_SECRET` 只允许中转 Dealabs RSS；Python 直连失败且配置了 `WORKER_URL` 时自动使用。
- `.github/workflows/ci.yml` 在每次推送时运行全部测试。

## 修改规则
- 改 Python 后运行 `pytest`。有本地 Postgres 时设置 `TEST_DATABASE_URL`，跑端到端测试。
- 改 Worker 后运行 `cd worker && npm test`。
- Python 端的 `normalize()` 和 `worker/src/helpers.js` 的 `normalize()` 必须保持一致。
- Gemini 只能是可选环节：任何失败都要降级，不能影响推送和搜索。
- 密钥只放在 GitHub Secrets 或 Worker Secrets 里，不能写进代码。
