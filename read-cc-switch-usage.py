import datetime as _dt
import json
import os
import sqlite3
import sys


def local_day_bounds(day):
    start = _dt.datetime.combine(day, _dt.time.min)
    end = start + _dt.timedelta(days=1)
    return int(start.timestamp()), int(end.timestamp())


def row_value(row, index, default=0):
    value = row[index] if row and row[index] is not None else default
    return value


def main():
    db_path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.expanduser("~"), ".cc-switch", "cc-switch.db")
    day = _dt.datetime.now().date()
    date_text = day.isoformat()

    if not os.path.exists(db_path):
        print(json.dumps({
            "available": False,
            "ok": False,
            "message": "CC Switch database not found",
            "db_path": db_path
        }))
        return 0

    start_ts, end_ts = local_day_bounds(day)
    con = sqlite3.connect(db_path)
    cur = con.cursor()

    cur.execute("""
        select
          coalesce(sum((case when app_type = 'codex' then max(input_tokens - cache_read_tokens, 0) else input_tokens end) + output_tokens + cache_read_tokens + cache_creation_tokens), 0),
          coalesce(sum(cast(total_cost_usd as real)), 0),
          count(*),
          coalesce(sum(case when status_code >= 200 and status_code < 300 then 1 else 0 end), 0),
          max(created_at)
        from proxy_request_logs
        where created_at >= ? and created_at < ?
    """, (start_ts, end_ts))
    log_row = cur.fetchone()

    total_tokens = int(row_value(log_row, 0, 0))
    total_cost = float(row_value(log_row, 1, 0.0))
    request_count = int(row_value(log_row, 2, 0))
    success_count = int(row_value(log_row, 3, 0))
    latest_at = row_value(log_row, 4, None)
    source = "proxy_request_logs"

    if request_count == 0:
        cur.execute("""
            select
              coalesce(sum((case when app_type = 'codex' then max(input_tokens - cache_read_tokens, 0) else input_tokens end) + output_tokens + cache_read_tokens + cache_creation_tokens), 0),
              coalesce(sum(cast(total_cost_usd as real)), 0),
              coalesce(sum(request_count), 0),
              coalesce(sum(success_count), 0)
            from usage_daily_rollups
            where date = ?
        """, (date_text,))
        rollup_row = cur.fetchone()
        total_tokens = int(row_value(rollup_row, 0, 0))
        total_cost = float(row_value(rollup_row, 1, 0.0))
        request_count = int(row_value(rollup_row, 2, 0))
        success_count = int(row_value(rollup_row, 3, 0))
        source = "usage_daily_rollups"

    latest_at_local = None
    if latest_at:
        latest_at_local = _dt.datetime.fromtimestamp(int(latest_at)).isoformat(timespec="seconds")

    con.close()
    print(json.dumps({
        "available": True,
        "ok": True,
        "date": date_text,
        "source": source,
        "db_path": db_path,
        "total_tokens": total_tokens,
        "totalTokens": total_tokens,
        "tokens": total_tokens,
        "tokens_yi": total_tokens / 100000000,
        "total_cost_usd": total_cost,
        "totalCostUsd": total_cost,
        "cost_usd": total_cost,
        "request_count": request_count,
        "success_count": success_count,
        "latest_at": latest_at,
        "latest_at_local": latest_at_local
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
