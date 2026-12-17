"""Планирование и приём журнала отдельно от рекламных отчётов."""
import argparse
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


def days_due(last, now, zone='America/Los_Angeles'):
    if not last:
        return 30
    tz = ZoneInfo(zone)
    prev = datetime.fromisoformat(last).astimezone(tz).date()
    gap = (now.astimezone(tz).date() - prev).days
    return min(88, gap + 1) if gap > 0 else 0


def valid(m, profile):
    try:
        start, end = map(datetime.fromisoformat, m['window'])
        return (bool(profile) and str(m['profile']) == str(profile) and m['complete'] is True
                and m['batches'] == m['chunks'] > 0 and start < end <= datetime.now(timezone.utc)
                and m['events'] >= 0)
    except (ValueError, KeyError, TypeError):
        return False


def through(conn, account):
    # Старые импорты не записывали окно: сопоставляем файл, число событий и время.
    legacy = {}
    stamps = []
    for started, note in conn.execute("SELECT started_at,note FROM sync_runs WHERE status='OK' AND note LIKE '%history_%'"):
        try:
            entries = json.loads(note)
        except (ValueError, TypeError):
            continue
        for row in entries if isinstance(entries, list) else []:
            if not isinstance(row, dict) or row.get('kind') != 'changes':
                continue
            if row.get('history_through') and row.get('profile') == str(account.profile_id):
                stamps.append(datetime.fromisoformat(row['history_through']))
            else:
                key = (row.get('file'), row.get('rows'))
                legacy.setdefault(key, []).append(datetime.fromisoformat(started))
    if legacy:
        for path in account.db_path.parent.parent.glob('inbox_history*/history_manifest.json'):
            try:
                m = json.loads(path.read_text())
                if not valid(m, account.profile_id) or path.parent.name.startswith('inbox_history_daily_'):
                    continue
                end = datetime.fromisoformat(m['window'][1])
                if any(end <= t and path.stat().st_mtime <= t.timestamp() + 1
                       for t in legacy.get((m['file'], m['events']), [])):
                    stamps.append(end)
            except (ValueError, KeyError, OSError, TypeError):
                continue
    return max(stamps).astimezone(timezone.utc).isoformat() if stamps else None


def accept(conn, account, folder):
    from .load import import_changes, start_run, finish_run
    m = json.loads((folder / 'history_manifest.json').read_text())
    if not valid(m, account.profile_id) or Path(m['file']).name != m['file']:
        raise ValueError('Неполная история или чужой профиль')
    rows = json.loads((folder / m['file']).read_text())
    if not isinstance(rows, list) or len(rows) != m['events']:
        raise ValueError('Число событий не совпадает')
    last = through(conn, account)
    start, end = map(datetime.fromisoformat, m['window'])
    if last and end <= datetime.fromisoformat(last):
        return 'Уже учтено'
    if last and start > datetime.fromisoformat(last):
        raise ValueError('Разрыв истории: нужна проверка окна')
    run = 'daily-' + end.isoformat()
    start_run(conn, run, 'daily_history')
    count = import_changes(conn, rows)
    detail = dict(file=m['file'], kind='changes', rows=len(rows), loaded=count,
                  profile=str(account.profile_id), history_through=end.isoformat())
    finish_run(conn, run, 1, count, note=json.dumps([detail]))
    return detail


def main():
    from app.config import settings
    parser = argparse.ArgumentParser()
    parser.add_argument('account')
    parser.add_argument('--accept', type=Path)
    args = parser.parse_args()
    acc = settings.accounts()[args.account]
    mode = 'rw' if args.accept else 'ro'
    conn = sqlite3.connect(acc.db_path.as_uri() + '?mode=' + mode, uri=True)
    conn.row_factory = sqlite3.Row
    if args.accept:
        print(accept(conn, acc, args.accept))
    last = through(conn, acc)
    print(json.dumps(dict(history_through=last, days=days_due(last, datetime.now(timezone.utc), acc.timezone))))
    conn.close()


if __name__ == '__main__':
    main()
