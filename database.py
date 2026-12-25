import os
import re
import sqlite3
from datetime import datetime, timedelta, timezone

from email_service import load_env_file

load_env_file()

DATABASE_URL = (os.environ.get("DATABASE_URL") or "").strip()
if DATABASE_URL.startswith("postgres://"):
    DATABASE_URL = "postgresql://" + DATABASE_URL[len("postgres://"):]

IS_POSTGRES = DATABASE_URL.startswith("postgresql://")

_PG_DRIVER = None
_PG_POOL = None
if IS_POSTGRES:
    try:
        import psycopg
        from psycopg.rows import dict_row
        _PG_DRIVER = "psycopg3"
        try:
            from psycopg_pool import ConnectionPool
            _PG_POOL = ConnectionPool(DATABASE_URL, min_size=1, max_size=15, open=True)
        except Exception:
            _PG_POOL = None
    except ImportError:
        try:
            import psycopg2
            import psycopg2.extras
            _PG_DRIVER = "psycopg2"
        except ImportError:
            print("[YAQIN DB] PostgreSQL driver topilmadi, SQLite ishlatiladi.")
            IS_POSTGRES = False

DB_PATH = "tanishuv.db" if os.path.exists("tanishuv.db") else "yaqin.db"
ADMIN_EMAIL = (os.environ.get("ADMIN_EMAIL") or "omadjon936@gmail.com").strip().lower()

_AUTO_ID_TABLES = {
    "users", "posts", "post_comments", "stories",
    "messages", "notifications", "reports", "otp_codes"
}

_UPSERT_MAP = {
    "profile_visits": (
        "(profile_id, visitor_id)",
        "visited_at = EXCLUDED.visited_at"
    ),
    "likes": (
        "(liker_id, liked_id)",
        "is_super = EXCLUDED.is_super, created_at = EXCLUDED.created_at"
    ),
    "message_reactions": (
        "(message_id, user_id)",
        "emoji = EXCLUDED.emoji, created_at = EXCLUDED.created_at"
    ),
}


def _translate_sql_for_pg(sql: str):
    """SQLite uslubidagi ? va INSERT OR ... so'rovlarini PostgreSQL ga moslashtiradi."""
    s = sql.strip()
    need_returning_id = False

    if re.match(r"(?i)^INSERT\s+OR\s+IGNORE\s+INTO\s+", s):
        s = re.sub(r"(?i)^INSERT\s+OR\s+IGNORE\s+INTO\s+", "INSERT INTO ", s, count=1)
        s = s.rstrip(";") + " ON CONFLICT DO NOTHING"
    elif re.match(r"(?i)^INSERT\s+OR\s+REPLACE\s+INTO\s+(\w+)", s):
        m = re.match(r"(?i)^INSERT\s+OR\s+REPLACE\s+INTO\s+(\w+)", s)
        tbl = m.group(1).lower()
        s = re.sub(r"(?i)^INSERT\s+OR\s+REPLACE\s+INTO\s+", "INSERT INTO ", s, count=1)
        if tbl in _UPSERT_MAP:
            conflict_cols, update_set = _UPSERT_MAP[tbl]
            s = s.rstrip(";") + f" ON CONFLICT {conflict_cols} DO UPDATE SET {update_set}"
        else:
            s = s.rstrip(";") + " ON CONFLICT DO NOTHING"
    else:
        m = re.match(r"(?i)^INSERT\s+INTO\s+(\w+)", s)
        if m and m.group(1).lower() in _AUTO_ID_TABLES and "RETURNING" not in s.upper():
            s = s.rstrip(";") + " RETURNING id"
            need_returning_id = True

    s = s.replace("?", "%s")
    return s, need_returning_id


class _PGCursorWrapper:
    def __init__(self, cur, lastrowid=None):
        self._cur = cur
        self.lastrowid = lastrowid
        self.rowcount = cur.rowcount

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()

    def close(self):
        self._cur.close()


class _PGConnectionWrapper:
    def __init__(self, raw_conn, from_pool=False):
        self._conn = raw_conn
        self._from_pool = from_pool

    def execute(self, sql, params=None):
        pg_sql, need_id = _translate_sql_for_pg(sql)
        if _PG_DRIVER == "psycopg3":
            cur = self._conn.cursor(row_factory=dict_row)
        else:
            cur = self._conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor)
        cur.execute(pg_sql, tuple(params) if params is not None else None)
        last_id = None
        if need_id:
            row = cur.fetchone()
            if row:
                last_id = row["id"]
        return _PGCursorWrapper(cur, lastrowid=last_id)

    def cursor(self):
        return self

    def commit(self):
        self._conn.commit()

    def rollback(self):
        self._conn.rollback()

    def close(self):
        if self._from_pool and _PG_POOL is not None:
            try:
                _PG_POOL.putconn(self._conn)
                return
            except Exception:
                pass
        self._conn.close()


def get_db():
    if IS_POSTGRES:
        if _PG_POOL is not None:
            return _PGConnectionWrapper(_PG_POOL.getconn(), from_pool=True)
        if _PG_DRIVER == "psycopg3":
            raw = psycopg.connect(DATABASE_URL)
        else:
            raw = psycopg2.connect(DATABASE_URL)
        return _PGConnectionWrapper(raw, from_pool=False)

    conn = sqlite3.connect(DB_PATH, timeout=15, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA cache_size = -8000")
    return conn


def _ensure_column_sqlite(cur, table, col_name, col_def):
    existing = {row[1] for row in cur.execute(f"PRAGMA table_info({table})").fetchall()}
    if col_name not in existing:
        cur.execute(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_def}")


def _ensure_column_pg(conn, table, col_name, col_def):
    row = conn.execute(
        """SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = %s AND column_name = %s""",
        (table, col_name)
    ).fetchone()
    if not row:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_def}")


def _relax_old_sqlite_users_checks(conn):
    row = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").fetchone()
    if not row or not row["sql"]:
        return
    ddl = row["sql"]
    if "CHECK(gender IN ('erkak', 'ayol'))" not in ddl and "CHECK(age >= 18" not in ddl:
        return

    new_ddl = ddl.replace("CHECK(age >= 18 AND age <= 99)", "CHECK(age >= 0 AND age <= 99)")
    new_ddl = new_ddl.replace("CHECK(gender IN ('erkak', 'ayol'))", "CHECK(gender IN ('', 'erkak', 'ayol'))")
    if new_ddl == ddl:
        return

    cols = [r[1] for r in conn.execute("PRAGMA table_info(users)").fetchall()]
    cols_csv = ", ".join(cols)
    conn.execute("PRAGMA foreign_keys = OFF")
    conn.execute("ALTER TABLE users RENAME TO users_old_mig")
    conn.execute(new_ddl)
    conn.execute(f"INSERT INTO users ({cols_csv}) SELECT {cols_csv} FROM users_old_mig")
    conn.execute("DROP TABLE users_old_mig")
    conn.commit()
    conn.execute("PRAGMA foreign_keys = ON")


def init_db():
    conn = get_db()
    pk = "SERIAL PRIMARY KEY" if IS_POSTGRES else "INTEGER PRIMARY KEY AUTOINCREMENT"

    if not IS_POSTGRES:
        try:
            conn.execute("PRAGMA journal_mode = WAL")
        except Exception:
            pass
        _relax_old_sqlite_users_checks(conn)

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS users (
            id {pk},
            email TEXT UNIQUE NOT NULL,
            username TEXT DEFAULT '',
            password_hash TEXT NOT NULL,
            full_name TEXT NOT NULL,
            age INTEGER NOT NULL DEFAULT 0 CHECK(age >= 0 AND age <= 99),
            gender TEXT NOT NULL DEFAULT '' CHECK(gender IN ('', 'erkak', 'ayol')),
            region TEXT NOT NULL DEFAULT '',
            goal TEXT DEFAULT 'Suhbat va do''stlik',
            interests TEXT DEFAULT '',
            bio TEXT DEFAULT '',
            note_text TEXT DEFAULT '',
            note_updated_at TEXT DEFAULT '',
            avatar_color TEXT DEFAULT '#3b82f6',
            avatar_url TEXT DEFAULT '',
            profile_completed INTEGER NOT NULL DEFAULT 0,
            hide_online INTEGER NOT NULL DEFAULT 0,
            only_matches_can_msg INTEGER NOT NULL DEFAULT 0,
            is_paused INTEGER NOT NULL DEFAULT 0,
            hide_like_counts INTEGER NOT NULL DEFAULT 0,
            ghost_visit INTEGER NOT NULL DEFAULT 0,
            call_privacy TEXT NOT NULL DEFAULT 'everyone',
            email_verified INTEGER NOT NULL DEFAULT 1,
            otp_login_enabled INTEGER NOT NULL DEFAULT 1,
            app_passcode_hash TEXT DEFAULT '',
            app_lock_timeout INTEGER NOT NULL DEFAULT 5,
            status_badge TEXT NOT NULL DEFAULT '',
            presence_status TEXT NOT NULL DEFAULT 'online',
            ringtone TEXT NOT NULL DEFAULT 'iphone',
            sound_volume INTEGER NOT NULL DEFAULT 85,
            sound_enabled INTEGER NOT NULL DEFAULT 1,
            theme TEXT NOT NULL DEFAULT 'dark',
            is_verified INTEGER NOT NULL DEFAULT 0,
            verify_status TEXT NOT NULL DEFAULT 'none',
            verify_photo_url TEXT DEFAULT '',
            is_admin INTEGER NOT NULL DEFAULT 0,
            is_banned INTEGER NOT NULL DEFAULT 0,
            accepted_terms INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            last_seen TEXT NOT NULL
        )
    """)

    ensure_col = _ensure_column_pg if IS_POSTGRES else _ensure_column_sqlite
    user_migrations = [
        ("username", "TEXT DEFAULT ''"),
        ("goal", "TEXT DEFAULT 'Suhbat va do''stlik'"),
        ("note_text", "TEXT DEFAULT ''"),
        ("note_updated_at", "TEXT DEFAULT ''"),
        ("avatar_url", "TEXT DEFAULT ''"),
        ("profile_completed", "INTEGER NOT NULL DEFAULT 1"),
        ("hide_online", "INTEGER NOT NULL DEFAULT 0"),
        ("only_matches_can_msg", "INTEGER NOT NULL DEFAULT 0"),
        ("is_paused", "INTEGER NOT NULL DEFAULT 0"),
        ("hide_like_counts", "INTEGER NOT NULL DEFAULT 0"),
        ("ghost_visit", "INTEGER NOT NULL DEFAULT 0"),
        ("call_privacy", "TEXT NOT NULL DEFAULT 'everyone'"),
        ("email_verified", "INTEGER NOT NULL DEFAULT 1"),
        ("otp_login_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("app_passcode_hash", "TEXT DEFAULT ''"),
        ("app_lock_timeout", "INTEGER NOT NULL DEFAULT 5"),
        ("status_badge", "TEXT NOT NULL DEFAULT ''"),
        ("presence_status", "TEXT NOT NULL DEFAULT 'online'"),
        ("ringtone", "TEXT NOT NULL DEFAULT 'iphone'"),
        ("sound_volume", "INTEGER NOT NULL DEFAULT 85"),
        ("sound_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("theme", "TEXT NOT NULL DEFAULT 'dark'"),
        ("is_verified", "INTEGER NOT NULL DEFAULT 0"),
        ("verify_status", "TEXT NOT NULL DEFAULT 'none'"),
        ("verify_photo_url", "TEXT DEFAULT ''"),
        ("is_admin", "INTEGER NOT NULL DEFAULT 0"),
        ("is_banned", "INTEGER NOT NULL DEFAULT 0"),
    ]
    for col, cdef in user_migrations:
        ensure_col(conn, "users", col, cdef)

    empty_un = conn.execute("SELECT id, full_name FROM users WHERE username IS NULL OR username = ''").fetchall()
    for row in empty_un:
        base = "".join(ch for ch in (row["full_name"] or "user").lower() if ch.isalnum()) or "user"
        conn.execute("UPDATE users SET username = ? WHERE id = ?", (f"{base}_{row['id']}", row["id"]))

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS posts (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            post_type TEXT NOT NULL DEFAULT 'post' CHECK(post_type IN ('post', 'reel')),
            media_url TEXT NOT NULL,
            media_kind TEXT NOT NULL DEFAULT 'image' CHECK(media_kind IN ('image', 'video')),
            caption TEXT DEFAULT '',
            location TEXT DEFAULT '',
            hide_likes INTEGER NOT NULL DEFAULT 0,
            allow_download INTEGER NOT NULL DEFAULT 1,
            comments_disabled INTEGER NOT NULL DEFAULT 0,
            is_pinned INTEGER NOT NULL DEFAULT 0,
            views_count INTEGER NOT NULL DEFAULT 0,
            shares_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
    """)
    for col, cdef in [
        ("allow_download", "INTEGER NOT NULL DEFAULT 1"),
        ("comments_disabled", "INTEGER NOT NULL DEFAULT 0"),
        ("is_pinned", "INTEGER NOT NULL DEFAULT 0"),
        ("shares_count", "INTEGER NOT NULL DEFAULT 0"),
    ]:
        ensure_col(conn, "posts", col, cdef)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS post_likes (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, post_id)
        )
    """)

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS post_comments (
            id {pk},
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS post_saves (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, post_id)
        )
    """)

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS stories (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            media_url TEXT DEFAULT '',
            media_kind TEXT NOT NULL DEFAULT 'text' CHECK(media_kind IN ('image', 'video', 'text')),
            text_content TEXT DEFAULT '',
            bg_gradient TEXT DEFAULT 'linear-gradient(135deg, #3b82f6, #6366f1)',
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS story_views (
            story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
            viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            viewed_at TEXT NOT NULL,
            PRIMARY KEY (story_id, viewer_id)
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS profile_visits (
            profile_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            visitor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            visited_at TEXT NOT NULL,
            PRIMARY KEY (profile_id, visitor_id)
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS follows (
            follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            following_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY (follower_id, following_id)
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS likes (
            liker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            liked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            is_super INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            PRIMARY KEY (liker_id, liked_id)
        )
    """)
    ensure_col(conn, "likes", "is_super", "INTEGER NOT NULL DEFAULT 0")

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS messages (
            id {pk},
            sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL DEFAULT '',
            image_url TEXT DEFAULT '',
            audio_url TEXT DEFAULT '',
            shared_post_id INTEGER DEFAULT NULL,
            reply_to_id INTEGER DEFAULT NULL,
            forwarded_from_name TEXT DEFAULT '',
            is_edited INTEGER NOT NULL DEFAULT 0,
            is_read INTEGER NOT NULL DEFAULT 0,
            is_deleted INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
    """)
    for col, cdef in [
        ("image_url", "TEXT DEFAULT ''"),
        ("audio_url", "TEXT DEFAULT ''"),
        ("shared_post_id", "INTEGER DEFAULT NULL"),
        ("reply_to_id", "INTEGER DEFAULT NULL"),
        ("forwarded_from_name", "TEXT DEFAULT ''"),
        ("is_edited", "INTEGER NOT NULL DEFAULT 0"),
        ("is_deleted", "INTEGER NOT NULL DEFAULT 0"),
    ]:
        ensure_col(conn, "messages", col, cdef)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS message_reactions (
            message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            emoji TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (message_id, user_id)
        )
    """)

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS notifications (
            id {pk},
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            notif_type TEXT NOT NULL,
            target_id INTEGER DEFAULT NULL,
            text TEXT NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
    """)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS blocks (
            blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            PRIMARY KEY (blocker_id, blocked_id)
        )
    """)

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS reports (
            id {pk},
            reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            reported_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            reason TEXT NOT NULL,
            details TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open',
            created_at TEXT NOT NULL
        )
    """)
    ensure_col(conn, "reports", "status", "TEXT NOT NULL DEFAULT 'open'")

    conn.execute(f"""
        CREATE TABLE IF NOT EXISTS otp_codes (
            id {pk},
            email TEXT NOT NULL,
            purpose TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            payload_json TEXT DEFAULT '',
            attempts INTEGER NOT NULL DEFAULT 0,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    """)

    conn.execute("CREATE INDEX IF NOT EXISTS idx_otp_email ON otp_codes(email, purpose, expires_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, created_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_pair_id ON messages(sender_id, receiver_id, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_rev_id ON messages(receiver_id, sender_id, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_receiver ON messages(receiver_id, is_read)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_posts_type ON posts(post_type, created_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, is_pinned, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_post_likes_post ON post_likes(post_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_post_comments_post ON post_comments(post_id, id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_post_saves_user ON post_saves(user_id, created_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_follows_following ON follows(following_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_likes_liked ON likes(liked_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_users_discover ON users(is_banned, is_paused, last_seen)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_stories_exp ON stories(expires_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read)")

    if ADMIN_EMAIL:
        conn.execute("UPDATE users SET is_admin = 1 WHERE LOWER(email) = ?", (ADMIN_EMAIL,))
        conn.execute("UPDATE users SET is_admin = 0 WHERE LOWER(email) != ? AND is_admin = 1", (ADMIN_EMAIL,))

    conn.commit()
    conn.close()


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def future_iso(hours=24):
    return (datetime.now(timezone.utc) + timedelta(hours=hours)).strftime("%Y-%m-%d %H:%M:%S")


def future_minutes_iso(minutes=5):
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).strftime("%Y-%m-%d %H:%M:%S")


def past_iso(hours=24):
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).strftime("%Y-%m-%d %H:%M:%S")
