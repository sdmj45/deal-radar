"""集中配置：密钥从环境变量读取（GitHub Secrets），其余是可调参数。"""
import os

# ---- 数据源 ----
# 热门 RSS 带热度（标题开头的 “123°”）；分类 RSS 不带热度，主要用来积累价格历史。
FEEDS = [
    ("hot", "https://www.dealabs.com/rss/hot"),
    ("ecrans", "https://www.dealabs.com/rss/groupe/ecrans"),
    ("smartphones", "https://www.dealabs.com/rss/groupe/smartphones"),
    ("smartwatch", "https://www.dealabs.com/rss/groupe/smartwatch"),
]
USER_AGENT = "DealRadar/1.0 (personal RSS reader; 2 requests per day)"

# ---- 推送时段（巴黎时间）----
TIMEZONE = "Europe/Paris"
SLOTS = {h: f"{h:02d}h" for h in range(8,24) }  # 8..23 inclusive
MAX_PUSH_PER_RUN = 15

# ---- 商家 ----
# 主流可信商家（小写，部分匹配）。不在列表里的商家照样推送，但会标注“非主流商家”。
TRUSTED_MERCHANTS = [
    "amazon", "fnac", "darty", "boulanger", "ldlc", "cdiscount", "materiel.net",
    "rue du commerce", "e.leclerc", "leclerc", "carrefour", "auchan", "apple",
    "samsung", "google store", "xiaomi", "honor", "oneplus", "bouygues", "orange",
    "sfr", "free", "sosh", "red by sfr", "back market", "rakuten", "top achat",
    "grosbill", "cybertek", "electro depot", "decathlon", "garmin", "huawei",
    "dell", "lenovo", "hp", "asus", "lg", "ubaldi", "son-video", "conforama",
    "but", "intersport", "ebay", "boulanger.com", "coolblue",
]
# 标题含“vendeur tiers”（第三方卖家）时是否直接排除
EXCLUDE_THIRD_PARTY = os.getenv("EXCLUDE_THIRD_PARTY", "true").lower() == "true"

# ---- 密钥（GitHub Secrets）----
DATABASE_URL = os.getenv("DATABASE_URL", "")
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")  # 留空或填 none = 不用 AI 点评
if GEMINI_API_KEY.strip().lower() in ("", "none"):
    GEMINI_API_KEY = ""
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.8-flash")
HEALTHCHECK_URL = os.getenv("HEALTHCHECK_URL", "")  # 留空 = 不发心跳

# ---- 全网补充线索（Dealabs 之外的站点）----
TAVILY_API_KEY = os.getenv("TAVILY_API_KEY", "")  # 留空 = 不做每日全网扫描
BRAVE_API_KEY = os.getenv("BRAVE_API_KEY", "")  # 可选第二搜索源，留空 = 不用
GOOGLE_CSE_KEY = os.getenv("GOOGLE_CSE_KEY", "")  # 可选第三搜索源（Google Programmable Search）
GOOGLE_CSE_CX = os.getenv("GOOGLE_CSE_CX", "")
WEB_SCANS_PER_RUN = int(os.getenv("WEB_SCANS_PER_RUN", "3"))  # 每次运行最多扫几个关注项，0 = 关闭
WEB_SCAN_INTERVAL_HOURS = int(os.getenv("WEB_SCAN_INTERVAL_HOURS", "12"))  # 同一关注项的最短扫描间隔
WEB_SCAN_BUDGET = int(os.getenv("WEB_SCAN_BUDGET", "800"))  # 本月搜索总用量超过它就停止扫描（留给手动搜索）

BRAVE_MONTHLY_LIMIT = int(os.getenv("BRAVE_MONTHLY_LIMIT", "1900"))  # Brave 免费档约 2000 次/月，留余量
GOOGLE_DAILY_LIMIT = int(os.getenv("GOOGLE_DAILY_LIMIT", "95"))  # Google CSE 免费 100 次/天

# ---- 评论旧价提取 ----
COMMENT_LOOKUPS_PER_RUN = int(os.getenv("COMMENT_LOOKUPS_PER_RUN", "6"))  # 0 = 关闭
JINA_API_KEY = os.getenv("JINA_API_KEY", "")  # 可选；不填也能用（每分钟 20 次）

# ---- 备用读取通道 ----
# 直连 Dealabs 失败时，改由 Cloudflare Worker 中转读取 RSS。
# WORKER_URL 形如 https://dealradar-bot.<子域名>.workers.dev，留空 = 不启用。
WORKER_URL = os.getenv("WORKER_URL", "").rstrip("/")
WEBHOOK_SECRET = os.getenv("WEBHOOK_SECRET", "")
