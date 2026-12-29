"""SQLite persistence for tasks, snooze/reply outcomes (Insights), and Beta Tester feedback."""

from __future__ import annotations

import json
import re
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
    InsightsVoiceReplies,
    OutcomeCreate,
    OutcomeRecord,
    PushSubscriptionRecord,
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
_TAMIL_RE = re.compile(r"[\u0B80-\u0BFF]+")
_MULTI_ELLIPSIS_RE = re.compile(r"\.\.\.(?:\s*\.\.\.)+")
_VOICE_RESCHEDULE_ISO_RE = re.compile(r"^voice_reschedule_(\d{4}-\d{2}-\d{2}T.+)$")
_ALNUM_RE = re.compile(r"[A-Za-z0-9]")
_GENTLE_DEDUPE_WINDOW_SECONDS = 60
_GENTLE_ACTIVE_WINDOW_HOURS = 24
_FALLBACK_PAST_TITLE = "Past reminder"
_GENTLE_PAUSE_NOTE = "Gentle pause · Roasts paused"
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
        "first_nudge_minutes",
        "updated_at",
        "completed_at",
    }
)


def build_live_seed_tasks(now: datetime | None = None) -> list[TaskCreate]:
    """Generate dynamic local-offset seed tasks anchored to real wall-clock time.

    Preserves the host's real local timezone offset (`datetime.now().astimezone()`)
    so fresh starts, demo resets, overdue badges, and the 15s Web Push scheduler
    align immediately with the current clock.
    """
    ref = (
        now.astimezone()
        if now is not None and now.tzinfo is not None
        else (now.replace(tzinfo=datetime.now().astimezone().tzinfo) if now is not None else datetime.now().astimezone())
    )
    if now is not None and now.tzinfo is not None:
        # Preserve caller's explicit tzinfo verbatim
        ref = now

    def _offset_iso(*, minutes: int = 0, hours: float = 0.0) -> str:
        target = ref + timedelta(minutes=minutes, hours=hours)
        return target.replace(second=0, microsecond=0).isoformat()

    def _tomorrow_at(hour: int, minute: int) -> str:
        return (ref + timedelta(days=1)).replace(
            hour=hour, minute=minute, second=0, microsecond=0
        ).isoformat()

    return [
        # Exactly 2 heavily-snoozed overdue carousel tasks
        TaskCreate(
            title="Bring parcel inside from front door",
            group_name="Chores",
            due_at=_offset_iso(minutes=-35),
            important=True,
            roast_level="brutal",
            snooze_count=4,
            notes="Overdue by 35m — carousel lead card.",
            first_nudge_minutes=15,
        ),
        TaskCreate(
            title="Reply to landlord about lease",
            group_name="People & Admin",
            due_at=_offset_iso(hours=-2),
            important=True,
            roast_level="medium",
            snooze_count=3,
            notes="Overdue by 2 hours.",
            first_nudge_minutes=30,
        ),
        # Group 1 — People & Admin (2 upcoming tasks, snooze_count=0)
        TaskCreate(
            title="Call home",
            group_name="People & Admin",
            due_at=_offset_iso(minutes=90),
            important=False,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=15,
        ),
        TaskCreate(
            title="Renew transit card",
            group_name="People & Admin",
            due_at=_tomorrow_at(10, 0),
            important=False,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=30,
        ),
        # Group 2 — Chores (2 upcoming tasks, snooze_count=0)
        TaskCreate(
            title="Put laundry on",
            group_name="Chores",
            due_at=_offset_iso(minutes=50),
            important=False,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=15,
        ),
        TaskCreate(
            title="Take bins out",
            group_name="Chores",
            due_at=_tomorrow_at(7, 30),
            important=False,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=15,
        ),
        # Group 3 — Assignments (2 upcoming tasks, snooze_count=0)
        TaskCreate(
            title="Review lecture slides",
            group_name="Assignments",
            due_at=_offset_iso(minutes=150),
            important=True,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=30,
        ),
        TaskCreate(
            title="Submit lab report draft",
            group_name="Assignments",
            due_at=_tomorrow_at(17, 0),
            important=True,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=60,
        ),
        # Group 4 — Personal (2 upcoming tasks, snooze_count=0)
        TaskCreate(
            title="Take vitamin D",
            group_name="Personal",
            due_at=_offset_iso(minutes=45),
            important=False,
            roast_level="gentle",
            snooze_count=0,
            first_nudge_minutes=15,
        ),
        TaskCreate(
            title="Book dentist check-up",
            group_name="Personal",
            due_at=_tomorrow_at(14, 0),
            important=False,
            roast_level="medium",
            snooze_count=0,
            first_nudge_minutes=30,
        ),
    ]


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


def contains_tamil_script(text: str | None) -> bool:
    return bool(text and _TAMIL_RE.search(text))


def scrub_ui_text(text: str | None) -> str | None:
    """Remove Tamil Unicode and repeated ellipses; return None if empty or punctuation-only."""
    if not text:
        return None
    cleaned = _TAMIL_RE.sub(" ", text)
    cleaned = _MULTI_ELLIPSIS_RE.sub("...", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    cleaned = re.sub(r"^[\s·•|:;,\-–—]+|[\s·•|:;,\-–—]+$", "", cleaned).strip()
    if not cleaned or not _ALNUM_RE.search(cleaned):
        return None
    return cleaned


def extract_rescheduled_to(action_taken: str | None) -> str | None:
    if not action_taken:
        return None
    match = _VOICE_RESCHEDULE_ISO_RE.match(action_taken.strip())
    if not match:
        return None
    candidate = match.group(1).strip()
    return candidate if parse_iso(candidate) is not None else None


def is_gentle_outcome(
    event_type: str,
    gentle_mode: bool,
    excuse_bucket: str | None,
) -> bool:
    if event_type == "gentle_pivot" or excuse_bucket == "not_okay":
        return True
    return bool(gentle_mode and event_type in ("pause", "excuse_reply"))


def classify_task_tier(task: TaskRecord, now: datetime) -> int:
    """Return Section 6 priority tier (0=Carousel .. 4=Everything else).

    0: Open, non-muted, non-gentle-dismissed AND currently due/overdue (due_at <= now)
    1: Important and due within 24h
    2: Important, due later (or no due_at)
    3: Not important, due within 24h
    4: Everything else

    Rescheduled tasks whose due_at is in the future leave Tier 0 immediately even if
    snooze_count >= 3, retaining their snooze_count until due_at is reached again.
    """
    due_dt = parse_iso(task.due_at)
    is_due_now = due_dt is not None and due_dt <= now
    is_carousel_excluded = (
        task.status != "open"
        or task.carousel_state in ("muted", "gentle")
    )
    if not is_carousel_excluded and is_due_now:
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
                    completed_at TEXT,
                    last_pushed_at TEXT,
                    push_count INTEGER NOT NULL DEFAULT 0,
                    first_nudge_minutes INTEGER
                );

                CREATE TABLE IF NOT EXISTS outcome_events (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL,
                    task_title TEXT,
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

                CREATE TABLE IF NOT EXISTS push_subscriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    endpoint TEXT NOT NULL UNIQUE,
                    p256dh TEXT NOT NULL,
                    auth TEXT NOT NULL,
                    user_agent TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    last_success_at TEXT
                );

                CREATE TABLE IF NOT EXISTS push_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    pending_nudge_task_id TEXT,
                    pending_nudge_at TEXT,
                    demo_chase_enabled INTEGER NOT NULL DEFAULT 0
                );

                INSERT OR IGNORE INTO push_state (id, demo_chase_enabled)
                VALUES (1, 0);
                """
            )
            self._migrate_tasks_push_columns(conn)
            self._migrate_outcome_events_columns(conn)

    @staticmethod
    def _migrate_tasks_push_columns(conn: sqlite3.Connection) -> None:
        existing_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(tasks)").fetchall()
        }
        if "last_pushed_at" not in existing_cols:
            conn.execute("ALTER TABLE tasks ADD COLUMN last_pushed_at TEXT")
        if "push_count" not in existing_cols:
            conn.execute(
                "ALTER TABLE tasks ADD COLUMN push_count INTEGER NOT NULL DEFAULT 0"
            )
        if "first_nudge_minutes" not in existing_cols:
            conn.execute(
                "ALTER TABLE tasks ADD COLUMN first_nudge_minutes INTEGER"
            )

    @staticmethod
    def _migrate_outcome_events_columns(conn: sqlite3.Connection) -> None:
        existing_cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(outcome_events)").fetchall()
        }
        if "task_title" not in existing_cols:
            conn.execute("ALTER TABLE outcome_events ADD COLUMN task_title TEXT")
        conn.execute(
            """
            UPDATE outcome_events
            SET task_title = (
                SELECT title FROM tasks WHERE tasks.id = outcome_events.task_id
            )
            WHERE (task_title IS NULL OR TRIM(task_title) = '')
              AND EXISTS (
                SELECT 1 FROM tasks WHERE tasks.id = outcome_events.task_id
              )
            """
        )

    @staticmethod
    def _row_to_task(row: sqlite3.Row) -> TaskRecord:
        keys = set(row.keys())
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
            last_pushed_at=row["last_pushed_at"] if "last_pushed_at" in keys else None,
            push_count=int(row["push_count"]) if "push_count" in keys and row["push_count"] is not None else 0,
            first_nudge_minutes=(
                int(row["first_nudge_minutes"])
                if "first_nudge_minutes" in keys and row["first_nudge_minutes"] is not None
                else None
            ),
        )

    @staticmethod
    def _row_to_push_subscription(row: sqlite3.Row) -> PushSubscriptionRecord:
        return PushSubscriptionRecord(
            id=int(row["id"]),
            endpoint=row["endpoint"],
            p256dh=row["p256dh"],
            auth=row["auth"],
            user_agent=row["user_agent"] or "",
            created_at=row["created_at"],
            last_success_at=row["last_success_at"],
        )

    @staticmethod
    def _row_to_outcome(row: sqlite3.Row) -> OutcomeRecord:
        keys = set(row.keys())
        raw_title = row["task_title"] if "task_title" in keys else None
        action_taken = row["action_taken"]
        return OutcomeRecord(
            id=row["id"],
            task_id=row["task_id"],
            task_title=raw_title,
            event_type=row["event_type"],
            excuse_text=row["excuse_text"],
            excuse_bucket=row["excuse_bucket"],
            action_taken=action_taken,
            distress_score=row["distress_score"],
            gentle_mode=bool(row["gentle_mode"]),
            roast_level=row["roast_level"],
            created_at=row["created_at"],
            rescheduled_to=extract_rescheduled_to(action_taken),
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
                    smallest_step, notes, first_nudge_minutes,
                    created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, 'ask', NULL, ?, ?, ?, ?, NULL)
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
                    payload.first_nudge_minutes,
                    now_iso,
                    now_iso,
                ),
            )
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
        assert row is not None
        return self._row_to_task(row)

    def reset_demo_tasks(self, now: datetime | None = None) -> list[TaskRecord]:
        """Clear existing tasks and seed fresh real-time local-offset demo tasks."""
        with self._connect() as conn:
            conn.execute("DELETE FROM tasks")
        created = [self.create_task(item) for item in build_live_seed_tasks(now=now)]
        return sort_tasks_by_priority(created, now=now)

    def seed_tasks_if_empty(self, now: datetime | None = None) -> list[TaskRecord]:
        existing = self.list_tasks(ordered=True, now=now)
        if existing:
            return existing
        return self.reset_demo_tasks(now=now)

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
                "SELECT event_type, excuse_bucket, excuse_text, gentle_mode, created_at "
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
            if bucket == "not_okay" or bool(row["gentle_mode"]):
                continue
            if text and contains_tamil_script(text):
                continue
            label: str | None = None
            if bucket in _EXCUSE_BUCKET_LABELS:
                label = _EXCUSE_BUCKET_LABELS[bucket]
            elif text:
                label = scrub_ui_text(text)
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
        incoming_gentle = is_gentle_outcome(
            payload.event_type, payload.gentle_mode, payload.excuse_bucket
        )
        with self._connect() as conn:
            resolved_title = (payload.task_title or "").strip() or None
            if not resolved_title:
                task_row = conn.execute(
                    "SELECT title FROM tasks WHERE id = ?", (payload.task_id,)
                ).fetchone()
                if task_row is not None and task_row["title"]:
                    resolved_title = str(task_row["title"]).strip() or None

            # Deduplicate consecutive gentle/pause logs for the same task within 60s
            # using timezone-aware UTC timestamps so one gentle trigger never stacks two rows.
            if incoming_gentle:
                prev_row = conn.execute(
                    """
                    SELECT * FROM outcome_events
                    WHERE task_id = ?
                    ORDER BY created_at DESC, rowid DESC
                    LIMIT 1
                    """,
                    (payload.task_id,),
                ).fetchone()
                if prev_row is not None and is_gentle_outcome(
                    prev_row["event_type"],
                    bool(prev_row["gentle_mode"]),
                    prev_row["excuse_bucket"],
                ):
                    new_dt = parse_iso(ts)
                    prev_dt = parse_iso(prev_row["created_at"])
                    if (
                        new_dt is not None
                        and prev_dt is not None
                        and abs((new_dt - prev_dt).total_seconds())
                        <= _GENTLE_DEDUPE_WINDOW_SECONDS
                    ):
                        merged_event_type = (
                            "gentle_pivot"
                            if (
                                prev_row["event_type"] == "gentle_pivot"
                                or payload.event_type == "gentle_pivot"
                            )
                            else prev_row["event_type"]
                        )
                        merged_title = (
                            prev_row["task_title"] or resolved_title
                        )
                        prev_score = prev_row["distress_score"]
                        merged_score = (
                            max(prev_score, payload.distress_score)
                            if (
                                prev_score is not None
                                and payload.distress_score is not None
                            )
                            else (
                                payload.distress_score
                                if payload.distress_score is not None
                                else prev_score
                            )
                        )
                        merged_action = (
                            prev_row["action_taken"] or payload.action_taken
                        )
                        conn.execute(
                            """
                            UPDATE outcome_events
                            SET task_title = ?,
                                event_type = ?,
                                excuse_bucket = 'not_okay',
                                action_taken = ?,
                                distress_score = ?,
                                gentle_mode = 1,
                                roast_level = 0
                            WHERE id = ?
                            """,
                            (
                                merged_title,
                                merged_event_type,
                                merged_action,
                                merged_score,
                                prev_row["id"],
                            ),
                        )
                        updated_row = conn.execute(
                            "SELECT * FROM outcome_events WHERE id = ?",
                            (prev_row["id"],),
                        ).fetchone()
                        assert updated_row is not None
                        return self._row_to_outcome(updated_row)

            conn.execute(
                """
                INSERT INTO outcome_events (
                    id, task_id, task_title, event_type, excuse_text, excuse_bucket,
                    action_taken, distress_score, gentle_mode, roast_level, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    event_id,
                    payload.task_id,
                    resolved_title,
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

    def compute_insights(self, *, now: datetime | None = None) -> InsightsSummary:
        ref_now = now or utc_now()
        tasks = self.list_tasks(ordered=False)
        total_tasks = len(tasks)
        open_tasks = sum(1 for t in tasks if t.status == "open")
        completed_tasks = [t for t in tasks if t.status == "done"]
        done_tasks = len(completed_tasks)
        done_count = done_tasks
        first_try_count = sum(1 for t in completed_tasks if t.snooze_count == 0)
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

        # Voice reply breakdown + Repeat Excuse (filtering Tamil script before ranking)
        voice_done = 0
        voice_rescheduled = 0
        voice_excused = 0
        voice_gentle = 0
        recent_gentle_logged = False

        excuse_counts: Counter[str] = Counter()
        excuse_display: dict[str, str] = {}
        excuse_last_seen: dict[str, int] = {}

        for idx, ev in enumerate(events):
            action = (ev.action_taken or "").strip()
            gentle_ev = is_gentle_outcome(
                ev.event_type, ev.gentle_mode, ev.excuse_bucket
            )
            if gentle_ev:
                voice_gentle += 1
                ev_dt = parse_iso(ev.created_at)
                if ev_dt is not None:
                    age = ref_now - ev_dt
                    if timedelta(minutes=-5) <= age <= timedelta(hours=_GENTLE_ACTIVE_WINDOW_HOURS):
                        recent_gentle_logged = True
                continue

            if ev.event_type == "done" and action == "voice_reply_done":
                voice_done += 1
            elif ev.event_type == "reschedule" and action.startswith("voice_reschedule"):
                voice_rescheduled += 1
            elif ev.event_type == "excuse_reply":
                voice_excused += 1

            # Rank top_excuse from non-gentle excuse/reschedule entries, excluding Tamil before ranking
            if ev.event_type in ("excuse_reply", "reschedule"):
                raw_text = (ev.excuse_text or "").strip()
                candidate: str | None = None
                if raw_text:
                    if contains_tamil_script(raw_text):
                        continue
                    candidate = scrub_ui_text(raw_text)
                    if candidate is None:
                        continue
                elif ev.event_type == "excuse_reply" and ev.excuse_bucket in _EXCUSE_BUCKET_LABELS:
                    candidate = _EXCUSE_BUCKET_LABELS[ev.excuse_bucket]

                if candidate:
                    norm_key = candidate.lower()
                    excuse_counts[norm_key] += 1
                    excuse_display[norm_key] = candidate
                    excuse_last_seen[norm_key] = idx

        top_excuse: str | None = None
        if excuse_counts:
            best_key = max(
                excuse_counts.keys(),
                key=lambda k: (excuse_counts[k], excuse_last_seen[k]),
            )
            top_excuse = scrub_ui_text(excuse_display[best_key])

        # Most dodged open task
        dodged_open = [t for t in tasks if t.status == "open" and t.snooze_count > 0]
        most_dodged_task: ReceiptBookOtherTask | None = None
        if dodged_open:
            best_dodged = max(
                dodged_open,
                key=lambda t: (t.snooze_count, t.updated_at),
            )
            most_dodged_task = ReceiptBookOtherTask(
                title=scrub_ui_text(best_dodged.title) or _FALLBACK_PAST_TITLE,
                snooze_count=best_dodged.snooze_count,
            )

        # Scope gentle_active strictly to current open/paused gentle cards or gentle logs in last 24h
        has_active_gentle_task = any(
            t.status in ("open", "paused") and t.carousel_state == "gentle"
            for t in tasks
        )
        gentle_active = has_active_gentle_task or recent_gentle_logged

        # Sanitize recent events for UI (zero Tamil Unicode, clean notes, snapshotted titles)
        task_title_by_id = {t.id: t.title for t in tasks}
        recent_events: list[OutcomeRecord] = []
        for ev in reversed(events[-25:]):
            raw_title = ev.task_title or task_title_by_id.get(ev.task_id)
            clean_title = scrub_ui_text(raw_title) or _FALLBACK_PAST_TITLE
            rescheduled_to = ev.rescheduled_to or extract_rescheduled_to(ev.action_taken)
            action = (ev.action_taken or "").strip()

            if is_gentle_outcome(ev.event_type, ev.gentle_mode, ev.excuse_bucket):
                clean_excuse = None
                note: str | None = _GENTLE_PAUSE_NOTE
            else:
                clean_excuse = scrub_ui_text(ev.excuse_text)
                if ev.event_type == "done":
                    note = (
                        "Completed by voice"
                        if action == "voice_reply_done"
                        else "Completed"
                    )
                elif ev.event_type == "step_done":
                    note = "Finished smallest step"
                elif ev.event_type == "reschedule":
                    if rescheduled_to:
                        note = None
                    elif action == "moved_to_tomorrow":
                        note = "Moved to tomorrow"
                    else:
                        note = clean_excuse or "Rescheduled"
                elif ev.event_type == "pause":
                    note = (
                        "Muted from carousel"
                        if action == "muted_from_carousel"
                        else "Paused"
                    )
                elif ev.event_type == "snooze":
                    note = clean_excuse
                else:
                    bucket_label = (
                        _EXCUSE_BUCKET_LABELS.get(ev.excuse_bucket)
                        if ev.excuse_bucket
                        else None
                    )
                    note = clean_excuse or bucket_label or "Voice reply"

            recent_events.append(
                ev.model_copy(
                    update={
                        "task_title": clean_title,
                        "excuse_text": clean_excuse,
                        "note": note,
                        "rescheduled_to": rescheduled_to,
                    }
                )
            )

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
            done_count=done_count,
            first_try_count=first_try_count,
            snooze_count=total_snoozes,
            voice_replies=InsightsVoiceReplies(
                done=voice_done,
                rescheduled=voice_rescheduled,
                excused=voice_excused,
                gentle=voice_gentle,
            ),
            top_excuse=top_excuse,
            most_dodged_task=most_dodged_task,
            gentle_active=gentle_active,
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

    # -- Web Push Subscriptions & Persistent Scheduler State ----------------

    def upsert_push_subscription(
        self,
        *,
        endpoint: str,
        p256dh: str,
        auth: str,
        user_agent: str = "",
    ) -> PushSubscriptionRecord:
        now_iso = to_iso(utc_now())
        cleaned_endpoint = endpoint.strip()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO push_subscriptions (
                    endpoint, p256dh, auth, user_agent, created_at, last_success_at
                ) VALUES (?, ?, ?, ?, ?, NULL)
                ON CONFLICT(endpoint) DO UPDATE SET
                    p256dh = excluded.p256dh,
                    auth = excluded.auth,
                    user_agent = excluded.user_agent
                """,
                (
                    cleaned_endpoint,
                    p256dh.strip(),
                    auth.strip(),
                    (user_agent or "").strip(),
                    now_iso,
                ),
            )
            row = conn.execute(
                "SELECT * FROM push_subscriptions WHERE endpoint = ?",
                (cleaned_endpoint,),
            ).fetchone()
        assert row is not None
        return self._row_to_push_subscription(row)

    def delete_push_subscription(self, endpoint: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute(
                "DELETE FROM push_subscriptions WHERE endpoint = ?",
                (endpoint.strip(),),
            )
        return cur.rowcount > 0

    def list_push_subscriptions(self) -> list[PushSubscriptionRecord]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM push_subscriptions ORDER BY id ASC"
            ).fetchall()
        return [self._row_to_push_subscription(r) for r in rows]

    def mark_push_subscription_success(
        self,
        endpoint: str,
        now_iso: str | None = None,
    ) -> None:
        ts = now_iso or to_iso(utc_now())
        with self._connect() as conn:
            conn.execute(
                "UPDATE push_subscriptions SET last_success_at = ? WHERE endpoint = ?",
                (ts, endpoint.strip()),
            )

    def set_pending_nudge(
        self,
        task_id: str | None,
        now_iso: str | None = None,
    ) -> None:
        ts = (now_iso or to_iso(utc_now())) if task_id else None
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE push_state
                SET pending_nudge_task_id = ?, pending_nudge_at = ?
                WHERE id = 1
                """,
                (task_id, ts),
            )

    def get_pending_nudge(
        self,
        *,
        max_age_minutes: int = 30,
        now: datetime | None = None,
    ) -> tuple[str | None, str | None]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT pending_nudge_task_id, pending_nudge_at FROM push_state WHERE id = 1"
            ).fetchone()
        if row is None:
            return (None, None)
        task_id = row["pending_nudge_task_id"]
        created_at = row["pending_nudge_at"]
        if not task_id or not created_at:
            return (None, None)

        created_dt = parse_iso(created_at)
        ref_now = now or utc_now()
        if created_dt is None:
            return (None, None)
        if (ref_now - created_dt) > timedelta(minutes=max_age_minutes):
            return (None, None)
        return (task_id, created_at)

    def clear_pending_nudge(self) -> None:
        self.set_pending_nudge(None)

    def get_demo_chase_enabled(self) -> bool:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT demo_chase_enabled FROM push_state WHERE id = 1"
            ).fetchone()
        if row is None:
            return False
        return bool(row["demo_chase_enabled"])

    def set_demo_chase_enabled(self, enabled: bool) -> bool:
        flag = 1 if enabled else 0
        with self._connect() as conn:
            conn.execute(
                "UPDATE push_state SET demo_chase_enabled = ? WHERE id = 1",
                (flag,),
            )
        return bool(flag)

    def mark_task_pushed(
        self,
        task_id: str,
        now_iso: str | None = None,
    ) -> TaskRecord | None:
        ts = now_iso or to_iso(utc_now())
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE tasks
                SET last_pushed_at = ?, push_count = COALESCE(push_count, 0) + 1
                WHERE id = ?
                """,
                (ts, task_id),
            )
            row = conn.execute(
                "SELECT * FROM tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
        return self._row_to_task(row) if row else None
