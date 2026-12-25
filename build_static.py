"""Собрать статический сайт для GitHub Pages из базы дашборда.

    python3 build_static.py --ui-only --out docs

Скрипт не меняет рекламу и не ходит в Amazon. Режим --ui-only обновляет
интерфейс без доступа к базе; сборка данных для Pages требует шифрования.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path

from app.config import ROOT, settings
from ingest.load import connect

try:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
except ImportError:  # локальная сборка без шифрования остаётся возможной
    AESGCM = None

STATIC_SRC = ROOT / "app" / "static"
KDP_SNAPSHOT = ROOT / "data" / "kdp" / "eugene.json"
KDP_ACCOUNT = "eugene"
KDP_PROFILE = "2346284607821433"
PAGES = ("index.html", "style.css", "app.js", "local.js", "favicon.svg")

GATE_HTML = """<div class="gate" id="gate">
  <div class="gate-card">
    <div class="brand">
      <div class="brand-mark">J</div>
      <div><div class="brand-name">J-dashboard</div>
        <div class="brand-sub">Amazon Ads · приватный доступ</div></div>
    </div>
    <p id="gate-status" role="status">Загружаем кабинет…</p>
    <button class="btn primary hidden" type="button" id="gate-retry">Повторить загрузку</button>
    <noscript>Для входа включите JavaScript и обновите страницу.</noscript>
    <form id="gate-form" autocomplete="on" hidden>
      <h1 class="auth-title">Вход в кабинет</h1>
      <p class="auth-note">Введите пароль, чтобы открыть отчёты в этой вкладке.</p>
      <label for="gate-login">Логин</label>
      <input id="gate-login" required type="text" autocapitalize="none" autocomplete="username">
      <label for="gate-password">Пароль</label>
      <input id="gate-password" required type="password" autocomplete="current-password">
      <button class="btn primary" type="submit" id="gate-btn">Войти</button>
      <div class="gate-err" id="gate-error" role="alert"></div>
    </form>
  </div>
</div>"""
ITERATIONS = 200_000


def encrypt_payload(payload: dict, password: str, login: str) -> dict:
    """Зашифровать data.json паролем; ключ = PBKDF2(login + \0 + password)."""
    if AESGCM is None:
        raise SystemExit("нужен пакет cryptography: pip install cryptography")
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    salt, nonce = os.urandom(16), os.urandom(12)
    key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt,
                     iterations=ITERATIONS).derive((login + "\x00" + password).encode())
    ciphertext = AESGCM(key).encrypt(nonce, raw, None)
    return {
        "v": 1,
        "kdf": "PBKDF2-SHA256",
        "iter": ITERATIONS,
        "login": login,
        "salt": base64.b64encode(salt).decode(),
        "nonce": base64.b64encode(nonce).decode(),
        "ct": base64.b64encode(ciphertext).decode(),
    }


def rows(conn, sql: str) -> list[dict]:
    return [dict(r) for r in conn.execute(sql)]


def refresh_ui(out_dir: Path) -> None:
    """Обновить только интерфейс, не читая базу и не меняя шифротекст."""
    if not (out_dir / 'data.enc.json').is_file() or (out_dir / 'data.json').exists():
        raise SystemExit('Для --ui-only нужна защищённая сборка без открытого data.json')
    write_ui(out_dir, encrypted=True)


def write_ui(out_dir: Path, *, encrypted: bool) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    assets = out_dir / "static"
    assets.mkdir(exist_ok=True)
    (assets / "style.css").write_text((STATIC_SRC / "style.css").read_text(encoding="utf-8"), encoding="utf-8")
    (assets / "app.js").write_text((STATIC_SRC / "app.js").read_text(encoding="utf-8"), encoding="utf-8")
    (assets / "local.js").write_text((STATIC_SRC / "local.js").read_text(encoding="utf-8"), encoding="utf-8")
    (assets / "favicon.svg").write_text((STATIC_SRC / "favicon.svg").read_text(encoding="utf-8"), encoding="utf-8")

    for name in ('business.js', 'books.js', 'business.css'):
        (assets / name).write_bytes((STATIC_SRC / name).read_bytes())
    html = (STATIC_SRC / "index.html").read_text(encoding="utf-8")
    html = html.replace('</head>', '<link rel="stylesheet" href="static/business.css"></head>')
    html = html.replace('href="/static/style.css"', 'href="static/style.css"')
    html = html.replace('href="/static/favicon.svg"', 'href="static/favicon.svg"')
    html = html.replace('<script src="/static/app.js"></script>',
                        '<script>window.J_STATIC = { dataUrl: "data.json" };</script>\n'
                        '<script src="static/business.js"></script>\n'
                        '<script src="static/books.js"></script>\n'
                        '<script src="static/local.js"></script>\n'
                        '<script src="static/app.js"></script>')
    html = html.replace('<meta name="viewport"',
                        '<meta name="robots" content="noindex, nofollow">\n<meta name="viewport"')
    if encrypted:
        # Версия в URL: без неё браузер или CDN могут отдать старый файл данных
        # (у GitHub Pages max-age=600) и вход «не подойдёт» с новым паролем.
        data_file = out_dir / "data.enc.json"
        version = hashlib.sha256(data_file.read_bytes()).hexdigest()[:12] if data_file.is_file() else ""
        data_url = "data.enc.json" + (f"?v={version}" if version else "")
        html = html.replace('window.J_STATIC = { dataUrl: "data.json" };',
                            f'window.J_STATIC = {{ dataUrl: "{data_url}", encrypted: true }};')
        html = html.replace('<div class="shell">', GATE_HTML + '\n<div class="shell" hidden>')
    elif (out_dir / "data.json").is_file():
        version = hashlib.sha256((out_dir / "data.json").read_bytes()).hexdigest()[:12]
        html = html.replace('dataUrl: "data.json"', f'dataUrl: "data.json?v={version}"')
    assert "J_STATIC" in html and 'href="static/style.css"' in html
    for name in ("style.css", "app.js", "local.js", "favicon.svg", "business.js", "books.js", "business.css"):
        version = hashlib.sha256((assets / name).read_bytes()).hexdigest()[:12]
        html = html.replace(f'"static/{name}"', f'"static/{name}?v={version}"')
    (out_dir / "index.html").write_text(html, encoding="utf-8")
    (out_dir / "robots.txt").write_text("User-agent: *\nDisallow: /\n", encoding="utf-8")
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")


def build(account_id: str, out_dir: Path, password: str = "", login: str = "eugene") -> dict:
    if not password and out_dir.resolve().is_relative_to((ROOT / 'docs').resolve()):
        raise SystemExit('В каталоге публикации и его подпапках разрешены только --ui-only или сборка с паролем')
    kdp = None
    if account_id == KDP_ACCOUNT and KDP_SNAPSHOT.exists():
        if not password:
            raise SystemExit('Для сборки с KDP требуется шифрование')
        with KDP_SNAPSHOT.open(encoding='utf-8') as stream:
            kdp = json.load(stream)
    # Сборка вне опубликованного каталога (локальная проверка) пишет data.json
    # первой, до write_ui, поэтому каталог создаём сразу.
    out_dir.mkdir(parents=True, exist_ok=True)
    accounts = settings.accounts()
    if account_id not in accounts:
        raise SystemExit(f"нет кабинета {account_id}; есть: {', '.join(accounts)}")
    account = accounts[account_id]
    if kdp is not None and (account.id != KDP_ACCOUNT or account.profile_id != KDP_PROFILE):
        raise SystemExit('KDP-снимок eugene несовместим с выбранным кабинетом')
    conn = connect(account.db_path)

    campaigns = rows(conn, """
        SELECT campaign_id, name, state, targeting_type, budget, budget_type, bid_strategy,
               adj_top, adj_product_page, adj_rest, start_date, end_date, serving_status, updated_at,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM dim_campaign ORDER BY name""")
    adgroups = rows(conn, "SELECT ad_group_id, campaign_id, name, state, default_bid, serving_status FROM dim_adgroup")
    targets = rows(conn, """
        SELECT target_id, campaign_id, ad_group_id, kind, targeting, match_type, is_negative,
               negative_level, state, bid, effective_bid, serving_status, created_at, updated_at
        FROM dim_target""")
    # Названия рекламируемых товаров из отчёта (dim_ad.product_name): fallback,
    # когда книги нет в KDP-каталоге. Пустые и мусорные значения не выгружаем.
    products_meta = [r for r in rows(conn, """
        SELECT asin, MAX(product_name) name FROM dim_ad
        WHERE TRIM(COALESCE(product_name, '')) NOT IN ('', '-1')
        GROUP BY asin""") if r["name"]]

    facts = {}
    facts["campaign_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_campaign_day ORDER BY date, campaign_id""")]
    facts["adgroup_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, ad_group_id, impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_adgroup_day ORDER BY date""")]
    facts["target_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, ad_group_id, target_id, impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_target_day ORDER BY date""")]
    facts["searchterm_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, ad_group_id, target_id, search_term, targeting, match_type,
               impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_searchterm_day ORDER BY date""")]
    facts["placement_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, placement, impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_placement_day ORDER BY date""")]
    facts["product_day"] = [list(r) for r in conn.execute("""
        SELECT date, campaign_id, ad_group_id, ad_id, asin, marketplace,
               impressions, clicks, spend, orders, sales, units,
               COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency
        FROM fact_product_day ORDER BY date""")]

    changes = rows(conn, """
        SELECT ch.change_date, ch.change_ts, ch.date_precision, ch.entity_type, ch.entity_id,
               ch.campaign_id, ch.ad_group_id,
               COALESCE(NULLIF(ch.entity_label, ''), c.name, ch.entity_id) AS entity_label,
               COALESCE(NULLIF(c.name, ''), ch.campaign_id) AS campaign_name,
               ch.field, ch.old_value, ch.new_value, ch.delta, ch.source, ch.actor, ch.summary
        FROM changes ch LEFT JOIN dim_campaign c ON c.campaign_id = ch.campaign_id
        ORDER BY ch.change_date DESC, ch.change_ts DESC""")
    coverage = rows(conn, """SELECT dataset, date, COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency,
                              rows, spend, status
                       FROM coverage ORDER BY date DESC""")
    fact_currencies = [r[0] for r in conn.execute(
        "SELECT DISTINCT UPPER(currency) FROM fact_campaign_day WHERE currency IS NOT NULL AND TRIM(currency) <> '' ORDER BY 1")]
    runs = rows(conn, """SELECT run_id, started_at, finished_at, status, files, rows, source
                         FROM sync_runs ORDER BY started_at DESC LIMIT 20""")

    span = conn.execute("SELECT MIN(date), MAX(date) FROM fact_campaign_day").fetchone()
    changes_min = conn.execute("SELECT MIN(change_date) FROM changes").fetchone()[0]
    counts = {
        table: conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        for table in ("fact_campaign_day", "fact_target_day", "fact_searchterm_day",
                      "fact_placement_day", "fact_product_day", "fact_adgroup_day", "changes")
    }
    positives = conn.execute("SELECT COUNT(*) FROM dim_target WHERE is_negative=0").fetchone()[0]
    negatives = conn.execute("SELECT COUNT(*) FROM dim_target WHERE is_negative=1").fetchone()[0]
    from ingest.daily_history import through
    history_through = through(conn, account)
    conn.close()

    payload = {
        "meta": {
            "account": {
                "id": account.id,
                "name": account.label,
                "profile_id": account.profile_id,
                "currency": account.currency,
                "timezone": account.timezone,
                "data_through": span[1],
            },
            "date_min": span[0],
            "date_max": span[1],
            "changes_min": changes_min,
            "history_through": history_through,
            "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "counts": counts,
            "fact_currencies": fact_currencies,
            "targets": positives,
            "negatives": negatives,
        },
        "campaigns": campaigns,
        "adgroups": adgroups,
        "targets": targets,
        "products": products_meta,
        "facts": facts,
        "changes": changes,
        "coverage": coverage,
        "runs": runs,
    }
    if kdp is not None:
        payload['kdp'] = kdp
        orders_path = KDP_SNAPSHOT.with_name('orders.json')
        if orders_path.is_file():
            payload['orders'] = json.loads(orders_path.read_text(encoding='utf-8'))

    plain_path = out_dir / "data.json"
    enc_path = out_dir / "data.enc.json"
    if password:
        enc_path.write_text(json.dumps(encrypt_payload(payload, password, login), ensure_ascii=False),
                            encoding="utf-8")
        if plain_path.exists():
            plain_path.unlink()  # открытые данные не должны оставаться рядом
        data_path = enc_path
    else:
        plain_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                              encoding="utf-8")
        if enc_path.exists():
            enc_path.unlink()
        data_path = plain_path
    write_ui(out_dir, encrypted=bool(password))  # после данных: версия в URL считается по файлу
    return {
        "account": account.id,
        "out": str(out_dir),
        "encrypted": bool(password),
        "data_mb": round(data_path.stat().st_size / 1024 / 1024, 2),
        "campaign_days": len(facts["campaign_day"]),
        "target_days": len(facts["target_day"]),
        "terms": len(facts["searchterm_day"]),
        "changes": len(changes),
        "span": [span[0], span[1]],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Статическая сборка дашборда для GitHub Pages")
    parser.add_argument("--account", default=settings.default_account)
    parser.add_argument("--out", default="docs")
    parser.add_argument("--password", default="", help="включить вход по паролю (шифрование data.json)")
    parser.add_argument("--login", default="eugene", help="логин для страницы входа")
    parser.add_argument('--ui-only', action='store_true', help='обновить интерфейс, сохранив зашифрованные данные и пароль')
    args = parser.parse_args()
    out = Path(args.out)
    if not out.is_absolute():
        out = ROOT / out
    if args.ui_only:
        refresh_ui(out)
        print('Обновлён интерфейс; данные не изменены.')
        return
    print(json.dumps(build(args.account, out, args.password, args.login),
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
