"""Аналитические запросы к базе дашборда."""
from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from typing import Any

METRICS = ("impressions", "clicks", "spend", "orders", "sales", "units")

# В отчёте Amazon категория Other не даёт разбивки по конкретным местам показа.
PLACEMENT_LABELS = {
    "TOP OF SEARCH ON-AMAZON": "Top of Search",
    "TOP OF SEARCH OFF-AMAZON": "Top of Search",
    "REST OF SEARCH ON-AMAZON": "Rest of Search",
    "REST OF SEARCH OFF-AMAZON": "Rest of Search",
    "DETAIL PAGE ON-AMAZON": "Product Pages",
    "DETAIL PAGE OFF-AMAZON": "Product Pages",
    "PRODUCT_PAGES": "Product Pages",
    "PRODUCT PAGE": "Product Pages",
    "OTHER ON-AMAZON": "Другие размещения",
    "OTHER OFF-AMAZON": "Другие размещения",
    "TOP_OF_SEARCH": "Top of Search",
    "REST_OF_SEARCH": "Rest of Search",
}


def placement_label(raw: str | None) -> str:
    value = (raw or "").strip()
    if not value or value == "__UNKNOWN__":
        return "Не определено"
    return PLACEMENT_LABELS.get(value.upper(), value.replace(" ON-AMAZON", "").replace(" OFF-AMAZON", "").title())


# Авто-таргеты Amazon приходят кодами (QUERY_HIGH_REL_MATCHES, ASIN_SAME_AS:B0…).
# Владельцу нужен смысл, а не код; исходное значение остаётся в подсказке.
AUTO_TARGET_LABELS = {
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


def targeting_label(value: str | None) -> str:
    """Читаемое название таргета: код авто-таргета переводим, ключ оставляем как есть."""
    text = (value or "").strip()
    if not text:
        return ""
    head, _, tail = text.partition(":")
    label = AUTO_TARGET_LABELS.get(head.strip().upper())
    if not label:
        return text
    return f"{label} · {tail}" if tail else label


def _camp_filter(campaigns: list[str] | None, column: str = "campaign_id") -> tuple[str, list[str]]:
    if not campaigns:
        return "", []
    placeholders = ",".join("?" for _ in campaigns)
    return f" AND {column} IN ({placeholders})", list(campaigns)


def _ratio(numerator: float, denominator: float) -> float | None:
    return round(numerator / denominator, 6) if denominator else None


CAMPAIGN_CURRENCY = "COALESCE(NULLIF(UPPER(TRIM(c.currency)), ''), 'USD')"


def _market_sql(market: str | None, column: str = "currency") -> str:
    """Только два фиксированных литерала SQL; пустую валюту факта не считаем USD."""
    if market is None:
        return ""
    literal = {"USD": "'USD'", "AUD": "'AUD'"}[market]
    return f" AND UPPER(TRIM({column})) = {literal}"


def _campaign_market(market: str | None) -> str:
    return " AND c.campaign_id IS NOT NULL" + _market_sql(market, CAMPAIGN_CURRENCY) if market else ""


def _fact_market(market: str | None, prefix: str = "") -> str:
    """Валюта факта и рынок кампании должны совпасть до агрегации."""
    if market is None:
        return ""
    return (_market_sql(market, prefix + "currency")
            + f" AND {prefix}campaign_id IN (SELECT c.campaign_id FROM dim_campaign c"
              f" WHERE 1=1 {_campaign_market(market)})")


def _money_ok(conn: sqlite3.Connection, table: str, start: str, end: str,
              campaigns: list[str] | None, market: str | None = None) -> bool:
    """Явный рынок уже ограничивает строки до SUM. Без него разрешён только USD."""
    if market is not None:
        return True
    columns = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
    if "currency" not in columns:
        return True
    where, params = _camp_filter(campaigns, "campaign_id")
    found = [r[0] for r in conn.execute(
        f"""SELECT DISTINCT UPPER(TRIM(currency)) FROM {table}
            WHERE date BETWEEN ? AND ? {where}""",
        [start, end, *params],
    )]
    return found == ["USD"]


def missing_ranges(start: str, end: str, dates) -> list[list[str]]:
    """Непрерывные отрезки дней внутри периода, за которые в базе нет строк фактов."""
    have = set(dates)
    out: list[list[str]] = []
    day, last = date.fromisoformat(start), date.fromisoformat(end)
    run: date | None = None
    while day <= last:
        if day.isoformat() in have:
            if run is not None:
                out.append([run.isoformat(), (day - timedelta(days=1)).isoformat()])
                run = None
        elif run is None:
            run = day
        day += timedelta(days=1)
    if run is not None:
        out.append([run.isoformat(), end])
    return out


DELTA_METRICS = ("impressions", "clicks", "spend", "orders", "sales")


def previous_window(start: str, end: str) -> tuple[str, str]:
    """Окно той же длины, что и выбранное, но перед ним.

    7 дней сравниваются с предыдущими 7 днями: иначе «выросло вдвое» на разных
    периодах означает разное.
    """
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    span = (last - first).days + 1
    prev_last = first - timedelta(days=1)
    prev_first = prev_last - timedelta(days=span - 1)
    return prev_first.isoformat(), prev_last.isoformat()


def attach_previous(rows: list[dict[str, Any]], prev_rows, key_of,
                    money_ok: bool = True) -> list[dict[str, Any]]:
    """К каждой строке — метрики прошлого окна и их изменение.

    Процент не считаем от нуля: там, где в прошлом периоде было пусто, честнее
    отдать абсолютную разницу, чем «+100%» из ничего. Флаг prev_has_data
    говорит интерфейсу, было ли вообще чем сравнивать. При запрете на деньги
    (смешанные валюты в любом из двух окон) денежные дельты не считаются,
    а показы, клики и заказы — считаются.
    """
    prev_by_key = {key_of(row): row for row in prev_rows}
    for row in rows:
        prev = prev_by_key.get(key_of(row)) or {}
        row["prev_has_data"] = any((prev.get(metric) or 0) for metric in METRICS)
        for metric in DELTA_METRICS:
            money = metric in ("spend", "sales")
            if money and not money_ok:
                row[f"{metric}_prev"] = None
                row[f"{metric}_diff"] = None
                row[f"{metric}_delta"] = None
                continue
            current = row.get(metric) or 0
            before = prev.get(metric) or 0
            row[f"{metric}_prev"] = before
            row[f"{metric}_diff"] = round(current - before, 6)
            row[f"{metric}_delta"] = round((current - before) / before * 100, 1) if before else None
        prev_spend, prev_sales = prev.get("spend") or 0, prev.get("sales") or 0
        if money_ok:
            row["acos_prev"] = round(prev_spend / prev_sales * 100, 2) if prev_sales else None
            row["acos_diff"] = (round(row["acos"] - row["acos_prev"], 2)
                                if row.get("acos") is not None and row["acos_prev"] is not None else None)
        else:
            row["acos_prev"] = None
            row["acos_diff"] = None
    return rows


AGG_SELECT = """SUM(impressions) impressions, SUM(clicks) clicks, SUM(spend) spend,
                SUM(orders) orders, SUM(sales) sales, SUM(units) units"""


def with_ratios(row: dict[str, Any], money_ok: bool = True) -> dict[str, Any]:
    clicks = row.get("clicks") or 0
    impressions = row.get("impressions") or 0
    spend = row.get("spend") or 0
    sales = row.get("sales") or 0
    orders = row.get("orders") or 0
    row["ctr"] = round(clicks / impressions * 100, 3) if impressions else None
    row["cpc"] = round(spend / clicks, 4) if clicks and money_ok else None
    row["cpa"] = round(spend / orders, 2) if orders and money_ok else None
    row["acos"] = round(spend / sales * 100, 2) if sales and money_ok else None
    row["roas"] = round(sales / spend, 3) if spend and money_ok else None
    row["cvr"] = round(orders / clicks * 100, 2) if clicks else None
    row["aov"] = round(sales / orders, 2) if orders and money_ok else None
    if not money_ok:
        # Сумма смешанных валют — не число, а порча данных: отдаём «нет данных».
        row["spend"] = None
        row["sales"] = None
    return row


def _totals(conn: sqlite3.Connection, table: str, start: str, end: str,
            campaigns: list[str] | None, market: str | None = None) -> dict[str, float]:
    where, params = _camp_filter(campaigns)
    where += _fact_market(market)
    row = conn.execute(
        f"""SELECT COALESCE(SUM(impressions),0) impressions, COALESCE(SUM(clicks),0) clicks,
                   COALESCE(SUM(spend),0) spend, COALESCE(SUM(orders),0) orders,
                   COALESCE(SUM(sales),0) sales, COALESCE(SUM(units),0) units
            FROM {table} WHERE date BETWEEN ? AND ? {where}""",
        [start, end, *params],
    ).fetchone()
    return dict(row)


def overview(conn: sqlite3.Connection, start: str, end: str,
             campaigns: list[str] | None, grain: str = "day", market: str | None = None) -> dict[str, Any]:
    money_ok = _money_ok(conn, "fact_campaign_day", start, end, campaigns, market)
    current = with_ratios(_totals(conn, "fact_campaign_day", start, end, campaigns, market), money_ok=money_ok)
    length = (date.fromisoformat(end) - date.fromisoformat(start)).days + 1
    prev_end = date.fromisoformat(start) - timedelta(days=1)
    prev_start = prev_end - timedelta(days=length - 1)
    previous = with_ratios(
        _totals(conn, "fact_campaign_day", prev_start.isoformat(), prev_end.isoformat(), campaigns, market),
        money_ok=_money_ok(conn, "fact_campaign_day", prev_start.isoformat(),
                           prev_end.isoformat(), campaigns, market),
    )

    where, params = _camp_filter(campaigns)
    where += _fact_market(market)
    if grain == "week":
        bucket = "date(d, 'weekday 0', '-6 days')"
    elif grain == "month":
        bucket = "substr(d, 1, 7) || '-01'"
    else:
        bucket = "d"
    series_rows = conn.execute(
        f"""SELECT {bucket} AS bucket, SUM(impressions) impressions, SUM(clicks) clicks,
                   SUM(spend) spend, SUM(orders) orders, SUM(sales) sales, SUM(units) units
            FROM (SELECT date AS d, impressions, clicks, spend, orders, sales, units
                  FROM fact_campaign_day WHERE date BETWEEN ? AND ? {where})
            GROUP BY bucket ORDER BY bucket""",
        [start, end, *params],
    ).fetchall()
    series = [with_ratios(dict(r), money_ok=money_ok) for r in series_rows]

    where, params = _camp_filter(campaigns)
    # Список строится от справочника: кампания без показов за период остаётся
    # видимой с нулевыми метриками, иначе её исчезновение читается как потеря данных.
    top = conn.execute(
        f"""SELECT c.campaign_id, c.name, c.state, c.budget, c.bid_strategy,
                   COALESCE(f.impressions,0) impressions, COALESCE(f.clicks,0) clicks,
                   COALESCE(f.spend,0) spend, COALESCE(f.orders,0) orders,
                   COALESCE(f.sales,0) sales, COALESCE(f.units,0) units
            FROM dim_campaign c
            LEFT JOIN (SELECT campaign_id, SUM(impressions) impressions, SUM(clicks) clicks,
                              SUM(spend) spend, SUM(orders) orders, SUM(sales) sales, SUM(units) units
                       FROM fact_campaign_day WHERE date BETWEEN ? AND ? {_fact_market(market)} GROUP BY campaign_id) f
                   ON f.campaign_id = c.campaign_id
            WHERE 1=1 {_campaign_market(market)} {where.replace('campaign_id','c.campaign_id')}
            ORDER BY spend DESC""",
        [start, end, *params],
    ).fetchall()
    top_rows = [with_ratios(dict(r), money_ok=money_ok) for r in top]

    coverage = conn.execute(
        f"SELECT MIN(date), MAX(date), COUNT(DISTINCT date) FROM fact_campaign_day WHERE 1=1 {_fact_market(market)}"
    ).fetchone()
    windows = gaps(conn, start, end, market)

    return {
        "period": {"start": start, "end": end, "days": length,
                   "previous": {"start": prev_start.isoformat(), "end": prev_end.isoformat()}},
        "current": current,
        "previous": previous,
        "series": series,
        "campaigns": top_rows,
        "data_range": {"min": coverage[0], "max": coverage[1], "days": coverage[2]},
        "coverage": {key: windows[key] for key in ("days", "missing")},
        "previous_coverage": {key: windows["previous"][key] for key in ("days", "missing")},
    }


def campaigns(conn: sqlite3.Connection, start: str, end: str,
              campaigns_filter: list[str] | None, market: str | None = None) -> list[dict[str, Any]]:
    where, params = _camp_filter(campaigns_filter, "c.campaign_id")
    rows = conn.execute(
        f"""SELECT c.campaign_id, c.name, c.state, c.targeting_type, c.budget, c.budget_type,
                   c.bid_strategy, c.adj_top, c.adj_product_page, c.adj_rest,
                   c.serving_status, c.start_date, c.updated_at,
                   COALESCE(f.impressions,0) impressions, COALESCE(f.clicks,0) clicks,
                   COALESCE(f.spend,0) spend, COALESCE(f.orders,0) orders,
                   COALESCE(f.sales,0) sales, COALESCE(f.units,0) units
            FROM dim_campaign c
            LEFT JOIN (SELECT campaign_id, SUM(impressions) impressions, SUM(clicks) clicks,
                              SUM(spend) spend, SUM(orders) orders, SUM(sales) sales, SUM(units) units
                       FROM fact_campaign_day WHERE date BETWEEN ? AND ? {_fact_market(market)}
                       GROUP BY campaign_id) f ON f.campaign_id=c.campaign_id
            WHERE 1=1 {_campaign_market(market)} {where}
            ORDER BY COALESCE(f.spend,0) DESC, c.name""",
        [start, end, *params],
    ).fetchall()
    money_ok = _money_ok(conn, "fact_campaign_day", start, end, campaigns_filter, market)
    result = [with_ratios(dict(r), money_ok=money_ok) for r in rows]
    prev_start, prev_end = previous_window(start, end)
    prev_where, prev_params = _camp_filter(campaigns_filter)
    prev_rows = conn.execute(
        f"""SELECT campaign_id, {AGG_SELECT} FROM fact_campaign_day
            WHERE date BETWEEN ? AND ? {_fact_market(market)} {prev_where}
            GROUP BY campaign_id""",
        [prev_start, prev_end, *prev_params],
    ).fetchall()
    # Пустое прошлое окно — это «сравнивать не с чем», а не «другая валюта»:
    # денежные дельты тогда просто равны нулю от нуля, а флаг prev_has_data снят.
    prev_money_ok = (_money_ok(conn, "fact_campaign_day", prev_start, prev_end, campaigns_filter, market)
                     if prev_rows else True)
    return attach_previous(result, [dict(r) for r in prev_rows],
                           lambda row: row["campaign_id"], money_ok and prev_money_ok)


def adgroups(conn: sqlite3.Connection, start: str, end: str,
             campaigns_filter: list[str] | None, market: str | None = None) -> list[dict[str, Any]]:
    """Группы объявлений за период: настройки группы, её кампания и метрики.

    Отдельный разрез нужен для вопроса «внутри кампании виновата группа или
    ключи»: факты лежат в fact_adgroup_day и ни в один другой разрез не попадают.
    """
    where, params = _camp_filter(campaigns_filter, "g.campaign_id")
    rows = conn.execute(
        f"""SELECT g.ad_group_id, g.campaign_id, COALESCE(g.name,'') name, g.state,
                   g.default_bid, g.serving_status, g.created_at,
                   COALESCE(c.name,'') campaign_name, COALESCE(c.state,'') campaign_state,
                   COALESCE(f.impressions,0) impressions, COALESCE(f.clicks,0) clicks,
                   COALESCE(f.spend,0) spend, COALESCE(f.orders,0) orders,
                   COALESCE(f.sales,0) sales, COALESCE(f.units,0) units,
                   CASE WHEN COALESCE(f.impressions,0)=0 AND COALESCE(f.clicks,0)=0
                        THEN 1 ELSE 0 END idle
            FROM dim_adgroup g
            LEFT JOIN dim_campaign c ON c.campaign_id = g.campaign_id
            LEFT JOIN (SELECT campaign_id, ad_group_id, SUM(impressions) impressions,
                              SUM(clicks) clicks, SUM(spend) spend, SUM(orders) orders,
                              SUM(sales) sales, SUM(units) units
                       FROM fact_adgroup_day WHERE date BETWEEN ? AND ? {_fact_market(market)}
                       GROUP BY campaign_id, ad_group_id) f
                   ON f.campaign_id = g.campaign_id AND f.ad_group_id = g.ad_group_id
            WHERE 1=1 {_campaign_market(market)} {where}
            ORDER BY COALESCE(f.spend,0) DESC, g.name""",
        [start, end, *params],
    ).fetchall()
    money_ok = _money_ok(conn, "fact_adgroup_day", start, end, campaigns_filter, market)
    return [with_ratios(dict(r), money_ok=money_ok) for r in rows]


def targets(conn: sqlite3.Connection, start: str, end: str,
            campaigns_filter: list[str] | None, kind: str = "positive",
            search: str | None = None, only_idle: bool = False, market: str | None = None) -> list[dict[str, Any]]:
    """Объекты таргетинга за период: метрики, ставка, дата добавления, последнее событие.

    Лимита на количество строк нет: таблица показывает все объекты, а страницы
    рисует интерфейс — тихое усечение списка выдаёт «объект пропал» за «объекта нет».
    """
    where, params = _camp_filter(campaigns_filter, "t.campaign_id")
    if kind == "negative":
        where += " AND t.is_negative=1"
    elif kind == "positive":
        where += " AND t.is_negative=0"
    if search:
        where += " AND (t.targeting LIKE ? OR t.match_type LIKE ?)"
        params += [f"%{search}%", f"%{search}%"]
    rows = conn.execute(
        f"""SELECT t.target_id, t.campaign_id, t.ad_group_id, t.kind, t.targeting, t.match_type,
                   t.is_negative, t.negative_level, t.state, t.bid, t.bid_source, t.effective_bid,
                   t.serving_status, t.created_at, t.updated_at,
                   COALESCE(c.name, '') campaign_name, COALESCE(g.name, '') ad_group_name,
                   g.default_bid group_default_bid,
                   COALESCE(f.impressions,0) impressions, COALESCE(f.clicks,0) clicks,
                   COALESCE(f.spend,0) spend, COALESCE(f.orders,0) orders,
                   COALESCE(f.sales,0) sales, COALESCE(f.units,0) units,
                   CASE WHEN COALESCE(f.impressions,0)=0 AND COALESCE(f.clicks,0)=0
                        THEN 1 ELSE 0 END idle,
                   ch.field last_field, ch.old_value last_old, ch.new_value last_new,
                   ch.change_date last_date, ch.change_ts last_ts, ch.source last_source,
                   ch.date_precision last_precision
            FROM dim_target t
            LEFT JOIN dim_campaign c ON c.campaign_id=t.campaign_id
            LEFT JOIN dim_adgroup g ON g.ad_group_id=t.ad_group_id
            LEFT JOIN (SELECT campaign_id, ad_group_id, target_id,
                              SUM(impressions) impressions, SUM(clicks) clicks, SUM(spend) spend,
                              SUM(orders) orders, SUM(sales) sales, SUM(units) units
                       FROM fact_target_day WHERE date BETWEEN ? AND ? {_fact_market(market)}
                       GROUP BY campaign_id, ad_group_id, target_id) f
                   ON f.campaign_id=t.campaign_id AND f.ad_group_id=t.ad_group_id AND f.target_id=t.target_id
            LEFT JOIN (SELECT entity_id, field, old_value, new_value, change_date, change_ts,
                              source, date_precision,
                              ROW_NUMBER() OVER (PARTITION BY entity_id
                                                 ORDER BY change_date DESC, change_ts DESC) rn
                       FROM changes WHERE entity_type IN {TARGET_TYPES}) ch
                   ON ch.entity_id=t.target_id AND ch.rn=1
            WHERE 1=1 {_campaign_market(market)} {where}
            ORDER BY t.is_negative, COALESCE(f.spend,0) DESC, t.targeting
            """,
        [start, end, *params],
    ).fetchall()
    money_ok = _money_ok(conn, "fact_target_day", start, end, campaigns_filter, market)
    result = [with_ratios(dict(r), money_ok=money_ok) for r in rows]
    for row in result:
        row["targeting_raw"] = row["targeting"]
        row["targeting"] = targeting_label(row["targeting"])
    # Ставка объекта без собственного значения наследуется от группы. Считаем это
    # при чтении тоже: в базе есть записи, загруженные до починки импорта, и они
    # иначе показывают «ставка не задана» при живой ставке группы.
    for row in result:
        if (not row["is_negative"] and row["bid"] is None and row["effective_bid"] is None
                and row["group_default_bid"] is not None):
            row["effective_bid"] = row["group_default_bid"]
            row["bid_source"] = "AD_GROUP_DEFAULT"
        row.pop("group_default_bid", None)
    if only_idle:
        result = [r for r in result if r["idle"]]
    prev_start, prev_end = previous_window(start, end)
    prev_where, prev_params = _camp_filter(campaigns_filter)
    prev_rows = conn.execute(
        f"""SELECT campaign_id, ad_group_id, target_id, {AGG_SELECT} FROM fact_target_day
            WHERE date BETWEEN ? AND ? {_fact_market(market)} {prev_where}
            GROUP BY campaign_id, ad_group_id, target_id""",
        [prev_start, prev_end, *prev_params],
    ).fetchall()
    # Пустое прошлое окно — это «сравнивать не с чем», а не «другая валюта»:
    # денежные дельты тогда просто равны нулю от нуля, а флаг prev_has_data снят.
    prev_money_ok = (_money_ok(conn, "fact_target_day", prev_start, prev_end, campaigns_filter, market)
                     if prev_rows else True)
    return attach_previous(result, [dict(r) for r in prev_rows],
                           lambda row: (row["campaign_id"], row["ad_group_id"], row["target_id"]),
                           money_ok and prev_money_ok)


def search_terms(conn: sqlite3.Connection, start: str, end: str,
                 campaigns_filter: list[str] | None, search: str | None = None,
                 only_orders: bool = False, limit: int = 500, market: str | None = None) -> list[dict[str, Any]]:
    where, params = _camp_filter(campaigns_filter)
    if search:
        where += " AND search_term LIKE ?"
        params.append(f"%{search}%")
    having = " HAVING SUM(orders) > 0" if only_orders else ""
    rows = conn.execute(
        f"""SELECT s.search_term, s.campaign_id, COALESCE(c.name, '') campaign_name,
                   s.ad_group_id, s.target_id, s.targeting, s.match_type,
                   SUM(s.impressions) impressions, SUM(s.clicks) clicks, SUM(s.spend) spend,
                   SUM(s.orders) orders, SUM(s.sales) sales, SUM(s.units) units
            FROM fact_searchterm_day s
            LEFT JOIN dim_campaign c ON c.campaign_id = s.campaign_id
            WHERE s.date BETWEEN ? AND ? {_fact_market(market, "s.")} {where.replace('campaign_id', 's.campaign_id')}
            GROUP BY s.search_term, s.campaign_id, c.name {having}
            ORDER BY spend DESC LIMIT {int(limit)}""",
        [start, end, *params],
    ).fetchall()
    money_ok = _money_ok(conn, "fact_searchterm_day", start, end, campaigns_filter, market)
    result = [with_ratios(dict(r), money_ok=money_ok) for r in rows]
    prev_start, prev_end = previous_window(start, end)
    prev_where, prev_params = _camp_filter(campaigns_filter, "s.campaign_id")
    prev_rows = conn.execute(
        f"""SELECT s.search_term, s.campaign_id, {AGG_SELECT} FROM fact_searchterm_day s
            WHERE s.date BETWEEN ? AND ? {_fact_market(market)} {prev_where}
            GROUP BY s.search_term, s.campaign_id""",
        [prev_start, prev_end, *prev_params],
    ).fetchall()
    # Пустое прошлое окно — это «сравнивать не с чем», а не «другая валюта»:
    # денежные дельты тогда просто равны нулю от нуля, а флаг prev_has_data снят.
    prev_money_ok = (_money_ok(conn, "fact_searchterm_day", prev_start, prev_end, campaigns_filter, market)
                     if prev_rows else True)
    return attach_previous(result, [dict(r) for r in prev_rows],
                           lambda row: (row["search_term"], row["campaign_id"]),
                           money_ok and prev_money_ok)


def gaps(conn: sqlite3.Connection, start: str, end: str, market: str | None = None) -> dict[str, Any]:
    """Пропущенные дни внутри выбранного периода и внутри окна сравнения.

    Источник тот же, что у «Обзора»: дни из fact_campaign_day, посчитанные по
    всему выбранному рынку. Фильтр кампаний не должен превращать загруженный день
    в пропуск — иначе раздел соврёт о полноте данных.
    """
    present = [r[0] for r in conn.execute(
        f"SELECT DISTINCT date FROM fact_campaign_day WHERE date BETWEEN ? AND ? {_fact_market(market)}", (start, end))]
    prev_start, prev_end = previous_window(start, end)
    prev_present = [r[0] for r in conn.execute(
        f"SELECT DISTINCT date FROM fact_campaign_day WHERE date BETWEEN ? AND ? {_fact_market(market)}",
        (prev_start, prev_end))]
    return {
        "start": start,
        "end": end,
        "days": len(present),
        "expected": (date.fromisoformat(end) - date.fromisoformat(start)).days + 1,
        "missing": missing_ranges(start, end, present),
        "previous": {
            "start": prev_start,
            "end": prev_end,
            "days": len(prev_present),
            "missing": missing_ranges(prev_start, prev_end, prev_present),
        },
    }


def placements(conn: sqlite3.Connection, start: str, end: str,
               campaigns_filter: list[str] | None, market: str | None = None) -> list[dict[str, Any]]:
    where, params = _camp_filter(campaigns_filter, "p.campaign_id")
    rows = conn.execute(
        f"""SELECT p.placement, p.campaign_id, COALESCE(c.name, '') campaign_name,
                   SUM(p.impressions) impressions, SUM(p.clicks) clicks, SUM(p.spend) spend,
                   SUM(p.orders) orders, SUM(p.sales) sales, SUM(p.units) units
            FROM fact_placement_day p LEFT JOIN dim_campaign c ON c.campaign_id=p.campaign_id
            WHERE p.date BETWEEN ? AND ? {_fact_market(market, "p.")} {where}
            GROUP BY p.placement, p.campaign_id ORDER BY spend DESC""",
        [start, end, *params],
    ).fetchall()

    # On-Amazon и Off-Amazon одного размещения — одна строка в кабинете.
    # Метрики копим с нуля: стартовый слот не должен уже содержать первую строку,
    # иначе она учтётся дважды (раньше расход «Other» был ровно вдвое больше SQL).
    merged: dict[tuple[str, str], dict] = {}
    for raw in rows:
        row = dict(raw)
        raw_value = row.pop("placement") or "Не определено"
        label = placement_label(raw_value)
        key = (row["campaign_id"], label)
        if key not in merged:
            slot = {**row, "placement": label, "placement_raws": set()}
            for metric in METRICS:
                slot[metric] = 0
            merged[key] = slot
        slot = merged[key]
        slot["placement_raws"].add(raw_value)
        for metric in METRICS:
            slot[metric] = (slot.get(metric) or 0) + (row.get(metric) or 0)
    output = []
    money_ok = _money_ok(conn, "fact_placement_day", start, end, campaigns_filter, market)
    for slot in merged.values():
        slot["placement_raws"] = ", ".join(sorted(slot["placement_raws"]))
        output.append(with_ratios(slot, money_ok=money_ok))
    output.sort(key=lambda r: r["spend"] or 0, reverse=True)
    return output


def products(conn: sqlite3.Connection, start: str, end: str,
             campaigns_filter: list[str] | None, market: str | None = None) -> list[dict[str, Any]]:
    where, params = _camp_filter(campaigns_filter)
    rows = conn.execute(
        f"""SELECT f.asin, f.marketplace, f.campaign_id, COALESCE(c.name, '') campaign_name,
                   (SELECT a.product_name FROM dim_ad a WHERE a.asin = f.asin
                     AND TRIM(COALESCE(a.product_name, '')) NOT IN ('', '-1')
                    ORDER BY a.updated_at DESC, a.product_name LIMIT 1) product_name,
                   SUM(f.impressions) impressions, SUM(f.clicks) clicks,
                   SUM(f.spend) spend, SUM(f.orders) orders, SUM(f.sales) sales, SUM(f.units) units
            FROM fact_product_day f LEFT JOIN dim_campaign c ON c.campaign_id = f.campaign_id
            WHERE f.date BETWEEN ? AND ? {_fact_market(market, "f.")} {where.replace('campaign_id', 'f.campaign_id')}
            GROUP BY f.asin, f.marketplace, f.campaign_id, c.name, product_name
            ORDER BY spend DESC""",
        [start, end, *params],
    ).fetchall()
    money_ok = _money_ok(conn, "fact_product_day", start, end, campaigns_filter, market)
    return [with_ratios(dict(r), money_ok=money_ok) for r in rows]


# Типы сущностей журнала, которые живут в dim_target: Amazon отдаёт ключи как
# KEYWORD, ручные и авто-таргеты — как PRODUCT_TARGETING.
TARGET_TYPES = ('KEYWORD', 'TARGET', 'PRODUCT_TARGETING', 'NEGATIVE_KEYWORD', 'NEGATIVE_TARGET',
                'CAMPAIGN_NEGATIVE_KEYWORD', 'CAMPAIGN_NEGATIVE_TARGET')

# Группы полей журнала для фильтра «что менялось»: заголовки в интерфейсе
# совпадают с ключами, поэтому сервер и статика читают одну таблицу.
FIELD_GROUPS = {
    'status': ("STATUS",),
    'bid': ("BID_AMOUNT", "DEFAULT_BID_AMOUNT", "BID"),
    'budget': ("BUDGET_AMOUNT", "IN_BUDGET"),
    'placement': ("PLACEMENT_TOP", "PLACEMENT_DETAIL_PAGE", "PLACEMENT_REST_OF_SEARCH",
                  "PLACEMENT_PRODUCT_PAGE"),
    'name': ("NAME",),
    'created': ("CREATED",),
}


def _same_event(left: dict[str, Any], right: dict[str, Any]) -> bool:
    """Совпали объект, поле, дата и переход — это одно и то же событие."""
    return (left.get("entity_type"), left.get("entity_id"), left.get("field"), left.get("change_date"),
            left.get("old_value"), left.get("new_value")) == \
           (right.get("entity_type"), right.get("entity_id"), right.get("field"), right.get("change_date"),
            right.get("old_value"), right.get("new_value"))


def _close_in_time(left: str | None, right: str | None) -> bool:
    """Записи одного события пишутся в один прогон; нечитаемую метку не склеиваем."""
    try:
        a, b = _parse_ts(left), _parse_ts(right)
    except (TypeError, ValueError):
        return False
    if a is None or b is None:
        return False
    return abs((a - b).total_seconds()) <= 300


def _parse_ts(value: str | None):
    from datetime import datetime
    if value is None:
        return None
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def collapse_same_events(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Одно событие — одна строка: склеиваем записи об одном и том же событии.

    Событие могло попасть в журнал двумя путями (дифф снимков настроек и история
    Amazon) с разными идентификаторами; в базе такие записи больше не появляются,
    но в старых снимках они есть. Склеиваем только записи, которые совпадают по
    объекту, полю, дате и переходу И стоят рядом по времени (≤ 5 минут): иначе
    «кампания вышла из бюджета утром и вечером» превратилось бы в одно событие,
    то есть настоящее событие исчезло бы с экрана.
    """
    clusters: list[list[dict[str, Any]]] = []
    for row in rows:
        target = next((c for c in clusters
                       if _same_event(c[0], row) and _close_in_time(c[0].get("change_ts"), row.get("change_ts"))),
                      None)
        if target is None:
            clusters.append([row])
        else:
            target.append(row)
    collapsed: list[dict[str, Any]] = []
    for cluster in clusters:
        best = next((i for i in cluster if i.get("date_precision") == "EXACT_TS"), cluster[0])
        item = dict(best)
        item["sources"] = sorted({i.get("source") for i in cluster if i.get("source")})
        item["same_count"] = len(cluster)
        collapsed.append(item)
    return collapsed


def changes(conn: sqlite3.Connection, start: str | None = None, end: str | None = None,
            campaigns_filter: list[str] | None = None, search: str | None = None,
            entity_type: str | list[str] | None = None, field: str | None = None,
            field_group: str | None = None, market: str | None = None) -> list[dict[str, Any]]:
    # Older Amazon history rows can contain the campaign ID as the object's label.
    # Never use the parent campaign's name as the name of a missing child.
    where, params = _camp_filter(campaigns_filter, 'v.campaign_id')
    for column, op, value in [('change_date', '>=', start), ('change_date', '<=', end),
                              ('field', '=', field)]:
        if value:
            where += f' AND v.{column} {op} ?'
            params.append(value)
    types = [entity_type] if isinstance(entity_type, str) else list(entity_type or [])
    types = [t for t in types if t]
    if types:
        where += f" AND v.entity_type IN ({','.join('?' for _ in types)})"
        params += types
    if field_group:
        group = FIELD_GROUPS.get(field_group)
        if group is None:
            raise ValueError(f"неизвестная группа полей: {field_group}")
        where += f" AND v.field IN ({','.join('?' for _ in group)})"
        params += list(group)
    rows = conn.execute(f"""
        WITH v AS (
            SELECT ch.change_id, ch.change_date, ch.change_ts, ch.date_precision, ch.entity_type,
                   ch.entity_id, ch.ad_group_id, ch.field, ch.old_value, ch.new_value, ch.delta,
                   ch.source, ch.actor, ch.summary,
                   COALESCE(NULLIF(ch.campaign_id,''), CASE WHEN ch.entity_type='CAMPAIGN'
                            THEN ch.entity_id END, t.campaign_id, g.campaign_id, a.campaign_id) campaign_id,
                   ch.entity_label saved_label, COALESCE(NULLIF(g.name,''), gr.name, '') ad_group_name,
                   COALESCE(NULLIF(t.targeting,''),NULLIF(g.name,''),
                                                        NULLIF(a.asin,''),NULLIF(a.sku,'')) object_name
            FROM changes ch
            LEFT JOIN dim_target t ON ch.entity_type IN {TARGET_TYPES} AND t.target_id=ch.entity_id
                AND (NULLIF(ch.campaign_id,'') IS NULL OR t.campaign_id=ch.campaign_id)
            LEFT JOIN dim_adgroup g ON ch.entity_type='AD_GROUP' AND g.ad_group_id=ch.entity_id
                AND (NULLIF(ch.campaign_id,'') IS NULL OR g.campaign_id=ch.campaign_id)
            LEFT JOIN dim_adgroup gr ON gr.ad_group_id=ch.ad_group_id
            LEFT JOIN dim_ad a ON ch.entity_type='AD' AND a.ad_id=ch.entity_id
                AND (NULLIF(ch.campaign_id,'') IS NULL OR a.campaign_id=ch.campaign_id)
        )
        SELECT v.*, COALESCE(NULLIF(c.name,''),v.campaign_id) campaign_name,
               COALESCE(NULLIF(NULLIF(NULLIF(v.saved_label,''),v.campaign_id),v.entity_id),
                        CASE WHEN v.entity_type='CAMPAIGN' THEN NULLIF(c.name,'') END,
                        v.object_name, v.entity_id) entity_label
        FROM v LEFT JOIN dim_campaign c ON c.campaign_id=v.campaign_id
        WHERE 1=1 {_campaign_market(market)} {where}
        ORDER BY v.change_date DESC, julianday(v.change_ts) DESC, v.change_id DESC""", params)
    result = []
    for row in rows:
        if search and not any(search.lower() in (row[key] or '').lower()
                              for key in ('campaign_name', 'entity_label', 'summary', 'field')):
            continue
        item = {k: row[k] for k in row.keys() if k not in ('saved_label', 'object_name')}
        if item["ad_group_name"] == item["ad_group_id"]:
            item["ad_group_name"] = ""
        if item["entity_type"] in TARGET_TYPES and item["entity_label"]:
            item["entity_label"] = targeting_label(item["entity_label"])
        result.append(item)
    return collapse_same_events(result)


def meta(conn: sqlite3.Connection, market: str | None = None) -> dict[str, Any]:
    facts = _fact_market(market)
    scope = _campaign_market(market)
    campaigns_list = conn.execute(
        f"SELECT campaign_id, name, state, budget, {CAMPAIGN_CURRENCY} AS currency "
        f"FROM dim_campaign c WHERE 1=1 {scope} ORDER BY name"
    ).fetchall()
    span = conn.execute(
        f"SELECT MIN(date), MAX(date), COUNT(DISTINCT date) FROM fact_campaign_day WHERE 1=1 {facts}"
    ).fetchone()
    last_run = conn.execute(
        "SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1"
    ).fetchone()
    counts = {
        table: conn.execute(f"SELECT COUNT(*) FROM {table} WHERE 1=1 {facts}").fetchone()[0]
        for table in ("fact_campaign_day", "fact_target_day", "fact_searchterm_day",
                      "fact_placement_day", "fact_product_day")
    }
    changes_span = conn.execute(
        f"""SELECT MIN(change_date), COUNT(*) FROM changes ch LEFT JOIN dim_campaign c
            ON c.campaign_id = COALESCE(NULLIF(ch.campaign_id,''),
                CASE WHEN ch.entity_type='CAMPAIGN' THEN ch.entity_id END)
            WHERE 1=1 {scope}"""
    ).fetchone()
    counts["changes"] = changes_span[1]
    targets_count = conn.execute(
        f"""SELECT COUNT(*) FILTER (WHERE is_negative=0), COUNT(*) FILTER (WHERE is_negative=1)
            FROM dim_target t LEFT JOIN dim_campaign c ON c.campaign_id=t.campaign_id WHERE 1=1 {scope}"""
    ).fetchone()
    return {
        "campaigns": [dict(r) for r in campaigns_list],
        "changes_min": changes_span[0],
        "date_min": span[0],
        "date_max": span[1],
        "coverage_days": span[2],
        "last_run": dict(last_run) if last_run else None,
        "counts": counts,
        "targets": targets_count[0],
        "negatives": targets_count[1],
    }


def coverage(conn: sqlite3.Connection, market: str | None = None) -> dict[str, Any]:
    rows = conn.execute(
        "SELECT dataset, date, COALESCE(NULLIF(UPPER(TRIM(currency)), ''), 'USD') AS currency, "
        f"rows, spend, status FROM coverage WHERE 1=1 {_market_sql(market)} ORDER BY date DESC, dataset"
    ).fetchall()
    runs = conn.execute(
        "SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 20"
    ).fetchall()
    return {"coverage": [dict(r) for r in rows], "runs": [dict(r) for r in runs]}
