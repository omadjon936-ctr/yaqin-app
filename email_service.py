import json
import os
import smtplib
import urllib.request
from email.message import EmailMessage

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def load_env_file():
    """Tashqi python-dotenv kutubxonasiz .env faylini o'qish."""
    env_path = os.path.join(BASE_DIR, ".env")
    if not os.path.isfile(env_path):
        return
    try:
        with open(env_path, "r", encoding="utf-8") as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                val = val.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = val
    except OSError:
        pass


load_env_file()


def get_webhook_url():
    return (os.environ.get("EMAIL_WEBHOOK_URL") or "").strip()


def get_smtp_config():
    email = (os.environ.get("SMTP_EMAIL") or "").strip()
    password = (os.environ.get("SMTP_APP_PASSWORD") or "").replace(" ", "").strip()
    host = (os.environ.get("SMTP_HOST") or "smtp.gmail.com").strip()
    try:
        port = int(os.environ.get("SMTP_PORT") or 465)
    except ValueError:
        port = 465
    return email, password, host, port


def is_smtp_configured():
    if get_webhook_url():
        return True
    email, password, _, _ = get_smtp_config()
    return bool(email and password)


def mask_email(email: str) -> str:
    if "@" not in email:
        return email
    name, domain = email.split("@", 1)
    if len(name) <= 2:
        masked = name[0] + "*"
    else:
        masked = name[:2] + "*" * min(5, len(name) - 2) + name[-1]
    return f"{masked}@{domain}"


def _send_via_webhook(webhook_url: str, to_email: str, subject: str, plain_body: str, html_body: str):
    payload = json.dumps({
        "to": to_email,
        "subject": subject,
        "plain": plain_body,
        "html": html_body,
    }).encode("utf-8")

    req = urllib.request.Request(
        webhook_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
        try:
            result = json.loads(raw)
        except json.JSONDecodeError:
            print(f"[YAQIN WEBHOOK XATO]: JSON emas: {raw[:200]}")
            return False, "error", "Google Script ruxsat sozlamasi noto'g'ri ('Hamma' qilib tanlang)."
        if result.get("ok"):
            return True, "smtp", None
        err = result.get("error") or "Noma'lum xatolik"
        print(f"[YAQIN WEBHOOK XATO]: {err}")
        return False, "error", f"Gmail orqali xabar yuborishda xatolik: {err}"
    except Exception as exc:
        print(f"[YAQIN WEBHOOK XATO]: {exc}")
        return False, "error", f"Gmail orqali xabar yuborishda xatolik: {exc}"


def send_otp_email(to_email: str, code: str, purpose: str = "login"):
    """
    Gmail orqali 6 xonali tasdiqlash kodini yuboradi.
    Qaytaradi: (ok: bool, mode: 'smtp'|'dev'|'error', detail: str|None)
    """
    webhook_url = get_webhook_url()
    smtp_email, smtp_pass, smtp_host, smtp_port = get_smtp_config()

    titles = {
        "register": ("Yaqin — Ro'yxatdan o'tish kodi", "Yaqin ilovasida ro'yxatdan o'tishni yakunlash uchun tasdiqlash kodingiz:"),
        "login": ("Yaqin — Kirish uchun tasdiqlash kodi", "Akkauntingizga xavfsiz kirish uchun 6 xonali kodingiz:"),
        "reset": ("Yaqin — Parolni tiklash kodi", "Parolingizni yangilash uchun tasdiqlash kodingiz:"),
    }
    subject, intro = titles.get(purpose, titles["login"])

    plain_body = (
        f"Assalomu alaykum!\n\n"
        f"{intro}\n\n"
        f"KOD: {code}\n\n"
        f"Kod 5 daqiqa davomida amal qiladi. Uni hech kimga bermang!\n"
        f"— Yaqin jamoasi"
    )
    html_body = f"""
    <div style="font-family: 'Inter', 'Segoe UI', Roboto, Arial, sans-serif; background:#090b10; padding:28px; color:#f4f6fb;">
      <div style="max-width:460px; margin:0 auto; background:#12151e; border:1px solid #232838; border-radius:18px; padding:28px; text-align:center;">
        <div style="width:52px; height:52px; border-radius:14px; background:linear-gradient(135deg,#3b82f6,#6366f1); color:#fff; font-weight:800; font-size:24px; line-height:52px; margin:0 auto 14px;">Y</div>
        <h2 style="margin:0 0 8px; font-size:20px; color:#ffffff;">Yaqin — Tasdiqlash kodi</h2>
        <p style="margin:0 0 22px; font-size:14px; color:#94a3b8; line-height:1.5;">{intro}</p>
        <div style="background:#090b10; border:1px dashed #3b82f6; border-radius:12px; padding:16px; font-size:32px; font-weight:800; letter-spacing:8px; color:#3b82f6; margin-bottom:20px;">
          {code}
        </div>
        <p style="margin:0; font-size:12.5px; color:#8b95a9;">
          Kod <strong>5 daqiqa</strong> amal qiladi. Agar bu so'rovni siz yubormagan bo'lsangiz, xabarni e'tiborsiz qoldiring.
        </p>
      </div>
    </div>
    """

    if webhook_url:
        return _send_via_webhook(webhook_url, to_email, subject, plain_body, html_body)

    if not smtp_email or not smtp_pass:
        print("=" * 52)
        print(f"[YAQIN OTP - SINOV REJIMI] Email: {to_email}")
        print(f"[YAQIN OTP - KOD]: {code}  (5 daqiqa amal qiladi)")
        print("Haqiqiy Gmail yuborish uchun .env faylida SMTP_EMAIL va SMTP_APP_PASSWORD yozing.")
        print("=" * 52)
        return True, "dev", code

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = f"Yaqin Ilovasi <{smtp_email}>"
    msg["To"] = to_email
    msg.set_content(plain_body)
    msg.add_alternative(html_body, subtype="html")

    try:
        if smtp_port == 465:
            with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=15) as server:
                server.login(smtp_email, smtp_pass)
                server.send_message(msg)
        else:
            with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as server:
                server.starttls()
                server.login(smtp_email, smtp_pass)
                server.send_message(msg)
        return True, "smtp", None
    except Exception as exc:
        print(f"[YAQIN SMTP XATO]: {exc}")
        return False, "error", f"Gmail orqali xabar yuborishda xatolik: {exc}"
