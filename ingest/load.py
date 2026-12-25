"""Загрузка распознанных отчётов и снимков настроек в SQLite."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

SCHEMA = Path(__file__).with_name("schema.sql")

METRICS = ("impressions", "clicks", "spend", "orders", "sales", "units")
METRIC_FIELDS = {
    "impressions": "metric.impressions",
    "clicks": "metric.clicks",
    "spend": "metric.totalCost",
    "orders": "metric.purchases",
    "sales": "metric.sales",
    "units": "metric.unitsSold",
}

FACT_TABLES = {
    "campaign_day": "fact_campaign_day",
    "adgroup_day": "fact_adgroup_day",
    "target_day": "fact_target_day",
    "searchterm_day": "fact_searchterm_day",
    "placement_day": "fact_placement_day",
    "product_day": "fact_product_day",
}

FACT_KEYS = {
    "campaign_day": ("date", "campaign_id"),
    "adgroup_day": ("date", "campaign_id", "ad_group_id"),
    "target_day": ("date", "campaign_id", "ad_group_id", "target_id"),
    "searchterm_day": ("date", "campaign_id", "ad_group_id", "target_id", "search_term"),
    "placement_day": ("date", "campaign_id", "placement"),
    "product_day": ("date", "campaign_id", "ad_group_id", "ad_id", "asin", "marketplace"),
}

FACT_COLUMNS = {
    "campaign_day": ("campaign_name", "currency"),
    "adgroup_day": ("currency",),
    "target_day": ("targeting", "match_type", "currency"),
    "searchterm_day": ("targeting", "match_type", "currency"),
    "placement_day": ("placement_raw", "currency"),
    "product_day": ("currency",),
}


def connect(db_path: str | Path) -> sqlite3.Connection:
    path = Path(db_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    # FastAPI выполняет sync-эндпоинты в пуле потоков: соединение создаётся и
    # закрывается в разных потоках, поэтому check_same_thread выключаем.
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA.read_text(encoding="utf-8"))
    _migrate_schema(conn)
    return conn


def _migrate_schema(conn: sqlite3.Connection) -> None:
    """Идемпотентные миграции для баз, созданных до новой колонки.

    CREATE TABLE IF NOT EXISTS не расширяет существующую таблицу, поэтому колонку
    добавляем отдельно и только когда её нет. Строки не трогаем.
    """
    columns = {r["name"] for r in conn.execute("PRAGMA table_info(dim_ad)")}
    if columns and "product_name" not in columns:
        conn.execute("ALTER TABLE dim_ad ADD COLUMN product_name TEXT")
        conn.commit()
    # Валюта кампании: один adsAccount ведёт несколько маркетплейсов (US/AU),
    # и кампании разных рынков обязаны различаться без разбора названий.
    campaign_columns = {r["name"] for r in conn.execute("PRAGMA table_info(dim_campaign)")}
    if campaign_columns and "currency" not in campaign_columns:
        conn.execute("ALTER TABLE dim_campaign ADD COLUMN currency TEXT")
        conn.commit()
    # Покрытие считается по (дата, валюта): иначе день с рекламой US и AU
    # даёт смешанный spend и сверка «отчёт → база» перестаёт сходиться.
    coverage_columns = {r["name"] for r in conn.execute("PRAGMA table_info(coverage)")}
    if coverage_columns and "currency" not in coverage_columns:
        conn.executescript(
            """
            ALTER TABLE coverage RENAME TO coverage_legacy;
            CREATE TABLE coverage (
                dataset  TEXT NOT NULL,
                date     TEXT NOT NULL,
                currency TEXT NOT NULL DEFAULT 'USD',
                rows     INTEGER,
                spend    REAL,
                status   TEXT,
                run_id   TEXT,
                PRIMARY KEY (dataset, date, currency)
            );
            INSERT INTO coverage (dataset, date, currency, rows, spend, status, run_id)
                SELECT dataset, date, 'USD', rows, spend, status, run_id FROM coverage_legacy;
            DROP TABLE coverage_legacy;
            """
        )
        conn.commit()


def _num(value: Any) -> float:
    try:
        return float(str(value).replace(",", ".")) if value not in (None, "") else 0.0
    except (TypeError, ValueError):
        return 0.0


def _int(value: Any) -> int:
    return int(round(_num(value)))


def _text(value: Any) -> str:
    return "" if value is None else str(value)


def _disp(value: Any) -> str:
    """Показать значение без хвоста .0 у чисел."""
    if value is None:
        return ""
    try:
        number = float(value)
        return f"{number:g}"
    except (TypeError, ValueError):
        return str(value)


def normalize_match(value: str) -> str:
    return "AUTO" if value == "TARGETING_EXPRESSION_PREDEFINED" else (value or "")


def _report_row(raw: dict[str, Any]) -> dict[str, Any]:
    match = normalize_match(_text(raw.get("targetingMatchType.value")))
    placement_raw = _text(raw.get("placementClassification.value"))
    return {
        "date": _text(raw.get("date.value"))[:10],
        "campaign_id": _text(raw.get("campaign.id")),
        "campaign_name": _text(raw.get("campaign.name")),
        "ad_group_id": _text(raw.get("adGroup.id")),
        "target_id": _text(raw.get("adGroupTarget.id")),
        "ad_id": _text(raw.get("ad.id")),
        "asin": _text(raw.get("advertisedProduct.id")),
        "product_name": _text(raw.get("advertisedProduct.name")),
        "marketplace": _text(raw.get("advertisedProductMarketplace.value")),
        "targeting": _text(raw.get("targeting.value")),
        "match_type": match,
        "search_term": _text(raw.get("searchTerm.value")),
        "placement": placement_raw or "__UNKNOWN__",
        "placement_raw": placement_raw,
        "currency": _text(raw.get("budgetCurrency.value")) or "USD",
        **{name: _num(raw.get(col)) for name, col in METRIC_FIELDS.items()},
    }


def load_activity(
    conn: sqlite3.Connection,
    kind: str,
    rows: Iterable[dict[str, Any]],
    source: str,
    loaded_at: str,
    currency: str | None = None,
) -> int:
    """Загрузить строки отчёта, сложив дубликаты по зерну.

    currency ограничивает импорт одним рынком. Обычный отчёт US-профиля
    может включать и Австралию того же рекламного аккаунта.
    """
    table = FACT_TABLES[kind]
    keys = FACT_KEYS[kind]
    expected = (currency or "").strip().upper() or None
    grouped: dict[tuple, dict[str, Any]] = {}
    for raw in rows:
        row = _report_row(raw)
        if not row["date"] or not row["campaign_id"]:
            continue
        if expected and row["currency"].strip().upper() != expected:
            continue
        key = tuple(row[k] for k in keys)
        slot = grouped.get(key)
        if slot is None:
            slot = dict(row)
            slot["source"] = source
            slot["loaded_at"] = loaded_at
            grouped[key] = slot
        else:
            if slot["currency"] != row["currency"]:
                raise ValueError(f"Разные валюты одной строки {kind}: {key}")
            for metric in METRICS:
                slot[metric] += row[metric]
    if not grouped:
        return 0

    columns = list(keys) + list(FACT_COLUMNS[kind]) + list(METRICS) + ["source", "loaded_at"]
    placeholders = ",".join("?" for _ in columns)
    updates = ",".join(f"{c}=excluded.{c}" for c in columns if c not in keys)
    sql = (
        f"INSERT INTO {table} ({','.join(columns)}) VALUES ({placeholders}) "
        f"ON CONFLICT ({','.join(keys)}) DO UPDATE SET {updates}"
    )
    conn.executemany(sql, [tuple(item[c] for c in columns) for item in grouped.values()])
    conn.commit()
    if kind == "product_day":
        _sync_product_names(conn, grouped.values())
    if kind in ("campaign_day", "product_day"):
        _sync_campaign_identities(conn, grouped.values())
    return len(grouped)


def _sync_campaign_identities(conn: sqlite3.Connection, rows: Iterable[dict[str, Any]]) -> int:
    """Имя и валюта кампании из отчёта — в dim_campaign.

    Настройки AU-профиля через `/sp/*/list` недоступны (alt-scope), поэтому
    кампании второго рынка иначе жили бы в фактах без имени и в интерфейсе
    подписывались бы числовым ID. Существующее имя и валюту не затираем.
    """
    saved = 0
    for row in rows:
        campaign_id = (row.get("campaign_id") or "").strip()
        name = (row.get("campaign_name") or "").strip()
        currency = (row.get("currency") or "").strip().upper()
        if not campaign_id:
            continue
        known = conn.execute(
            "SELECT name, currency FROM dim_campaign WHERE campaign_id=?", (campaign_id,)
        ).fetchone()
        if known is None:
            conn.execute(
                """INSERT INTO dim_campaign (campaign_id, name, currency, first_seen, last_seen)
                   VALUES (?,?,?,?,?)""",
                (campaign_id, name or None, currency or None, row.get("loaded_at"), row.get("loaded_at")),
            )
            saved += 1
            continue
        updates, values = [], []
        if name and not (known["name"] or "").strip():
            updates.append("name=?"); values.append(name)
        if currency and not (known["currency"] or "").strip():
            updates.append("currency=?"); values.append(currency)
        if updates:
            conn.execute(
                f"UPDATE dim_campaign SET {', '.join(updates)} WHERE campaign_id=?",
                (*values, campaign_id),
            )
            saved += 1
    conn.commit()
    return saved


def _sync_product_names(conn: sqlite3.Connection, rows: Iterable[dict[str, Any]]) -> int:
    """Имя рекламируемого товара (advertisedProduct.name) — в dim_ad.product_name.

    dim_ad — снимок «последнее известное состояние»: имя относится к рекламируемому
    товару (ASIN), а не к дню или показу, поэтому факт-таблица не место для него.
    Заполняем только пустые и мусорные значения ('-1' — так Amazon отдаёт товар
    без названия в отчёте); осмысленное имя не затираем — оно могло прийти из
    более свежей выгрузки.
    """
    updated = 0
    for row in rows:
        asin = (row.get("asin") or "").strip()
        name = (row.get("product_name") or "").strip()
        if not asin or not name or name == "-1":
            continue
        known = conn.execute(
            """SELECT 1 FROM dim_ad WHERE asin=?
                 AND TRIM(COALESCE(product_name, '')) NOT IN ('', '-1') LIMIT 1""",
            (asin,),
        ).fetchone()
        if known:
            continue
        updated += conn.execute(
            """UPDATE dim_ad SET product_name=?
                WHERE asin=? AND TRIM(COALESCE(product_name, '')) IN ('', '-1')""",
            (name, asin),
        ).rowcount
    conn.commit()
    return updated


def _sha(*parts: str) -> str:
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()


# Одна правка приходит двумя путями: дифф снимков настроек и история Amazon.
# Идентификаторы у путей разные, поэтому INSERT OR IGNORE её не ловит — ловим здесь.
DUPLICATE_WINDOW_S = 300


def _within_seconds(left: str | None, right: str | None, seconds: int = DUPLICATE_WINDOW_S) -> bool:
    """Метки времени рядом? Нечитаемую метку дублем не считаем: лишняя строка лучше потерянной."""
    try:
        a = datetime.fromisoformat(str(left).replace("Z", "+00:00"))
        b = datetime.fromisoformat(str(right).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return False
    return abs((a - b).total_seconds()) <= seconds


def _drop_if_duplicate(conn: sqlite3.Connection, *, precision: str, entity_type: str, entity_id: str,
                       field: str, change_date: str, old: str, new: str, source: str,
                       change_ts: str | None) -> bool:
    """То же событие уже в журнале — писать второй раз не нужно (True).

    Совпали объект, поле, дата и переход (было → стало):
      • записи из разных источников — это одно событие: оставляем точную метку
        времени (EXACT_TS), а приблизительную (снимок) заменяем или не пишем;
      • записи из одного источника — одно событие, только если метки времени
        рядом (≤ 5 минут): «кампания вышла из бюджета и вернулась» через часы
        это два разных события, терять их нельзя.
    """
    rows = conn.execute(
        """SELECT change_id, source, date_precision, change_ts FROM changes
           WHERE entity_type=? AND entity_id=? AND field=? AND change_date=?
             AND IFNULL(old_value,'')=? AND IFNULL(new_value,'')=?""",
        (entity_type, entity_id, field, change_date, old or "", new or ""),
    ).fetchall()
    for row in rows:
        if row["source"] != source:
            if precision == "EXACT_TS" and row["date_precision"] != "EXACT_TS":
                conn.execute("DELETE FROM changes WHERE change_id=?", (row["change_id"],))
                continue
            return True
        if _within_seconds(row["change_ts"], change_ts):
            return True
    return False


def _add_change(
    conn: sqlite3.Connection,
    *,
    change_id: str,
    change_date: str,
    change_ts: str,
    precision: str,
    entity_type: str,
    entity_id: str,
    campaign_id: str,
    ad_group_id: str,
    label: str,
    field: str,
    old: str,
    new: str,
    source: str,
    actor: str,
    summary: str | None = None,
) -> bool:
    """Записать событие в журнал. False — событие уже было, ничего не добавлено."""
    old_d, new_d = _disp(old), _disp(new)
    if _drop_if_duplicate(conn, precision=precision, entity_type=entity_type, entity_id=entity_id,
                          field=field, change_date=change_date, old=old_d, new=new_d,
                          source=source, change_ts=change_ts):
        return False
    if summary is None:
        summary = f"{label or entity_id} · {field}: {old_d or '—'} → {new_d or '—'}"
    conn.execute(
        """INSERT OR IGNORE INTO changes
           (change_id, change_date, change_ts, date_precision, entity_type, entity_id,
            campaign_id, ad_group_id, entity_label, field, old_value, new_value,
            delta, source, actor, summary, first_seen)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (
            change_id, change_date, change_ts, precision, entity_type, entity_id,
            campaign_id, ad_group_id, label, field, old_d, new_d,
            _delta(old, new), source, actor, summary,
            datetime.now(timezone.utc).isoformat(timespec="seconds"),
        ),
    )
    return True


def _delta(old: str, new: str) -> str:
    try:
        return f"{round(float(new) - float(old), 6):g}"
    except (TypeError, ValueError):
        return ""


TRACKED = {
    "campaigns": {
        "table": "dim_campaign",
        "pk": "campaign_id",
        "entity": "CAMPAIGN",
        "fields": ("name", "state", "budget", "budget_type", "bid_strategy", "adj_top",
                   "adj_product_page", "adj_rest", "targeting_type", "start_date", "end_date"),
        "labels": {"budget": "BUDGET_AMOUNT", "state": "STATUS", "bid_strategy": "BIDDING_STRATEGY",
                   "adj_top": "PLACEMENT_TOP", "adj_product_page": "PLACEMENT_PRODUCT_PAGE",
                   "adj_rest": "PLACEMENT_REST_OF_SEARCH", "name": "NAME"},
    },
    "adgroups": {
        "table": "dim_adgroup",
        "pk": "ad_group_id",
        "entity": "AD_GROUP",
        "fields": ("name", "state", "default_bid"),
        "labels": {"default_bid": "DEFAULT_BID", "state": "STATUS", "name": "NAME"},
    },
    "targets": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "TARGET",
        "fields": ("state", "bid", "match_type", "targeting"),
        "labels": {"bid": "BID", "state": "STATUS", "targeting": "TARGETING"},
    },
    "negative_targets": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "NEGATIVE_TARGET",
        "fields": ("state", "targeting", "match_type"),
        "labels": {"state": "STATUS", "targeting": "TARGETING"},
    },
    "campaign_negative_targets": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "CAMPAIGN_NEGATIVE_TARGET",
        "fields": ("state", "targeting", "match_type"),
        "labels": {"state": "STATUS", "targeting": "TARGETING"},
    },
    "keywords": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "KEYWORD",
        "fields": ("state", "bid", "match_type", "targeting"),
        "labels": {"bid": "BID", "state": "STATUS", "targeting": "KEYWORD"},
    },
    "negative_keywords": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "NEGATIVE_KEYWORD",
        "fields": ("state", "match_type", "targeting"),
        "labels": {"state": "STATUS", "targeting": "KEYWORD"},
    },
    "campaign_negative_keywords": {
        "table": "dim_target",
        "pk": "target_id",
        "entity": "CAMPAIGN_NEGATIVE_KEYWORD",
        "fields": ("state", "match_type", "targeting"),
        "labels": {"state": "STATUS", "targeting": "KEYWORD"},
    },
    "ads": {
        "table": "dim_ad",
        "pk": "ad_id",
        "entity": "AD",
        "fields": ("state", "asin"),
        "labels": {"state": "STATUS", "asin": "ASIN"},
    },
}


def _expression(row: dict[str, Any]) -> str:
    items = []
    for item in row.get("expression") or []:
        kind, value = item.get("type"), item.get("value")
        if isinstance(value, (dict, list)):
            items.append(f"{kind}:{json.dumps(value, ensure_ascii=False, sort_keys=True)}")
        elif value is None:
            items.append(str(kind))
        else:
            items.append(f"{kind}:{value}")
    return ";".join(items)


def _auto_match(row: dict[str, Any]) -> str:
    expr = row.get("expression") or []
    if len(expr) != 1:
        return ""
    mapping = {
        "QUERY_HIGH_REL_MATCHES": "AUTO_CLOSE",
        "QUERY_BROAD_REL_MATCHES": "AUTO_LOOSE",
        "ASIN_SUBSTITUTE_RELATED": "AUTO_SUBSTITUTES",
        "ASIN_ACCESSORY_RELATED": "AUTO_COMPLEMENTS",
    }
    return mapping.get(expr[0].get("type"), "")


def _serving(row: dict[str, Any]) -> str:
    return _text((row.get("extendedData") or {}).get("servingStatus"))


def _timestamps(row: dict[str, Any]) -> tuple[str, str]:
    ext = row.get("extendedData") or {}
    return _text(ext.get("creationDateTime")), _text(ext.get("lastUpdateDateTime"))


def load_settings(
    conn: sqlite3.Connection,
    kind: str,
    rows: Iterable[dict[str, Any]],
    snapshot_at: str,
    emit_creates: bool = True,
) -> dict[str, int]:
    """Обновить справочник и записать изменения в журнал.

    Возвращает счётчики: new / updated / changes.
    """
    spec = TRACKED[kind]
    table, pk, fields = spec["table"], spec["pk"], spec["fields"]
    now = snapshot_at
    new = updated = 0

    group_bids: dict[str, float] = {}
    if kind == "adgroups":
        group_bids = {_text(r.get("adGroupId")): _num(r.get("defaultBid")) for r in rows}
    elif kind in ("targets", "keywords", "negative_targets", "negative_keywords",
                  "campaign_negative_targets", "campaign_negative_keywords"):
        # Ставка объекта часто не задана и наследуется от группы. Раньше здесь
        # смотрели только на загружаемый файл групп, поэтому ключи из отдельной
        # выгрузки получали bid_source=UNKNOWN и «ставка не задана» в интерфейсе.
        group_bids = {
            _text(r["ad_group_id"]): r["default_bid"]
            for r in conn.execute("SELECT ad_group_id, default_bid FROM dim_adgroup")
            if r["default_bid"] is not None
        }

    materialized: list[dict[str, Any]] = []
    for row in rows:
        created, modified = _timestamps(row)
        base = {
            "campaign_id": _text(row.get("campaignId")),
            "ad_group_id": _text(row.get("adGroupId")),
            "created_at": created,
            "updated_at": modified,
            "serving_status": _serving(row),
            "last_seen": now,
        }
        if kind == "campaigns":
            budget = row.get("budget") or {}
            bidding = row.get("dynamicBidding") or {}
            adjustments = {
                p.get("placement"): _num(p.get("percentage"))
                for p in bidding.get("placementBidding") or []
            }
            item = {
                "campaign_id": _text(row.get("campaignId")),
                "name": _text(row.get("name")),
                "state": _text(row.get("state")),
                "targeting_type": _text(row.get("targetingType")),
                "budget": _num(budget.get("budget")),
                "budget_type": _text(budget.get("budgetType")),
                "bid_strategy": _text(bidding.get("strategy")),
                "adj_top": adjustments.get("PLACEMENT_TOP", 0.0),
                "adj_product_page": adjustments.get("PLACEMENT_PRODUCT_PAGE", 0.0),
                "adj_rest": adjustments.get("PLACEMENT_REST_OF_SEARCH", 0.0),
                "start_date": _text(row.get("startDate")),
                "end_date": _text(row.get("endDate")),
                "created_at": created,
                "updated_at": modified,
                "serving_status": _serving(row),
                "last_seen": now,
            }
        elif kind == "adgroups":
            item = {
                "ad_group_id": _text(row.get("adGroupId")),
                "campaign_id": _text(row.get("campaignId")),
                "name": _text(row.get("name")),
                "state": _text(row.get("state")),
                "default_bid": _num(row.get("defaultBid")),
                "created_at": created,
                "updated_at": modified,
                "serving_status": _serving(row),
                "last_seen": now,
            }
        elif kind == "ads":
            item = {
                "ad_id": _text(row.get("adId")),
                "campaign_id": _text(row.get("campaignId")),
                "ad_group_id": _text(row.get("adGroupId")),
                "asin": _text(row.get("asin")),
                "sku": _text(row.get("sku")),
                "state": _text(row.get("state")),
                "created_at": created,
                "updated_at": modified,
                "serving_status": _serving(row),
                "last_seen": now,
            }
        else:
            negative = "negative" in kind
            level = "CAMPAIGN" if kind.startswith("campaign_") else ("AD_GROUP" if negative else None)
            if "keywordId" in row:
                tid = _text(row.get("keywordId"))
                targeting = _text(row.get("keywordText"))
                match_type = _text(row.get("matchType"))
                entity_kind = "KEYWORD"
            else:
                tid = _text(row.get("targetId"))
                targeting = _expression(row)
                match_type = _auto_match(row)
                entity_kind = "AUTO" if row.get("expressionType") == "AUTO" else "PRODUCT"
            gid = _text(row.get("adGroupId"))
            own = None if negative else row.get("bid")
            if own is not None and _text(own) != "":
                bid, bid_source, effective = _num(own), "OWN", _num(own)
            elif not negative and gid in group_bids:
                bid, bid_source, effective = None, "AD_GROUP_DEFAULT", group_bids[gid]
            else:
                bid, bid_source, effective = None, ("NONE" if negative else "UNKNOWN"), None
            item = {
                "target_id": tid,
                "campaign_id": _text(row.get("campaignId")),
                "ad_group_id": gid,
                "kind": entity_kind,
                "targeting": targeting,
                "match_type": match_type,
                "is_negative": 1 if negative else 0,
                "negative_level": level,
                "state": _text(row.get("state")),
                "bid": bid,
                "bid_source": bid_source,
                "effective_bid": effective,
                "created_at": created,
                "updated_at": modified,
                "serving_status": _serving(row),
                "last_seen": now,
            }
        materialized.append(item)

    for item in materialized:
        entity_id = _text(item[pk])
        if not entity_id:
            continue
        existing = conn.execute(f"SELECT * FROM {table} WHERE {pk}=?", (entity_id,)).fetchone()
        if existing is None:
            new += 1
            label = item.get("name") or item.get("targeting") or entity_id
            # Первичная загрузка не засоряет журнал тысячей событий «создан».
            if emit_creates:
                _add_change(
                    conn,
                    change_id=_sha("create", kind, entity_id),
                    change_date=now[:10],
                    change_ts=item.get("created_at") or now,
                    precision="ENTITY_TS" if item.get("created_at") else "SNAPSHOT",
                    entity_type=spec["entity"],
                    entity_id=entity_id,
                    campaign_id=_text(item.get("campaign_id")),
                    ad_group_id=_text(item.get("ad_group_id")),
                    label=label,
                    field="CREATED",
                    old="",
                    new="CREATED",
                    source="SNAPSHOT_DIFF",
                    actor="UNKNOWN",
                )
        else:
            diffs = []
            for field in fields:
                old, new_value = existing[field], item.get(field)
                if field in ("budget", "bid", "default_bid", "adj_top", "adj_product_page",
                             "adj_rest", "effective_bid"):
                    if old is None and new_value is None:
                        continue
                    if abs(_num(old) - _num(new_value)) < 1e-9:
                        continue
                elif _text(old) == _text(new_value):
                    continue
                diffs.append((field, _text(old), _text(new_value)))
            if diffs:
                updated += 1
                label = item.get("name") or item.get("targeting") or entity_id
                ts = item.get("updated_at") or now
                for field, old, new_value in diffs:
                    label_field = spec["labels"].get(field, field.upper())
                    _add_change(
                        conn,
                        change_id=_sha(kind, entity_id, field, old, new_value, ts),
                        change_date=(ts or now)[:10],
                        change_ts=ts,
                        precision="ENTITY_TS" if item.get("updated_at") else "SNAPSHOT",
                        entity_type=spec["entity"],
                        entity_id=entity_id,
                        campaign_id=_text(item.get("campaign_id")),
                        ad_group_id=_text(item.get("ad_group_id")),
                        label=label,
                        field=label_field,
                        old=old,
                        new=new_value,
                        source="SNAPSHOT_DIFF",
                        actor="UNKNOWN",
                    )
        columns = [c for c in item if c in _columns(conn, table)]
        placeholders = ",".join("?" for _ in columns)
        updates = ",".join(f"{c}=excluded.{c}" for c in columns if c != pk)
        conn.execute(
            f"INSERT INTO {table} ({','.join(columns)}) VALUES ({placeholders}) "
            f"ON CONFLICT ({pk}) DO UPDATE SET {updates}",
            tuple(item[c] for c in columns),
        )

    conn.commit()
    changes = conn.execute("SELECT COUNT(*) FROM changes WHERE first_seen=?", (now,)).fetchone()[0]
    return {"new": new, "updated": updated, "changes": changes}


def _columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [r["name"] for r in conn.execute(f"PRAGMA table_info({table})")]


AUTO_LABELS = {
    "QUERY_HIGH_REL_MATCHES": "авто · близкие запросы",
    "QUERY_BROAD_REL_MATCHES": "авто · широкие запросы",
    "ASIN_SUBSTITUTE_RELATED": "авто · замена",
    "ASIN_ACCESSORY_RELATED": "авто · дополнение",
    "ASIN_SAME_AS": "авто · тот же товар",
    "CLOSE-MATCH": "авто · близкие запросы",
    "LOOSE-MATCH": "авто · широкие запросы",
    "SUBSTITUTES": "авто · замена",
    "COMPLEMENTS": "авто · дополнение",
}

MATCH_LABELS = {
    "KEYWORD_BROAD": "широкое", "KEYWORD_PHRASE": "фраза", "KEYWORD_EXACT": "точное",
    "NEGATIVE_KEYWORD_BROAD": "минус-широкое", "NEGATIVE_KEYWORD_PHRASE": "минус-фраза",
    "NEGATIVE_KEYWORD_EXACT": "минус-точное",
}


def _history_label(entity_type: str, entity_id: str, meta: dict[str, Any]) -> str:
    """Название объекта для журнала.

    Amazon отдаёт в metadata сам текст ключа или выражение таргета; подставлять
    вместо него ID кампании нельзя — в журнале получится «объект без имени».
    """
    keyword = _text(meta.get("keyword"))
    match = MATCH_LABELS.get(_text(meta.get("keywordType")) or _text(meta.get("negativeTargetingType")), "")
    if keyword:
        return f"{keyword} · {match}" if match else keyword
    predefined = _text(meta.get("predefinedTarget"))
    if predefined:
        return AUTO_LABELS.get(predefined, predefined)
    expression = _text(meta.get("targetingExpression"))
    if expression:
        # Авто-таргеты в выражении выглядят как ASIN_SAME_AS:B0… — переводим тип.
        head, _, tail = expression.partition(":")
        if head in AUTO_LABELS:
            return AUTO_LABELS[head] + (f" · {tail}" if tail else "")
        return expression
    if entity_type == "AD_GROUP" and meta.get("adGroupId"):
        return _text(meta.get("adGroupId"))
    return entity_id


def import_changes(conn: sqlite3.Connection, rows: Iterable[dict[str, Any]]) -> int:
    """Импорт готового журнала: наш x_changes или события POST /history Amazon."""
    count = 0
    for row in rows:
        if "change_id" in row and "field" in row:
            change_date = _text(row.get("change_date"))[:10]
            # Журнал мог прийти уже с двойниками (тот же прогон, два источника) —
            # правило то же, что при записи событий.
            if _drop_if_duplicate(
                conn,
                precision=_text(row.get("date_precision")) or "DAY",
                entity_type=_text(row.get("entity_type")),
                entity_id=_text(row.get("entity_id")),
                field=_text(row.get("field")),
                change_date=change_date,
                old=_text(row.get("old_value")),
                new=_text(row.get("new_value")),
                source=_text(row.get("source")) or "IMPORT",
                change_ts=_text(row.get("change_ts")) or None,
            ):
                continue
            cur = conn.execute(
                """INSERT OR IGNORE INTO changes
                   (change_id, change_date, change_ts, date_precision, entity_type, entity_id,
                    campaign_id, ad_group_id, entity_label, field, old_value, new_value,
                    delta, source, actor, summary, first_seen)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    _text(row.get("change_id")), change_date, _text(row.get("change_ts")),
                    _text(row.get("date_precision")) or "DAY", _text(row.get("entity_type")),
                    _text(row.get("entity_id")), _text(row.get("campaign_id")),
                    _text(row.get("ad_group_id")), _text(row.get("entity_label")),
                    _text(row.get("field")), _text(row.get("old_value")), _text(row.get("new_value")),
                    _text(row.get("delta")), _text(row.get("source")) or "IMPORT",
                    _text(row.get("actor")) or "UNKNOWN", _text(row.get("summary")),
                    datetime.now(timezone.utc).isoformat(timespec="seconds"),
                ),
            )
            # Счётчик — только по реально добавленным строкам: INSERT OR IGNORE молча
            # пропускает повторившийся change_id, и отчёт не должен приписывать себе лишнее.
            count += cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
        elif "changeType" in row:
            ts_ms = row.get("timestamp")
            ts = datetime.fromtimestamp(float(ts_ms) / 1000, tz=timezone.utc) if ts_ms else datetime.now(timezone.utc)
            meta = row.get("metadata") or {}
            entity_type = _text(row.get("entityType"))
            entity_id = _text(row.get("entityId"))
            campaign_id = _text(meta.get("campaignId")) or (entity_id if entity_type == "CAMPAIGN" else "")
            ad_group_id = _text(meta.get("adGroupId"))
            field = _text(row.get("changeType"))
            if field == "PLACEMENT_GROUP" and meta.get("placementGroupPosition"):
                field = f"PLACEMENT_{meta['placementGroupPosition']}"
            old, new = _text(row.get("previousValue")), _text(row.get("newValue"))
            added = _add_change(
                conn,
                change_id=_sha("history", entity_id, field, old, new, ts.isoformat()),
                change_date=ts.date().isoformat(),
                change_ts=ts.isoformat(),
                precision="EXACT_TS",
                entity_type=entity_type,
                entity_id=entity_id,
                campaign_id=campaign_id,
                ad_group_id=ad_group_id,
                label=_history_label(entity_type, entity_id, meta),
                field=field,
                old=old,
                new=new,
                source="AMAZON_HISTORY",
                actor="UNKNOWN",
            )
            count += 1 if added else 0
    conn.commit()
    return count


def refresh_coverage(conn: sqlite3.Connection, run_id: str) -> None:
    for dataset, table in FACT_TABLES.items():
        columns = _columns(conn, table)
        if "spend" not in columns:
            continue
        # Покрытие — отдельное на каждую валюту: день с рекламой US и AU
        # не должен давать смешанный spend и ломать сверку отчёта с базой.
        currency = ("COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD')"
                    if "currency" in columns else "'USD'")
        conn.execute("DELETE FROM coverage WHERE dataset=?", (dataset,))
        conn.execute(
            f"""INSERT INTO coverage (dataset, date, currency, rows, spend, status, run_id)
                SELECT ?, date, {currency}, COUNT(*), ROUND(SUM(spend), 2), 'OK', ?
                FROM {table} GROUP BY date, {currency}""",
            (dataset, run_id),
        )
    conn.commit()


def start_run(conn: sqlite3.Connection, run_id: str, source: str) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO sync_runs (run_id, started_at, status, source) VALUES (?,?,?,?)",
        (run_id, datetime.now(timezone.utc).isoformat(timespec="seconds"), "RUNNING", source),
    )
    conn.commit()


def finish_run(conn: sqlite3.Connection, run_id: str, files: int, rows: int, status: str = "OK", note: str = "") -> None:
    conn.execute(
        """UPDATE sync_runs SET finished_at=?, status=?, files=?, rows=?, note=? WHERE run_id=?""",
        (datetime.now(timezone.utc).isoformat(timespec="seconds"), status, files, rows, note, run_id),
    )
    conn.commit()


def _account_currency(folder: Path) -> str | None:
    """Валюта профиля из account.json выгрузки (USD для US-кабинета)."""
    path = folder / "account.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    profile = data.get("profile") if isinstance(data, dict) else None
    code = str((profile or {}).get("currencyCode") or "").strip().upper()
    return code or None


def import_folder(conn: sqlite3.Connection, folder: Path, run_id: str) -> dict[str, Any]:
    """Главный вход: папка с любыми отчётами Amazon Ads."""
    from .detect import scan_folder

    snapshot_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    first_import = conn.execute("SELECT COUNT(*) FROM sync_runs").fetchone()[0] <= 1
    currency = _account_currency(folder)
    found = scan_folder(folder)
    stats: dict[str, Any] = defaultdict(int)
    details = []
    for item in found:
        kind = item["kind"]
        if not kind:
            stats["skipped"] += 1
            details.append({"file": item["path"].name, "kind": None, "rows": len(item["rows"]), "status": "unknown"})
            continue
        if item["category"] == "activity":
            loaded_by_kind = {}
            # Отдельная AU-выгрузка тоже содержит USD. Не перезаписываем
            # ею основной рынок. В штатной US-выгрузке берём оба рынка.
            allowed = {"USD", "AUD"} if currency == "USD" else {currency}
            activity = [raw for raw in item["rows"] if not currency or
                        (_text(raw.get("budgetCurrency.value")) or "USD").strip().upper() in allowed]
            skipped_currency = len(item["rows"]) - len(activity)
            for dataset in kind:
                loaded_by_kind[dataset] = load_activity(
                    conn, dataset, activity, f"file:{item['path'].name}", snapshot_at
                )
                stats["facts"] += loaded_by_kind[dataset]
                stats[f"fact_{dataset}"] += loaded_by_kind[dataset]
            stats["skipped_currency"] += skipped_currency
            details.append({"file": item["path"].name, "kind": kind, "rows": len(item["rows"]),
                            "currency": currency, "skipped_currency": skipped_currency,
                            "loaded": loaded_by_kind})
        elif item["category"] == "settings" or item["category"] == "negative":
            result = load_settings(conn, kind, item["rows"], snapshot_at,
                                   emit_creates=not first_import)
            stats["settings"] += result["new"] + result["updated"]
            details.append({"file": item["path"].name, "kind": kind, "rows": len(item["rows"]), **result})
        else:
            imported = import_changes(conn, item["rows"])
            stats["changes"] += imported
            details.append({"file": item["path"].name, "kind": "changes", "rows": len(item["rows"]), "loaded": imported})
    refresh_coverage(conn, run_id)
    total_rows = sum(int(v) for k, v in stats.items() if k in ("facts", "settings", "changes"))
    finish_run(conn, run_id, len(found), total_rows, "OK", json.dumps(details, ensure_ascii=False))
    return {"files": len(found), "stats": dict(stats), "details": details}
