import hashlib
import json
import os
import time
import urllib.parse
import urllib.request
import uuid

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _parse_cloudinary_config():
    """CLOUDINARY_URL yoki alohida CLOUDINARY_* o'zgaruvchilarini o'qiydi."""
    cloud_url = (os.environ.get("CLOUDINARY_URL") or "").strip()
    if cloud_url.startswith("cloudinary://"):
        parsed = urllib.parse.urlparse(cloud_url)
        return (parsed.hostname or "").strip(), (parsed.username or "").strip(), (parsed.password or "").strip()
    cloud = (os.environ.get("CLOUDINARY_CLOUD_NAME") or "").strip()
    key = (os.environ.get("CLOUDINARY_API_KEY") or "").strip()
    secret = (os.environ.get("CLOUDINARY_API_SECRET") or "").strip()
    return cloud, key, secret


def is_cloudinary_configured():
    cloud, key, secret = _parse_cloudinary_config()
    return bool(cloud and key and secret)


def _encode_multipart(fields, file_field, filename, file_bytes, content_type):
    boundary = f"----YaqinBoundary{uuid.uuid4().hex}"
    parts = []
    for k, v in fields.items():
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{k}"\r\n\r\n'.encode("utf-8"))
        parts.append(str(v).encode("utf-8"))
        parts.append(b"\r\n")

    parts.append(f"--{boundary}\r\n".encode("utf-8"))
    parts.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'.encode("utf-8")
    )
    parts.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
    parts.append(file_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def upload_to_cloudinary(raw_bytes, filename, folder, kind):
    """Cloudinary Signed Upload API (qo'shimcha kutubxonasiz)."""
    cloud, api_key, api_secret = _parse_cloudinary_config()
    if not (cloud and api_key and api_secret):
        return None, "Cloudinary sozlanmagan."

    resource_type = "image" if kind == "image" else "video"
    timestamp = str(int(time.time()))
    full_folder = f"yaqin/{folder}"

    sig_str = f"folder={full_folder}&timestamp={timestamp}{api_secret}"
    signature = hashlib.sha1(sig_str.encode("utf-8")).hexdigest()

    fields = {
        "api_key": api_key,
        "folder": full_folder,
        "timestamp": timestamp,
        "signature": signature,
    }
    ctype_map = {
        "image": "image/jpeg",
        "video": "video/mp4",
        "audio": "audio/webm",
    }
    body, content_type = _encode_multipart(
        fields, "file", filename, raw_bytes, ctype_map.get(kind, "application/octet-stream")
    )

    url = f"https://api.cloudinary.com/v1_1/{cloud}/{resource_type}/upload"
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", content_type)
    req.add_header("Content-Length", str(len(body)))

    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            secure_url = data.get("secure_url") or data.get("url")
            if not secure_url:
                return None, "Cloudinary javobida havola topilmadi."
            return secure_url, None
    except Exception as exc:
        print(f"[YAQIN CLOUDINARY XATO]: {exc}")
        return None, f"Bulutga yuklashda xatolik: {exc}"


def save_media_bytes(raw_bytes, ext, kind, folder_name, target_dir, url_prefix):
    """Cloudinary ulangan bo'lsa bulutga, bo'lmasa lokal papkaga saqlaydi."""
    filename = f"{uuid.uuid4().hex}{ext}"
    if is_cloudinary_configured():
        cloud_url, err = upload_to_cloudinary(raw_bytes, filename, folder_name, kind)
        if not err and cloud_url:
            return cloud_url, None
        print("[YAQIN STORAGE] Cloudinary xatolik berdi, lokal saqlashga o'tildi:", err)

    os.makedirs(target_dir, exist_ok=True)
    full_path = os.path.join(target_dir, filename)
    with open(full_path, "wb") as f:
        f.write(raw_bytes)
    return f"{url_prefix}/{filename}", None


def delete_media_url(url_path):
    """Lokal faylni xavfsiz (path traversal himoyasi bilan) o'chiradi."""
    if not url_path or not url_path.startswith("/static/uploads/"):
        return
    uploads_root = os.path.realpath(os.path.join(BASE_DIR, "static", "uploads"))
    rel = url_path.lstrip("/")
    full_path = os.path.realpath(os.path.join(BASE_DIR, rel.replace("/", os.sep)))
    try:
        if os.path.commonpath([uploads_root, full_path]) != uploads_root:
            return
    except ValueError:
        return
    if os.path.isfile(full_path):
        try:
            os.remove(full_path)
        except OSError:
            pass


def make_cloudinary_download_url(url_path):
    """Cloudinary havolasini 1 bosishda yuklab olinadigan formatga aylantiradi."""
    if not url_path or "res.cloudinary.com" not in url_path or "/upload/" not in url_path:
        return url_path
    return url_path.replace("/upload/", "/upload/fl_attachment/", 1)
