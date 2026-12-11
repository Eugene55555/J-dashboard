#!/usr/bin/env python3
"""Разовая починка журнала: убираем записи об одном и том же событии.

    python3 tools/fix_duplicate_changes.py D            # только показать
    python3 tools/fix_duplicate_changes.py D --apply    # удалить, сделав бэкап базы

Правило то же, что теперь применяется при загрузке (ingest/load.py):
совпали объект, поле, дата и переход (было → стало) —
  • записи из разных источников — одно событие: остаётся точная метка времени;
  • записи из одного источника — одно событие, только если метки рядом (≤ 5 минут).
Настоящие повторные события («вышел из бюджета и вернулся» через часы) не трогаем.
"""
from __future__ import annotations

import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = {
    'J': Path('/home/ubuntu/hermes-workspace/git-repo/J-dashboard'),
    'D': Path('/home/ubuntu/hermes-workspace/git-repo/D-dashboard'),
}
DB = {'J': 'data/accounts/eugene.db', 'D': 'data/accounts/dimon.db'}
WINDOW_S = 300


def parse(ts: str | None) -> datetime | None:
    try:
        return datetime.fromisoformat(str(ts).replace('Z', '+00:00'))
    except (TypeError, ValueError):
        return None


def plan(conn: sqlite3.Connection) -> list[tuple[str, dict]]:
    """Что именно удалим: (change_id, сведения о записи)."""
    rows = conn.execute("""
        SELECT change_id, change_date, change_ts, date_precision, entity_type, entity_id, field,
               IFNULL(old_value,'') old_value, IFNULL(new_value,'') new_value, source, entity_label
        FROM changes
        ORDER BY change_date DESC, julianday(change_ts) DESC""").fetchall()
    groups: dict[tuple, list] = {}
    for row in rows:
        key = (row['entity_type'], row['entity_id'], row['field'], row['change_date'],
               row['old_value'], row['new_value'])
        groups.setdefault(key, []).append(row)
    doomed: list[tuple[str, dict]] = []
    for key, items in groups.items():
        if len(items) < 2:
            continue
        sources = {i['source'] for i in items}
        keep = items[0]
        if len(sources) > 1:
            exact = [i for i in items if i['date_precision'] == 'EXACT_TS']
            keep = exact[0] if exact else items[0]
            for item in items:
                if item['change_id'] != keep['change_id']:
                    doomed.append((item['change_id'], dict(item)))
            continue
        kept_at = parse(keep['change_ts'])
        for item in items[1:]:
            at = parse(item['change_ts'])
            if kept_at and at and abs((kept_at - at).total_seconds()) <= WINDOW_S:
                doomed.append((item['change_id'], dict(item)))
    return doomed


def main() -> None:
    key = sys.argv[1].upper()
    apply = '--apply' in sys.argv
    root = ROOT[key]
    path = root / DB[key]
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row

    before = conn.execute("SELECT COUNT(*) FROM changes").fetchone()[0]
    doomed = plan(conn)
    print(f"{key}: строк в журнале {before}, к удалению {len(doomed)}")
    for change_id, row in doomed:
        print(f"  {row['change_date']} {row['change_ts']} {row['entity_type']:17} {row['entity_id']:16} "
              f"{row['field']:26} {row['old_value']}→{row['new_value']} | {row['source']}")
    if not doomed:
        print('нечего чистить')
        return
    if not apply:
        print('\nэто показательный прогон: ничего не изменено (для удаления добавь --apply)')
        return

    # Бэкап — через API SQLite (учитывает WAL), и вне репозитория: копирование файла
    # в журнальном режиме может не содержать свежих страниц, а дампы данных в git не место.
    stamp = datetime.now().strftime('%Y%m%dT%H%M%S')
    backup_dir = Path.home() / 'hermes-workspace' / 'backups'
    backup_dir.mkdir(parents=True, exist_ok=True)
    backup = backup_dir / f"{path.stem}.before-dedupe-{stamp}.db"
    target = sqlite3.connect(backup)
    try:
        conn.backup(target)
    finally:
        target.close()
    print(f'\nбэкап базы: {backup}')

    conn.executemany("DELETE FROM changes WHERE change_id=?", [(c,) for c, _ in doomed])
    conn.commit()
    after = conn.execute("SELECT COUNT(*) FROM changes").fetchone()[0]
    left = plan(conn)
    print(f'удалено {before - after}; осталось строк {after}; дублей осталось {len(left)}')
    conn.close()
    if left:
        raise SystemExit('ВНИМАНИЕ: дубли остались — разбирайся до публикации')


if __name__ == '__main__':
    main()
