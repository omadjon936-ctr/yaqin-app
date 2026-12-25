import hmac
import json
import os
import random
import re
import secrets
import threading
import time
from collections import defaultdict, deque
from functools import wraps
from flask import (
    Flask, render_template, request, jsonify, session,
    redirect, url_for, send_from_directory, send_file, abort, g, has_request_context
)
from flask_socketio import SocketIO, emit, join_room, disconnect
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import generate_password_hash, check_password_hash
from database import get_db as _open_db, init_db, now_iso, future_iso, future_minutes_iso, past_iso, IS_POSTGRES, ADMIN_EMAIL
from email_service import send_otp_email, is_smtp_configured, mask_email
from storage_service import (
    save_media_bytes, delete_media_url, is_cloudinary_configured, make_cloudinary_download_url
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_AVATAR_DIR = os.path.join(BASE_DIR, "static", "uploads", "avatars")
UPLOAD_CHAT_DIR = os.path.join(BASE_DIR, "static", "uploads", "chat")
UPLOAD_AUDIO_DIR = os.path.join(BASE_DIR, "static", "uploads", "audio")
UPLOAD_POSTS_DIR = os.path.join(BASE_DIR, "static", "uploads", "posts")
UPLOAD_STORIES_DIR = os.path.join(BASE_DIR, "static", "uploads", "stories")
UPLOAD_VERIFY_DIR = os.path.join(BASE_DIR, "static", "uploads", "verify")

for _d in (UPLOAD_AVATAR_DIR, UPLOAD_CHAT_DIR, UPLOAD_AUDIO_DIR, UPLOAD_POSTS_DIR, UPLOAD_STORIES_DIR, UPLOAD_VERIFY_DIR):
    os.makedirs(_d, exist_ok=True)

MAX_IMAGE_BYTES = 10 * 1024 * 1024    # 10 MB
MAX_VIDEO_BYTES = 45 * 1024 * 1024    # 45 MB
MAX_AUDIO_BYTES = 8 * 1024 * 1024     # 8 MB

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
_env_secret = (os.environ.get("SECRET_KEY") or "").strip()
if not _env_secret:
    print("[YAQIN XAVFSIZLIK] OGOHLANTIRISH: SECRET_KEY .env faylida o'rnatilmagan! Production uchun kuchli kalit kiriting.")
app.config["SECRET_KEY"] = _env_secret or "yaqin-uz-v4-super-secret-2026"
app.config["MAX_CONTENT_LENGTH"] = 50 * 1024 * 1024
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
if (os.environ.get("SESSION_COOKIE_SECURE") or "").strip().lower() in ("1", "true", "yes") or bool(os.environ.get("RENDER")):
    app.config["SESSION_COOKIE_SECURE"] = True

_raw_cors = (os.environ.get("CORS_ORIGINS") or "").strip()
_cors_origins = [o.strip() for o in _raw_cors.split(",") if o.strip()] if _raw_cors else None
socketio = SocketIO(app, cors_allowed_origins=_cors_origins, async_mode="threading")

init_db()

online_users = {}   # {user_id: set(socket_ids)}
sid_to_user = {}    # {socket_id: user_id}
active_calls = {}   # {user_id: {'peer_id': int, 'call_type': str, 'caller_id': int, 'answered_at': float|None}}
rate_buckets = defaultdict(deque)
recent_chat_uploads = {}  # {url_path: (user_id, expires_at)}
_state_lock = threading.Lock()
_rate_prune_ts = 0.0

AVATAR_COLORS = [
    "#3b82f6", "#0891b2", "#10b981", "#f59e0b",
    "#ef4444", "#8b5cf6", "#ec4899", "#2563eb"
]

REGIONS = [
    "Toshkent shahri", "Toshkent viloyati", "Samarqand", "Buxoro",
    "Andijon", "Farg'ona", "Namangan", "Qashqadaryo", "Surxondaryo",
    "Xorazm", "Navoiy", "Jizzax", "Sirdaryo", "Qoraqalpog'iston"
]

STORY_GRADIENTS = [
    "linear-gradient(135deg, #3b82f6, #6366f1)",
    "linear-gradient(135deg, #ec4899, #f59e0b)",
    "linear-gradient(135deg, #10b981, #06b6d4)",
    "linear-gradient(135deg, #1e293b, #4f46e5)",
    "linear-gradient(135deg, #dc2626, #db2777)"
]

ALLOWED_REACTIONS = {"❤️", "😂", "🔥", "👍", "😮", "😢"}
ALLOWED_BADGES = {"", "check_gold", "diamond", "star", "fire", "crown", "bolt", "heart", "music", "work", "moon"}
ALLOWED_PRESENCE = {"online", "busy", "dnd", "hidden"}
ALLOWED_RINGTONES = {"iphone", "marimba", "telegram"}


def _normalize_gender(val):
    g_val = (val or "").strip().lower()
    if g_val in ("male", "erkak"):
        return "erkak"
    if g_val in ("female", "ayol"):
        return "ayol"
    return ""


class _ReqDBProxy:
    """HTTP so'rov davomida bitta DB ulanishini qayta ishlatadi; close() teardown da bajariladi."""
    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql, params=None):
        return self._conn.execute(sql, params) if params is not None else self._conn.execute(sql)

    def cursor(self):
        return self._conn.cursor()

    def commit(self):
        return self._conn.commit()

    def rollback(self):
        return self._conn.rollback()

    def close(self):
        pass


def get_db():
    if has_request_context():
        conn = getattr(g, "_req_db", None)
        if conn is None:
            conn = _open_db()
            g._req_db = conn
        return _ReqDBProxy(conn)
    return _open_db()


@app.teardown_appcontext
def close_req_db(exc):
    conn = g.pop("_req_db", None)
    if conn is not None:
        if exc is not None:
            try:
                conn.rollback()
            except Exception:
                pass
        try:
            conn.close()
        except Exception:
            pass


def _compute_asset_version():
    mt = 0
    for rel in ("static/css/style.css", "static/js/app.js"):
        p = os.path.join(BASE_DIR, rel.replace("/", os.sep))
        try:
            mt = max(mt, int(os.path.getmtime(p)))
        except OSError:
            pass
    return str(mt or 1)


def get_csrf_token():
    token = session.get("csrf_token")
    if not token:
        token = secrets.token_hex(32)
        session["csrf_token"] = token
    return token


def _allow_dev_otp():
    flag = (os.environ.get("ALLOW_DEV_OTP") or "").strip().lower()
    if flag in ("1", "true", "yes"):
        return True
    if flag in ("0", "false", "no"):
        return False
    if IS_POSTGRES or os.environ.get("RENDER") or (os.environ.get("FLASK_ENV") or "").strip().lower() == "production":
        return False
    return True


@app.context_processor
def inject_security_context():
    return {"csrf_token": get_csrf_token(), "asset_v": _compute_asset_version()}


@app.before_request
def security_before_request():
    path = request.path or ""

    if path.startswith("/static/uploads/verify/") or path.startswith("/static/uploads/chat/") or path.startswith("/static/uploads/audio/"):
        uid = session.get("user_id")
        if not uid:
            abort(403)
        conn = get_db()
        me = conn.execute("SELECT id, email, is_admin, is_banned, verify_photo_url FROM users WHERE id = ?", (uid,)).fetchone()
        if not me or me["is_banned"]:
            conn.close()
            abort(403)
        me_is_admin = bool(me["is_admin"]) and is_admin_email(me["email"])

        if path.startswith("/static/uploads/verify/"):
            allowed = me_is_admin or (me["verify_photo_url"] == path)
            conn.close()
            if not allowed:
                abort(403)
            return

        if session.get("screen_locked"):
            conn.close()
            abort(423)
        with _state_lock:
            rec_entry = recent_chat_uploads.get(path)
        if rec_entry and rec_entry[0] == uid and rec_entry[1] > time.time():
            conn.close()
            return
        if me_is_admin:
            conn.close()
            return
        col = "image_url" if path.startswith("/static/uploads/chat/") else "audio_url"
        row = conn.execute(
            f"SELECT 1 FROM messages WHERE {col} = ? AND (sender_id = ? OR receiver_id = ?) LIMIT 1",
            (path, uid, uid)
        ).fetchone()
        conn.close()
        if not row:
            abort(403)
        return

    if path.startswith("/api/") and request.method in ("POST", "PUT", "DELETE", "PATCH"):
        expected = session.get("csrf_token") or ""
        provided = (request.headers.get("X-CSRF-Token") or "").strip()
        if not expected or not provided or not hmac.compare_digest(expected, provided):
            return jsonify({"error": "Xavfsizlik tokeni (CSRF) noto'g'ri yoki eskirgan. Sahifani yangilang."}), 403


def check_rate_limit(key, max_hits, window_seconds):
    global _rate_prune_ts
    now = time.time()
    with _state_lock:
        if now - _rate_prune_ts > 300:
            _rate_prune_ts = now
            stale = [k for k, dq in rate_buckets.items() if not dq or now - dq[-1] > 600]
            for k in stale:
                rate_buckets.pop(k, None)
        q = rate_buckets[key]
        while q and now - q[0] > window_seconds:
            q.popleft()
        if len(q) >= max_hits:
            return False
        q.append(now)
        return True


def detect_media_kind_and_ext(data: bytes, filename: str = ""):
    if data.startswith(b"\xff\xd8\xff"):
        return "image", ".jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image", ".png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image", ".gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image", ".webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        ext_low = os.path.splitext(filename.lower())[1]
        if ext_low == ".m4a":
            return "audio", ".m4a"
        if ext_low == ".mov":
            return "video", ".mov"
        return "video", ".mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        ext_low = os.path.splitext(filename.lower())[1]
        if "audio" in filename.lower() or ext_low in (".weba", ".oga"):
            return "audio", ".webm"
        return "video", ".webm"
    if data.startswith(b"OggS"):
        return "audio", ".ogg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio", ".wav"
    if data.startswith(b"ID3") or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return "audio", ".mp3"
    return None, None


def save_uploaded_media(file_storage, target_dir, url_prefix, allowed_kinds=("image",), max_bytes=MAX_IMAGE_BYTES):
    if not file_storage or not file_storage.filename:
        return None, None, "Fayl tanlanmagan."
    raw = file_storage.read(max_bytes + 1)
    if len(raw) == 0:
        return None, None, "Bo'sh fayl yuklandi."
    if len(raw) > max_bytes:
        mb = max_bytes // (1024 * 1024)
        return None, None, f"Fayl hajmi {mb} MB dan oshmasligi kerak."

    kind, ext = detect_media_kind_and_ext(raw, file_storage.filename)
    if allowed_kinds == ("audio",) and kind == "video" and ext == ".webm":
        kind = "audio"
    if kind not in allowed_kinds or not ext:
        return None, None, "Fayl formati qo'llab-quvvatlanmaydi."

    folder_name = os.path.basename(target_dir) or "media"
    saved_url, err = save_media_bytes(raw, ext, kind, folder_name, target_dir, url_prefix)
    if err:
        return None, None, err
    return saved_url, kind, None


def remove_local_upload(url_path):
    delete_media_url(url_path)


def is_socket_online(user_id):
    with _state_lock:
        return user_id in online_users and len(online_users[user_id]) > 0


def visible_online_count(conn):
    with _state_lock:
        active_ids = [uid for uid, sids in online_users.items() if sids]
    if not active_ids:
        return 0
    placeholders = ",".join("?" for _ in active_ids)
    row = conn.execute(
        f"SELECT COUNT(*) AS cnt FROM users WHERE id IN ({placeholders}) AND is_banned = 0 AND hide_online = 0",
        active_ids
    ).fetchone()
    return row["cnt"] if row else 0


def get_current_user(conn):
    uid = session.get("user_id")
    if not uid:
        return None
    return conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()


def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if "user_id" not in session:
            if request.path.startswith("/api/"):
                return jsonify({"error": "Avtorizatsiya talab qilinadi"}), 401
            return redirect(url_for("auth_page"))
        if session.get("screen_locked") and request.path.startswith("/api/") and request.path not in ("/api/passcode/unlock", "/api/logout"):
            return jsonify({"error": "Ilova ekrani PIN-kod bilan qulflangan.", "screen_locked": True}), 423
        conn = get_db()
        user = conn.execute("SELECT id, is_banned FROM users WHERE id = ?", (session["user_id"],)).fetchone()
        conn.close()
        if not user or user["is_banned"]:
            session.clear()
            if request.path.startswith("/api/"):
                return jsonify({"error": "Akkauntingiz bloklangan yoki mavjud emas."}), 403
            return redirect(url_for("auth_page"))
        return f(*args, **kwargs)
    return wrapper


def is_admin_email(email: str) -> bool:
    return bool(ADMIN_EMAIL) and (email or "").strip().lower() == ADMIN_EMAIL


def admin_required(f):
    @wraps(f)
    @login_required
    def wrapper(*args, **kwargs):
        conn = get_db()
        user = conn.execute("SELECT email, is_admin FROM users WHERE id = ?", (session["user_id"],)).fetchone()
        conn.close()
        if not user or not user["is_admin"] or not is_admin_email(user["email"]):
            return jsonify({"error": "Admin huquqi talab qilinadi."}), 403
        return f(*args, **kwargs)
    return wrapper


def is_blocked_between(conn, user_a, user_b):
    row = conn.execute(
        """SELECT 1 FROM blocks
           WHERE (blocker_id = ? AND blocked_id = ?)
              OR (blocker_id = ? AND blocked_id = ?)""",
        (user_a, user_b, user_b, user_a)
    ).fetchone()
    return row is not None


def create_notification(conn, user_id, actor_id, notif_type, text, target_id=None):
    if user_id == actor_id:
        return
    now = now_iso()
    cur = conn.execute(
        """INSERT INTO notifications (user_id, actor_id, notif_type, target_id, text, is_read, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)""",
        (user_id, actor_id, notif_type, target_id, text, now)
    )
    conn.commit()
    actor = conn.execute("SELECT full_name, avatar_url, avatar_color, is_verified FROM users WHERE id = ?", (actor_id,)).fetchone()
    socketio.emit("new_notification", {
        "id": cur.lastrowid,
        "notif_type": notif_type,
        "target_id": target_id,
        "text": text,
        "actor_id": actor_id,
        "actor_name": actor["full_name"] if actor else "",
        "actor_avatar": (actor["avatar_url"] or "") if actor else "",
        "actor_color": actor["avatar_color"] if actor else "#3b82f6",
        "created_at": now
    }, room=f"user_{user_id}")


def serialize_user(row, viewer_id=None, include_private=False, following_set=None):
    uid = row["id"]
    is_self = (viewer_id == uid)
    hide_online = bool(row["hide_online"])
    real_online = is_socket_online(uid)

    raw_gender = row["gender"] or ""
    gender_label = "Male" if raw_gender == "erkak" else ("Female" if raw_gender == "ayol" else "")

    data = {
        "id": uid,
        "username": row["username"] or f"user_{uid}",
        "full_name": row["full_name"],
        "age": row["age"],
        "gender": raw_gender,
        "gender_label": gender_label,
        "region": row["region"],
        "interests": row["interests"] or "",
        "bio": row["bio"] or "",
        "avatar_color": row["avatar_color"],
        "avatar_url": row["avatar_url"] or "",
        "is_verified": bool(row["is_verified"]),
        "status_badge": (row["status_badge"] or "") if "status_badge" in row.keys() else "",
        "presence_status": ("hidden" if (hide_online and not is_self) else ((row["presence_status"] or "online") if "presence_status" in row.keys() else "online")),
        "online": real_online if (is_self or not hide_online) else False,
        "status_hidden": hide_online and not is_self,
        "last_seen": row["last_seen"] if (is_self or not hide_online) else "",
    }

    if following_set is not None:
        data["is_following"] = uid in following_set

    if include_private:
        call_priv = "nobody" if row["call_privacy"] == "nobody" else "everyone"
        data.update({
            "email": row["email"],
            "hide_online": bool(row["hide_online"]),
            "is_paused": bool(row["is_paused"]),
            "hide_like_counts": bool(row["hide_like_counts"]),
            "call_privacy": call_priv,
            "otp_login_enabled": bool(row["otp_login_enabled"]),
            "has_app_passcode": bool(row["app_passcode_hash"]),
            "app_lock_timeout": int(row["app_lock_timeout"]) if row["app_lock_timeout"] is not None else 5,
            "screen_locked": bool(row["app_passcode_hash"]) and bool(session.get("screen_locked")),
            "profile_completed": bool(row["profile_completed"]),
            "smtp_configured": is_smtp_configured(),
            "cloud_storage": is_cloudinary_configured(),
            "cloud_db": IS_POSTGRES,
            "ringtone": (row["ringtone"] or "iphone") if "ringtone" in row.keys() else "iphone",
            "sound_volume": int(row["sound_volume"]) if ("sound_volume" in row.keys() and row["sound_volume"] is not None) else 85,
            "sound_enabled": bool(row["sound_enabled"]),
            "theme": row["theme"] or "dark",
            "verify_status": row["verify_status"] or "none",
            "is_admin": bool(row["is_admin"]) and is_admin_email(row["email"]),
        })
    return data


def broadcast_status(user_id, online_flag, last_seen, force_hide=False):
    conn = get_db()
    user = conn.execute("SELECT hide_online, presence_status, status_badge FROM users WHERE id = ?", (user_id,)).fetchone()
    total = visible_online_count(conn)
    conn.close()

    hidden = force_hide or (bool(user["hide_online"]) if user else False)
    p_status = "hidden" if hidden else ((user["presence_status"] or "online") if user else "online")
    badge = (user["status_badge"] or "") if user else ""
    socketio.emit("user_status", {
        "user_id": user_id,
        "online": False if hidden else online_flag,
        "status_hidden": hidden,
        "presence_status": p_status,
        "status_badge": badge,
        "last_seen": "" if hidden else last_seen,
        "online_total": total
    })


def get_shared_posts_batch(conn, post_ids):
    unique_ids = sorted({int(pid) for pid in post_ids if pid})
    if not unique_ids:
        return {}
    ph = ",".join("?" for _ in unique_ids)
    rows = conn.execute(f"""
        SELECT p.id, p.post_type, p.media_url, p.media_kind, p.caption,
               u.id AS author_id, u.full_name AS author_name, u.username AS author_username,
               u.avatar_url AS author_avatar, u.avatar_color AS author_color, u.is_verified AS author_verified, u.status_badge AS author_badge
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE p.id IN ({ph}) AND u.is_banned = 0
    """, unique_ids).fetchall()
    result = {}
    for r in rows:
        d = dict(r)
        d["author_verified"] = bool(d["author_verified"])
        result[r["id"]] = d
    return result


def get_shared_post_preview(conn, post_id):
    if not post_id:
        return None
    found = get_shared_posts_batch(conn, [post_id]).get(post_id)
    return found if found else {"deleted": True}


# -------------------- PWA VA SAHIFALAR --------------------

@app.route("/sw.js")
def service_worker():
    return send_from_directory(os.path.join(BASE_DIR, "static"), "sw.js", mimetype="application/javascript")


@app.route("/manifest.json")
def manifest_file():
    return send_from_directory(os.path.join(BASE_DIR, "static"), "manifest.json", mimetype="application/manifest+json")


@app.route("/health")
def health_check():
    return jsonify({
        "status": "ok",
        "db": "postgres" if IS_POSTGRES else "sqlite",
        "storage": "cloudinary" if is_cloudinary_configured() else "local",
        "smtp": is_smtp_configured()
    })


@app.route("/api/rtc-config")
@login_required
def api_rtc_config():
    ice_servers = [
        {"urls": "stun:stun.l.google.com:19302"},
        {"urls": "stun:stun1.l.google.com:19302"},
        {"urls": "stun:stun2.l.google.com:19302"},
        {"urls": "stun:stun3.l.google.com:19302"},
    ]
    turn_url = (os.environ.get("TURN_URL") or "").strip()
    if turn_url:
        turn_entry = {"urls": turn_url}
        t_user = (os.environ.get("TURN_USERNAME") or "").strip()
        t_cred = (os.environ.get("TURN_CREDENTIAL") or "").strip()
        if t_user:
            turn_entry["username"] = t_user
        if t_cred:
            turn_entry["credential"] = t_cred
        ice_servers.append(turn_entry)
    return jsonify({"iceServers": ice_servers})


@app.route("/")
def index():
    if "user_id" not in session:
        return redirect(url_for("auth_page"))
    conn = get_db()
    me = get_current_user(conn)
    conn.close()
    if not me or me["is_banned"]:
        session.clear()
        return redirect(url_for("auth_page"))
    return render_template(
        "index.html",
        me=serialize_user(me, viewer_id=me["id"], include_private=True),
        regions=REGIONS,
        story_gradients=STORY_GRADIENTS
    )


@app.route("/auth")
def auth_page():
    if "user_id" in session:
        return redirect(url_for("index"))
    return render_template("auth.html", regions=REGIONS, smtp_configured=is_smtp_configured())


# -------------------- AUTH API (GMAIL OTP + PAROL) --------------------

def _issue_otp(conn, email, purpose, payload_dict=None):
    code = f"{secrets.randbelow(900000) + 100000}"
    now = now_iso()
    exp = future_minutes_iso(5)
    payload_str = json.dumps(payload_dict, ensure_ascii=False) if payload_dict is not None else ""

    conn.execute("DELETE FROM otp_codes WHERE email = ? AND purpose = ?", (email, purpose))
    conn.execute(
        """INSERT INTO otp_codes (email, purpose, code_hash, payload_json, attempts, expires_at, created_at)
           VALUES (?, ?, ?, ?, 0, ?, ?)""",
        (email, purpose, generate_password_hash(code), payload_str, exp, now)
    )
    conn.commit()
    ok, mode, detail = send_otp_email(email, code, purpose=purpose)
    return ok, mode, detail


def _verify_otp(conn, email, purpose, code):
    row = conn.execute(
        "SELECT * FROM otp_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1",
        (email, purpose)
    ).fetchone()
    if not row:
        return False, None, "Tasdiqlash kodi topilmadi. Yangi kod so'rang."
    if row["expires_at"] < now_iso():
        conn.execute("DELETE FROM otp_codes WHERE id = ?", (row["id"],))
        conn.commit()
        return False, None, "Kodning amal qilish muddati (5 daqiqa) tugagan. Qayta yuboring."
    if row["attempts"] >= 5:
        conn.execute("DELETE FROM otp_codes WHERE id = ?", (row["id"],))
        conn.commit()
        return False, None, "Juda ko'p noto'g'ri urinish. Yangi kod so'rang."

    if not check_password_hash(row["code_hash"], code):
        conn.execute("UPDATE otp_codes SET attempts = attempts + 1 WHERE id = ?", (row["id"],))
        conn.commit()
        left = max(0, 4 - row["attempts"])
        return False, None, f"Kod noto'g'ri. Qolgan urinishlar: {left}"

    payload = {}
    if row["payload_json"]:
        try:
            payload = json.loads(row["payload_json"])
        except Exception:
            payload = {}
    conn.execute("DELETE FROM otp_codes WHERE id = ?", (row["id"],))
    conn.commit()
    return True, payload, None


@app.route("/api/register", methods=["POST"])
def api_register():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"reg:{ip}", 10, 60):
        return jsonify({"error": "Juda ko'p urinish. 1 daqiqadan keyin qayta urinib ko'ring."}), 429

    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    password = data.get("password") or ""
    full_name = (data.get("full_name") or "").strip()
    raw_username = (data.get("username") or "").strip().lower().lstrip("@")
    gender = _normalize_gender(data.get("gender"))
    region = (data.get("region") or "").strip()
    interests = (data.get("interests") or "").strip()[:200]
    bio = (data.get("bio") or "").strip()[:300]
    accepted_terms = bool(data.get("accepted_terms"))

    try:
        age = int(data.get("age") or 0)
    except (ValueError, TypeError):
        age = 0

    if len(full_name) < 2 or len(full_name) > 50:
        return jsonify({"error": "Ism 2 dan 50 tagacha belgidan iborat bo'lishi kerak."}), 400
    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return jsonify({"error": "To'g'ri Gmail/email manzil kiriting."}), 400
    if len(password) < 6:
        return jsonify({"error": "Parol kamida 6 ta belgidan iborat bo'lishi kerak."}), 400
    if not accepted_terms:
        return jsonify({"error": "18 yoshga to'lganingiz va shartlarga roziligingizni tasdiqlang."}), 400

    if age != 0 and (age < 18 or age > 99):
        return jsonify({"error": "Yosh 18 dan 99 gacha bo'lishi kerak."}), 400
    if region and region not in REGIONS:
        region = ""

    conn = get_db()
    if conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone():
        conn.close()
        return jsonify({"error": "Bu email allaqachon ro'yxatdan o'tgan."}), 409

    clean_un = re.sub(r"[^a-z0-9._]", "", raw_username)[:24]
    if clean_un and conn.execute("SELECT id FROM users WHERE username = ?", (clean_un,)).fetchone():
        conn.close()
        return jsonify({"error": "Bu username band. Boshqasini tanlang."}), 409

    profile_completed = 1 if (age >= 18 and gender in ("erkak", "ayol") and region in REGIONS) else 0

    payload = {
        "email": email,
        "username": clean_un,
        "password_hash": generate_password_hash(password),
        "full_name": full_name,
        "age": age,
        "gender": gender,
        "region": region,
        "interests": interests,
        "bio": bio,
        "profile_completed": profile_completed
    }
    ok, mode, detail = _issue_otp(conn, email, "register", payload)
    conn.close()
    if not ok:
        return jsonify({"error": detail or "Emailga kod yuborib bo'lmadi."}), 500
    if mode == "dev" and not _allow_dev_otp():
        return jsonify({"error": "Email (SMTP) xizmati sozlanmagan. Administrator bilan bog'laning."}), 503

    resp = {
        "ok": True,
        "requires_otp": True,
        "purpose": "register",
        "email": email,
        "masked_email": mask_email(email),
        "delivery": mode
    }
    if mode == "dev":
        resp["dev_code"] = detail
    return jsonify(resp), 200


@app.route("/api/register/verify-otp", methods=["POST"])
def api_register_verify_otp():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"reg_ver:{ip}", 15, 300):
        return jsonify({"error": "Juda ko'p urinish. Biroz kuting."}), 429

    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    code = re.sub(r"\D", "", str(data.get("code") or ""))

    if len(code) != 6:
        return jsonify({"error": "6 xonali tasdiqlash kodini to'liq kiriting."}), 400

    conn = get_db()
    ok, p, err = _verify_otp(conn, email, "register", code)
    if not ok:
        conn.close()
        return jsonify({"error": err}), 400

    if conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone():
        conn.close()
        return jsonify({"error": "Bu email allaqachon ro'yxatdan o'tgan."}), 409

    clean_un = p.get("username") or ""
    if clean_un and conn.execute("SELECT id FROM users WHERE username = ?", (clean_un,)).fetchone():
        clean_un = ""

    is_admin = 1 if is_admin_email(email) else 0
    now = now_iso()
    avatar_color = random.choice(AVATAR_COLORS)
    prof_comp = int(p.get("profile_completed") or 0)

    cur = conn.execute(
        """INSERT INTO users
           (email, username, password_hash, full_name, age, gender, region, interests, bio,
            avatar_color, profile_completed, email_verified, otp_login_enabled, is_admin, accepted_terms, created_at, last_seen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1, ?, ?)""",
        (
            email, clean_un, p["password_hash"], p["full_name"], p["age"], p["gender"],
            p["region"], p["interests"], p["bio"], avatar_color, prof_comp, is_admin, now, now
        )
    )
    user_id = cur.lastrowid
    if not clean_un:
        base = "".join(ch for ch in p["full_name"].lower() if ch.isalnum()) or "user"
        conn.execute("UPDATE users SET username = ? WHERE id = ?", (f"{base}_{user_id}", user_id))
    conn.commit()
    conn.close()

    session["user_id"] = user_id
    session["screen_locked"] = False
    return jsonify({"ok": True, "user_id": user_id}), 201


@app.route("/api/login", methods=["POST"])
def api_login():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"login:{ip}", 15, 60):
        return jsonify({"error": "Juda ko'p urinish. Biroz kuting."}), 429

    data = request.get_json(silent=True) or {}
    login_id = (data.get("email") or "").strip().lower().lstrip("@")
    password = data.get("password") or ""

    conn = get_db()
    user = conn.execute("SELECT * FROM users WHERE email = ? OR username = ?", (login_id, login_id)).fetchone()
    if not user or not check_password_hash(user["password_hash"], password):
        conn.close()
        return jsonify({"error": "Email/username yoki parol noto'g'ri."}), 401
    if user["is_banned"]:
        conn.close()
        return jsonify({"error": "Ushbu akkaunt qoidabuzarlik sababli bloklangan."}), 403

    if user["otp_login_enabled"]:
        ok, mode, detail = _issue_otp(conn, user["email"], "login", {"user_id": user["id"]})
        conn.close()
        if not ok:
            return jsonify({"error": detail or "Gmailga kod yuborib bo'lmadi."}), 500
        if mode == "dev" and not _allow_dev_otp():
            return jsonify({"error": "Email (SMTP) xizmati sozlanmagan. Administrator bilan bog'laning."}), 503
        resp = {
            "ok": True,
            "requires_otp": True,
            "purpose": "login",
            "email": user["email"],
            "masked_email": mask_email(user["email"]),
            "delivery": mode
        }
        if mode == "dev":
            resp["dev_code"] = detail
        return jsonify(resp)

    conn.execute("UPDATE users SET last_seen = ?, is_admin = ? WHERE id = ?", (now_iso(), 1 if is_admin_email(user["email"]) else 0, user["id"]))
    conn.commit()
    conn.close()
    session["user_id"] = user["id"]
    session["screen_locked"] = False
    return jsonify({"ok": True, "requires_otp": False})


@app.route("/api/login/otp-request", methods=["POST"])
def api_login_otp_request():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"otp_req:{ip}", 10, 60):
        return jsonify({"error": "Juda ko'p so'rov. 1 daqiqa kuting."}), 429

    data = request.get_json(silent=True) or {}
    login_id = (data.get("email") or "").strip().lower().lstrip("@")
    if not login_id:
        return jsonify({"error": "Gmail manzilingiz yoki @username kiriting."}), 400

    conn = get_db()
    user = conn.execute("SELECT * FROM users WHERE email = ? OR username = ?", (login_id, login_id)).fetchone()
    if not user:
        conn.close()
        return jsonify({"error": "Bu email bilan ro'yxatdan o'tilgan akkaunt topilmadi."}), 404
    if user["is_banned"]:
        conn.close()
        return jsonify({"error": "Ushbu akkaunt bloklangan."}), 403

    ok, mode, detail = _issue_otp(conn, user["email"], "login", {"user_id": user["id"]})
    conn.close()
    if not ok:
        return jsonify({"error": detail or "Gmailga kod yuborib bo'lmadi."}), 500
    if mode == "dev" and not _allow_dev_otp():
        return jsonify({"error": "Email (SMTP) xizmati sozlanmagan. Administrator bilan bog'laning."}), 503

    resp = {
        "ok": True,
        "requires_otp": True,
        "purpose": "login",
        "email": user["email"],
        "masked_email": mask_email(user["email"]),
        "delivery": mode
    }
    if mode == "dev":
        resp["dev_code"] = detail
    return jsonify(resp)


@app.route("/api/login/verify-otp", methods=["POST"])
def api_login_verify_otp():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"login_ver:{ip}", 15, 300):
        return jsonify({"error": "Juda ko'p urinish. Biroz kuting."}), 429

    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    code = re.sub(r"\D", "", str(data.get("code") or ""))

    if len(code) != 6:
        return jsonify({"error": "6 xonali kodni to'liq kiriting."}), 400

    conn = get_db()
    ok, _, err = _verify_otp(conn, email, "login", code)
    if not ok:
        conn.close()
        return jsonify({"error": err}), 400

    user = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if not user or user["is_banned"]:
        conn.close()
        return jsonify({"error": "Akkaunt topilmadi yoki bloklangan."}), 403

    conn.execute("UPDATE users SET last_seen = ?, email_verified = 1, is_admin = ? WHERE id = ?", (now_iso(), 1 if is_admin_email(user["email"]) else 0, user["id"]))
    conn.commit()
    conn.close()

    session["user_id"] = user["id"]
    session["screen_locked"] = False
    return jsonify({"ok": True})


@app.route("/api/otp/resend", methods=["POST"])
def api_otp_resend():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"otp_resend:{ip}", 6, 60):
        return jsonify({"error": "Biroz kuting va keyin qayta yuboring."}), 429

    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    purpose = (data.get("purpose") or "login").strip().lower()
    if purpose not in ("login", "register", "reset") or not email:
        return jsonify({"error": "Noto'g'ri so'rov."}), 400

    conn = get_db()
    prev = conn.execute(
        "SELECT payload_json FROM otp_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1",
        (email, purpose)
    ).fetchone()
    payload = None
    if prev and prev["payload_json"]:
        try:
            payload = json.loads(prev["payload_json"])
        except Exception:
            payload = None

    if purpose == "register" and not payload:
        conn.close()
        return jsonify({"error": "Ro'yxatdan o'tish ma'lumotlari eskirgan. Qaytadan to'ldiring."}), 400
    if purpose in ("login", "reset"):
        u = conn.execute("SELECT id, is_banned FROM users WHERE email = ?", (email,)).fetchone()
        if not u or u["is_banned"]:
            conn.close()
            return jsonify({"error": "Bu email bilan faol akkaunt topilmadi."}), 404

    ok, mode, detail = _issue_otp(conn, email, purpose, payload)
    conn.close()
    if not ok:
        return jsonify({"error": detail or "Kod yuborilmadi."}), 500
    if mode == "dev" and not _allow_dev_otp():
        return jsonify({"error": "Email (SMTP) xizmati sozlanmagan. Administrator bilan bog'laning."}), 503

    resp = {"ok": True, "delivery": mode, "masked_email": mask_email(email)}
    if mode == "dev":
        resp["dev_code"] = detail
    return jsonify(resp)


@app.route("/api/password-reset/send-otp", methods=["POST"])
def api_password_reset_send():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"reset:{ip}", 6, 60):
        return jsonify({"error": "Juda ko'p urinish. Biroz kuting."}), 429

    data = request.get_json(silent=True) or {}
    login_id = (data.get("email") or "").strip().lower().lstrip("@")
    conn = get_db()
    user = conn.execute("SELECT id, email, is_banned FROM users WHERE email = ? OR username = ?", (login_id, login_id)).fetchone()
    if not user or user["is_banned"]:
        conn.close()
        return jsonify({"error": "Bu email bilan akkaunt topilmadi."}), 404

    ok, mode, detail = _issue_otp(conn, user["email"], "reset", {"user_id": user["id"]})
    conn.close()
    if not ok:
        return jsonify({"error": detail or "Gmailga kod yuborib bo'lmadi."}), 500
    if mode == "dev" and not _allow_dev_otp():
        return jsonify({"error": "Email (SMTP) xizmati sozlanmagan. Administrator bilan bog'laning."}), 503

    resp = {"ok": True, "email": user["email"], "masked_email": mask_email(user["email"]), "delivery": mode}
    if mode == "dev":
        resp["dev_code"] = detail
    return jsonify(resp)


@app.route("/api/password-reset/verify", methods=["POST"])
def api_password_reset_verify():
    ip = request.remote_addr or "local"
    if not check_rate_limit(f"reset_ver:{ip}", 15, 300):
        return jsonify({"error": "Juda ko'p urinish. Biroz kuting."}), 429

    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip().lower()
    code = re.sub(r"\D", "", str(data.get("code") or ""))
    new_pw = data.get("new_password") or ""

    if len(code) != 6:
        return jsonify({"error": "6 xonali kodni kiriting."}), 400
    if len(new_pw) < 6:
        return jsonify({"error": "Yangi parol kamida 6 belgidan iborat bo'lishi kerak."}), 400

    conn = get_db()
    ok, _, err = _verify_otp(conn, email, "reset", code)
    if not ok:
        conn.close()
        return jsonify({"error": err}), 400

    conn.execute("UPDATE users SET password_hash = ? WHERE email = ?", (generate_password_hash(new_pw), email))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/logout", methods=["POST"])
@login_required
def api_logout():
    uid = session.pop("user_id", None)
    session.pop("screen_locked", None)
    if uid:
        _cleanup_active_call(uid, reason="ended")
        with _state_lock:
            was_in = online_users.pop(uid, None)
        if was_in is not None:
            broadcast_status(uid, False, now_iso())
    return jsonify({"ok": True})


# -------------------- ILOVA EKRANI PAROLI (PASSCODE LOCK) --------------------

@app.route("/api/passcode/set", methods=["POST"])
@login_required
def api_passcode_set():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    current_pin = re.sub(r"\D", "", str(data.get("current_passcode") or ""))
    new_pin = re.sub(r"\D", "", str(data.get("new_passcode") or ""))
    try:
        timeout = int(data.get("timeout", 5))
    except (ValueError, TypeError):
        timeout = 5
    if timeout not in (0, 1, 5, 15, 60):
        timeout = 5

    if len(new_pin) != 4:
        return jsonify({"error": "Ekran paroli aniq 4 ta raqamdan iborat bo'lishi kerak."}), 400

    conn = get_db()
    user = conn.execute("SELECT app_passcode_hash FROM users WHERE id = ?", (uid,)).fetchone()
    if user["app_passcode_hash"]:
        if not current_pin or not check_password_hash(user["app_passcode_hash"], current_pin):
            conn.close()
            return jsonify({"error": "Joriy 4 xonali PIN-kod noto'g'ri."}), 400

    conn.execute(
        "UPDATE users SET app_passcode_hash = ?, app_lock_timeout = ? WHERE id = ?",
        (generate_password_hash(new_pin), timeout, uid)
    )
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    session["screen_locked"] = False
    return jsonify({"ok": True, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/passcode/remove", methods=["POST"])
@login_required
def api_passcode_remove():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    current_pin = re.sub(r"\D", "", str(data.get("current_passcode") or ""))
    account_pw = data.get("account_password") or ""

    conn = get_db()
    user = conn.execute("SELECT app_passcode_hash, password_hash FROM users WHERE id = ?", (uid,)).fetchone()
    if not user["app_passcode_hash"]:
        conn.close()
        return jsonify({"ok": True})

    valid = (current_pin and check_password_hash(user["app_passcode_hash"], current_pin)) or (
        account_pw and check_password_hash(user["password_hash"], account_pw)
    )
    if not valid:
        conn.close()
        return jsonify({"error": "Joriy PIN-kod noto'g'ri."}), 400

    conn.execute("UPDATE users SET app_passcode_hash = '' WHERE id = ?", (uid,))
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    session["screen_locked"] = False
    return jsonify({"ok": True, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/passcode/lock", methods=["POST"])
@login_required
def api_passcode_lock():
    uid = session["user_id"]
    conn = get_db()
    user = conn.execute("SELECT app_passcode_hash FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    if not user or not user["app_passcode_hash"]:
        return jsonify({"error": "Avval Sozlamalardan ekran parolini o'rnating."}), 400
    session["screen_locked"] = True
    return jsonify({"ok": True})


@app.route("/api/passcode/unlock", methods=["POST"])
@login_required
def api_passcode_unlock():
    uid = session["user_id"]
    if not check_rate_limit(f"unlock:{uid}", 12, 300):
        return jsonify({"error": "Juda ko'p noto'g'ri urinish. 5 daqiqa kuting yoki tizimdan chiqib qayta kiring."}), 429

    data = request.get_json(silent=True) or {}
    pin = re.sub(r"\D", "", str(data.get("passcode") or ""))
    if len(pin) != 4:
        return jsonify({"error": "4 xonali PIN-kodni kiriting."}), 400

    conn = get_db()
    user = conn.execute("SELECT app_passcode_hash FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    if not user or not user["app_passcode_hash"]:
        session["screen_locked"] = False
        return jsonify({"ok": True})

    if not check_password_hash(user["app_passcode_hash"], pin):
        return jsonify({"error": "PIN-kod noto'g'ri!"}), 401

    session["screen_locked"] = False
    return jsonify({"ok": True})


# -------------------- PROFIL VA SOZLAMALAR --------------------

@app.route("/api/profile/<int:target_id>")
@login_required
def api_user_profile(target_id):
    uid = session["user_id"]
    conn = get_db()
    if target_id != uid and is_blocked_between(conn, uid, target_id):
        conn.close()
        return jsonify({"error": "Profil ko'rinmaydi."}), 403

    user = conn.execute("SELECT * FROM users WHERE id = ? AND is_banned = 0", (target_id,)).fetchone()
    if not user:
        conn.close()
        return jsonify({"error": "Foydalanuvchi topilmadi."}), 404

    following_set = {r["following_id"] for r in conn.execute("SELECT following_id FROM follows WHERE follower_id = ?", (uid,)).fetchall()}
    followers_count = conn.execute("SELECT COUNT(*) AS c FROM follows WHERE following_id = ?", (target_id,)).fetchone()["c"]
    following_count = conn.execute("SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?", (target_id,)).fetchone()["c"]

    posts_rows = conn.execute("""
        SELECT p.*,
               (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
               (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id) AS comments_count,
               EXISTS(SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = ?) AS is_liked,
               EXISTS(SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ?) AS is_saved
        FROM posts p
        WHERE p.user_id = ?
        ORDER BY p.is_pinned DESC, p.id DESC
        LIMIT 80
    """, (uid, uid, target_id)).fetchall()

    saved_posts = []
    if target_id == uid:
        saved_rows = conn.execute("""
            SELECT p.*, u.full_name, u.username, u.avatar_url, u.avatar_color, u.is_verified,
                   (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
                   (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id) AS comments_count,
                   EXISTS(SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = ?) AS is_liked,
                   1 AS is_saved
            FROM post_saves ps
            JOIN posts p ON p.id = ps.post_id
            JOIN users u ON u.id = p.user_id
            WHERE ps.user_id = ? AND u.is_banned = 0
            ORDER BY ps.created_at DESC
            LIMIT 60
        """, (uid, uid)).fetchall()
        saved_posts = [dict(r) for r in saved_rows]

    has_active_story = conn.execute(
        "SELECT 1 FROM stories WHERE user_id = ? AND expires_at > ? LIMIT 1",
        (target_id, now_iso())
    ).fetchone() is not None
    conn.close()

    profile = serialize_user(user, viewer_id=uid, include_private=(target_id == uid), following_set=following_set)
    profile["followers_count"] = followers_count
    profile["following_count"] = following_count
    profile["posts_count"] = len(posts_rows)
    profile["has_story"] = has_active_story

    all_posts = [dict(r) for r in posts_rows]
    return jsonify({
        "profile": profile,
        "posts": [p for p in all_posts if p["post_type"] == "post"],
        "reels": [p for p in all_posts if p["post_type"] == "reel"],
        "saved": saved_posts
    })


@app.route("/api/follow/<int:target_id>", methods=["POST"])
@login_required
def api_toggle_follow(target_id):
    uid = session["user_id"]
    if uid == target_id:
        return jsonify({"error": "O'zingizga obuna bo'la olmaysiz."}), 400
    conn = get_db()
    if is_blocked_between(conn, uid, target_id):
        conn.close()
        return jsonify({"error": "Foydalanuvchi bloklangan."}), 403

    existing = conn.execute("SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?", (uid, target_id)).fetchone()
    if existing:
        conn.execute("DELETE FROM follows WHERE follower_id = ? AND following_id = ?", (uid, target_id))
        conn.commit()
        following = False
    else:
        conn.execute("INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)", (uid, target_id, now_iso()))
        conn.commit()
        following = True
        me = conn.execute("SELECT full_name FROM users WHERE id = ?", (uid,)).fetchone()
        create_notification(conn, target_id, uid, "follow", f"{me['full_name']} sizga obuna bo'ldi", uid)

    followers_count = conn.execute("SELECT COUNT(*) AS c FROM follows WHERE following_id = ?", (target_id,)).fetchone()["c"]
    conn.close()
    return jsonify({"ok": True, "following": following, "followers_count": followers_count})


@app.route("/api/profile", methods=["PUT"])
@login_required
def api_update_profile():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    conn = get_db()
    current = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()

    full_name = (data.get("full_name") if "full_name" in data else current["full_name"] or "").strip()
    raw_un = data.get("username") if "username" in data else (current["username"] or "")
    username = re.sub(r"[^a-z0-9._]", "", (raw_un or "").strip().lower().lstrip("@"))[:24]
    region = (data.get("region") if "region" in data else (current["region"] or "")).strip()
    gender = _normalize_gender(data.get("gender") if "gender" in data else (current["gender"] or ""))
    interests = (data.get("interests") if "interests" in data else (current["interests"] or "")).strip()[:200]
    bio = (data.get("bio") if "bio" in data else (current["bio"] or "")).strip()[:300]
    try:
        age = int(data.get("age") if "age" in data else (current["age"] or 0))
    except (ValueError, TypeError):
        age = 0

    if len(full_name) < 2 or len(full_name) > 50:
        conn.close()
        return jsonify({"error": "Ism 2–50 belgi oralig'ida bo'lishi kerak."}), 400
    if len(username) < 3:
        conn.close()
        return jsonify({"error": "Username kamida 3 ta belgi bo'lishi kerak."}), 400
    if age < 18 or age > 99:
        conn.close()
        return jsonify({"error": "Yosh 18 dan 99 gacha bo'lishi kerak."}), 400
    if gender not in ("erkak", "ayol"):
        conn.close()
        return jsonify({"error": "Gender (Male / Female) tanlang."}), 400
    if region not in REGIONS:
        conn.close()
        return jsonify({"error": "Hududni ro'yxatdan tanlang."}), 400

    if conn.execute("SELECT id FROM users WHERE username = ? AND id != ?", (username, uid)).fetchone():
        conn.close()
        return jsonify({"error": "Bu username band."}), 409

    conn.execute(
        """UPDATE users
           SET full_name = ?, username = ?, age = ?, gender = ?, region = ?,
               interests = ?, bio = ?, profile_completed = 1
           WHERE id = ?""",
        (full_name, username, age, gender, region, interests, bio, uid)
    )
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    return jsonify({"ok": True, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/profile/avatar", methods=["POST"])
@login_required
def api_upload_avatar():
    uid = session["user_id"]
    url, _, err = save_uploaded_media(request.files.get("avatar"), UPLOAD_AVATAR_DIR, "/static/uploads/avatars", ("image",), MAX_IMAGE_BYTES)
    if err:
        return jsonify({"error": err}), 400
    conn = get_db()
    old = conn.execute("SELECT avatar_url FROM users WHERE id = ?", (uid,)).fetchone()
    if old and old["avatar_url"]:
        remove_local_upload(old["avatar_url"])
    conn.execute("UPDATE users SET avatar_url = ? WHERE id = ?", (url, uid))
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    return jsonify({"ok": True, "avatar_url": url, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/profile/avatar", methods=["DELETE"])
@login_required
def api_delete_avatar():
    uid = session["user_id"]
    conn = get_db()
    old = conn.execute("SELECT avatar_url FROM users WHERE id = ?", (uid,)).fetchone()
    if old and old["avatar_url"]:
        remove_local_upload(old["avatar_url"])
    conn.execute("UPDATE users SET avatar_url = '' WHERE id = ?", (uid,))
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()
    return jsonify({"ok": True, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/profile/verify", methods=["POST"])
@login_required
def api_request_verify():
    uid = session["user_id"]
    url, _, err = save_uploaded_media(request.files.get("selfie"), UPLOAD_VERIFY_DIR, "/static/uploads/verify", ("image",), MAX_IMAGE_BYTES)
    if err:
        return jsonify({"error": err}), 400
    conn = get_db()
    old = conn.execute("SELECT verify_photo_url FROM users WHERE id = ?", (uid,)).fetchone()
    if old and old["verify_photo_url"]:
        remove_local_upload(old["verify_photo_url"])
    conn.execute("UPDATE users SET verify_status = 'pending', verify_photo_url = ? WHERE id = ?", (url, uid))
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "verify_status": "pending"})


@app.route("/api/settings", methods=["PUT"])
@login_required
def api_update_settings():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}

    conn = get_db()
    cur_u = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()

    hide_online = (1 if data.get("hide_online") else 0) if "hide_online" in data else int(cur_u["hide_online"])
    is_paused = (1 if data.get("is_paused") else 0) if "is_paused" in data else int(cur_u["is_paused"])
    hide_like_counts = (1 if data.get("hide_like_counts") else 0) if "hide_like_counts" in data else int(cur_u["hide_like_counts"])
    raw_call_priv = data.get("call_privacy")
    if raw_call_priv in ("everyone", "nobody"):
        call_privacy = raw_call_priv
    else:
        call_privacy = "nobody" if cur_u["call_privacy"] == "nobody" else "everyone"
    otp_login_enabled = (1 if data.get("otp_login_enabled") else 0) if "otp_login_enabled" in data else int(cur_u["otp_login_enabled"])

    try:
        app_lock_timeout = int(data.get("app_lock_timeout", cur_u["app_lock_timeout"] or 5))
    except (ValueError, TypeError):
        app_lock_timeout = 5
    if app_lock_timeout not in (0, 1, 5, 15, 60):
        app_lock_timeout = 5

    status_badge = data.get("status_badge") if ("status_badge" in data and data.get("status_badge") in ALLOWED_BADGES) else (cur_u["status_badge"] or "")
    presence_status = data.get("presence_status") if ("presence_status" in data and data.get("presence_status") in ALLOWED_PRESENCE) else (cur_u["presence_status"] or "online")
    if "presence_status" in data:
        hide_online = 1 if presence_status == "hidden" else 0
    elif "hide_online" in data:
        presence_status = "hidden" if hide_online else (presence_status if presence_status != "hidden" else "online")

    ringtone = data.get("ringtone") if ("ringtone" in data and data.get("ringtone") in ALLOWED_RINGTONES) else (cur_u["ringtone"] or "iphone")
    try:
        sound_volume = int(data.get("sound_volume", cur_u["sound_volume"] if cur_u["sound_volume"] is not None else 85))
    except (ValueError, TypeError):
        sound_volume = 85
    sound_volume = max(10, min(100, sound_volume))

    sound_enabled = (1 if data.get("sound_enabled") else 0) if "sound_enabled" in data else int(cur_u["sound_enabled"])
    theme = data.get("theme") if data.get("theme") in ("dark", "light") else (cur_u["theme"] or "dark")

    conn.execute(
        """UPDATE users
           SET hide_online = ?, only_matches_can_msg = 0, is_paused = ?, hide_like_counts = ?,
               call_privacy = ?, otp_login_enabled = ?, app_lock_timeout = ?,
               status_badge = ?, presence_status = ?,
               ringtone = ?, sound_volume = ?, sound_enabled = ?, theme = ?
           WHERE id = ?""",
        (hide_online, is_paused, hide_like_counts, call_privacy, otp_login_enabled,
         app_lock_timeout, status_badge, presence_status, ringtone, sound_volume, sound_enabled, theme, uid)
    )
    conn.commit()
    me = conn.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    conn.close()

    broadcast_status(uid, is_socket_online(uid), me["last_seen"], force_hide=bool(hide_online))
    return jsonify({"ok": True, "user": serialize_user(me, viewer_id=uid, include_private=True)})


@app.route("/api/account/password", methods=["POST"])
@login_required
def api_change_password():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    current_pw = data.get("current_password") or ""
    new_pw = data.get("new_password") or ""
    if len(new_pw) < 6:
        return jsonify({"error": "Yangi parol kamida 6 ta belgidan iborat bo'lishi kerak."}), 400
    conn = get_db()
    user = conn.execute("SELECT password_hash FROM users WHERE id = ?", (uid,)).fetchone()
    if not user or not check_password_hash(user["password_hash"], current_pw):
        conn.close()
        return jsonify({"error": "Joriy parol noto'g'ri."}), 400
    conn.execute("UPDATE users SET password_hash = ? WHERE id = ?", (generate_password_hash(new_pw), uid))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/account", methods=["DELETE"])
@login_required
def api_delete_account():
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    password = data.get("password") or ""
    conn = get_db()
    user = conn.execute("SELECT password_hash, avatar_url, verify_photo_url FROM users WHERE id = ?", (uid,)).fetchone()
    if not user or not check_password_hash(user["password_hash"], password):
        conn.close()
        return jsonify({"error": "Parol noto'g'ri."}), 400
    media_to_delete = []
    if user["avatar_url"]:
        media_to_delete.append(user["avatar_url"])
    if user["verify_photo_url"]:
        media_to_delete.append(user["verify_photo_url"])
    for r in conn.execute("SELECT media_url FROM posts WHERE user_id = ? AND media_url != ''", (uid,)).fetchall():
        media_to_delete.append(r["media_url"])
    for r in conn.execute("SELECT media_url FROM stories WHERE user_id = ? AND media_url != ''", (uid,)).fetchall():
        media_to_delete.append(r["media_url"])
    for r in conn.execute(
        "SELECT image_url, audio_url FROM messages WHERE sender_id = ? AND (image_url != '' OR audio_url != '')",
        (uid,)
    ).fetchall():
        if r["image_url"]:
            media_to_delete.append(r["image_url"])
        if r["audio_url"]:
            media_to_delete.append(r["audio_url"])
    conn.execute("DELETE FROM users WHERE id = ?", (uid,))
    conn.commit()
    conn.close()
    for m_url in media_to_delete:
        remove_local_upload(m_url)
    session.clear()
    _cleanup_active_call(uid, reason="ended")
    with _state_lock:
        online_users.pop(uid, None)
    broadcast_status(uid, False, now_iso(), force_hide=True)
    return jsonify({"ok": True})


# -------------------- STORIES --------------------

@app.route("/api/stories", methods=["GET"])
@login_required
def api_get_stories():
    uid = session["user_id"]
    now = now_iso()
    conn = get_db()
    rows = conn.execute("""
        SELECT s.*, u.full_name, u.username, u.avatar_url, u.avatar_color, u.is_verified, u.status_badge,
               EXISTS(SELECT 1 FROM story_views sv WHERE sv.story_id = s.id AND sv.viewer_id = ?) AS is_seen,
               (SELECT COUNT(*) FROM story_views sv WHERE sv.story_id = s.id AND sv.viewer_id != s.user_id) AS views_count
        FROM stories s
        JOIN users u ON u.id = s.user_id
        WHERE s.expires_at > ?
          AND u.is_banned = 0
          AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ?)
          AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ?)
        ORDER BY CASE WHEN s.user_id = ? THEN 0 ELSE 1 END, s.created_at ASC
    """, (uid, now, uid, uid, uid)).fetchall()
    conn.close()

    grouped = {}
    order = []
    for r in rows:
        author_id = r["user_id"]
        if author_id not in grouped:
            grouped[author_id] = {
                "user_id": author_id,
                "full_name": r["full_name"],
                "username": r["username"],
                "avatar_url": r["avatar_url"] or "",
                "avatar_color": r["avatar_color"],
                "is_verified": bool(r["is_verified"]),
                "status_badge": r["status_badge"] or "",
                "is_mine": author_id == uid,
                "has_unseen": False,
                "stories": []
            }
            order.append(author_id)
        item = {
            "id": r["id"],
            "media_url": r["media_url"] or "",
            "media_kind": r["media_kind"],
            "text_content": r["text_content"] or "",
            "bg_gradient": r["bg_gradient"],
            "is_seen": bool(r["is_seen"]),
            "views_count": r["views_count"],
            "created_at": r["created_at"],
            "expires_at": r["expires_at"]
        }
        if not item["is_seen"] and author_id != uid:
            grouped[author_id]["has_unseen"] = True
        grouped[author_id]["stories"].append(item)

    result = [grouped[k] for k in order]
    result.sort(key=lambda g_item: (not g_item["is_mine"], not g_item["has_unseen"]))
    return jsonify({"groups": result})


@app.route("/api/stories", methods=["POST"])
@login_required
def api_create_story():
    uid = session["user_id"]
    if not check_rate_limit(f"story:{uid}", 12, 300):
        return jsonify({"error": "Juda ko'p story joyladingiz. Biroz kuting."}), 429

    text_content = (request.form.get("text_content") or "").strip()[:280]
    bg_gradient = request.form.get("bg_gradient") or STORY_GRADIENTS[0]
    if bg_gradient not in STORY_GRADIENTS:
        bg_gradient = STORY_GRADIENTS[0]

    media_file = request.files.get("media")
    media_url = ""
    media_kind = "text"

    if media_file and media_file.filename:
        url, kind, err = save_uploaded_media(
            media_file, UPLOAD_STORIES_DIR, "/static/uploads/stories",
            ("image", "video"), MAX_VIDEO_BYTES
        )
        if err:
            return jsonify({"error": err}), 400
        media_url = url
        media_kind = kind
    elif not text_content:
        return jsonify({"error": "Story uchun rasm/video yuklang yoki matn yozing."}), 400

    conn = get_db()
    cur = conn.execute(
        """INSERT INTO stories (user_id, media_url, media_kind, text_content, bg_gradient, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (uid, media_url, media_kind, text_content, bg_gradient, now_iso(), future_iso(24))
    )
    conn.commit()
    story_id = cur.lastrowid
    conn.close()
    return jsonify({"ok": True, "story_id": story_id}), 201


@app.route("/api/stories/<int:story_id>/view", methods=["POST"])
@login_required
def api_view_story(story_id):
    uid = session["user_id"]
    conn = get_db()
    conn.execute("INSERT OR IGNORE INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)", (story_id, uid, now_iso()))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/stories/<int:story_id>/viewers")
@login_required
def api_story_viewers(story_id):
    uid = session["user_id"]
    conn = get_db()
    story = conn.execute("SELECT user_id FROM stories WHERE id = ?", (story_id,)).fetchone()
    if not story or story["user_id"] != uid:
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403
    rows = conn.execute("""
        SELECT u.id, u.full_name, u.username, u.avatar_url, u.avatar_color, u.is_verified, sv.viewed_at
        FROM story_views sv JOIN users u ON u.id = sv.viewer_id
        WHERE sv.story_id = ? AND sv.viewer_id != ?
        ORDER BY sv.viewed_at DESC
    """, (story_id, uid)).fetchall()
    conn.close()
    return jsonify({"viewers": [dict(r) for r in rows]})


@app.route("/api/stories/<int:story_id>", methods=["DELETE"])
@login_required
def api_delete_story(story_id):
    uid = session["user_id"]
    conn = get_db()
    story = conn.execute("SELECT user_id, media_url FROM stories WHERE id = ?", (story_id,)).fetchone()
    if not story or story["user_id"] != uid:
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403
    if story["media_url"]:
        remove_local_upload(story["media_url"])
    conn.execute("DELETE FROM stories WHERE id = ?", (story_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


# -------------------- POSTLAR, REELS, SHARE, DOWNLOAD --------------------

def _serialize_post_row(r, uid):
    item = dict(r)
    item["is_mine"] = (r["user_id"] == uid)
    item["is_verified"] = bool(r["is_verified"])
    item["is_liked"] = bool(r["is_liked"])
    item["is_saved"] = bool(r["is_saved"])
    item["is_following"] = bool(r["is_following"])
    item["allow_download"] = bool(r["allow_download"])
    item["comments_disabled"] = bool(r["comments_disabled"])
    item["is_pinned"] = bool(r["is_pinned"])
    item["hide_likes_effective"] = bool(r["hide_likes"] or r["author_hide_likes"]) and not item["is_mine"]
    return item


def _fetch_posts_list(conn, uid, post_type=None, mode="all", hashtag="", limit=20, before_id=None, offset=0):
    sql = """
        SELECT p.*,
               u.full_name, u.username, u.avatar_url, u.avatar_color, u.region, u.is_verified, u.status_badge, u.hide_like_counts AS author_hide_likes,
               (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
               (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id) AS comments_count,
               EXISTS(SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = ?) AS is_liked,
               EXISTS(SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ?) AS is_saved,
               EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.following_id = u.id) AS is_following
        FROM posts p
        JOIN users u ON u.id = p.user_id
        WHERE u.is_banned = 0
          AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ?)
          AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ?)
    """
    params = [uid, uid, uid, uid, uid]
    if post_type in ("post", "reel"):
        sql += " AND p.post_type = ?"
        params.append(post_type)
    if mode == "following":
        sql += " AND (p.user_id = ? OR p.user_id IN (SELECT following_id FROM follows WHERE follower_id = ?))"
        params.extend([uid, uid])
    if hashtag:
        clean_tag = "#" + hashtag.lstrip("#").lower()
        sql += " AND LOWER(p.caption) LIKE ?"
        params.append(f"%{clean_tag}%")
    if before_id and mode != "popular":
        sql += " AND p.id < ?"
        params.append(before_id)

    fetch_limit = limit + 1
    if mode == "popular":
        sql = f"SELECT * FROM ({sql}) AS sub ORDER BY (sub.likes_count * 3 + sub.comments_count * 2 + sub.shares_count * 4 + sub.views_count) DESC, sub.id DESC LIMIT ? OFFSET ?"
        params.extend([fetch_limit, max(0, offset)])
    else:
        sql += " ORDER BY p.id DESC LIMIT ?"
        params.append(fetch_limit)

    rows = conn.execute(sql, params).fetchall()
    has_more = len(rows) > limit
    rows = rows[:limit]
    items = [_serialize_post_row(r, uid) for r in rows]
    next_before_id = items[-1]["id"] if (has_more and items and mode != "popular") else None
    return items, has_more, next_before_id


@app.route("/api/feed")
@login_required
def api_feed():
    uid = session["user_id"]
    mode = (request.args.get("mode") or "all").strip().lower()
    hashtag = (request.args.get("tag") or "").strip()
    try:
        limit = max(5, min(50, int(request.args.get("limit") or 20)))
    except ValueError:
        limit = 20
    try:
        before_id = int(request.args.get("before_id")) if request.args.get("before_id") else None
    except ValueError:
        before_id = None
    try:
        offset = max(0, int(request.args.get("offset") or 0))
    except ValueError:
        offset = 0

    conn = get_db()
    posts, has_more, next_before_id = _fetch_posts_list(
        conn, uid, post_type=None, mode=mode, hashtag=hashtag, limit=limit, before_id=before_id, offset=offset
    )
    conn.close()
    return jsonify({
        "posts": posts,
        "has_more": has_more,
        "next_before_id": next_before_id,
        "next_offset": offset + len(posts) if (has_more and mode == "popular") else None
    })


@app.route("/api/reels")
@login_required
def api_reels():
    uid = session["user_id"]
    sort = (request.args.get("sort") or "all").strip().lower()
    try:
        limit = max(5, min(40, int(request.args.get("limit") or 15)))
    except ValueError:
        limit = 15
    try:
        before_id = int(request.args.get("before_id")) if request.args.get("before_id") else None
    except ValueError:
        before_id = None
    try:
        offset = max(0, int(request.args.get("offset") or 0))
    except ValueError:
        offset = 0

    conn = get_db()
    reels, has_more, next_before_id = _fetch_posts_list(
        conn, uid, post_type="reel", mode=sort, limit=limit, before_id=before_id, offset=offset
    )
    conn.close()
    return jsonify({
        "reels": reels,
        "has_more": has_more,
        "next_before_id": next_before_id,
        "next_offset": offset + len(reels) if (has_more and sort == "popular") else None
    })


@app.route("/api/posts/<int:post_id>", methods=["GET", "PUT", "DELETE"])
@login_required
def api_single_post(post_id):
    uid = session["user_id"]
    conn = get_db()
    if request.method == "GET":
        row = conn.execute("""
            SELECT p.*,
                   u.full_name, u.username, u.avatar_url, u.avatar_color, u.region, u.is_verified, u.status_badge, u.hide_like_counts AS author_hide_likes,
                   (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likes_count,
                   (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id) AS comments_count,
                   EXISTS(SELECT 1 FROM post_likes pl WHERE pl.post_id = p.id AND pl.user_id = ?) AS is_liked,
                   EXISTS(SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ?) AS is_saved,
                   EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.following_id = u.id) AS is_following
            FROM posts p JOIN users u ON u.id = p.user_id
            WHERE p.id = ? AND u.is_banned = 0
        """, (uid, uid, uid, post_id)).fetchone()
        if not row:
            conn.close()
            return jsonify({"error": "Post topilmadi."}), 404
        if row["user_id"] != uid and is_blocked_between(conn, uid, row["user_id"]):
            conn.close()
            return jsonify({"error": "Post ko'rinmaydi."}), 403
        conn.close()
        return jsonify({"post": _serialize_post_row(row, uid)})

    post = conn.execute("SELECT * FROM posts WHERE id = ?", (post_id,)).fetchone()
    me = conn.execute("SELECT email, is_admin FROM users WHERE id = ?", (uid,)).fetchone()
    me_is_admin = bool(me and me["is_admin"] and is_admin_email(me["email"]))
    if not post or (post["user_id"] != uid and not me_is_admin):
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403

    if request.method == "DELETE":
        remove_local_upload(post["media_url"])
        conn.execute("DELETE FROM posts WHERE id = ?", (post_id,))
        conn.commit()
        conn.close()
        return jsonify({"ok": True})

    data = request.get_json(silent=True) or {}
    caption = (data.get("caption", post["caption"]) or "").strip()[:600]
    location = (data.get("location", post["location"]) or "").strip()[:80]
    hide_likes = 1 if data.get("hide_likes", bool(post["hide_likes"])) else 0
    allow_download = 1 if data.get("allow_download", bool(post["allow_download"])) else 0
    comments_disabled = 1 if data.get("comments_disabled", bool(post["comments_disabled"])) else 0

    conn.execute(
        "UPDATE posts SET caption = ?, location = ?, hide_likes = ?, allow_download = ?, comments_disabled = ? WHERE id = ?",
        (caption, location, hide_likes, allow_download, comments_disabled, post_id)
    )
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/posts/<int:post_id>/pin", methods=["POST"])
@login_required
def api_pin_post(post_id):
    uid = session["user_id"]
    conn = get_db()
    post = conn.execute("SELECT user_id, is_pinned FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post or post["user_id"] != uid:
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403
    new_val = 0 if post["is_pinned"] else 1
    conn.execute("UPDATE posts SET is_pinned = ? WHERE id = ?", (new_val, post_id))
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "is_pinned": bool(new_val)})


@app.route("/api/posts/<int:post_id>/download")
@login_required
def api_download_post(post_id):
    uid = session["user_id"]
    conn = get_db()
    post = conn.execute("SELECT user_id, media_url, allow_download, post_type FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post:
        conn.close()
        return jsonify({"error": "Topilmadi."}), 404
    if post["user_id"] != uid and is_blocked_between(conn, uid, post["user_id"]):
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403
    conn.close()
    if not post["allow_download"] and post["user_id"] != uid:
        return jsonify({"error": "Muallif yuklab olishni cheklagan."}), 403

    media_url = post["media_url"] or ""
    if media_url.startswith("http://") or media_url.startswith("https://"):
        return redirect(make_cloudinary_download_url(media_url))

    uploads_root = os.path.realpath(os.path.join(BASE_DIR, "static", "uploads"))
    rel = media_url.lstrip("/")
    full_path = os.path.realpath(os.path.join(BASE_DIR, rel.replace("/", os.sep)))
    try:
        if os.path.commonpath([uploads_root, full_path]) != uploads_root:
            return jsonify({"error": "Noto'g'ri fayl yo'li."}), 400
    except ValueError:
        return jsonify({"error": "Noto'g'ri fayl yo'li."}), 400
    if not os.path.isfile(full_path):
        return jsonify({"error": "Fayl topilmadi."}), 404
    ext = os.path.splitext(full_path)[1]
    return send_file(full_path, as_attachment=True, download_name=f"yaqin_{post['post_type']}_{post_id}{ext}")


@app.route("/api/posts/<int:post_id>/share", methods=["POST"])
@login_required
def api_share_post(post_id):
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    recipient_ids = data.get("recipient_ids") or []
    note = (data.get("note") or "").strip()[:300]

    if not isinstance(recipient_ids, list) or not recipient_ids:
        return jsonify({"error": "Kamida bitta qabul qiluvchi tanlang."}), 400

    conn = get_db()
    post = conn.execute("SELECT id, user_id, post_type FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post:
        conn.close()
        return jsonify({"error": "Post topilmadi."}), 404

    sender = conn.execute("SELECT full_name FROM users WHERE id = ?", (uid,)).fetchone()
    shared_preview = get_shared_post_preview(conn, post_id)
    now = now_iso()
    sent_count = 0

    for raw_rid in recipient_ids[:20]:
        try:
            rid = int(raw_rid)
        except (ValueError, TypeError):
            continue
        if rid == uid or is_blocked_between(conn, uid, rid):
            continue
        rec = conn.execute("SELECT id, is_banned FROM users WHERE id = ?", (rid,)).fetchone()
        if not rec or rec["is_banned"]:
            continue

        cur = conn.execute(
            """INSERT INTO messages (sender_id, receiver_id, content, image_url, audio_url, shared_post_id, is_read, is_deleted, created_at)
               VALUES (?, ?, ?, '', '', ?, 0, 0, ?)""",
            (uid, rid, note, post_id, now)
        )
        msg_id = cur.lastrowid
        sent_count += 1

        payload = {
            "id": msg_id,
            "sender_id": uid,
            "receiver_id": rid,
            "sender_name": sender["full_name"],
            "content": note,
            "image_url": "",
            "audio_url": "",
            "shared_post_id": post_id,
            "shared_post": shared_preview,
            "reply_to_id": None,
            "forwarded_from_name": "",
            "is_edited": 0,
            "reactions": [],
            "is_read": 0,
            "is_deleted": 0,
            "created_at": now
        }
        socketio.emit("new_message", payload, room=f"user_{uid}")
        socketio.emit("new_message", payload, room=f"user_{rid}")

    if sent_count > 0:
        conn.execute("UPDATE posts SET shares_count = shares_count + ? WHERE id = ?", (sent_count, post_id))
        conn.commit()
    conn.close()
    if sent_count == 0:
        return jsonify({"error": "Tanlangan foydalanuvchilarga yuborib bo'lmadi."}), 400
    return jsonify({"ok": True, "sent_count": sent_count})


@app.route("/api/posts", methods=["POST"])
@login_required
def api_create_post():
    uid = session["user_id"]
    if not check_rate_limit(f"post:{uid}", 12, 300):
        return jsonify({"error": "Juda ko'p post joyladingiz. Biroz kuting."}), 429

    post_type = (request.form.get("post_type") or "post").strip().lower()
    if post_type not in ("post", "reel"):
        post_type = "post"
    caption = (request.form.get("caption") or "").strip()[:600]
    location = (request.form.get("location") or "").strip()[:80]
    hide_likes = 1 if request.form.get("hide_likes") in ("1", "true", "on") else 0
    allow_download = 1 if request.form.get("allow_download", "1") in ("1", "true", "on") else 0
    comments_disabled = 1 if request.form.get("comments_disabled") in ("1", "true", "on") else 0

    allowed = ("video",) if post_type == "reel" else ("image", "video")
    max_b = MAX_VIDEO_BYTES if ("video" in allowed) else MAX_IMAGE_BYTES

    url, kind, err = save_uploaded_media(
        request.files.get("media"), UPLOAD_POSTS_DIR, "/static/uploads/posts", allowed, max_b
    )
    if err:
        if post_type == "reel":
            return jsonify({"error": "Reels uchun MP4, WEBM yoki MOV video yuklang (45 MB gacha)."}), 400
        return jsonify({"error": err}), 400

    conn = get_db()
    cur = conn.execute(
        """INSERT INTO posts
           (user_id, post_type, media_url, media_kind, caption, location, hide_likes, allow_download, comments_disabled, is_pinned, views_count, shares_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)""",
        (uid, post_type, url, kind, caption, location, hide_likes, allow_download, comments_disabled, now_iso())
    )
    conn.commit()
    post_id = cur.lastrowid
    conn.close()
    return jsonify({"ok": True, "post_id": post_id}), 201


@app.route("/api/posts/<int:post_id>/like", methods=["POST"])
@login_required
def api_like_post(post_id):
    uid = session["user_id"]
    conn = get_db()
    post = conn.execute("SELECT id, user_id, post_type FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post:
        conn.close()
        return jsonify({"error": "Post topilmadi."}), 404
    if post["user_id"] != uid and is_blocked_between(conn, uid, post["user_id"]):
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403

    existing = conn.execute("SELECT 1 FROM post_likes WHERE user_id = ? AND post_id = ?", (uid, post_id)).fetchone()
    if existing:
        conn.execute("DELETE FROM post_likes WHERE user_id = ? AND post_id = ?", (uid, post_id))
        liked = False
    else:
        conn.execute("INSERT INTO post_likes (user_id, post_id, created_at) VALUES (?, ?, ?)", (uid, post_id, now_iso()))
        liked = True
        me = conn.execute("SELECT full_name FROM users WHERE id = ?", (uid,)).fetchone()
        label = "Reels videongizga" if post["post_type"] == "reel" else "postingizga"
        create_notification(conn, post["user_id"], uid, "post_like", f"{me['full_name']} {label} ❤️ bosdi", post_id)

    conn.commit()
    cnt = conn.execute("SELECT COUNT(*) AS c FROM post_likes WHERE post_id = ?", (post_id,)).fetchone()["c"]
    conn.close()
    return jsonify({"ok": True, "liked": liked, "likes_count": cnt})


@app.route("/api/posts/<int:post_id>/save", methods=["POST"])
@login_required
def api_save_post(post_id):
    uid = session["user_id"]
    conn = get_db()
    post = conn.execute("SELECT user_id FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post:
        conn.close()
        return jsonify({"error": "Post topilmadi."}), 404
    if post["user_id"] != uid and is_blocked_between(conn, uid, post["user_id"]):
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403
    existing = conn.execute("SELECT 1 FROM post_saves WHERE user_id = ? AND post_id = ?", (uid, post_id)).fetchone()
    if existing:
        conn.execute("DELETE FROM post_saves WHERE user_id = ? AND post_id = ?", (uid, post_id))
        saved = False
    else:
        conn.execute("INSERT INTO post_saves (user_id, post_id, created_at) VALUES (?, ?, ?)", (uid, post_id, now_iso()))
        saved = True
    conn.commit()
    conn.close()
    return jsonify({"ok": True, "saved": saved})


@app.route("/api/posts/<int:post_id>/view", methods=["POST"])
@login_required
def api_view_post(post_id):
    conn = get_db()
    conn.execute("UPDATE posts SET views_count = views_count + 1 WHERE id = ?", (post_id,))
    conn.commit()
    row = conn.execute("SELECT views_count FROM posts WHERE id = ?", (post_id,)).fetchone()
    conn.close()
    return jsonify({"ok": True, "views_count": row["views_count"] if row else 0})


@app.route("/api/posts/<int:post_id>/comments", methods=["GET", "POST"])
@login_required
def api_post_comments(post_id):
    uid = session["user_id"]
    conn = get_db()
    post = conn.execute("SELECT id, user_id, post_type, comments_disabled FROM posts WHERE id = ?", (post_id,)).fetchone()
    if not post:
        conn.close()
        return jsonify({"error": "Post topilmadi."}), 404
    if post["user_id"] != uid and is_blocked_between(conn, uid, post["user_id"]):
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403

    if request.method == "POST":
        if post["comments_disabled"] and post["user_id"] != uid:
            conn.close()
            return jsonify({"error": "Bu postda izoh yozish o'chirib qo'yilgan."}), 403
        data = request.get_json(silent=True) or {}
        content = (data.get("content") or "").strip()[:400]
        if not content:
            conn.close()
            return jsonify({"error": "Izoh matnini yozing."}), 400
        conn.execute("INSERT INTO post_comments (post_id, user_id, content, created_at) VALUES (?, ?, ?, ?)", (post_id, uid, content, now_iso()))
        conn.commit()
        me = conn.execute("SELECT full_name FROM users WHERE id = ?", (uid,)).fetchone()
        label = "Reels videongizga" if post["post_type"] == "reel" else "postingizga"
        create_notification(conn, post["user_id"], uid, "comment", f"{me['full_name']} {label} izoh yozdi: {content[:40]}", post_id)

    rows = conn.execute("""
        SELECT c.id, c.content, c.created_at, c.user_id,
               u.full_name, u.username, u.avatar_url, u.avatar_color, u.is_verified, u.status_badge
        FROM post_comments c JOIN users u ON u.id = c.user_id
        WHERE c.post_id = ? AND u.is_banned = 0
        ORDER BY c.id ASC LIMIT 150
    """, (post_id,)).fetchall()
    conn.close()
    return jsonify({"comments": [dict(r) for r in rows], "comments_disabled": bool(post["comments_disabled"])})


# -------------------- ODAMLAR QIDIRUVI (DISCOVER) --------------------

@app.route("/api/users")
@login_required
def api_search_users():
    uid = session["user_id"]
    q = (request.args.get("q") or "").strip().lower()
    gender = _normalize_gender(request.args.get("gender"))
    region = (request.args.get("region") or "").strip()
    online_only = request.args.get("online_only") == "1"
    verified_only = request.args.get("verified_only") == "1"

    try:
        min_age = max(18, int(request.args.get("min_age") or 18))
    except ValueError:
        min_age = 18
    try:
        max_age = min(99, int(request.args.get("max_age") or 99))
    except ValueError:
        max_age = 99

    conn = get_db()
    sql = """
        SELECT u.* FROM users u
        WHERE u.id != ?
          AND u.is_banned = 0
          AND u.is_paused = 0
          AND (u.age BETWEEN ? AND ? OR (u.age = 0 AND ? <= 18))
          AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ?)
          AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ?)
    """
    params = [uid, min_age, max_age, min_age, uid, uid]

    if gender in ("erkak", "ayol"):
        sql += " AND u.gender = ?"
        params.append(gender)
    if region:
        sql += " AND u.region = ?"
        params.append(region)
    if verified_only:
        sql += " AND u.is_verified = 1"
    if q:
        sql += " AND (LOWER(u.full_name) LIKE ? OR LOWER(u.username) LIKE ? OR LOWER(u.interests) LIKE ? OR LOWER(u.bio) LIKE ?)"
        like_q = f"%{q}%"
        params.extend([like_q, like_q, like_q, like_q])

    sql += " ORDER BY u.last_seen DESC LIMIT 100"
    rows = conn.execute(sql, params).fetchall()

    following_set = {r["following_id"] for r in conn.execute("SELECT following_id FROM follows WHERE follower_id = ?", (uid,)).fetchall()}
    online_count = visible_online_count(conn)
    conn.close()

    users = [
        serialize_user(r, viewer_id=uid, following_set=following_set)
        for r in rows
    ]
    if online_only:
        users = [u for u in users if u["online"]]

    users.sort(key=lambda x: (x["online"], x["is_verified"], x["last_seen"]), reverse=True)
    return jsonify({"users": users, "online_total": online_count})


# -------------------- TELEGRAM CHAT (EDIT + FORWARD + SHARED POSTS) --------------------

@app.route("/api/conversations")
@login_required
def api_conversations():
    uid = session["user_id"]
    conn = get_db()
    summary_rows = conn.execute("""
        SELECT
            CASE WHEN sender_id = ? THEN receiver_id ELSE sender_id END AS partner_id,
            MAX(id) AS last_msg_id,
            SUM(CASE WHEN receiver_id = ? AND is_read = 0 AND is_deleted = 0 THEN 1 ELSE 0 END) AS unread_count
        FROM messages
        WHERE sender_id = ? OR receiver_id = ?
        GROUP BY CASE WHEN sender_id = ? THEN receiver_id ELSE sender_id END
        ORDER BY last_msg_id DESC
        LIMIT 100
    """, (uid, uid, uid, uid, uid)).fetchall()

    if not summary_rows:
        conn.close()
        return jsonify({"conversations": []})

    partner_ids = [r["partner_id"] for r in summary_rows if r["partner_id"] != uid]
    last_msg_ids = [r["last_msg_id"] for r in summary_rows]
    unread_map = {r["partner_id"]: (r["unread_count"] or 0) for r in summary_rows}
    last_id_map = {r["partner_id"]: r["last_msg_id"] for r in summary_rows}

    if not partner_ids:
        conn.close()
        return jsonify({"conversations": []})

    ph_u = ",".join("?" for _ in partner_ids)
    users_rows = conn.execute(
        f"""SELECT * FROM users
            WHERE id IN ({ph_u}) AND is_banned = 0
              AND id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ?)
              AND id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ?)""",
        partner_ids + [uid, uid]
    ).fetchall()
    users_by_id = {r["id"]: r for r in users_rows}

    ph_m = ",".join("?" for _ in last_msg_ids)
    msgs_rows = conn.execute(
        f"SELECT id, content, image_url, audio_url, shared_post_id, is_deleted, created_at FROM messages WHERE id IN ({ph_m})",
        last_msg_ids
    ).fetchall()
    msgs_by_id = {m["id"]: m for m in msgs_rows}

    following_set = {r["following_id"] for r in conn.execute("SELECT following_id FROM follows WHERE follower_id = ?", (uid,)).fetchall()}
    conn.close()

    conversations = []
    for pid in partner_ids:
        u = users_by_id.get(pid)
        if not u:
            continue
        m = msgs_by_id.get(last_id_map.get(pid))
        preview = ""
        last_at = ""
        if m:
            last_at = m["created_at"] or ""
            if m["is_deleted"]:
                preview = "Xabar o'chirildi"
            elif m["shared_post_id"] is not None:
                preview = "Ulashilgan post"
            elif m["audio_url"]:
                preview = "Ovozli xabar"
            elif m["image_url"] and not m["content"]:
                preview = "Rasm"
            elif m["image_url"]:
                preview = "Rasm: " + m["content"]
            else:
                preview = m["content"] or ""
        item = serialize_user(u, viewer_id=uid, following_set=following_set)
        item["last_message"] = preview
        item["last_message_at"] = last_at
        item["unread_count"] = unread_map.get(pid, 0)
        conversations.append(item)

    return jsonify({"conversations": conversations})


@app.route("/api/messages/<int:other_id>")
@login_required
def api_messages(other_id):
    uid = session["user_id"]
    try:
        limit = max(15, min(150, int(request.args.get("limit") or 60)))
    except ValueError:
        limit = 60
    try:
        before_id = int(request.args.get("before_id")) if request.args.get("before_id") else None
    except ValueError:
        before_id = None

    conn = get_db()
    if is_blocked_between(conn, uid, other_id):
        conn.close()
        return jsonify({"error": "Ushbu foydalanuvchi bilan yozishish cheklangan."}), 403

    other = conn.execute("SELECT * FROM users WHERE id = ? AND is_banned = 0", (other_id,)).fetchone()
    if not other:
        conn.close()
        return jsonify({"error": "Foydalanuvchi topilmadi."}), 404

    unread_updated = 0
    if not before_id:
        unread_updated = conn.execute(
            "UPDATE messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ? AND is_read = 0",
            (other_id, uid)
        ).rowcount
        conn.commit()

    sql = """
        SELECT m.id, m.sender_id, m.receiver_id, m.content, m.image_url, m.audio_url,
               m.shared_post_id, m.reply_to_id, m.forwarded_from_name, m.is_edited,
               m.is_read, m.is_deleted, m.created_at,
               rm.content AS reply_content, rm.image_url AS reply_image, rm.audio_url AS reply_audio,
               ru.full_name AS reply_sender_name
        FROM messages m
        LEFT JOIN messages rm ON rm.id = m.reply_to_id
        LEFT JOIN users ru ON ru.id = rm.sender_id
        WHERE ((m.sender_id = ? AND m.receiver_id = ?)
            OR (m.sender_id = ? AND m.receiver_id = ?))
    """
    params = [uid, other_id, other_id, uid]
    if before_id:
        sql += " AND m.id < ?"
        params.append(before_id)
    sql += " ORDER BY m.id DESC LIMIT ?"
    params.append(limit + 1)

    rows = conn.execute(sql, params).fetchall()
    has_more = len(rows) > limit
    rows = list(reversed(rows[:limit]))

    msg_ids = [r["id"] for r in rows]
    reactions_map = defaultdict(list)
    if msg_ids:
        ph = ",".join("?" for _ in msg_ids)
        for rr in conn.execute(f"SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id IN ({ph})", msg_ids).fetchall():
            reactions_map[rr["message_id"]].append({"user_id": rr["user_id"], "emoji": rr["emoji"]})

    shared_ids = [r["shared_post_id"] for r in rows if r["shared_post_id"]]
    shared_posts_map = get_shared_posts_batch(conn, shared_ids)
    following_set = {r["following_id"] for r in conn.execute("SELECT following_id FROM follows WHERE follower_id = ?", (uid,)).fetchall()}

    messages = []
    for r in rows:
        item = dict(r)
        item["reactions"] = reactions_map.get(r["id"], [])
        if r["shared_post_id"]:
            item["shared_post"] = shared_posts_map.get(r["shared_post_id"]) or {"deleted": True}
        else:
            item["shared_post"] = None
        messages.append(item)
    conn.close()

    if unread_updated > 0:
        socketio.emit("messages_read", {"reader_id": uid}, room=f"user_{other_id}")

    return jsonify({
        "partner": serialize_user(other, viewer_id=uid, following_set=following_set),
        "can_message": True,
        "messages": messages,
        "has_more": has_more,
        "oldest_id": messages[0]["id"] if messages else None
    })


@app.route("/api/messages/<int:msg_id>", methods=["PUT", "DELETE"])
@login_required
def api_modify_message(msg_id):
    uid = session["user_id"]
    conn = get_db()
    msg = conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,)).fetchone()
    if not msg or msg["sender_id"] != uid or msg["is_deleted"]:
        conn.close()
        return jsonify({"error": "Ruxsat yo'q."}), 403

    receiver_id = msg["receiver_id"]
    if request.method == "PUT":
        data = request.get_json(silent=True) or {}
        new_content = (data.get("content") or "").strip()[:1000]
        if not new_content:
            conn.close()
            return jsonify({"error": "Matn bo'sh bo'lishi mumkin emas."}), 400
        conn.execute("UPDATE messages SET content = ?, is_edited = 1 WHERE id = ?", (new_content, msg_id))
        conn.commit()
        conn.close()
        payload = {"message_id": msg_id, "content": new_content, "is_edited": 1}
        socketio.emit("message_edited", payload, room=f"user_{uid}")
        socketio.emit("message_edited", payload, room=f"user_{receiver_id}")
        return jsonify({"ok": True})

    if msg["image_url"]:
        remove_local_upload(msg["image_url"])
    if msg["audio_url"]:
        remove_local_upload(msg["audio_url"])
    conn.execute("UPDATE messages SET content = '', image_url = '', audio_url = '', shared_post_id = NULL, is_deleted = 1 WHERE id = ?", (msg_id,))
    conn.commit()
    conn.close()

    payload = {"message_id": msg_id, "sender_id": uid, "receiver_id": receiver_id}
    socketio.emit("message_deleted", payload, room=f"user_{uid}")
    socketio.emit("message_deleted", payload, room=f"user_{receiver_id}")
    return jsonify({"ok": True})


@app.route("/api/messages/<int:msg_id>/forward", methods=["POST"])
@login_required
def api_forward_message(msg_id):
    uid = session["user_id"]
    data = request.get_json(silent=True) or {}
    recipient_ids = data.get("recipient_ids") or []
    if not recipient_ids:
        return jsonify({"error": "Qabul qiluvchi tanlang."}), 400

    conn = get_db()
    orig = conn.execute(
        """SELECT m.*, u.full_name AS orig_sender_name
           FROM messages m JOIN users u ON u.id = m.sender_id
           WHERE m.id = ? AND m.is_deleted = 0""",
        (msg_id,)
    ).fetchone()
    if not orig or uid not in (orig["sender_id"], orig["receiver_id"]):
        conn.close()
        return jsonify({"error": "Xabar topilmadi."}), 404

    sender = conn.execute("SELECT full_name FROM users WHERE id = ?", (uid,)).fetchone()
    fwd_name = orig["forwarded_from_name"] or orig["orig_sender_name"]
    shared_preview = get_shared_post_preview(conn, orig["shared_post_id"]) if orig["shared_post_id"] else None
    now = now_iso()
    sent = 0

    for raw_rid in recipient_ids[:15]:
        try:
            rid = int(raw_rid)
        except (ValueError, TypeError):
            continue
        if rid == uid or is_blocked_between(conn, uid, rid):
            continue
        rec = conn.execute("SELECT id, is_banned FROM users WHERE id = ?", (rid,)).fetchone()
        if not rec or rec["is_banned"]:
            continue

        cur = conn.execute(
            """INSERT INTO messages (sender_id, receiver_id, content, image_url, audio_url, shared_post_id, forwarded_from_name, is_read, is_deleted, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)""",
            (uid, rid, orig["content"], orig["image_url"], orig["audio_url"], orig["shared_post_id"], fwd_name, now)
        )
        new_id = cur.lastrowid
        sent += 1
        payload = {
            "id": new_id,
            "sender_id": uid,
            "receiver_id": rid,
            "sender_name": sender["full_name"],
            "content": orig["content"],
            "image_url": orig["image_url"],
            "audio_url": orig["audio_url"],
            "shared_post_id": orig["shared_post_id"],
            "shared_post": shared_preview,
            "reply_to_id": None,
            "forwarded_from_name": fwd_name,
            "is_edited": 0,
            "reactions": [],
            "is_read": 0,
            "is_deleted": 0,
            "created_at": now
        }
        socketio.emit("new_message", payload, room=f"user_{uid}")
        socketio.emit("new_message", payload, room=f"user_{rid}")

    conn.commit()
    conn.close()
    if sent == 0:
        return jsonify({"error": "Uzatib bo'lmadi."}), 400
    return jsonify({"ok": True, "sent_count": sent})


@app.route("/api/chat/upload", methods=["POST"])
@login_required
def api_chat_upload():
    uid = session["user_id"]
    if not check_rate_limit(f"upload:{uid}", 15, 60):
        return jsonify({"error": "Juda tez yuklayapsiz."}), 429
    now_t = time.time()
    with _state_lock:
        for k in [u for u, (_, exp) in list(recent_chat_uploads.items()) if exp <= now_t]:
            recent_chat_uploads.pop(k, None)
    if "audio" in request.files:
        url, _, err = save_uploaded_media(request.files.get("audio"), UPLOAD_AUDIO_DIR, "/static/uploads/audio", ("audio",), MAX_AUDIO_BYTES)
        if err:
            return jsonify({"error": err}), 400
        with _state_lock:
            recent_chat_uploads[url] = (uid, now_t + 180)
        return jsonify({"ok": True, "audio_url": url})
    url, _, err = save_uploaded_media(request.files.get("image"), UPLOAD_CHAT_DIR, "/static/uploads/chat", ("image",), MAX_IMAGE_BYTES)
    if err:
        return jsonify({"error": err}), 400
    with _state_lock:
        recent_chat_uploads[url] = (uid, now_t + 180)
    return jsonify({"ok": True, "image_url": url})


# -------------------- BILDIRISHNOMALAR / BLOCK / REPORT / ADMIN --------------------

@app.route("/api/notifications")
@login_required
def api_notifications():
    uid = session["user_id"]
    conn = get_db()
    rows = conn.execute("""
        SELECT n.*, u.full_name AS actor_name, u.avatar_url AS actor_avatar, u.avatar_color AS actor_color
        FROM notifications n JOIN users u ON u.id = n.actor_id
        WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 50
    """, (uid,)).fetchall()
    unread = sum(1 for r in rows if not r["is_read"])
    conn.close()
    return jsonify({"notifications": [dict(r) for r in rows], "unread_count": unread})


@app.route("/api/notifications/read", methods=["POST"])
@login_required
def api_notifications_read():
    uid = session["user_id"]
    conn = get_db()
    conn.execute("UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0", (uid,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/block/<int:target_id>", methods=["POST"])
@login_required
def api_block_user(target_id):
    uid = session["user_id"]
    if uid == target_id:
        return jsonify({"error": "O'zingizni bloklay olmaysiz."}), 400
    conn = get_db()
    conn.execute("INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)", (uid, target_id, now_iso()))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/blocked")
@login_required
def api_blocked_list():
    uid = session["user_id"]
    conn = get_db()
    rows = conn.execute("""
        SELECT u.id, u.full_name, u.region, b.created_at
        FROM blocks b JOIN users u ON u.id = b.blocked_id
        WHERE b.blocker_id = ? ORDER BY b.created_at DESC
    """, (uid,)).fetchall()
    conn.close()
    return jsonify({"blocked": [dict(r) for r in rows]})


@app.route("/api/unblock/<int:target_id>", methods=["POST"])
@login_required
def api_unblock_user(target_id):
    uid = session["user_id"]
    conn = get_db()
    conn.execute("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?", (uid, target_id))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/report/<int:target_id>", methods=["POST"])
@login_required
def api_report_user(target_id):
    uid = session["user_id"]
    if uid == target_id:
        return jsonify({"error": "O'zingizga shikoyat qila olmaysiz."}), 400
    data = request.get_json(silent=True) or {}
    reason = (data.get("reason") or "").strip()[:100]
    details = (data.get("details") or "").strip()[:400]
    if not reason:
        return jsonify({"error": "Shikoyat sababini tanlang."}), 400
    conn = get_db()
    conn.execute("INSERT INTO reports (reporter_id, reported_id, reason, details, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)", (uid, target_id, reason, details, now_iso()))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/admin/overview")
@admin_required
def api_admin_overview():
    conn = get_db()
    with _state_lock:
        online_now = sum(1 for s in online_users.values() if s)
    stats = {
        "total_users": conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()["c"],
        "online_now": online_now,
        "total_posts": conn.execute("SELECT COUNT(*) AS c FROM posts").fetchone()["c"],
        "active_stories": conn.execute("SELECT COUNT(*) AS c FROM stories WHERE expires_at > ?", (now_iso(),)).fetchone()["c"],
        "total_messages": conn.execute("SELECT COUNT(*) AS c FROM messages WHERE is_deleted = 0").fetchone()["c"],
        "open_reports": conn.execute("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'").fetchone()["c"],
    }
    reports = conn.execute("""
        SELECT r.id, r.reason, r.details, r.status, r.created_at,
               u1.full_name AS reporter_name, u2.full_name AS reported_name,
               u2.id AS reported_id, u2.is_banned AS reported_banned
        FROM reports r JOIN users u1 ON u1.id = r.reporter_id JOIN users u2 ON u2.id = r.reported_id
        ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.id DESC LIMIT 80
    """).fetchall()
    verify_reqs = conn.execute("""
        SELECT id, full_name, username, region, verify_photo_url
        FROM users WHERE verify_status = 'pending' AND is_banned = 0 ORDER BY id DESC
    """).fetchall()
    users = conn.execute("""
        SELECT id, full_name, username, email, age, region, is_admin, is_verified, status_badge, is_banned, created_at
        FROM users ORDER BY id DESC LIMIT 100
    """).fetchall()
    conn.close()
    return jsonify({
        "stats": stats,
        "reports": [dict(r) for r in reports],
        "verify_requests": [dict(v) for v in verify_reqs],
        "users": [dict(u) for u in users]
    })


@app.route("/api/admin/users/<int:target_id>/ban", methods=["POST"])
@admin_required
def api_admin_toggle_ban(target_id):
    uid = session["user_id"]
    if uid == target_id:
        return jsonify({"error": "O'zingizni ban qila olmaysiz."}), 400
    conn = get_db()
    target = conn.execute("SELECT id, is_banned FROM users WHERE id = ?", (target_id,)).fetchone()
    if not target:
        conn.close()
        return jsonify({"error": "Topilmadi."}), 404
    new_state = 0 if target["is_banned"] else 1
    conn.execute("UPDATE users SET is_banned = ? WHERE id = ?", (new_state, target_id))
    conn.commit()
    conn.close()
    if new_state == 1:
        with _state_lock:
            online_users.pop(target_id, None)
        socketio.emit("force_logout", {"reason": "Akkauntingiz administrator tomonidan bloklandi."}, room=f"user_{target_id}")
        broadcast_status(target_id, False, now_iso(), force_hide=True)
    return jsonify({"ok": True, "is_banned": bool(new_state)})


@app.route("/api/admin/users/<int:target_id>/verify", methods=["POST"])
@admin_required
def api_admin_verify_user(target_id):
    data = request.get_json(silent=True) or {}
    approve = bool(data.get("approve", True))
    conn = get_db()
    if approve:
        conn.execute("UPDATE users SET is_verified = 1, verify_status = 'approved' WHERE id = ?", (target_id,))
        create_notification(conn, target_id, session["user_id"], "verify", "✅ Tabriklaymiz! Profilingiz rasmiy tasdiqlandi!", target_id)
    else:
        conn.execute("UPDATE users SET is_verified = 0, verify_status = 'rejected' WHERE id = ?", (target_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/admin/reports/<int:report_id>/resolve", methods=["POST"])
@admin_required
def api_admin_resolve_report(report_id):
    conn = get_db()
    conn.execute("UPDATE reports SET status = 'resolved' WHERE id = ?", (report_id,))
    conn.commit()
    conn.close()
    return jsonify({"ok": True})


# -------------------- SOCKET.IO --------------------

@socketio.on("connect")
def handle_connect():
    uid = session.get("user_id")
    if not uid:
        return False
    conn = get_db()
    user = conn.execute("SELECT id, is_banned, hide_online FROM users WHERE id = ?", (uid,)).fetchone()
    if not user or user["is_banned"]:
        conn.close()
        return False
    join_room(f"user_{uid}")
    with _state_lock:
        sid_to_user[request.sid] = uid
        was_offline = not (uid in online_users and len(online_users[uid]) > 0)
        online_users.setdefault(uid, set()).add(request.sid)
    now = now_iso()
    conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now, uid))
    conn.commit()
    conn.close()
    if was_offline:
        broadcast_status(uid, True, now, force_hide=bool(user["hide_online"]))


@socketio.on("disconnect")
def handle_disconnect():
    went_offline = False
    with _state_lock:
        uid = sid_to_user.pop(request.sid, None)
        if not uid:
            return
        if uid in online_users:
            online_users[uid].discard(request.sid)
            if not online_users[uid]:
                del online_users[uid]
                went_offline = True
    if went_offline:
        now = now_iso()
        conn = get_db()
        conn.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now, uid))
        conn.commit()
        conn.close()
        broadcast_status(uid, False, now)
        _cleanup_active_call(uid, reason="disconnected")


@socketio.on("send_message")
def handle_send_message(data):
    uid = session.get("user_id")
    if not uid or session.get("screen_locked"):
        return
    if not check_rate_limit(f"msg:{uid}", 30, 30):
        emit("chat_error", {"error": "Juda tez xabar yuboryapsiz."})
        return
    try:
        receiver_id = int(data.get("receiver_id"))
    except (ValueError, TypeError):
        return

    content = (data.get("content") or "").strip()
    image_url = (data.get("image_url") or "").strip()
    audio_url = (data.get("audio_url") or "").strip()
    reply_to_id = data.get("reply_to_id")
    try:
        reply_to_id = int(reply_to_id) if reply_to_id else None
    except (ValueError, TypeError):
        reply_to_id = None

    if image_url and not (image_url.startswith("/static/uploads/chat/") or image_url.startswith("https://res.cloudinary.com/")):
        image_url = ""
    if audio_url and not (audio_url.startswith("/static/uploads/audio/") or audio_url.startswith("https://res.cloudinary.com/")):
        audio_url = ""
    if (not content and not image_url and not audio_url) or len(content) > 1000 or receiver_id == uid:
        return

    conn = get_db()
    sender = conn.execute("SELECT full_name, is_banned FROM users WHERE id = ?", (uid,)).fetchone()
    receiver = conn.execute("SELECT id, is_banned FROM users WHERE id = ?", (receiver_id,)).fetchone()

    if not sender or sender["is_banned"]:
        conn.close()
        emit("force_logout", {"reason": "Akkauntingiz bloklangan."})
        disconnect()
        return
    if not receiver or receiver["is_banned"]:
        conn.close()
        emit("chat_error", {"error": "Suhbatdosh topilmadi."})
        return
    if is_blocked_between(conn, uid, receiver_id):
        conn.close()
        emit("chat_error", {"error": "Xabar yuborib bo'lmaydi (bloklangan)."})
        return

    reply_content = None
    reply_sender_name = None
    reply_image = ""
    reply_audio = ""
    if reply_to_id:
        rm = conn.execute(
            """SELECT m.content, m.image_url, m.audio_url, u.full_name
               FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?""",
            (reply_to_id,)
        ).fetchone()
        if rm:
            reply_content = rm["content"]
            reply_image = rm["image_url"] or ""
            reply_audio = rm["audio_url"] or ""
            reply_sender_name = rm["full_name"]
        else:
            reply_to_id = None

    now = now_iso()
    cur = conn.execute(
        """INSERT INTO messages (sender_id, receiver_id, content, image_url, audio_url, reply_to_id, is_read, is_deleted, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)""",
        (uid, receiver_id, content, image_url, audio_url, reply_to_id, now)
    )
    conn.commit()
    msg_id = cur.lastrowid
    conn.close()

    payload = {
        "id": msg_id,
        "sender_id": uid,
        "receiver_id": receiver_id,
        "sender_name": sender["full_name"],
        "content": content,
        "image_url": image_url,
        "audio_url": audio_url,
        "shared_post_id": None,
        "shared_post": None,
        "reply_to_id": reply_to_id,
        "reply_content": reply_content,
        "reply_image": reply_image,
        "reply_audio": reply_audio,
        "reply_sender_name": reply_sender_name,
        "forwarded_from_name": "",
        "is_edited": 0,
        "reactions": [],
        "is_read": 0,
        "is_deleted": 0,
        "created_at": now
    }
    emit("new_message", payload, room=f"user_{uid}")
    emit("new_message", payload, room=f"user_{receiver_id}")


@socketio.on("react_message")
def handle_react_message(data):
    uid = session.get("user_id")
    if not uid or session.get("screen_locked"):
        return
    try:
        msg_id = int(data.get("message_id"))
    except (ValueError, TypeError):
        return
    emoji = (data.get("emoji") or "").strip()
    if emoji not in ALLOWED_REACTIONS:
        return
    conn = get_db()
    msg = conn.execute("SELECT sender_id, receiver_id FROM messages WHERE id = ?", (msg_id,)).fetchone()
    if not msg or uid not in (msg["sender_id"], msg["receiver_id"]):
        conn.close()
        return
    existing = conn.execute("SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, uid)).fetchone()
    if existing and existing["emoji"] == emoji:
        conn.execute("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?", (msg_id, uid))
    else:
        conn.execute("INSERT OR REPLACE INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)", (msg_id, uid, emoji, now_iso()))
    conn.commit()
    rows = conn.execute("SELECT user_id, emoji FROM message_reactions WHERE message_id = ?", (msg_id,)).fetchall()
    conn.close()
    payload = {"message_id": msg_id, "reactions": [dict(r) for r in rows]}
    emit("message_reacted", payload, room=f"user_{msg['sender_id']}")
    emit("message_reacted", payload, room=f"user_{msg['receiver_id']}")


@socketio.on("typing")
def handle_typing(data):
    uid = session.get("user_id")
    if not uid:
        return
    try:
        receiver_id = int(data.get("receiver_id"))
    except (ValueError, TypeError):
        return
    emit("partner_typing", {"sender_id": uid, "is_typing": bool(data.get("is_typing"))}, room=f"user_{receiver_id}")


@socketio.on("mark_read")
def handle_mark_read(data):
    uid = session.get("user_id")
    if not uid:
        return
    try:
        sender_id = int(data.get("sender_id"))
    except (ValueError, TypeError):
        return
    conn = get_db()
    changed = conn.execute("UPDATE messages SET is_read = 1 WHERE sender_id = ? AND receiver_id = ? AND is_read = 0", (sender_id, uid)).rowcount
    conn.commit()
    conn.close()
    if changed > 0:
        emit("messages_read", {"reader_id": uid}, room=f"user_{sender_id}")


# -------------------- WEBRTC AUDIO / VIDEO QO'NG'IROQLAR --------------------

def _format_duration(seconds):
    s = max(0, int(seconds))
    m, sec = divmod(s, 60)
    return f"{m:02d}:{sec:02d}"


def _log_call_message(caller_id, receiver_id, call_type, status_text):
    icon = "📹" if call_type == "video" else "📞"
    content = f"{icon} {status_text}"
    now = now_iso()
    conn = get_db()
    sender = conn.execute("SELECT full_name FROM users WHERE id = ?", (caller_id,)).fetchone()
    cur = conn.execute(
        """INSERT INTO messages (sender_id, receiver_id, content, image_url, audio_url, is_read, is_deleted, created_at)
           VALUES (?, ?, ?, '', '', 0, 0, ?)""",
        (caller_id, receiver_id, content, now)
    )
    conn.commit()
    msg_id = cur.lastrowid
    conn.close()

    payload = {
        "id": msg_id,
        "sender_id": caller_id,
        "receiver_id": receiver_id,
        "sender_name": sender["full_name"] if sender else "",
        "content": content,
        "image_url": "",
        "audio_url": "",
        "shared_post_id": None,
        "shared_post": None,
        "reply_to_id": None,
        "forwarded_from_name": "",
        "is_edited": 0,
        "reactions": [],
        "is_read": 0,
        "is_deleted": 0,
        "created_at": now
    }
    socketio.emit("new_message", payload, room=f"user_{caller_id}")
    socketio.emit("new_message", payload, room=f"user_{receiver_id}")


def _cleanup_active_call(uid, reason="ended", notify_both=False):
    with _state_lock:
        info = active_calls.pop(uid, None)
        if not info:
            return
        peer_id = info["peer_id"]
        peer_info = active_calls.pop(peer_id, None)

    caller_id = info["caller_id"]
    callee_id = peer_id if caller_id == uid else uid
    call_type = info["call_type"]
    answered_at = info.get("answered_at") or (peer_info.get("answered_at") if peer_info else None)

    if answered_at:
        dur = _format_duration(time.time() - answered_at)
        label = "Video qo'ng'iroq" if call_type == "video" else "Audio qo'ng'iroq"
        _log_call_message(caller_id, callee_id, call_type, f"{label} • {dur}")
    elif reason == "rejected":
        _log_call_message(caller_id, callee_id, call_type, "Qo'ng'iroq rad etildi")
    elif reason != "silent":
        _log_call_message(caller_id, callee_id, call_type, "Javobsiz qo'ng'iroq")

    socketio.emit("call_ended", {"by_user_id": uid, "reason": reason}, room=f"user_{peer_id}")
    if notify_both:
        socketio.emit("call_ended", {"by_user_id": uid, "reason": reason}, room=f"user_{uid}")


def _prune_stale_calls():
    now_t = time.time()
    stale_uids = []
    with _state_lock:
        items = list(active_calls.items())
    for uid, info in items:
        peer_id = info.get("peer_id")
        created_at = info.get("created_at", 0)
        answered_at = info.get("answered_at")
        if not is_socket_online(uid) or (peer_id and not is_socket_online(peer_id)):
            stale_uids.append((uid, "disconnected"))
        elif not answered_at and (now_t - created_at) > 60:
            stale_uids.append((uid, "timeout"))
    for uid, rsn in stale_uids:
        if uid in active_calls:
            _cleanup_active_call(uid, reason=rsn, notify_both=True)


@socketio.on("call_offer")
def handle_call_offer(data):
    uid = session.get("user_id")
    if not uid or session.get("screen_locked"):
        return
    try:
        target_id = int(data.get("target_id"))
    except (ValueError, TypeError):
        return
    call_type = "video" if data.get("call_type") == "video" else "audio"
    sdp = data.get("sdp")
    if not sdp or target_id == uid:
        return

    _prune_stale_calls()

    if uid in active_calls:
        _cleanup_active_call(uid, reason="ended")

    if target_id in active_calls:
        if active_calls[target_id].get("peer_id") == uid:
            _cleanup_active_call(target_id, reason="silent")
        else:
            emit("call_busy", {"target_id": target_id, "error": "Suhbatdosh hozir boshqa qo'ng'iroqda (band)."})
            return

    if not is_socket_online(target_id):
        emit("call_error", {"error": "Foydalanuvchi hozir oflayn."})
        return

    conn = get_db()
    caller = conn.execute("SELECT id, full_name, username, avatar_url, avatar_color, is_verified, is_banned FROM users WHERE id = ?", (uid,)).fetchone()
    target = conn.execute("SELECT id, is_banned, call_privacy FROM users WHERE id = ?", (target_id,)).fetchone()
    if not caller or caller["is_banned"] or not target or target["is_banned"]:
        conn.close()
        emit("call_error", {"error": "Qo'ng'iroq qilib bo'lmaydi."})
        return
    if is_blocked_between(conn, uid, target_id):
        conn.close()
        emit("call_error", {"error": "Foydalanuvchi bilan aloqa cheklangan."})
        return

    privacy = target["call_privacy"] or "everyone"
    if privacy == "nobody":
        conn.close()
        emit("call_error", {"error": "Bu foydalanuvchi kiruvchi qo'ng'iroqlarni o'chirib qo'ygan."})
        return
    conn.close()

    now_t = time.time()
    with _state_lock:
        active_calls[uid] = {"peer_id": target_id, "call_type": call_type, "caller_id": uid, "created_at": now_t, "answered_at": None}
        active_calls[target_id] = {"peer_id": uid, "call_type": call_type, "caller_id": uid, "created_at": now_t, "answered_at": None}

    emit("incoming_call", {
        "from_user": {
            "id": caller["id"],
            "full_name": caller["full_name"],
            "username": caller["username"],
            "avatar_url": caller["avatar_url"] or "",
            "avatar_color": caller["avatar_color"],
            "is_verified": bool(caller["is_verified"])
        },
        "call_type": call_type,
        "sdp": sdp
    }, room=f"user_{target_id}")
    emit("call_ringing", {"target_id": target_id})


@socketio.on("call_answer")
def handle_call_answer(data):
    uid = session.get("user_id")
    if not uid or session.get("screen_locked"):
        return
    try:
        target_id = int(data.get("target_id"))
    except (ValueError, TypeError):
        return
    with _state_lock:
        if uid not in active_calls or active_calls[uid].get("peer_id") != target_id:
            return
        sdp = data.get("sdp")
        if not sdp:
            return
        now_t = time.time()
        active_calls[uid]["answered_at"] = now_t
        if target_id in active_calls:
            active_calls[target_id]["answered_at"] = now_t
    emit("call_answered", {"from_id": uid, "sdp": sdp}, room=f"user_{target_id}")


@socketio.on("call_ice")
def handle_call_ice(data):
    uid = session.get("user_id")
    if not uid:
        return
    try:
        target_id = int(data.get("target_id"))
    except (ValueError, TypeError):
        return
    with _state_lock:
        if uid not in active_calls or active_calls[uid].get("peer_id") != target_id:
            return
    candidate = data.get("candidate")
    if candidate:
        emit("call_ice", {"from_id": uid, "candidate": candidate}, room=f"user_{target_id}")


@socketio.on("call_reject")
def handle_call_reject(data):
    uid = session.get("user_id")
    if not uid:
        return
    _cleanup_active_call(uid, reason="rejected")


@socketio.on("call_end")
def handle_call_end(data):
    uid = session.get("user_id")
    if not uid:
        return
    _cleanup_active_call(uid, reason="ended")


@socketio.on("call_toggle_media")
def handle_call_toggle_media(data):
    uid = session.get("user_id")
    with _state_lock:
        if not uid or uid not in active_calls:
            return
        peer_id = active_calls[uid]["peer_id"]
    emit("call_peer_media", {
        "video_enabled": bool(data.get("video_enabled", True)),
        "audio_enabled": bool(data.get("audio_enabled", True))
    }, room=f"user_{peer_id}")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    is_debug = (os.environ.get("FLASK_DEBUG") or "0").strip().lower() in ("1", "true", "yes")
    print(f"Yaqin v10 (Clean Mobile-First Edition) ishga tushdi: http://127.0.0.1:{port}")
    socketio.run(app, host="0.0.0.0", port=port, debug=is_debug, use_reloader=False, allow_unsafe_werkzeug=is_debug)
