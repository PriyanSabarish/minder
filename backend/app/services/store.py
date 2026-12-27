"""SQLite persistence for tasks, snooze/reply outcomes (Insights), and Beta Tester feedback."""

from __future__ import annotations

import json
import sqlite3
import uuid
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable, Iterator

from app.schemas import (
    ExcuseBucket,
    FeedbackCreate,
    FeedbackRecord,
    InsightsBucketConversion,
    InsightsSummary,
    OutcomeCreate,
    OutcomeRecord,
    ReceiptBookContext,
    ReceiptBookOtherTask,
    TaskCreate,
    TaskRecord,
    TaskUpdate,
)

_MAX_DT = datetime(9999, 12, 31, 23, 59, 59, tzinfo=timezone.utc)
_EXCUSE_BUCKETS: tuple[ExcuseBucket, ...] = ("too_much", "busy", "later", "not_okay")
_EXCUSE_BUCKET_LABELS: dict[str, str] = {
    "later": "Later",
    "busy": "Busy right now",
    "too_much": "Too much",
}
_STATUS_RANK: dict[str, int] = {"open": 0, "paused": 1, "done": 2}
_UPDATABLE_TASK_COLUMNS: frozenset[str] = frozenset(
    {
        "title",
        "group_name",
        "due_at",
        "important",
        "roast_level",
        "snooze_count",
        "status",
        "gentle_mode",
        "carousel_state",
        "smallest_step",
        "notes",
        "updated_at",
        "completed_at",
    }
)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def to_iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def classify_task_tier(task: TaskRecord, now: datetime) -> int:
    """Return Section 6 priority tier (0=Carousel .. 4=Everything else).

    0: Dodged (snooze_count >= 3) or overdue (due_at < now) -> Carousel
    1: Important and due within 24h
    2: Important, due later (or no due_at)
    3: Not important, due within 24h
    4: Everything else
    """
    due_dt = parse_iso(task.due_at)
    is_overdue = due_dt is not None and due_dt < now
    is_dodged = task.snooze_count >= 3
    if is_dodged or is_overdue:
        return 0

    within_24h = due_dt is not None and due_dt <= (now + timedelta(hours=24))
    if task.important and within_24h:
        return 1
    if task.important:
        return 2
    if within_24h:
        return 3
    return 4


def sort_tasks_by_priority(
    tasks: Iterable[TaskRecord],
    *,
    now: datetime | None = None,
) -> list[TaskRecord]:
    """Order tasks according to roast-reminder-v1.md Section 6.

    - Open/paused tasks sorted by tier 0..4, then soonest due first (nulls last),
      then snoozed items before untouched ones (higher snooze count first).
    - Completed ('done') tasks always sort after active tasks.
    """
    ref_now = now or utc_now()

    def _sort_key(task: TaskRecord) -> tuple:
        status_rank = _STATUS_RANK.get(task.status, 2)
        tier = classify_task_tier(task, ref_now)
        due_dt = parse_iso(task.due_at) or _MAX_DT
        is_untouched = 0 if task.snooze_count > 0 else 1
        if tier == 0:
            # Carousel: highest snooze count first, then soonest due date
            return (status_rank, tier, -task.snooze_count, due_dt, task.created_at)
        # Lists: soonest due first (nulls last); snoozed items before untouched ones
        return (status_rank, tier, due_dt, is_untouched, -task.snooze_count, task.created_at)

    return sorted(tasks, key=_sort_key)


class SQLiteStore:
    """Lightweight SQLite store for tasks, outcome events, and Beta Tester feedback."""

    def __init__(self, db_path: Path) -> None:
        self._db_path = Path(db_path)
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self._db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA foreign_keys=ON;")
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    group_name TEXT NOT NULL,
                    due_at TEXT,
                    important INTEGER NOT NULL DEFAULT 0,
                    roast_level TEXT NOT NULL DEFAULT 'medium',
                    snooze_count INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'open',
                    gentle_mode INTEGER NOT NULL DEFAULT 0,
                    carousel_state TEXT NOT NULL DEFAULT 'ask',
                    smallest_step TEXT,
                    notes TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    completed_at TEXT
                );

                CREATE TABLE IF NOT EXISTS outcome_events (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    excuse_text TEXT,
                    excuse_bucket TEXT,
                    action_taken TEXT,
                    distress_score REAL,
                    gentle_mode INTEGER NOT NULL DEFAULT 0,
                    roast_level INTEGER,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_outcome_task_created
                    ON outcome_events (task_id, created_at);

                CREATE TABLE IF NOT EXISTS beta_feedback (
                    id TEXT PRIMARY KEY,
                    request_id TEXT NOT NULL,
                    speaker TEXT NOT NULL,
                    language_code TEXT NOT NULL,
                    script TEXT NOT NULL,
                    tags_used TEXT NOT NULL DEFAULT '[]',
                    verdict TEXT NOT NULL,
                    rating INTEGER,
                    take_number INTEGER NOT NULL DEFAULT 1,
                    latency_ms REAL,
                    warnings TEXT NOT NULL DEFAULT '[]',
                    notes TEXT NOT NULL DEFAULT '',
                    scenario TEXT NOT NULL DEFAULT 'sandbox',
                    created_at TEXT NOT NULL
                );
                """
            )

    @staticmethod
    def _row_to_task(row: sqlite3.Row) -> TaskRecord:
        return TaskRecord(
            id=row["id"],
            title=row["title"],
            group_name=row["group_name"],
            due_at=row["due_at"],
            important=bool(row["important"]),
            roast_level=row["roast_level"],
            snooze_count=int(row["snooze_count"]),
            status=row["status"],
            gentle_mode=bool(row["gentle_mode"]),
            carousel_state=row["carousel_state"],
            smallest_step=row["smallest_step"],
            notes=row["notes"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            completed_at=row["completed_at"],
        )

    @staticmethod
    def _row_to_outcome(row: sqlite3.Row) -> OutcomeRecord:
        return OutcomeRecord(
            id=row["id"],
            task_id=row["task_id"],
            event_type=row["event_type"],
            excuse_text=row["excuse_text"],
            excuse_bucket=row["excuse_bucket"],
            action_taken=row["action_taken"],
            distress_score=row["distress_score"],
            gentle_mode=bool(row["gentle_mode"]),
            roast_level=row["roast_level"],
            created_at=row["created_at"],
        )

    @staticmethod
    def _row_to_feedback(row: sqlite3.Row) -> FeedbackRecord:
        return FeedbackRecord(
            id=row["id"],
            request_id=row["request_id"],
            speaker=row["speaker"],
            language_code=row["language_code"],
            script=row["script"],
            tags_used=json.loads(row["tags_used"] or "[]"),
            verdict=row["verdict"],
            rating=row["rating"],
            take_number=int(row["take_number"]),
            latency_ms=row["latency_ms"],
            warnings=json.loads(row["warnings"] or "[]"),
            notes=row["notes"] or "",
            scenario=row["scenario"] or "sandbox",
            created_at=row["created_at"],
        )

    # -- Tasks CRUD ---------------------------------------------------------

    def create_task(self, payload: TaskCreate) -> TaskRecord:
        now_iso = to_iso(utc_now())
        task_id = uuid.uuid4().hex[:12]
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO tasks (
                    id, title, group_name, due_at, important, roast_level,
                    snooze_count, status, gentle_mode, carousel_state,
                    smallest_step, notes, created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, 'ask', NULL, ?, ?, ?, NULL)
                """,
                (
                    task_id,
                    payload.title.strip(),
                    payload.group_name.strip(),
                    payload.due_at,
                    1 if payload.important else 0,
                    payload.roast_level,
                    payload.snooze_count,
                    payload.notes,
                    now_iso,
                    now_iso,
                ),
            )
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        assert row is not None
        return self._row_to_task(row)

    def get_task(self, task_id: str) -> TaskRecord | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        return self._row_to_task(row) if row else None

    def list_tasks(
        self,
        *,
        status: str | None = None,
        ordered: bool = True,
        now: datetime | None = None,
    ) -> list[TaskRecord]:
        query = "SELECT * FROM tasks"
        params: list[object] = []
        if status:
            query += " WHERE status = ?"
            params.append(status)
        with self._connect() as conn:
            rows = conn.execute(query, params).fetchall()
        tasks = [self._row_to_task(r) for r in rows]
        return sort_tasks_by_priority(tasks, now=now) if ordered else tasks

    def update_task(self, task_id: str, patch: TaskUpdate) -> TaskRecord | None:
        existing = self.get_task(task_id)
        if existing is None:
            return None

        updates = patch.model_dump(exclude_unset=True)
        if not updates:
            return existing

        now_iso = to_iso(utc_now())
        updates["updated_at"] = now_iso

        if "status" in updates:
            if updates["status"] == "done" and existing.completed_at is None:
                updates["completed_at"] = now_iso
            elif updates["status"] != "done":
                updates["completed_at"] = None

        if "important" in updates and updates["important"] is not None:
            updates["important"] = 1 if updates["important"] else 0
        if "gentle_mode" in updates and updates["gentle_mode"] is not None:
            updates["gentle_mode"] = 1 if updates["gentle_mode"] else 0

        invalid_cols = set(updates.keys()) - _UPDATABLE_TASK_COLUMNS
        if invalid_cols:
            raise ValueError(f"Attempted to update disallowed columns: {sorted(invalid_cols)}")

        columns = ", ".join(f"{col} = ?" for col in updates.keys())
        values = list(updates.values()) + [task_id]

        with self._connect() as conn:
            conn.execute(f"UPDATE tasks SET {columns} WHERE id = ?", values)
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        return self._row_to_task(row) if row else None

    def delete_task(self, task_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        return cur.rowcount > 0

    def get_dynamic_keyterms(self) -> list[str]:
        """Collect open task titles and group names for Saaras v4 keyterm prompting."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT title, group_name FROM tasks WHERE status = 'open' ORDER BY updated_at DESC LIMIT 30"
            ).fetchall()
        terms: list[str] = []
        for row in rows:
            terms.append(row["title"])
            terms.append(row["group_name"])
        return terms

    def get_receipt_book(
        self,
        *,
        exclude_task_title: str | None = None,
        now: datetime | None = None,
    ) -> ReceiptBookContext:
        """Read-only cross-task summary used for Director-style roast callbacks."""
        ref_now = now or utc_now()
        today_date = ref_now.date()
        excluded_norm = exclude_task_title.strip().lower() if exclude_task_title else None

        tasks = self.list_tasks(ordered=False)

        done_today = 0
        open_snooze_sum = 0
        other_candidates: list[TaskRecord] = []

        for task in tasks:
            if task.status == "done":
                done_dt = parse_iso(task.completed_at) or parse_iso(task.updated_at)
                if done_dt is not None and done_dt.date() == today_date:
                    done_today += 1
            elif task.status == "open":
                open_snooze_sum += task.snooze_count
                if task.snooze_count >= 2:
                    if excluded_norm is None or task.title.strip().lower() != excluded_norm:
                        other_candidates.append(task)

        with self._connect() as conn:
            event_rows = conn.execute(
                "SELECT event_type, excuse_bucket, excuse_text, created_at "
                "FROM outcome_events ORDER BY created_at ASC"
            ).fetchall()

        snooze_events_today = 0
        excuse_counts: Counter[str] = Counter()
        excuse_last_seen: dict[str, int] = {}

        for idx, row in enumerate(event_rows):
            event_type = row["event_type"]
            if event_type == "snooze":
                ev_dt = parse_iso(row["created_at"])
                if ev_dt is not None and ev_dt.date() == today_date:
                    snooze_events_today += 1

            bucket = (row["excuse_bucket"] or "").strip()
            text = (row["excuse_text"] or "").strip()
            if bucket == "not_okay":
                continue
            label: str | None = None
            if bucket in _EXCUSE_BUCKET_LABELS:
                label = _EXCUSE_BUCKET_LABELS[bucket]
            elif text:
                label = text
            if label:
                excuse_counts[label] += 1
                excuse_last_seen[label] = idx

        top_excuse: str | None = None
        if excuse_counts:
            top_excuse = max(
                excuse_counts.keys(),
                key=lambda k: (excuse_counts[k], excuse_last_seen[k]),
            )

        highest_other: ReceiptBookOtherTask | None = None
        if other_candidates:
            best = max(
                other_candidates,
                key=lambda t: (t.snooze_count, t.updated_at),
            )
            highest_other = ReceiptBookOtherTask(
                title=best.title,
                snooze_count=best.snooze_count,
            )

        return ReceiptBookContext(
            done_today=done_today,
            snoozes_today=max(open_snooze_sum, snooze_events_today),
            top_excuse=top_excuse,
            highest_snoozed_other_task=highest_other,
        )

    # -- Outcome Events & Insights ------------------------------------------

    def log_outcome(
        self, payload: OutcomeCreate, *, created_at: str | None = None
    ) -> OutcomeRecord:
        event_id = uuid.uuid4().hex[:12]
        ts = created_at or to_iso(utc_now())
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO outcome_events (
                    id, task_id, event_type, excuse_text, excuse_bucket,
                    action_taken, distress_score, gentle_mode, roast_level, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event_id,
                    payload.task_id,
                    payload.event_type,
                    payload.excuse_text,
                    payload.excuse_bucket,
                    payload.action_taken,
                    payload.distress_score,
                    1 if payload.gentle_mode else 0,
                    payload.roast_level,
                    ts,
                ),
            )
            row = conn.execute(
                "SELECT * FROM outcome_events WHERE id = ?", (event_id,)
            ).fetchone()
        assert row is not None
        return self._row_to_outcome(row)

    def list_outcomes(self, *, limit: int = 50) -> list[OutcomeRecord]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM outcome_events ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [self._row_to_outcome(r) for r in rows]

    def compute_insights(self) -> InsightsSummary:
        tasks = self.list_tasks(ordered=False)
        total_tasks = len(tasks)
        open_tasks = sum(1 for t in tasks if t.status == "open")
        done_tasks = sum(1 for t in tasks if t.status == "done")
        dodged_tasks = sum(
            1 for t in tasks if t.status == "open" and t.snooze_count >= 3
        )

        with self._connect() as conn:
            event_rows = conn.execute(
                "SELECT * FROM outcome_events ORDER BY created_at ASC"
            ).fetchall()
        events = [self._row_to_outcome(r) for r in event_rows]

        snooze_events = sum(1 for e in events if e.event_type == "snooze")
        task_snooze_sum = sum(t.snooze_count for t in tasks)
        total_snoozes = max(snooze_events, task_snooze_sum)

        replies = [e for e in events if e.event_type == "excuse_reply"]
        # Credit only the most recent excuse_reply per task preceding each action
        # within 24h so earlier failed replies on the same task are not double-counted.
        replies_by_task: dict[str, list[tuple[int, datetime]]] = {}
        for idx, reply in enumerate(replies):
            reply_dt = parse_iso(reply.created_at)
            if reply_dt is not None:
                replies_by_task.setdefault(reply.task_id, []).append((idx, reply_dt))

        credited_reply_indices: set[int] = set()
        for ev in events:
            if ev.event_type not in ("done", "step_done"):
                continue
            act_dt = parse_iso(ev.created_at)
            if act_dt is None:
                continue
            task_replies = replies_by_task.get(ev.task_id, [])
            eligible = [
                (idx, r_dt)
                for idx, r_dt in task_replies
                if timedelta(0) <= (act_dt - r_dt) <= timedelta(hours=24)
            ]
            if eligible:
                latest_idx = max(eligible, key=lambda item: item[1])[0]
                credited_reply_indices.add(latest_idx)

        bucket_totals: dict[ExcuseBucket, int] = {b: 0 for b in _EXCUSE_BUCKETS}
        bucket_acted: dict[ExcuseBucket, int] = {b: 0 for b in _EXCUSE_BUCKETS}
        total_acted = 0

        for idx, reply in enumerate(replies):
            acted = idx in credited_reply_indices
            if acted:
                total_acted += 1
            if reply.excuse_bucket in bucket_totals:
                bucket_totals[reply.excuse_bucket] += 1
                if acted:
                    bucket_acted[reply.excuse_bucket] += 1

        total_answered = len(replies)
        action_rate_24h = (
            round(total_acted / total_answered, 4) if total_answered > 0 else 0.0
        )

        bucket_conversions = [
            InsightsBucketConversion(
                bucket=bucket,
                total_replies=bucket_totals[bucket],
                acted_within_24h=bucket_acted[bucket],
                conversion_rate=(
                    round(bucket_acted[bucket] / bucket_totals[bucket], 4)
                    if bucket_totals[bucket] > 0
                    else 0.0
                ),
            )
            for bucket in _EXCUSE_BUCKETS
        ]

        recent_events = list(reversed(events[-25:]))
        return InsightsSummary(
            total_tasks=total_tasks,
            open_tasks=open_tasks,
            done_tasks=done_tasks,
            dodged_tasks=dodged_tasks,
            total_snoozes=total_snoozes,
            total_answered=total_answered,
            action_rate_24h=action_rate_24h,
            bucket_conversions=bucket_conversions,
            recent_events=recent_events,
        )

    # -- Beta Tester Feedback & Markdown Export -----------------------------

    def create_feedback(self, payload: FeedbackCreate) -> FeedbackRecord:
        fb_id = uuid.uuid4().hex[:12]
        now_iso = to_iso(utc_now())
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO beta_feedback (
                    id, request_id, speaker, language_code, script, tags_used,
                    verdict, rating, take_number, latency_ms, warnings, notes,
                    scenario, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    fb_id,
                    payload.request_id,
                    payload.speaker,
                    payload.language_code,
                    payload.script,
                    json.dumps(payload.tags_used, ensure_ascii=False),
                    payload.verdict,
                    payload.rating,
                    payload.take_number,
                    payload.latency_ms,
                    json.dumps(payload.warnings, ensure_ascii=False),
                    payload.notes,
                    payload.scenario,
                    now_iso,
                ),
            )
            row = conn.execute(
                "SELECT * FROM beta_feedback WHERE id = ?", (fb_id,)
            ).fetchone()
        assert row is not None
        return self._row_to_feedback(row)

    def list_feedback(self) -> list[FeedbackRecord]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM beta_feedback ORDER BY created_at DESC"
            ).fetchall()
        return [self._row_to_feedback(r) for r in rows]

    @staticmethod
    def _md_escape(text: str) -> str:
        return text.replace("|", "\\|").replace("\r\n", " ").replace("\n", " ")

    def export_feedback_markdown(self) -> str:
        entries = self.list_feedback()
        lines = [
            "# Bulbul v4 Pro — Beta Tester Clip Feedback Log",
            "",
            f"Total logged clips: **{len(entries)}**",
            "",
            "| Timestamp | Scenario | Speaker | Lang | Take | Verdict | Rating | Latency (ms) | Request ID | Warnings | Script | Notes |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
        for entry in entries:
            rating_str = f"{entry.rating}/5" if entry.rating is not None else "-"
            lat_str = f"{entry.latency_ms:.1f}" if entry.latency_ms is not None else "-"
            warn_str = ", ".join(entry.warnings) if entry.warnings else "none"
            lines.append(
                "| "
                + " | ".join(
                    [
                        entry.created_at,
                        self._md_escape(entry.scenario),
                        f"`{entry.speaker}`",
                        f"`{entry.language_code}`",
                        str(entry.take_number),
                        f"`{entry.verdict}`",
                        rating_str,
                        lat_str,
                        f"`{entry.request_id}`",
                        self._md_escape(warn_str),
                        self._md_escape(entry.script),
                        self._md_escape(entry.notes or "-"),
                    ]
                )
                + " |"
            )
        return "\n".join(lines) + "\n"
