#!/usr/bin/env python3
"""Repeatable SMW capacity benchmark against an isolated PostgreSQL database.

Usage:
  python3 scripts/capacity/run_capacity.py seed --url postgresql://.../smw_capacity_test
  python3 scripts/capacity/run_capacity.py bench --url ... --label baseline \
      --output /tmp/smw-capacity-baseline.json

Only SELECT/EXPLAIN ANALYZE SELECT statements are executed by bench. The seed
mode truncates SMW tables in the supplied database; never point it at smw_test.
Requires psycopg2 (already available in the Task23 environment).
"""

import argparse
import hashlib
import json
import os
import re
import statistics
import sys
import time
from pathlib import Path

import psycopg2
import psycopg2.extras

HERE = Path(__file__).resolve().parent
SEED_SQL = HERE / "seed_capacity.sql"
NOW_MS = 1767232800000

# Every statement is parameterized. Lists mirror the SeaORM predicates and
# ordering in query.rs, task_query.rs, timers.rs and action_worker.rs.
QUERIES = {
    "instance_app_update_first": {
        "sql": """SELECT * FROM smw_instance
                  WHERE app_code = %(app)s
                  ORDER BY update_ms DESC LIMIT 20 OFFSET 0""",
        "params": {"app": "cap_app"},
        "warm": 3,
    },
    "instance_app_update_deep_offset": {
        "sql": """SELECT * FROM smw_instance
                  WHERE app_code = %(app)s
                  ORDER BY update_ms DESC LIMIT 20 OFFSET 50000""",
        "params": {"app": "cap_app"},
        "warm": 1,
    },
    "instance_process_status_business": {
        "sql": """SELECT * FROM smw_instance
                  WHERE app_code = %(app)s AND process_key = %(process)s
                    AND instance_status = 1 AND business_key = %(business)s
                  ORDER BY update_ms DESC LIMIT 20""",
        "params": {"app": "cap_app", "process": "cap_process", "business": "biz-1"},
        "warm": 3,
    },
    "instance_count_same_filters": {
        "sql": """SELECT count(*) FROM smw_instance
                  WHERE app_code = %(app)s AND process_key = %(process)s
                    AND instance_status = 1 AND business_key = %(business)s""",
        "params": {"app": "cap_app", "process": "cap_process", "business": "biz-1"},
        "warm": 3,
    },
    "instance_detail_by_id": {
        "sql": """SELECT * FROM smw_instance WHERE id = %(id)s""",
        "params": {"id": 8000000000010000123},
        "warm": 5,
    },
    "definition_version_by_id": {
        "sql": """SELECT * FROM smw_definition_version WHERE id = %(id)s""",
        "params": {"id": 8000000000000000002},
        "warm": 5,
    },
    "transition_first_page": {
        "sql": """SELECT * FROM smw_transition
                  WHERE app_code = %(app)s AND instance_id = %(iid)s
                  ORDER BY occurred_ms DESC, id DESC LIMIT 21""",
        "params": {"app": "cap_app", "iid": 8000000000010000123},
        "warm": 5,
    },
    "transition_cursor_page": {
        "sql": """SELECT * FROM smw_transition
                  WHERE app_code = %(app)s AND instance_id = %(iid)s
                    AND (occurred_ms < %(before)s
                         OR (occurred_ms = %(before)s AND id < %(before_id)s))
                  ORDER BY occurred_ms DESC, id DESC LIMIT 21""",
        "params": {
            "app": "cap_app", "iid": 8000000000010000123,
            "before": 1767225600000 - 123 * 60000 + 6 * 60000,
            "before_id": 8000000000020000000 + 122 * 10 + 6,
        },
        "warm": 5,
    },
    "todo_legacy_or_actor_42": {
        "sql": """SELECT t.* FROM smw_task t
                  WHERE t.app_code = %(app)s AND t.task_status IN (1,2)
                    AND ((t.task_status = 1 AND EXISTS (
                          SELECT 1 FROM smw_task_subject s
                          WHERE s.task_id = t.id AND s.is_current = true
                            AND s.round_no = t.round_no AND s.subject_status IN (1,2)
                            AND ((s.subject_kind = 1 AND s.subject_id = %(subject)s))))
                         OR (t.assignee_id = %(uid)s AND t.task_status IN (1,2)))
                  ORDER BY t.due_ms ASC, t.create_ms DESC, t.id ASC LIMIT 20 OFFSET 0""",
        "params": {"app": "cap_app", "subject": "42", "uid": 42},
        "warm": 1,
    },
    "todo_candidate_actor_42": {
        # 与 task_query.rs 一致：主体索引先收敛 task_id，再校验当前轮次。
        "sql": """SELECT t.id, t.due_ms, t.create_ms FROM smw_task t
                  WHERE t.app_code = %(app)s AND t.task_status = 1
                    AND t.id IN (SELECT s.task_id FROM smw_task_subject s
                                 WHERE s.is_current = true AND s.subject_status IN (1,2)
                                   AND s.subject_kind = 1 AND s.subject_id = %(subject)s)
                    AND EXISTS (
                          SELECT 1 FROM smw_task_subject s
                          WHERE s.task_id = t.id AND s.is_current = true
                            AND s.round_no = t.round_no AND s.subject_status IN (1,2)
                            AND s.subject_kind = 1 AND s.subject_id = %(subject)s)
                  ORDER BY t.due_ms ASC, t.create_ms DESC, t.id ASC LIMIT 20 OFFSET 0""",
        "params": {"app": "cap_app", "subject": "42"},
        "warm": 3,
    },
    "todo_candidate_branch_new": {
        "sql": """SELECT t.id, t.due_ms, t.create_ms FROM smw_task t
                  WHERE t.app_code = %(app)s AND t.task_status = 1
                    AND t.id IN (SELECT s.task_id FROM smw_task_subject s
                                 WHERE s.is_current = true AND s.subject_status IN (1,2)
                                   AND s.subject_kind = 1 AND s.subject_id = %(subject)s)
                    AND EXISTS (
                          SELECT 1 FROM smw_task_subject s
                          WHERE s.task_id = t.id AND s.is_current = true
                            AND s.round_no = t.round_no AND s.subject_status IN (1,2)
                            AND s.subject_kind = 1 AND s.subject_id = %(subject)s)
                  ORDER BY t.due_ms ASC, t.create_ms DESC, t.id ASC LIMIT 20 OFFSET 0""",
        "params": {"app": "cap_app", "subject": "42"},
        "warm": 3,
    },
    "todo_assigned_branch_new": {
        "sql": """SELECT t.id, t.due_ms, t.create_ms FROM smw_task t
                  WHERE t.app_code = %(app)s AND t.assignee_id = %(uid)s
                    AND t.task_status IN (1,2)
                  ORDER BY t.due_ms ASC, t.create_ms DESC, t.id ASC LIMIT 20 OFFSET 0""",
        "params": {"app": "cap_app", "uid": 42},
        "warm": 3,
    },
    "timer_due_candidates": {
        "sql": """SELECT * FROM smw_timer
                  WHERE timer_status IN (1,5) AND due_ms <= %(now)s
                  ORDER BY due_ms ASC, id ASC LIMIT 20""",
        "params": {"now": NOW_MS},
        "warm": 3,
    },
    "job_due_candidates": {
        "sql": """SELECT * FROM smw_job
                  WHERE job_status IN (1,4) AND next_attempt_ms <= %(now)s
                  ORDER BY next_attempt_ms ASC, id ASC LIMIT 20""",
        "params": {"now": NOW_MS},
        "warm": 3,
    },
    "job_result_pending": {
        "sql": """SELECT * FROM smw_job
                  WHERE job_status = 8 AND next_attempt_ms <= %(now)s LIMIT 20""",
        "params": {"now": NOW_MS},
        "warm": 3,
    },
}


def connect(url, autocommit=False):
    if "/smw_test" in url:
        raise SystemExit("refusing to run capacity fixture against smw_test")
    conn = psycopg2.connect(url)
    conn.autocommit = autocommit
    return conn


def pct(values, p):
    if not values:
        return None
    values = sorted(values)
    rank = (len(values) - 1) * p
    lo = int(rank)
    hi = min(lo + 1, len(values) - 1)
    return values[lo] + (values[hi] - values[lo]) * (rank - lo)


def seed(conn):
    text = SEED_SQL.read_text()
    parts = re.split(r"^-- section: (\w+)\s*$", text, flags=re.M)
    # parts: preamble, name, sql, name, sql...
    timings = {}
    with conn.cursor() as cur:
        cur.execute("SET synchronous_commit = off")
        for idx in range(1, len(parts), 2):
            name, sql = parts[idx], parts[idx + 1]
            started = time.monotonic()
            cur.execute(sql)
            conn.commit()
            elapsed = time.monotonic() - started
            timings[name] = round(elapsed, 3)
            print(f"seed {name}: {elapsed:.3f}s", flush=True)
    return timings


def db_facts(conn):
    facts = {}
    with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute("SELECT version() AS version, current_database() AS database")
        facts.update(cur.fetchone())
        cur.execute("""SELECT name, setting, unit FROM pg_settings
                       WHERE name IN ('shared_buffers','effective_cache_size','work_mem',
                                      'max_parallel_workers_per_gather','random_page_cost',
                                      'seq_page_cost','synchronous_commit','max_connections')
                       ORDER BY name""")
        facts["settings"] = [dict(row) for row in cur.fetchall()]
        cur.execute("""SELECT c.relname AS table, c.reltuples::bigint AS estimate_rows,
                              pg_total_relation_size(c.oid) AS total_bytes,
                              pg_relation_size(c.oid) AS heap_bytes,
                              pg_indexes_size(c.oid) AS index_bytes
                       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                       WHERE n.nspname='public' AND c.relkind='r' AND c.relname LIKE 'smw\\_%'
                       ORDER BY pg_total_relation_size(c.oid) DESC""")
        facts["tables"] = [dict(row) for row in cur.fetchall()]
        cur.execute("""SELECT tablename, indexname, indexdef FROM pg_indexes
                       WHERE schemaname='public' AND tablename IN
                       ('smw_instance','smw_transition','smw_task','smw_task_subject','smw_timer','smw_job')
                       ORDER BY tablename, indexname""")
        facts["indexes"] = [dict(row) for row in cur.fetchall()]
        cur.execute("""SELECT relname AS table, n_live_tup AS rows, n_dead_tup AS dead,
                              last_analyze, last_autoanalyze
                       FROM pg_stat_user_tables WHERE relname LIKE 'smw\\_%' ORDER BY relname""")
        facts["stats"] = [dict(row) for row in cur.fetchall()]
    return facts


def explain_one(cur, name, spec, analyze):
    keyword = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)" if analyze else "EXPLAIN (BUFFERS, FORMAT JSON)"
    cur.execute(keyword + " " + spec["sql"], spec["params"])
    plan = cur.fetchone()[0][0]
    root = plan["Plan"]

    def walk(node):
        yield node
        for child in node.get("Plans", []):
            yield from walk(child)

    nodes = list(walk(root))
    return {
        "query": name,
        "planning_ms": plan.get("Planning Time"),
        "execution_ms": plan.get("Execution Time"),
        "plan": plan,
        "node_types": [n["Node Type"] for n in nodes],
        "shared_hit_blocks": root.get("Shared Hit Blocks"),
        "shared_read_blocks": root.get("Shared Read Blocks"),
        "temp_read_blocks": root.get("Temp Read Blocks"),
        "temp_written_blocks": root.get("Temp Written Blocks"),
        "sort_methods": [
            {k: n.get(k) for k in ("Sort Method", "Sort Space Type", "Sort Space Used") if k in n}
            for n in nodes if n["Node Type"].startswith("Sort")
        ],
        "rows_removed_by_filter": sum(n.get("Rows Removed by Filter", 0) for n in nodes),
        "plans_with_seq_scan": [n.get("Relation Name") for n in nodes if n["Node Type"] == "Seq Scan"],
    }


def bench(conn, label, output, runs):
    conn.autocommit = True
    report = {"label": label, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
              "runs_per_query": runs, "facts": db_facts(conn), "explain": {}, "benchmarks": {}}
    with conn.cursor() as cur:
        for name, spec in QUERIES.items():
            print(f"explain {name}", flush=True)
            try:
                report["explain"][name] = explain_one(cur, name, spec, True)
            except Exception as exc:
                conn.rollback()
                report["explain"][name] = {"error": repr(exc)}
        for name, spec in QUERIES.items():
            timings = []
            row_counts = []
            error = None
            try:
                with conn.cursor() as cur:
                    for _ in range(spec.get("warm", 1)):
                        cur.execute(spec["sql"], spec["params"])
                        cur.fetchall()
                    for _ in range(runs):
                        started = time.perf_counter()
                        cur.execute(spec["sql"], spec["params"])
                        rows = cur.fetchall()
                        timings.append((time.perf_counter() - started) * 1000)
                        row_counts.append(len(rows))
            except Exception as exc:
                error = repr(exc)
                conn.rollback()
            report["benchmarks"][name] = {
                "count": len(timings), "p50_ms": round(pct(timings, 0.50), 3) if timings else None,
                "p95_ms": round(pct(timings, 0.95), 3) if timings else None,
                "min_ms": round(min(timings), 3) if timings else None,
                "max_ms": round(max(timings), 3) if timings else None,
                "mean_ms": round(statistics.mean(timings), 3) if timings else None,
                "rows_returned": sorted(set(row_counts)), "error": error,
                "samples_ms": [round(v, 3) for v in timings],
            }
            b = report["benchmarks"][name]
            print(f"bench {name}: n={b['count']} p50={b['p50_ms']} p95={b['p95_ms']} rows={b['rows_returned']} err={error}", flush=True)
    Path(output).write_text(json.dumps(report, ensure_ascii=False, indent=2, default=str))
    print(f"wrote {output}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["seed", "facts", "bench"])
    parser.add_argument("--url", default=os.environ.get("SMW_CAPACITY_DATABASE_URL"))
    parser.add_argument("--label", default="baseline")
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--output", default="/tmp/smw-capacity.json")
    args = parser.parse_args()
    if not args.url:
        parser.error("--url or SMW_CAPACITY_DATABASE_URL required")
    if args.runs < 20 and args.mode == "bench":
        parser.error("at least 20 runs required")
    conn = connect(args.url)
    if args.mode == "seed":
        timings = seed(conn)
        facts = db_facts(conn)
        Path(args.output).write_text(json.dumps({"seed_seconds": timings, "facts": facts}, ensure_ascii=False, indent=2, default=str))
        print(f"wrote {args.output}")
    elif args.mode == "facts":
        print(json.dumps(db_facts(conn), ensure_ascii=False, indent=2, default=str))
    else:
        bench(conn, args.label, args.output, args.runs)
    conn.close()


if __name__ == "__main__":
    main()
