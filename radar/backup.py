"""每周备份：把各表导出为 CSV，存进仓库的 backups/ 目录（git 历史就是版本记录）。
python -m radar.backup
"""
from pathlib import Path

from . import db

TABLES = ["watchlist", "deals", "price_history", "search_log", "runs", "settings"]


def main() -> None:
    out = Path("backups")
    out.mkdir(exist_ok=True)
    conn = db.connect()
    for table in TABLES:
        path = out / f"{table}.csv"
        with path.open("wb") as f, conn.cursor() as cur:
            with cur.copy(f"COPY (SELECT * FROM {table} ORDER BY 1) TO STDOUT WITH CSV HEADER") as copy:
                for chunk in copy:
                    f.write(chunk)
        print(f"{table}: {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
