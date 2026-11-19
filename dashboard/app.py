"""DealRadar 价格曲线网页（Streamlit Community Cloud 私密应用）。
数据库地址放在 Streamlit 的 Secrets 里：DATABASE_URL = "postgresql://..."
"""
import pandas as pd
import psycopg
import streamlit as st

st.set_page_config(page_title="DealRadar", layout="wide")


@st.cache_data(ttl=300)
def q(sql: str, params: tuple = ()) -> pd.DataFrame:
    with psycopg.connect(st.secrets["DATABASE_URL"], connect_timeout=20) as conn:
        cur = conn.execute(sql, params)
        cols = [c.name for c in cur.description]
        return pd.DataFrame(cur.fetchall(), columns=cols)


st.title("DealRadar 折扣雷达")

tab_pushed, tab_curve, tab_all = st.tabs(["已推送", "价格曲线", "全部抓取"])

with tab_pushed:
    df = q("""
        SELECT d.notified_at AS 推送时间, w.name AS 关注项, d.title AS 商品, d.price AS 价格,
               d.merchant AS 商家, d.temperature AS 热度, d.verdict AS 判断, d.url AS 链接
        FROM deals d LEFT JOIN watchlist w ON w.id = d.watch_id
        WHERE d.notified_at IS NOT NULL
        ORDER BY d.notified_at DESC LIMIT 300""")
    if df.empty:
        st.info("还没有推送记录。")
    else:
        names = ["全部"] + sorted(df["关注项"].dropna().unique().tolist())
        pick = st.selectbox("关注项", names)
        if pick != "全部":
            df = df[df["关注项"] == pick]
        st.dataframe(df, hide_index=True, width="stretch",
                     column_config={"链接": st.column_config.LinkColumn("链接", display_text="打开")})

with tab_curve:
    keys = q("""
        SELECT product_key, count(*) AS n, min(price) AS low, max(observed_on) AS last
        FROM price_history GROUP BY product_key HAVING count(*) >= 2
        ORDER BY max(observed_on) DESC, n DESC LIMIT 500""")
    if keys.empty:
        st.info("价格记录还不够画曲线（同一型号至少需要 2 条）。系统运行几周后这里会逐渐丰富。")
    else:
        search = st.text_input("筛选型号（如 iphone、g31h、garmin）", "")
        if search:
            keys = keys[keys["product_key"].str.contains(search.lower(), regex=False)]
        key = st.selectbox("型号", keys["product_key"].tolist(),
                           format_func=lambda k: f"{k}（{int(keys.set_index('product_key').loc[k, 'n'])} 条）")
        if key:
            hist = q("""SELECT observed_on AS 日期, merchant AS 商家, price AS 价格
                        FROM price_history WHERE product_key = %s ORDER BY observed_on""", (key,))
            hist["价格"] = hist["价格"].astype(float)
            c1, c2, c3 = st.columns(3)
            c1.metric("最新价", f"{hist['价格'].iloc[-1]:.2f} €")
            c2.metric("历史最低", f"{hist['价格'].min():.2f} €")
            last30 = hist[pd.to_datetime(hist["日期"]) >= pd.Timestamp.today() - pd.Timedelta(days=30)]
            c3.metric("近 30 天最低", f"{last30['价格'].min():.2f} €" if not last30.empty else "—")
            pivot = hist.pivot_table(index="日期", columns="商家", values="价格", aggfunc="min")
            st.line_chart(pivot, y_label="价格（€）")
            st.dataframe(hist.sort_values("日期", ascending=False), hide_index=True, width="stretch")

with tab_all:
    df = q("""SELECT first_seen AS 首次看到, title AS 商品, price AS 价格, merchant AS 商家,
                     temperature AS 热度, third_party AS 第三方, url AS 链接
              FROM deals ORDER BY first_seen DESC LIMIT 500""")
    st.dataframe(df, hide_index=True, width="stretch",
                 column_config={"链接": st.column_config.LinkColumn("链接", display_text="打开")})

st.caption("数据每 5 分钟刷新一次。价格历史只包含 Dealabs 上出现过的价格。")
