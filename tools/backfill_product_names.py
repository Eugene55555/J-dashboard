"""Разовая засыпка имён рекламируемых товаров из уже имеющихся сырых выгрузок.

advertisedProduct.name запрашивается у Amazon (ingest/amazon.py), но раньше
отбрасывался при загрузке (ingest/load.py). Скрипт проходится по сохранённым
выгрузкам detail_window (CSV и JSON читаются одинаково) и заполняет
dim_ad.product_name там, где он пуст или мусорный ('-1'). Amazon не вызывается.

    python3 tools/backfill_product_names.py --db data/accounts/eugene.db \
        --inbox data/inbox_eugene_20261210T2300 --inbox data/inbox_eugene

Идемпотентно: повторный запуск не меняет уже заполненные имена.
"""
from __future__ import annotations

import argparse
import sqlite3
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from ingest.load import _report_row, _sync_product_names, connect  # noqa: E402
from ingest.detect import REPORT_MARKERS  # noqa: E402


def read_rows(path: Path) -> list[dict]:
    """Строки детального отчёта из JSON- или CSV-выгрузки."""
    if path.suffix == ".gz" or path.suffix == ".json":
        import gzip
        import json
        opener = gzip.open if path.suffix == ".gz" else open
        with opener(path, "rt", encoding="utf-8") as stream:
            data = json.load(stream)
        return data if isinstance(data, list) else []
    import csv
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def is_detail(path: Path, rows: list[dict]) -> bool:
    if not rows or not isinstance(rows[0], dict):
        return False
    keys = set(rows[0])
    return all(marker in keys for marker in REPORT_MARKERS) and "advertisedProduct.id" in keys


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True)
    parser.add_argument("--inbox", action="append", required=True,
                        help="папка с выгрузками; можно указать несколько раз")
    args = parser.parse_args()

    conn = connect(args.db)
    filled = 0
    seen: set[str] = set()
    for folder in args.inbox:
        for path in sorted(Path(folder).rglob("detail_window*.*")):
            try:
                rows = read_rows(path)
            except (OSError, ValueError) as err:
                print(f"пропуск {path.name}: {err}")
                continue
            if not is_detail(path, rows):
                continue
            parsed = [_report_row(raw) for raw in rows]
            filled += _sync_product_names(conn, parsed)
            seen.update(r["asin"] for r in parsed if r["asin"])
    total = conn.execute("SELECT COUNT(*) FROM dim_ad").fetchone()[0]
    named = conn.execute(
        """SELECT COUNT(DISTINCT asin) FROM dim_ad
            WHERE TRIM(COALESCE(product_name, '')) NOT IN ('', '-1')""").fetchone()[0]
    conn.close()
    print(f"заполнено строк dim_ad: {filled}; ASIN с именами в базе: {named} "
          f"(всего объявлений: {total}, ASIN в выгрузках: {len(seen)})")


if __name__ == "__main__":
    main()