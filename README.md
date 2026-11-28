# DealRadar 折扣雷达

DealRadar 每天 7:17 和 19:17（巴黎时间）扫描 Dealabs 上的热门折扣，把显示器、手机、手表的好价推送到你的 Telegram，并标注是否疑似假折扣。你也可以随时在 Telegram 里发 `/search 关键词`，搜索全网信息。

全部组件都用免费层，不需要信用卡。

| 部分 | 运行在 | 代码 |
| --- | --- | --- |
| 每日推送 | GitHub Actions | `radar/`、`.github/workflows/daily.yml` |
| Telegram 机器人 | Cloudflare Workers | `worker/` |
| 数据库 | Neon Postgres（法兰克福） | `schema.sql` |
| 价格曲线网页 | Streamlit Community Cloud | `dashboard/` |
| 漏跑告警 | healthchecks.io | — |

---

## 部署步骤（约 1–2 小时，全程在浏览器里完成）

每一步拿到的密钥，先记到一个临时记事本里，第 7 步会统一填进 GitHub。

### 1. 创建 Telegram 机器人（5 分钟）

1. 在 Telegram 里搜索 **@BotFather**，发送 `/newbot`。
2. 按提示起名字。用户名必须以 `bot` 结尾，例如 `my_dealradar_bot`。
3. BotFather 会回复一串 token（形如 `123456:ABC-...`），记为 **TELEGRAM_BOT_TOKEN**。
4. 打开你的新机器人，随便发一句话，比如 `hi`。
5. 在浏览器打开 `https://api.telegram.org/bot<你的token>/getUpdates`，在结果里找到 `"chat":{"id":123456789`，这串数字记为 **TELEGRAM_CHAT_ID**。

### 2. 创建 Neon 数据库（10 分钟）

1. 打开 [neon.com](https://neon.com)，用 GitHub 账号注册，选 Free 计划。
2. 新建项目，名字填 `dealradar`，区域选 **AWS Europe Central 1 (Frankfurt)**。
3. 在项目首页点 **Connect**，复制连接字符串（`postgresql://...` 开头），记为 **DATABASE_URL**。
4. 左侧打开 **SQL Editor**，把本仓库 `schema.sql` 的全部内容粘贴进去，点 **Run**。这一步会建好所有表，并写入第一份关注清单（显示器、手机、手表）。

### 3. 申请 Tavily 搜索 API（3 分钟）

在 [app.tavily.com](https://app.tavily.com) 注册，复制 API key，记为 **TAVILY_API_KEY**。每月免费 1,000 次。

可选再加搜索源（全部免费档，配了就并行搜索、按链接去重合并，没配自动跳过）：
- **BRAVE_API_KEY**：[brave.com/search/api](https://brave.com/search/api/) 的免费档（部分地区注册可能要求绑卡，要绑就别用）。
- **GOOGLE_CSE_KEY + GOOGLE_CSE_CX**：Google Programmable Search（每天免费 100 次），需在控制台建一个“搜索整个网络”的搜索引擎。
以上密钥都加到 GitHub Secrets 里（每日扫描使用）。

### 4. 申请 Gemini API（可选，3 分钟）

在 [aistudio.google.com](https://aistudio.google.com) 点 **Get API key**，记为 **GEMINI_API_KEY**。
不想用 AI 点评的话，这一项填 `none`，推送和搜索照常工作，只是不带中文点评和总结。

### 5. 设置漏跑告警（5 分钟）

1. 在 [healthchecks.io](https://healthchecks.io) 注册，点 **Add Check**。
2. 名字填 `DealRadar`。Schedule 选 **Cron**，表达式填 `17 7,19 * * *`，Time Zone 选 `Europe/Paris`，Grace Time 填 **2 hours**。
3. 复制 Ping URL（形如 `https://hc-ping.com/xxxx`），记为 **HEALTHCHECK_URL**。
4. 告警默认发到你的注册邮箱。之后只要有一次没按时运行，你就会收到邮件。

### 6. 准备 Cloudflare（10 分钟）

1. 在 [dash.cloudflare.com](https://dash.cloudflare.com) 注册，进入 **Workers & Pages**。第一次进入会让你选一个 `workers.dev` 子域名，随便起一个，记下来。
2. 在 Workers & Pages 页面右侧找到 **Account ID**，记为 **CLOUDFLARE_ACCOUNT_ID**。
3. 右上角头像 → **My Profile** → **API Tokens** → **Create Token** → 选模板 **Edit Cloudflare Workers** → 一路确认，复制 token，记为 **CLOUDFLARE_API_TOKEN**。

### 7. 创建 GitHub 仓库并填写密钥（15 分钟）

1. 在 GitHub 新建一个 **Private（私有）** 仓库，名字填 `deal-radar`，其他选项都不勾。
2. 把本项目代码放进仓库（见文末的“上传代码”）。
3. 进入仓库 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加下面 9 项：

| 名称 | 值 |
| --- | --- |
| `DATABASE_URL` | 第 2 步 |
| `TELEGRAM_BOT_TOKEN` | 第 1 步 |
| `TELEGRAM_CHAT_ID` | 第 1 步 |
| `TAVILY_API_KEY` | 第 3 步 |
| `GEMINI_API_KEY` | 第 4 步（不用就填 `none`） |
| `HEALTHCHECK_URL` | 第 5 步 |
| `CLOUDFLARE_ACCOUNT_ID` | 第 6 步 |
| `CLOUDFLARE_API_TOKEN` | 第 6 步 |
| `WEBHOOK_SECRET` | 自己编一串 20 位以上的字母和数字，比如 `dr2026xQ7mPa9Lk3vT8wZ` |

### 8. 启动 Telegram 机器人（5 分钟）

1. 仓库 → **Actions** → 左侧选 **部署 Telegram 机器人** → **Run workflow**。等它变成绿色对勾，约 1 分钟。
   （刚上传代码时，这个任务可能已经自动跑过一次并显示红叉，因为当时还没填密钥，忽略即可。）
2. 浏览器打开：`https://dealradar-bot.<你的子域名>.workers.dev/setup?key=<你的WEBHOOK_SECRET>`
   页面里出现 `"ok":true` 就说明连接成功。
3. 回到 Telegram，给机器人发 `/help`，应该会收到命令列表。再试试 `/search iphone 17 promo`。
4. **建议顺手做（1 分钟）：**回到 GitHub Secrets，再加一项 `WORKER_URL`，值填 `https://dealradar-bot.<你的子域名>.workers.dev`（末尾不要加 `/`）。
   加了之后，如果 Dealabs 拦截 GitHub 服务器，每日推送会自动改由 Cloudflare 中转读取，你不用做任何事。

### 9. 跑第一次推送（3 分钟）

仓库 → **Actions** → **每日折扣推送** → **Run workflow**。约 1 分钟后，Telegram 会收到第一批折扣（当时 Dealabs 热门里没有匹配的条目时，不会推送）。
之后每天 7:17 和 19:17 会自动运行，不用再管。GitHub 整点前后偶尔延迟几分钟到半小时，属于正常现象。

### 10. 价格曲线网页（第二版，可以晚点做，10 分钟）

1. 打开 [share.streamlit.io](https://share.streamlit.io)，用 GitHub 登录，授权访问私有仓库。
2. **Create app** → 仓库选 `deal-radar`，分支 `main`，主文件填 `dashboard/app.py`。
3. **Advanced settings**：Python 选 3.12；Secrets 填一行：`DATABASE_URL = "你的连接字符串"`。
4. 部署后进入应用 **Settings → Sharing**，设为只有你的邮箱能访问。
   免费版应用 12 小时没人访问会休眠，再次打开时等十几秒即可。

---

## 日常使用

| 命令 | 作用 |
| --- | --- |
| `/deal 产品 [预算]` | 在法国商家和比价站里找价，并给出评价。例：`/deal 24寸办公显示器 ≤100`（中文可用，预算要带 `€` 或 `≤`） |
| `/watch 产品 [预算]` | 一句话加入每日关注，同时监控 Dealabs 和其他网站。例：`/watch 机械键盘 80€`；中文名需要 Gemini 帮忙转成法语关键词 |
| `/search 关键词` | 全网搜索任意内容。直接发文字（不带 `/`）也会当作搜索 |
| `/list` | 查看关注清单和编号 |
| `/add 关键词1, 关键词2 [价格]` | 新增关注。例：`/add ecran 27 4k, moniteur 27 4k 300` |
| `/price 编号 价格` | 设置心理价位。例：`/price 2 600`；`/price 2 none` 表示不限 |
| `/heat 编号 热度` | 设置最低热度，默认 100°。推送太多就调高 |
| `/web 编号 搜索词` | 设置每日全网扫描用的法语搜索词；`none` 关闭 |
| `/sites`、`/site +域名`、`/site -域名`、`/site reset` | 查看、增删搜索站点；默认是主流法国商家、比价站和科技媒体 |
| `/remove 编号` | 删除关注项 |
| `/pause`、`/resume` | 暂停或恢复每日推送（比如度假时） |
| `/status` | 上次运行结果、本月搜索额度 |

**关键词用法语或英文。** Dealabs 的标题是法语，中文关键词匹配不到。常用词：显示器 `ecran pc`、`moniteur`；手机 `smartphone`；手表 `montre`、`smartwatch`。

**心理价位很有用。** 设了价位的关注项，新帖一出现、价格达标且是主流商家，就会提前推送，不用等它变热门。

### 推送里的“判断”是什么意思

| 判断 | 含义 |
| --- | --- |
| 近 30 天新低 | 比本库记录的近 30 天最低价还低 |
| 接近近 30 天低价 | 与近 30 天最低价相差 2% 以内 |
| 不是新低 | 30 天内曾出现过更低的价格 |
| 疑似先涨后降 | 最近两周价格被抬高，现在的“降价”只是回到原价 |
| 数据不足 | 本库记录太少，还无法判断（头几周会很常见） |
| 第三方卖家 / 非主流商家 | 附加提醒，购买前多看一眼评论 |

**“数据不足”时会去读评论。**每次推送最多为 6 条“数据不足”的折扣读取 Dealabs 评论区，挑出网友提到的过去价格（比如“Black Friday 时 109 €”）：
- 评论里有明显更低的价格（比现价低 3% 以上）时，判断会写成“数据不足；评论称曾低至 109 €”。
- 有 Gemini 时，点评会结合评论内容；没有 Gemini 时，会多一行“评论：评论提到过 …”。
- 读不到评论就跳过，不影响推送。想关闭的话，在 `daily.yml` 的 `env` 里加 `COMMENT_LOOKUPS_PER_RUN: "0"`。

第三方卖家（标题带 “vendeur tiers”）默认直接排除。想要放开的话，在 `daily.yml` 的 `env` 里加一行 `EXCLUDE_THIRD_PARTY: "false"`。

---

## Dealabs 之外的网站

推送不再只看 Dealabs。每个关注项有一个“全网搜索词”，每次推送时（同一关注项 12 小时内最多扫一次）会用 Tavily 在法国商家、比价站和科技媒体里搜一遍，把**新出现、价格不高的**链接单独推一条“其他网站线索”。

- **评价是怎么来的**：从搜索摘要里提取价格（会排除旧价、折扣额、运费、分期），按站点分成“可信商家 / 比价资讯站 / 非主流站点”，再和同批结果的中位价、你的心理价位比较，最后给一句“相对最划算”。没有 Gemini 也有这部分；有 Gemini 时 `/deal` 会多一段点评。
- **要注意**：摘要价只是线索，可能是起售价或旧价，下单前以商家页面为准。它没有 Dealabs 的社区热度，也没有价格历史，所以不会判断“是不是假折扣”。
- **加新产品**：`/watch 产品 预算` 一条命令搞定，会立刻帮你查一次。已有的 `/add` 也会自动加入全网扫描。
- **额度**：每个关注项每天最多约 2 次，一个月约 60 次；本月搜索总量超过 800 次就停止自动扫描，给手动搜索留余量。可用环境变量 `WEB_SCANS_PER_RUN`（填 0 关闭）、`WEB_SCAN_INTERVAL_HOURS`、`WEB_SCAN_BUDGET` 调整。
- **升级已有数据库**：部署 Worker 的工作流会自动执行 `schema.sql`（可重复执行）；也可以在 Neon SQL Editor 里手动再跑一次。没跑也不会影响 Dealabs 推送，只是全网扫描和 `/list`、`/add`、`/watch` 暂时用不了。

## 稳定性设计

- **漏跑**：healthchecks.io 每天等 2 次心跳，没收到就发邮件。
- **仓库停用**：每周日自动备份数据库到 `backups/` 并提交，仓库始终保持活跃。
- **重复推送**：按 Dealabs 帖子 ID 和推送时段去重，重跑也不会重复发。
- **RSS 失败**：自动重试 3 次；配置了 `WORKER_URL` 时自动改走 Cloudflare 中转；仍失败会在 Telegram 提醒你。
- **改代码出错**：每次推送代码，“自动测试”工作流会先跑一遍全部测试（含真实数据库），有问题会显示红叉并发邮件。
- **Gemini 不可用**：自动降级为不带点评的推送。
- **Tavily 额度**：剩 50 次时提醒，用完会明确告诉你，次月 1 日恢复。
- **陌生人**：机器人只响应你的 chat ID。

## 常见问题

- **Actions 里推送任务显示 4 次运行，其中 2 次几秒就结束？** 正常。GitHub 只认 UTC 时间，为了兼顾夏令时，每天排了 4 次，程序只放行巴黎时间 7 点和 19 点那两次。
- **一直收到“RSS 读取失败”？** 先确认第 8 步第 4 点的 `WORKER_URL` 已经加上。加了还失败，就把 Actions 里的报错发给 Claude。
- **想加别的品类？** 直接在 Telegram 里 `/add`。想加新的 Dealabs 分类 RSS，在 `radar/config.py` 的 `FEEDS` 里加一行。
- **Gemini 模型名失效？** 在 Google AI Studio 查看当前免费模型名，然后修改 `radar/config.py` 和 `worker/wrangler.toml` 里的 `GEMINI_MODEL`。

## 本地开发

```bash
pip install -r requirements.txt pytest
pytest                                  # 单元测试
TEST_DATABASE_URL=postgresql://... pytest   # 加上端到端测试
cd worker && npm install && npm test    # 机器人测试
```

## 上传代码

- **最简单**：在 GitHub 建好空的私有仓库后告诉 Claude 仓库名，由 Claude 直接推送。
- **自己上传**：电脑上装好 Git 后，在项目目录运行：

```bash
git remote add origin https://github.com/<你的用户名>/deal-radar.git
git push -u origin main
```

注意：不要用网页拖拽上传，`.github` 文件夹是隐藏文件夹，很容易漏传，漏了定时任务就不会运行。

## 多国比价首选推荐

`/deal`（Worker）和每日全网扫描会比较“商品价 + 寄法国运费”的总价：对价格最低的前 2 条可信商家线索，免费通过 Jina Reader（无需密钥）抓商品页读取运费并核对价格；抓不到就用代码里的商家运费表（`SHIP_TABLE`，估算值），再没有就标“运费未知”。只有国外商家总价低于法国最低价才会推荐，并附上省了多少、运费来源和海外退货/保修提醒。
