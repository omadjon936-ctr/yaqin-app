let ME = window.CURRENT_USER;
const CSRF_TOKEN = document.querySelector('meta[name="csrf-token"]')?.content || "";
const _origFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const method = (init.method || "GET").toUpperCase();
  const urlStr = typeof input === "string" ? input : (input && input.url ? input.url : "");
  const isSameOrigin = !urlStr || urlStr.startsWith("/") || urlStr.startsWith(window.location.origin);
  if (isSameOrigin && CSRF_TOKEN && ["POST", "PUT", "DELETE", "PATCH"].includes(method)) {
    const headers = new Headers(init.headers || {});
    if (!headers.has("X-CSRF-Token")) headers.set("X-CSRF-Token", CSRF_TOKEN);
    init = { ...init, headers };
  }
  const resp = await _origFetch(input, init);
  if (resp.status === 423 && typeof isScreenLocked !== "undefined" && !isScreenLocked && ME && ME.has_app_passcode) {
    isScreenLocked = true;
    document.getElementById("appLockOverlay")?.classList.remove("hidden");
  }
  return resp;
};

const socket = io();

let activeSection = "feed";
let feedMode = "all";
let activeHashtag = "";
let reelSort = "all";
let globalReelMuted = false;
let myProfileTab = "posts";

let currentPartner = null;
let replyTarget = null;
let editingMessageId = null;

let usersCache = [];
let conversationsCache = [];
let feedPostsCache = [];
let feedHasMore = false;
let feedNextBeforeId = null;
let feedNextOffset = null;
let feedLoadingMore = false;

let reelsCache = [];
let reelsHasMore = false;
let reelsNextBeforeId = null;
let reelsNextOffset = null;
let reelsLoadingMore = false;

let chatHasMore = false;
let chatOldestId = null;
let chatLoadingOlder = false;

let storyGroups = [];
let myProfileData = null;

// Story player state
let currentStoryGroupIdx = 0;
let currentStoryItemIdx = 0;
let storyTimer = null;
let storyPaused = false;
let storyMuted = false;
let storyElapsed = 0;
let storyDuration = 6000;
let selectedStoryGrad = "linear-gradient(135deg, #3b82f6, #6366f1)";
let activeCommentPostId = null;

// Share / Forward modal state
let shareMode = "post";
let shareTargetId = null;
let selectedShareIds = new Set();

let typingTimeout = null;
let partnerTypingTimer = null;
let deferredPrompt = null;

// Voice recording
let mediaRecorder = null;
let audioChunks = [];
let recSeconds = 0;
let recInterval = null;
let recCancelled = false;

function applyThemeColorMeta(theme) {
  document.documentElement.setAttribute("data-theme", theme || "dark");
  localStorage.setItem("yaqin_theme", theme || "dark");
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "light" ? "#f5f7fa" : "#090b10");
}
applyThemeColorMeta(ME.theme || "dark");

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  document.getElementById("pwaInstallBtn")?.classList.remove("hidden");
});
async function installPWA() {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  document.getElementById("pwaInstallBtn")?.classList.add("hidden");
}

// ---------------- SVG IKONKALAR VA YORDAMCHILAR ----------------

const BLUE_CHECK_SVG = `<span class="verified-svg-wrap" title="Rasmiy tasdiqlangan"><svg viewBox="0 0 24 24" width="16" height="16"><path fill="#3b82f6" d="M12 2l2.39 1.98 3.09-.35.87 2.98 2.65 1.61-.58 3.06L22 14l-1.58 2.72.58 3.06-2.65 1.61-.87 2.98-3.09-.35L12 22l-2.39-1.98-3.09.35-.87-2.98L3 15.78l.58-3.06L2 10l1.58-2.72-.58-3.06 2.65-1.61.87-2.98 3.09.35L12 2z"/><path fill="#fff" d="M10.4 15.6L7.2 12.4l1.4-1.4 1.8 1.8 4.8-4.8 1.4 1.4-6.2 6.2z"/></svg></span>`;
const GOLD_CHECK_SVG = `<span class="verified-svg-wrap" title="Oltin galichka"><svg viewBox="0 0 24 24" width="16" height="16"><path fill="#f59e0b" d="M12 2l2.39 1.98 3.09-.35.87 2.98 2.65 1.61-.58 3.06L22 14l-1.58 2.72.58 3.06-2.65 1.61-.87 2.98-3.09-.35L12 22l-2.39-1.98-3.09.35-.87-2.98L3 15.78l.58-3.06L2 10l1.58-2.72-.58-3.06 2.65-1.61.87-2.98 3.09.35L12 2z"/><path fill="#fff" d="M10.4 15.6L7.2 12.4l1.4-1.4 1.8 1.8 4.8-4.8 1.4 1.4-6.2 6.2z"/></svg></span>`;

const STATUS_BADGES = [
  { key: "",           icon: "—",            label: "Belgisiz" },
  { key: "check_gold", icon: GOLD_CHECK_SVG, label: "Oltin galichka" },
  { key: "diamond",    icon: "💎",           label: "Olmos" },
  { key: "crown",      icon: "👑",           label: "Qirol / Malika" },
  { key: "star",       icon: "⭐",           label: "Yulduz" },
  { key: "fire",       icon: "🔥",           label: "Olov" },
  { key: "bolt",       icon: "⚡",           label: "Faol" },
  { key: "heart",      icon: "💚",           label: "Sodiq" },
  { key: "music",      icon: "🎧",           label: "Musiqa" },
  { key: "work",       icon: "💼",           label: "Ishda" },
  { key: "moon",       icon: "🌙",           label: "Damda" }
];
const SEND_ICON_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
const CHECK_ICON_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

const ICO_HEART = (filled) => `<svg viewBox="0 0 24 24" width="21" height="21" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>`;
const ICO_COMMENT = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
const ICO_SHARE = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
const ICO_DOWNLOAD = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
const ICO_BOOKMARK = (filled) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

function formatCaptionWithHashtags(text) {
  const safe = escapeHtml(text || "");
  return safe.replace(/(#[a-zA-Z0-9_\u0400-\u04FF]+)/g, (tag) =>
    `<span class="hashtag-link" data-hashtag="${tag}">${tag}</span>`
  );
}

document.addEventListener("click", (e) => {
  const tagEl = e.target.closest(".hashtag-link[data-hashtag]");
  if (tagEl) {
    e.stopPropagation();
    filterByHashtag(tagEl.dataset.hashtag);
  }
});

function formatTime(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr.replace(" ", "T") + "Z");
  if (isNaN(d.getTime())) return isoStr.slice(11, 16);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function renderAvatarHtml(user) {
  if (user && user.avatar_url) return `<img src="${escapeHtml(user.avatar_url)}" alt="avatar" />`;
  return escapeHtml((user && user.full_name ? user.full_name[0] : "?").toUpperCase());
}

function badgeHtml(badgeKey) {
  if (!badgeKey) return "";
  if (badgeKey === "check_gold") return GOLD_CHECK_SVG;
  const item = STATUS_BADGES.find((b) => b.key === badgeKey);
  if (!item) return "";
  return `<span class="status-badge-inline" title="${item.label}">${item.icon}</span>`;
}

function verifiedHtml(isVerified, statusBadge = "") {
  return (isVerified ? BLUE_CHECK_SVG : "") + badgeHtml(statusBadge);
}

function getBeaconClass(user) {
  if (!user || user.status_hidden || !user.online) return "";
  const p = user.presence_status || "online";
  if (p === "hidden") return "";
  if (p === "busy") return "beacon-busy";
  if (p === "dnd") return "beacon-dnd";
  return "online beacon-online";
}

function formatGenderLabel(u) {
  if (!u) return "";
  if (u.gender_label) return u.gender_label;
  if (u.gender === "erkak" || u.gender === "male") return "Male";
  if (u.gender === "ayol" || u.gender === "female") return "Female";
  return "";
}

function formatNameAge(u) {
  if (!u) return "";
  return u.age && u.age >= 18 ? `${escapeHtml(u.full_name)}, ${u.age}` : escapeHtml(u.full_name);
}

function getPresenceLabel(user) {
  if (!user) return "";
  if (user.status_hidden) return "faollik yashirin";
  if (!user.online) return user.last_seen ? "oxirgi faollik " + formatTime(user.last_seen) : "yaqinda onlayn edi";
  const p = user.presence_status || "online";
  if (p === "busy") return "🟡 band";
  if (p === "dnd") return "🔴 bezovta qilmang";
  return "🟢 onlayn";
}

// ---------------- AUDIO ENGINE ----------------

const SoundEngine = (() => {
  let ctx = null;
  let masterGain = null;
  let compressor = null;
  let loopTimer = null;
  let activeNodes = [];

  function getVolumeLevel() {
    const vol = typeof ME.sound_volume === "number" ? ME.sound_volume : 85;
    return Math.max(0.15, Math.min(1.0, vol / 100));
  }

  function ensureContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!ctx) {
      ctx = new AudioCtx();
      compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-16, ctx.currentTime);
      compressor.knee.setValueAtTime(18, ctx.currentTime);
      compressor.ratio.setValueAtTime(6, ctx.currentTime);
      compressor.attack.setValueAtTime(0.003, ctx.currentTime);
      compressor.release.setValueAtTime(0.18, ctx.currentTime);
      masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(getVolumeLevel(), ctx.currentTime);
      compressor.connect(masterGain);
      masterGain.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    if (masterGain) masterGain.gain.setValueAtTime(getVolumeLevel(), ctx.currentTime);
    return ctx;
  }

  ["pointerdown", "touchstart", "keydown"].forEach((ev) => {
    window.addEventListener(ev, () => { try { ensureContext(); } catch (e) {} }, { once: false, passive: true });
  });

  function playNote(freq, startOffset, duration, peakGain = 0.55, type = "triangle", harmonics = true) {
    const ac = ensureContext();
    if (!ac) return;
    const t0 = ac.currentTime + startOffset;
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peakGain, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);
    osc.connect(g);
    g.connect(compressor);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
    activeNodes.push(osc);

    if (harmonics) {
      const over = ac.createOscillator();
      const og = ac.createGain();
      over.type = "sine";
      over.frequency.setValueAtTime(freq * 2, t0);
      og.gain.setValueAtTime(0.0001, t0);
      og.gain.linearRampToValueAtTime(peakGain * 0.28, t0 + 0.008);
      og.gain.exponentialRampToValueAtTime(0.0008, t0 + duration * 0.65);
      over.connect(og);
      og.connect(compressor);
      over.start(t0);
      over.stop(t0 + duration * 0.7);
      activeNodes.push(over);
    }
  }

  function playIphoneReflectionBar() {
    [[440, 0, .42, .52], [659.25, .14, .42, .54], [554.37, .28, .42, .50], [880, .44, .55, .62],
     [830.61, .66, .40, .52], [659.25, .82, .40, .50], [739.99, 1.0, .42, .54], [659.25, 1.18, .36, .48],
     [554.37, 1.36, .45, .52], [880, 1.56, .65, .64], [987.77, 1.78, .72, .58]]
      .forEach(([f, off, dur, vol]) => playNote(f, off, dur, vol, "triangle", true));
  }
  function playMarimbaBar() {
    [[587.33, 0, .22, .60], [739.99, .14, .22, .58], [880, .28, .22, .62], [1174.66, .44, .32, .65],
     [880, .64, .22, .55], [987.77, .80, .24, .60], [880, .96, .22, .55], [739.99, 1.12, .28, .56],
     [587.33, 1.32, .24, .58], [880, 1.48, .24, .62], [1174.66, 1.64, .42, .66]]
      .forEach(([f, off, dur, vol]) => playNote(f, off, dur, vol, "sine", true));
  }
  function playTelegramRingBar() {
    [[523.25, 0, .30, .56], [659.25, .15, .30, .58], [783.99, .30, .38, .62], [1046.5, .48, .55, .64],
     [783.99, .85, .30, .56], [880, 1.02, .35, .58], [1046.5, 1.22, .62, .64]]
      .forEach(([f, off, dur, vol]) => playNote(f, off, dur, vol, "triangle", true));
  }
  function playOutgoingRingbackPulse() {
    const ac = ensureContext();
    if (!ac) return;
    const t0 = ac.currentTime;
    const dur = 1.05;
    [425, 450].forEach((freq) => {
      const osc = ac.createOscillator();
      const g = ac.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.28, t0 + 0.04);
      g.gain.setValueAtTime(0.28, t0 + dur - 0.06);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);
      osc.connect(g);
      g.connect(compressor);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
      activeNodes.push(osc);
    });
  }

  function stopLoop() {
    if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
    activeNodes.forEach((n) => { try { n.stop(); } catch (e) {} });
    activeNodes = [];
  }
  function startIncoming(overrideRingtone = null, force = false) {
    stopLoop();
    if (!force && !ME.sound_enabled) return;
    const rt = overrideRingtone || ME.ringtone || "iphone";
    const playBar = () => {
      if (rt === "marimba") playMarimbaBar();
      else if (rt === "telegram") playTelegramRingBar();
      else playIphoneReflectionBar();
    };
    playBar();
    loopTimer = setInterval(playBar, 2600);
  }
  function startOutgoing(force = false) {
    stopLoop();
    if (!force && !ME.sound_enabled) return;
    playOutgoingRingbackPulse();
    loopTimer = setInterval(playOutgoingRingbackPulse, 3100);
  }
  function playSmsIncoming(force = false) {
    if (!force && !ME.sound_enabled) return;
    playNote(1046.50, 0.00, 0.16, 0.56, "sine", true);
    playNote(1318.51, 0.09, 0.18, 0.60, "sine", true);
    playNote(1567.98, 0.18, 0.34, 0.62, "sine", true);
  }
  function playSmsSent(force = false) {
    if (!force && !ME.sound_enabled) return;
    const ac = ensureContext();
    if (!ac) return;
    const t0 = ac.currentTime;
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(520, t0);
    osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.065);
    g.gain.setValueAtTime(0.001, t0);
    g.gain.linearRampToValueAtTime(0.28, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.085);
    osc.connect(g);
    g.connect(compressor);
    osc.start(t0);
    osc.stop(t0 + 0.095);
  }
  function playNotify(force = false) {
    if (!force && !ME.sound_enabled) return;
    playNote(659.25, 0.00, 0.16, 0.44, "triangle", true);
    playNote(880.00, 0.10, 0.24, 0.48, "triangle", true);
  }
  function playCallConnect() {
    if (!ME.sound_enabled) return;
    playNote(587.33, 0.00, 0.14, 0.42, "sine", false);
    playNote(880.00, 0.10, 0.24, 0.46, "sine", false);
  }
  function playCallEnd() {
    if (!ME.sound_enabled) return;
    playNote(523.25, 0.00, 0.16, 0.40, "sine", false);
    playNote(349.23, 0.13, 0.28, 0.36, "sine", false);
  }
  return { startIncoming, startOutgoing, stopLoop, playSmsIncoming, playSmsSent, playNotify, playCallConnect, playCallEnd };
})();

function showToast(text) {
  const wrap = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = text;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function closeModal(id) {
  document.getElementById(id)?.classList.add("hidden");
  if (id === "postDetailModal") document.getElementById("pdModalBody").innerHTML = "";
}

// Custom Confirm Dialog
let _confirmResolver = null;
function showConfirmDialog(text, title = "Tasdiqlash", okLabel = "Tasdiqlash", danger = true) {
  return new Promise((resolve) => {
    _confirmResolver = resolve;
    document.getElementById("confirmDialogTitle").textContent = title;
    document.getElementById("confirmDialogText").textContent = text;
    const okBtn = document.getElementById("confirmDialogOkBtn");
    okBtn.textContent = okLabel;
    okBtn.className = danger ? "btn btn-danger btn-sm" : "btn btn-primary btn-sm";
    document.getElementById("confirmDialogModal").classList.remove("hidden");
  });
}
function resolveConfirmDialog(answer) {
  document.getElementById("confirmDialogModal")?.classList.add("hidden");
  if (_confirmResolver) {
    const fn = _confirmResolver;
    _confirmResolver = null;
    fn(!!answer);
  }
}

// ESC & Backdrop close
const _NON_DISMISSABLE_MODALS = new Set(["appLockOverlay", "activeCallModal", "incomingCallModal", "cameraStudioModal"]);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (typeof isScreenLocked !== "undefined" && isScreenLocked) return;
  if (!document.getElementById("confirmDialogModal")?.classList.contains("hidden")) {
    resolveConfirmDialog(false);
    return;
  }
  const openModals = Array.from(document.querySelectorAll(".modal:not(.hidden)")).filter(
    (m) => !_NON_DISMISSABLE_MODALS.has(m.id)
  );
  const topModal = openModals[openModals.length - 1];
  if (!topModal) return;
  if (topModal.id === "storyViewerModal") closeStoryViewer();
  else if (topModal.id === "chatImagePreviewModal") cancelChatImagePreview();
  else closeModal(topModal.id);
});

document.addEventListener("click", (e) => {
  if (!e.target.classList || !e.target.classList.contains("modal")) return;
  const id = e.target.id;
  if (!id || _NON_DISMISSABLE_MODALS.has(id) || id === "lightboxModal") return;
  if (id === "confirmDialogModal") resolveConfirmDialog(false);
  else if (id === "storyViewerModal") closeStoryViewer();
  else if (id === "chatImagePreviewModal") cancelChatImagePreview();
  else closeModal(id);
});

// Skeletons
function renderFeedSkeleton() {
  const box = document.getElementById("feedPostsList");
  if (!box || feedPostsCache.length) return;
  box.innerHTML = [1, 2].map(() => `
    <div class="skel-post">
      <div class="skel-head">
        <div class="skel-box skel-avatar"></div>
        <div style="flex:1; display:flex; flex-direction:column; gap:6px;">
          <div class="skel-box skel-line" style="width:42%;"></div>
          <div class="skel-box skel-line" style="width:26%; height:10px;"></div>
        </div>
      </div>
      <div class="skel-box skel-media"></div>
      <div class="skel-box skel-line" style="width:68%;"></div>
    </div>
  `).join("");
}

function renderDiscoverSkeleton() {
  const box = document.getElementById("gridSearchView");
  if (!box || usersCache.length) return;
  box.innerHTML = [1, 2, 3, 4, 5, 6].map(() => `<div class="skel-box skel-portrait"></div>`).join("");
}

function renderConversationsSkeleton() {
  const box = document.getElementById("conversationsList");
  if (!box || conversationsCache.length) return;
  box.innerHTML = [1, 2, 3, 4].map(() => `
    <div class="skel-conv">
      <div class="skel-box skel-avatar" style="width:44px; height:44px;"></div>
      <div style="flex:1; display:flex; flex-direction:column; gap:6px;">
        <div class="skel-box skel-line" style="width:55%;"></div>
        <div class="skel-box skel-line" style="width:78%; height:10px;"></div>
      </div>
    </div>
  `).join("");
}

// Double-tap heart pop
function spawnHeartPop(containerEl) {
  if (!containerEl) return;
  const heart = document.createElement("div");
  heart.className = "heart-pop-burst";
  heart.textContent = "❤️";
  containerEl.appendChild(heart);
  setTimeout(() => heart.remove(), 750);
}
function triggerDoubleTapLike(postId, containerEl) {
  spawnHeartPop(containerEl);
  const cached = feedPostsCache.find((x) => x.id === postId) || reelsCache.find((x) => x.id === postId);
  if (!cached || !cached.is_liked) togglePostLike(postId);
}
document.addEventListener("dblclick", (e) => {
  const mediaBox = e.target.closest(".post-media[data-dbl-post]");
  if (mediaBox) {
    e.preventDefault();
    triggerDoubleTapLike(Number(mediaBox.dataset.dblPost), mediaBox);
    return;
  }
  const reelSlide = e.target.closest(".reel-slide[data-reel-id]");
  if (reelSlide && e.target.tagName === "VIDEO") {
    e.preventDefault();
    triggerDoubleTapLike(Number(reelSlide.dataset.reelId), reelSlide);
  }
});

// Mobil klaviatura viewport qulfi
(function initMobileViewportLock() {
  function syncViewport() {
    const vv = window.visualViewport;
    if (vv) {
      document.documentElement.style.setProperty("--vv-height", Math.round(vv.height) + "px");
      document.documentElement.style.setProperty("--vv-top", Math.round(vv.offsetTop) + "px");
    } else {
      document.documentElement.style.setProperty("--vv-height", window.innerHeight + "px");
      document.documentElement.style.setProperty("--vv-top", "0px");
    }
    if (window.scrollY !== 0) window.scrollTo(0, 0);
    if (document.body.classList.contains("mobile-chat-open")) {
      const mc = document.getElementById("messagesContainer");
      if (mc) mc.scrollTop = mc.scrollHeight;
    }
  }
  syncViewport();
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewport);
    window.visualViewport.addEventListener("scroll", syncViewport);
  }
  window.addEventListener("resize", syncViewport);
  window.addEventListener("orientationchange", () => setTimeout(syncViewport, 200));

  const msgInput = document.getElementById("messageInput");
  if (msgInput) {
    msgInput.addEventListener("focus", () => {
      setTimeout(() => {
        syncViewport();
        const mc = document.getElementById("messagesContainer");
        if (mc) mc.scrollTop = mc.scrollHeight;
      }, 220);
    });
  }
})();

function uploadWithProgress(url, formData, wrapId, fillId, pctId) {
  return new Promise((resolve, reject) => {
    const wrap = document.getElementById(wrapId);
    const fill = document.getElementById(fillId);
    const pct = document.getElementById(pctId);
    wrap.classList.remove("hidden");
    fill.style.width = "0%";
    pct.textContent = "0%";

    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    if (CSRF_TOKEN) xhr.setRequestHeader("X-CSRF-Token", CSRF_TOKEN);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        const p = Math.round((ev.loaded / ev.total) * 100);
        fill.style.width = p + "%";
        pct.textContent = p + "%";
      }
    };
    xhr.onload = () => {
      wrap.classList.add("hidden");
      let parsed = {};
      try { parsed = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, data: parsed });
    };
    xhr.onerror = () => {
      wrap.classList.add("hidden");
      reject(new Error("Tarmoq xatoligi"));
    };
    xhr.send(formData);
  });
}

// ---------------- SOCKET.IO REAL-TIME ----------------

let initialDataLoaded = false;

function loadInitialAppData() {
  loadStories();
  loadFeed();
  loadUsers();
  loadConversations();
  loadNotifications();
}

socket.on("connect", () => {
  if (!initialDataLoaded) {
    initialDataLoaded = true;
    loadInitialAppData();
  } else {
    loadConversations();
    loadNotifications();
  }
});

socket.on("user_status", (data) => {
  if (typeof data.online_total === "number") {
    document.getElementById("onlineCounter").textContent = data.online_total;
  }
  let found = false;
  usersCache.forEach((u) => {
    if (u.id === data.user_id) {
      u.online = data.online; u.status_hidden = data.status_hidden; u.last_seen = data.last_seen;
      if (data.presence_status) u.presence_status = data.presence_status;
      if (typeof data.status_badge === "string") u.status_badge = data.status_badge;
      found = true;
    }
  });
  if (!found && data.user_id !== ME.id && data.online) loadUsers();

  conversationsCache.forEach((c) => {
    if (c.id === data.user_id) {
      c.online = data.online; c.status_hidden = data.status_hidden; c.last_seen = data.last_seen;
      if (data.presence_status) c.presence_status = data.presence_status;
      if (typeof data.status_badge === "string") c.status_badge = data.status_badge;
    }
  });
  renderAsideSuggestions();
  renderGridUsers();
  renderConversations();

  if (currentPartner && currentPartner.id === data.user_id) {
    currentPartner.online = data.online; currentPartner.status_hidden = data.status_hidden; currentPartner.last_seen = data.last_seen;
    if (data.presence_status) currentPartner.presence_status = data.presence_status;
    if (typeof data.status_badge === "string") currentPartner.status_badge = data.status_badge;
    updatePartnerHeader();
  }
});

socket.on("new_message", (msg) => {
  const isCurrentChat =
    activeSection === "chats" && currentPartner &&
    ((msg.sender_id === currentPartner.id && msg.receiver_id === ME.id) ||
      (msg.sender_id === ME.id && msg.receiver_id === currentPartner.id));

  if (isCurrentChat) {
    appendMessage(msg);
    if (msg.sender_id === currentPartner.id) socket.emit("mark_read", { sender_id: currentPartner.id });
  }
  if (msg.sender_id !== ME.id) {
    SoundEngine.playSmsIncoming();
    if (!isCurrentChat) {
      if (isScreenLocked) {
        showToast("Yangi xabar keldi");
      } else {
        const preview = msg.shared_post_id ? "Post yubordi" : (msg.audio_url ? "Ovozli xabar" : (msg.content || "Rasm"));
        showToast(`${msg.sender_name}: ${preview}`);
      }
    }
  }
  loadConversations();
});

socket.on("message_edited", (data) => {
  const row = document.querySelector(`[data-msg-id="${data.message_id}"]`);
  if (row) {
    const txt = row.querySelector(".msg-text-body");
    if (txt) txt.textContent = data.content;
    row.querySelector(".msg-edited-tag")?.classList.remove("hidden");
  }
  loadConversations();
});

socket.on("messages_read", (data) => {
  if (currentPartner && data.reader_id === currentPartner.id) {
    document.querySelectorAll(".msg-row.mine .msg-ticks").forEach((el) => {
      el.textContent = "✓✓";
      el.classList.add("read");
    });
  }
});

socket.on("message_deleted", (data) => {
  const row = document.querySelector(`[data-msg-id="${data.message_id}"]`);
  if (row) {
    const bubble = row.querySelector(".msg-bubble");
    if (bubble) { bubble.classList.add("deleted"); bubble.innerHTML = `<div>Xabar o'chirildi</div>`; }
    row.querySelector(".msg-hover-tools")?.remove();
  }
  loadConversations();
});

socket.on("message_reacted", (data) => {
  const box = document.querySelector(`[data-msg-id="${data.message_id}"] .msg-reactions`);
  if (box) box.innerHTML = renderReactionsInner(data.message_id, data.reactions || []);
});

socket.on("new_notification", (n) => { SoundEngine.playNotify(); showToast(n.text); loadNotifications(); });

socket.on("partner_typing", (data) => {
  if (!currentPartner || data.sender_id !== currentPartner.id) return;
  const el = document.getElementById("typingIndicator");
  if (data.is_typing) {
    el.classList.remove("hidden");
    clearTimeout(partnerTypingTimer);
    partnerTypingTimer = setTimeout(() => el.classList.add("hidden"), 2500);
  } else el.classList.add("hidden");
});

socket.on("chat_error", (data) => showToast(data.error || "Xatolik"));
socket.on("force_logout", (data) => {
  showToast(data.reason || "Sessiya yakunlandi.");
  setTimeout(() => { window.location.href = "/auth"; }, 1200);
});

// ---------------- BO'LIMLAR ----------------

function switchSection(section) {
  activeSection = section;
  if (section !== "chats") document.body.classList.remove("mobile-chat-open");
  closeChatMoreMenu();
  const sections = {
    feed: "feedWorkspace", reels: "reelsWorkspace", discover: "discoverWorkspace",
    chats: "chatsWorkspace", profile: "profileWorkspace", admin: "adminWorkspace"
  };

  Object.entries(sections).forEach(([key, id]) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle("hidden", key !== section);
    const cap = key.charAt(0).toUpperCase() + key.slice(1);
    document.getElementById("rail" + cap)?.classList.toggle("active", key === section);
    document.getElementById("bot" + cap)?.classList.toggle("active", key === section);
  });

  if (section !== "reels") document.querySelectorAll(".reel-video").forEach((v) => v.pause());

  if (section === "feed") { loadStories(); loadFeed(); loadUsers(); }
  if (section === "reels") { loadReels(); }
  if (section === "discover") { loadUsers(); }
  if (section === "chats") {
    loadConversations();
    if (window.innerWidth <= 768 && !currentPartner) {
      document.getElementById("sidebar").classList.remove("mobile-hidden");
      document.getElementById("chatArea").classList.add("mobile-hidden");
    }
  }
  if (section === "profile") { loadMyProfile(); loadBlockedList(); }
  if (section === "admin") { loadAdminOverview(); }
}

// ---------------- 1. STORIES ----------------

async function loadStories() {
  const res = await fetch("/api/stories");
  if (!res.ok) return;
  storyGroups = (await res.json()).groups || [];
  renderStoriesBar();
}

function renderStoriesBar() {
  const bar = document.getElementById("storiesBar");
  let html = `
    <div class="story-bubble" onclick="openCreateStoryModal()">
      <div class="story-ring add">
        <div class="story-ring-inner" style="background: ${ME.avatar_color}">${renderAvatarHtml(ME)}</div>
        <span class="story-plus">+</span>
      </div>
      <div class="story-label">Story</div>
    </div>
  `;
  storyGroups.forEach((g, idx) => {
    html += `
      <div class="story-bubble" onclick="openStoryViewer(${idx})">
        <div class="story-ring ${g.has_unseen ? "" : "seen"}">
          <div class="story-ring-inner" style="background: ${g.avatar_color}">${renderAvatarHtml(g)}</div>
        </div>
        <div class="story-label">${g.is_mine ? "Siz" : escapeHtml(g.full_name)}</div>
      </div>
    `;
  });
  bar.innerHTML = html;
}

function openCreateStoryModal() {
  document.getElementById("createStoryForm").reset();
  document.getElementById("createStoryModal").classList.remove("hidden");
}

function selectStoryGrad(btn) {
  document.querySelectorAll(".grad-dot").forEach((b) => b.classList.remove("active"));
  btn.classList.add("active");
  selectedStoryGrad = btn.dataset.grad;
}

document.getElementById("createStoryForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("storySubmitBtn");
  btn.disabled = true;
  const fd = new FormData();
  const file = document.getElementById("storyMediaInput").files[0];
  if (file) fd.append("media", file);
  fd.append("text_content", document.getElementById("storyTextInput").value.trim());
  fd.append("bg_gradient", selectedStoryGrad);

  try {
    const res = await uploadWithProgress("/api/stories", fd, "storyUploadWrap", "storyUploadFill", "storyUploadPct");
    btn.disabled = false;
    if (!res.ok) return showToast(res.data.error || "Story joylanmadi");
    closeModal("createStoryModal");
    showToast("Story joylandi!");
    loadStories();
  } catch (err) {
    btn.disabled = false;
    showToast("Yuklashda xatolik yuz berdi.");
  }
});

function openStoryViewer(groupIdx) {
  if (!storyGroups[groupIdx]) return;
  currentStoryGroupIdx = groupIdx;
  currentStoryItemIdx = 0;
  storyPaused = false;
  document.getElementById("storyViewerModal").classList.remove("hidden");
  showCurrentStory();
}

function closeStoryViewer() {
  clearInterval(storyTimer);
  document.getElementById("storyViewerModal").classList.add("hidden");
  document.getElementById("storyMediaStage").innerHTML = "";
  loadStories();
}

function toggleStoryPause() {
  storyPaused = !storyPaused;
  document.getElementById("btnStoryPause").textContent = storyPaused ? "▶️" : "⏸️";
  const vid = document.querySelector("#storyMediaStage video");
  if (vid) { storyPaused ? vid.pause() : vid.play().catch(() => {}); }
}

function toggleStoryMute() {
  storyMuted = !storyMuted;
  document.getElementById("btnStoryMute").textContent = storyMuted ? "🔇" : "🔊";
  const vid = document.querySelector("#storyMediaStage video");
  if (vid) vid.muted = storyMuted;
}

function showCurrentStory() {
  clearInterval(storyTimer);
  storyPaused = false;
  document.getElementById("btnStoryPause").textContent = "⏸️";

  const group = storyGroups[currentStoryGroupIdx];
  if (!group) return closeStoryViewer();
  const item = group.stories[currentStoryItemIdx];
  if (!item) return closeStoryViewer();

  document.getElementById("storyProgressBars").innerHTML = group.stories.map((_, i) => `
    <div class="story-bar-bg">
      <div class="story-bar-fill ${i < currentStoryItemIdx ? "done" : ""}" id="sbar_${i}"></div>
    </div>
  `).join("");

  document.getElementById("storyAuthorArea").innerHTML = `
    <div class="avatar sm" style="background:${group.avatar_color}">${renderAvatarHtml(group)}</div>
    <div>
      <div style="font-weight:700; font-size:13.5px;">${escapeHtml(group.full_name)} ${verifiedHtml(group.is_verified, group.status_badge)}</div>
      <div style="font-size:11px; opacity:0.8;">${formatTime(item.created_at)}</div>
    </div>
  `;
  document.getElementById("storyAuthorArea").onclick = () => { closeStoryViewer(); openUserProfileModal(group.user_id); };

  document.getElementById("btnStoryDelete").classList.toggle("hidden", !group.is_mine);
  document.getElementById("btnStoryMute").classList.toggle("hidden", item.media_kind !== "video");
  document.getElementById("btnStoryMute").textContent = storyMuted ? "🔇" : "🔊";
  document.getElementById("storyQuickReactions").classList.toggle("hidden", group.is_mine);

  const stage = document.getElementById("storyMediaStage");
  if (item.media_kind === "image") {
    stage.innerHTML = `<img src="${escapeHtml(item.media_url)}" alt="story" />${item.text_content ? `<div class="story-caption-overlay">${escapeHtml(item.text_content)}</div>` : ""}`;
  } else if (item.media_kind === "video") {
    stage.innerHTML = `<video id="activeStoryVideo" src="${escapeHtml(item.media_url)}" autoplay playsinline ${storyMuted ? "muted" : ""}></video>${item.text_content ? `<div class="story-caption-overlay">${escapeHtml(item.text_content)}</div>` : ""}`;
    const vid = document.getElementById("activeStoryVideo");
    vid.onloadedmetadata = () => {
      if (vid.duration && isFinite(vid.duration)) storyDuration = Math.min(60000, Math.max(4000, vid.duration * 1000));
    };
    vid.onended = () => nextStory();
  } else {
    stage.innerHTML = `<div class="story-text-card" style="background:${item.bg_gradient}">${escapeHtml(item.text_content)}</div>`;
  }

  const footer = document.getElementById("storyFooter");
  if (group.is_mine) {
    footer.innerHTML = `<button class="btn btn-outline btn-sm" style="color:#fff; border-color:rgba(255,255,255,0.4);" onclick="showStoryViewers(${item.id})">Ko'rishlar: ${item.views_count}</button>`;
  } else {
    footer.innerHTML = `
      <input type="text" id="storyQuickReply" placeholder="Javob yozish..." onfocus="if(!storyPaused) toggleStoryPause()" />
      <button class="btn btn-primary btn-sm" onclick="sendStoryReply(${group.user_id})">Yuborish</button>
    `;
  }

  fetch(`/api/stories/${item.id}/view`, { method: "POST" });

  storyDuration = item.media_kind === "video" ? 20000 : 6000;
  storyElapsed = 0;
  const fill = document.getElementById(`sbar_${currentStoryItemIdx}`);
  storyTimer = setInterval(() => {
    if (storyPaused) return;
    storyElapsed += 100;
    if (fill) fill.style.width = Math.min(100, (storyElapsed / storyDuration) * 100) + "%";
    if (storyElapsed >= storyDuration) nextStory();
  }, 100);
}

function sendStoryReaction(emoji) {
  const group = storyGroups[currentStoryGroupIdx];
  if (!group || group.is_mine) return;
  socket.emit("send_message", { receiver_id: group.user_id, content: `Storyga reaksiya: ${emoji}` });
  showToast(`${emoji} Reaksiya yuborildi`);
}
function nextStory() {
  const group = storyGroups[currentStoryGroupIdx];
  if (group && currentStoryItemIdx + 1 < group.stories.length) { currentStoryItemIdx++; showCurrentStory(); }
  else if (currentStoryGroupIdx + 1 < storyGroups.length) { currentStoryGroupIdx++; currentStoryItemIdx = 0; showCurrentStory(); }
  else closeStoryViewer();
}
function prevStory() {
  if (currentStoryItemIdx > 0) { currentStoryItemIdx--; showCurrentStory(); }
  else if (currentStoryGroupIdx > 0) { currentStoryGroupIdx--; currentStoryItemIdx = 0; showCurrentStory(); }
}

async function deleteCurrentStory() {
  const group = storyGroups[currentStoryGroupIdx];
  const item = group && group.stories[currentStoryItemIdx];
  if (!item) return;
  if (!storyPaused) toggleStoryPause();
  if (!(await showConfirmDialog("Ushbu storyni butunlay o'chirasizmi?", "Storyni o'chirish", "O'chirish", true))) return;
  if ((await fetch(`/api/stories/${item.id}`, { method: "DELETE" })).ok) { showToast("Story o'chirildi."); closeStoryViewer(); }
}

async function showStoryViewers(storyId) {
  if (!storyPaused) toggleStoryPause();
  const modal = document.getElementById("storyViewersModal");
  const box = document.getElementById("storyViewersList");
  box.innerHTML = `<div class="empty-list">Yuklanmoqda...</div>`;
  modal.classList.remove("hidden");
  const res = await fetch(`/api/stories/${storyId}/viewers`);
  const data = await res.json();
  if (!res.ok) { box.innerHTML = `<div class="empty-list">Ma'lumot olinmadi.</div>`; return; }
  const list = data.viewers || [];
  if (!list.length) { box.innerHTML = `<div class="empty-list">Hali hech kim ko'rmagan.</div>`; return; }
  box.innerHTML = list.map((v) => `
    <div class="notif-item" style="cursor:pointer;" onclick="closeModal('storyViewersModal'); closeStoryViewer(); openUserProfileModal(${v.id})">
      <div class="avatar sm" style="background:${v.avatar_color}">${renderAvatarHtml(v)}</div>
      <div style="flex:1;">
        <div><strong>${escapeHtml(v.full_name)}</strong> ${verifiedHtml(v.is_verified)}</div>
        <div class="user-sub">@${escapeHtml(v.username)} • ${formatTime(v.viewed_at)}</div>
      </div>
    </div>
  `).join("");
}

function sendStoryReply(authorId) {
  const input = document.getElementById("storyQuickReply");
  const text = (input.value || "").trim();
  if (!text) return;
  socket.emit("send_message", { receiver_id: authorId, content: `Storyga javob: ${text}` });
  input.value = "";
  showToast("Javob chatga yuborildi!");
}

// ---------------- 2. LENTA VA POSTLAR ----------------

function setFeedMode(mode) {
  feedMode = mode;
  document.getElementById("feedModeAll").classList.toggle("active", mode === "all");
  document.getElementById("feedModeFollowing").classList.toggle("active", mode === "following");
  document.getElementById("feedModePopular").classList.toggle("active", mode === "popular");
  loadFeed();
}
function filterByHashtag(tag) {
  activeHashtag = tag;
  document.getElementById("activeHashtagText").textContent = tag;
  document.getElementById("activeHashtagChip").classList.remove("hidden");
  switchSection("feed");
  loadFeed();
}
function clearHashtagFilter() {
  activeHashtag = "";
  document.getElementById("activeHashtagChip").classList.add("hidden");
  loadFeed();
}

function openCreatePostModal(type) {
  document.getElementById("createPostForm").reset();
  document.getElementById("cpAllowDownload").checked = true;
  document.getElementById("cpHideLikes").checked = !!ME.hide_like_counts;
  setCreatePostType(type || "post");
  document.getElementById("createPostModal").classList.remove("hidden");
}
function setCreatePostType(type) {
  document.getElementById("cpPostType").value = type;
  document.getElementById("cpTypePost").classList.toggle("active", type === "post");
  document.getElementById("cpTypeReel").classList.toggle("active", type === "reel");
  const input = document.getElementById("cpMediaInput");
  const lbl = document.getElementById("cpMediaLabel");
  if (type === "reel") {
    input.accept = "video/mp4,video/webm,video/quicktime";
    lbl.textContent = "Reels videosi (MP4 / WEBM, 45 MB gacha)";
  } else {
    input.accept = "image/*,video/mp4,video/webm,video/quicktime";
    lbl.textContent = "Rasm yoki video";
  }
}

document.getElementById("createPostForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("cpSubmitBtn");
  btn.disabled = true; btn.textContent = "Yuklanmoqda...";
  const fd = new FormData();
  const ptype = document.getElementById("cpPostType").value;
  fd.append("post_type", ptype);
  fd.append("media", document.getElementById("cpMediaInput").files[0]);
  fd.append("caption", document.getElementById("cpCaptionInput").value.trim());
  fd.append("location", document.getElementById("cpLocationInput").value.trim());
  fd.append("allow_download", document.getElementById("cpAllowDownload").checked ? "1" : "0");
  fd.append("hide_likes", document.getElementById("cpHideLikes").checked ? "1" : "0");
  fd.append("comments_disabled", document.getElementById("cpDisableComments").checked ? "1" : "0");

  try {
    const res = await uploadWithProgress("/api/posts", fd, "postUploadWrap", "postUploadFill", "postUploadPct");
    btn.disabled = false; btn.textContent = "Joylash";
    if (!res.ok) return showToast(res.data.error || "Yuklashda xatolik");
    closeModal("createPostModal");
    showToast(ptype === "reel" ? "Reels joylandi!" : "Post joylandi!");
    loadFeed();
    if (activeSection === "reels") loadReels();
    if (activeSection === "profile") loadMyProfile();
  } catch (err) {
    btn.disabled = false; btn.textContent = "Joylash";
    showToast("Tarmoq xatoligi.");
  }
});

async function loadFeed(append = false) {
  if (append && (feedLoadingMore || !feedHasMore)) return;
  if (append) feedLoadingMore = true;
  else {
    feedHasMore = false; feedNextBeforeId = null; feedNextOffset = null;
    renderFeedSkeleton();
  }

  const params = new URLSearchParams({ mode: feedMode, tag: activeHashtag, limit: "20" });
  if (append) {
    if (feedMode === "popular" && feedNextOffset != null) params.set("offset", String(feedNextOffset));
    else if (feedNextBeforeId != null) params.set("before_id", String(feedNextBeforeId));
  }

  const res = await fetch("/api/feed?" + params.toString());
  feedLoadingMore = false;
  if (!res.ok) return;
  const data = await res.json();
  const batch = data.posts || [];
  feedHasMore = !!data.has_more;
  feedNextBeforeId = data.next_before_id ?? null;
  feedNextOffset = data.next_offset ?? null;

  if (append) {
    const existingIds = new Set(feedPostsCache.map((p) => p.id));
    batch.forEach((p) => { if (!existingIds.has(p.id)) feedPostsCache.push(p); });
  } else {
    feedPostsCache = batch;
  }
  renderFeedPosts();
}

function buildPostCardHtml(p) {
  const mediaHtml = p.media_kind === "video"
    ? `<video src="${escapeHtml(p.media_url)}" controls playsinline preload="metadata"></video>`
    : `<img src="${escapeHtml(p.media_url)}" alt="post" loading="lazy" onclick="openLightbox('${escapeHtml(p.media_url)}')" />`;

  const likesText = p.hide_likes_effective ? "Layklar soni yashirilgan" : `${p.likes_count} ta layk`;
  const dlHtml = (p.allow_download || p.is_mine)
    ? `<a class="action-ico" href="/api/posts/${p.id}/download" download title="Yuklab olish">${ICO_DOWNLOAD}</a>`
    : "";

  return `
    <article class="post-card" data-post-id="${p.id}">
      <div class="post-head">
        <div class="post-author" onclick="openUserProfileModal(${p.user_id})">
          <div class="avatar sm" style="background:${p.avatar_color}">${renderAvatarHtml(p)}</div>
          <div style="min-width:0;">
            <div class="post-author-name">${escapeHtml(p.full_name)} ${verifiedHtml(p.is_verified, p.status_badge)} ${p.is_pinned ? '<span class="tag-pill">Pin</span>' : ''}</div>
            <div class="post-author-sub">@${escapeHtml(p.username)} ${p.location ? "• " + escapeHtml(p.location) : ""}</div>
          </div>
        </div>
        <div style="display:flex; gap:4px; align-items:center;">
          ${!p.is_mine ? `<button class="btn btn-outline btn-sm" data-follow-btn="${p.user_id}" onclick="toggleFollow(${p.user_id})">${p.is_following ? "Obuna ✓" : "Obuna"}</button>` : ""}
          ${p.is_mine ? `
            <button class="icon-btn" onclick="pinPost(${p.id})" title="Pin">📌</button>
            <button class="icon-btn" onclick="openEditPostModal(${p.id})" title="Tahrirlash">✏️</button>
            <button class="icon-btn" onclick="deletePost(${p.id})" title="O'chirish">🗑️</button>
          ` : ""}
        </div>
      </div>

      <div class="post-media" data-dbl-post="${p.id}">
        ${mediaHtml}
        ${p.post_type === "reel" ? `<span class="reel-badge-overlay">Reels</span>` : ""}
      </div>

      <div class="post-actions">
        <div class="post-actions-left">
          <button class="action-ico ${p.is_liked ? "liked" : ""}" data-like-btn="${p.id}" onclick="togglePostLike(${p.id})">${ICO_HEART(p.is_liked)}</button>
          <button class="action-ico" onclick="openCommentsModal(${p.id})">${ICO_COMMENT}<span data-comment-cnt="${p.id}">${p.comments_count}</span></button>
          <button class="action-ico" onclick="openSharePostModal(${p.id})" title="Ulashish">${ICO_SHARE}<span>${p.shares_count || ""}</span></button>
          ${dlHtml}
        </div>
        <div class="post-actions-right">
          <button class="action-ico ${p.is_saved ? "saved" : ""}" data-save-btn="${p.id}" onclick="togglePostSave(${p.id})" title="Saqlash">${ICO_BOOKMARK(p.is_saved)}</button>
        </div>
      </div>

      <div class="post-body">
        <div class="post-likes-line" data-likes-line="${p.id}">${likesText}</div>
        ${p.caption ? `<div class="post-caption"><strong onclick="openUserProfileModal(${p.user_id})">@${escapeHtml(p.username)}</strong>${formatCaptionWithHashtags(p.caption)}</div>` : ""}
        <div class="post-time">${formatTime(p.created_at)}</div>
      </div>
    </article>
  `;
}

function renderFeedPosts() {
  const box = document.getElementById("feedPostsList");
  if (!feedPostsCache.length) {
    box.innerHTML = `
      <div class="post-card empty-list">
        <h3>Hozircha postlar yo'q</h3>
        <p style="margin:8px 0 14px;">Birinchi bo'lib Post, Story yoki Reels joylang!</p>
        <button class="btn btn-primary btn-sm" onclick="openCreatePostModal('post')">+ Post joylash</button>
      </div>
    `;
    return;
  }
  const loadMoreHtml = feedHasMore
    ? `<div style="text-align:center; padding:8px 0 18px;"><button class="btn btn-outline" onclick="loadFeed(true)">Yana yuklash</button></div>`
    : "";
  box.innerHTML = feedPostsCache.map(buildPostCardHtml).join("") + loadMoreHtml;
}

async function openPostDetailModal(postId) {
  document.getElementById("postDetailModal").classList.remove("hidden");
  document.getElementById("pdModalBody").innerHTML = `<div class="empty-list">Yuklanmoqda...</div>`;
  const res = await fetch(`/api/posts/${postId}`);
  const data = await res.json();
  if (!res.ok) {
    document.getElementById("pdModalBody").innerHTML = `<div class="empty-list">${escapeHtml(data.error || "Post topilmadi")}</div>`;
    return;
  }
  const p = data.post;
  document.getElementById("pdModalTitle").textContent = p.post_type === "reel" ? "Reels" : "Post";
  document.getElementById("pdModalBody").innerHTML = buildPostCardHtml(p);
}

async function openEditPostModal(postId) {
  const res = await fetch(`/api/posts/${postId}`);
  if (!res.ok) return;
  const p = (await res.json()).post;
  document.getElementById("epPostId").value = p.id;
  document.getElementById("epCaption").value = p.caption || "";
  document.getElementById("epLocation").value = p.location || "";
  document.getElementById("epAllowDownload").checked = !!p.allow_download;
  document.getElementById("epHideLikes").checked = !!p.hide_likes;
  document.getElementById("epDisableComments").checked = !!p.comments_disabled;
  document.getElementById("editPostModal").classList.remove("hidden");
}

document.getElementById("editPostForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("epPostId").value;
  const res = await fetch(`/api/posts/${id}`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      caption: document.getElementById("epCaption").value,
      location: document.getElementById("epLocation").value,
      allow_download: document.getElementById("epAllowDownload").checked,
      hide_likes: document.getElementById("epHideLikes").checked,
      comments_disabled: document.getElementById("epDisableComments").checked
    })
  });
  if (res.ok) {
    closeModal("editPostModal");
    showToast("Post yangilandi!");
    loadFeed();
    if (activeSection === "profile") loadMyProfile();
  }
});

async function pinPost(postId) {
  const res = await fetch(`/api/posts/${postId}/pin`, { method: "POST" });
  const data = await res.json();
  if (res.ok) {
    showToast(data.is_pinned ? "Profilga qadaldi!" : "Pin olib tashlandi.");
    loadFeed();
    if (activeSection === "profile") loadMyProfile();
  }
}

function syncPostLikeUI(postId, isLiked, likesCount) {
  [feedPostsCache, reelsCache].forEach((arr) => {
    const item = arr.find((x) => x.id === postId);
    if (item) {
      item.is_liked = isLiked;
      if (typeof likesCount === "number") item.likes_count = likesCount;
    }
  });
  document.querySelectorAll(`[data-like-btn="${postId}"]`).forEach((btn) => {
    btn.classList.toggle("liked", isLiked);
    btn.innerHTML = ICO_HEART(isLiked);
  });
  const cached = feedPostsCache.find((x) => x.id === postId) || reelsCache.find((x) => x.id === postId);
  const hideLikes = cached ? !!cached.hide_likes_effective : false;
  if (typeof likesCount === "number") {
    document.querySelectorAll(`[data-likes-line="${postId}"]`).forEach((el) => {
      el.textContent = hideLikes ? "Layklar soni yashirilgan" : `${likesCount} ta layk`;
    });
    document.querySelectorAll(`[data-reel-likes="${postId}"]`).forEach((el) => {
      el.textContent = hideLikes ? "" : String(likesCount);
    });
  }
}

async function togglePostLike(postId) {
  const cached = feedPostsCache.find((x) => x.id === postId) || reelsCache.find((x) => x.id === postId);
  const prevLiked = cached ? !!cached.is_liked : false;
  const prevCount = cached ? (cached.likes_count || 0) : 0;
  syncPostLikeUI(postId, !prevLiked, Math.max(0, prevCount + (prevLiked ? -1 : 1)));

  const res = await fetch(`/api/posts/${postId}/like`, { method: "POST" });
  if (!res.ok) { syncPostLikeUI(postId, prevLiked, prevCount); return; }
  const data = await res.json();
  syncPostLikeUI(postId, !!data.liked, data.likes_count);
}

async function togglePostSave(postId) {
  const cached = feedPostsCache.find((x) => x.id === postId) || reelsCache.find((x) => x.id === postId);
  const prevSaved = cached ? !!cached.is_saved : false;
  const applySaveUI = (val) => {
    [feedPostsCache, reelsCache].forEach((arr) => {
      const it = arr.find((x) => x.id === postId);
      if (it) it.is_saved = val;
    });
    document.querySelectorAll(`[data-save-btn="${postId}"]`).forEach((btn) => {
      btn.classList.toggle("saved", val);
      btn.innerHTML = ICO_BOOKMARK(val);
    });
  };
  applySaveUI(!prevSaved);

  const res = await fetch(`/api/posts/${postId}/save`, { method: "POST" });
  if (!res.ok) { applySaveUI(prevSaved); return; }
  const data = await res.json();
  applySaveUI(!!data.saved);
  showToast(data.saved ? "Saqlanganlarga qo'shildi" : "Saqlanganlardan olindi");
}

async function deletePost(postId) {
  if (!(await showConfirmDialog("Bu postni butunlay o'chirasizmi?", "Postni o'chirish", "O'chirish", true))) return;
  if ((await fetch(`/api/posts/${postId}`, { method: "DELETE" })).ok) {
    showToast("Post o'chirildi.");
    closeModal("postDetailModal");
    loadFeed();
    if (activeSection === "reels") loadReels();
    if (activeSection === "profile") loadMyProfile();
  }
}

// ---------------- SHARE / FORWARD ----------------

async function openSharePostModal(postId) {
  shareMode = "post";
  shareTargetId = postId;
  selectedShareIds = new Set();
  document.getElementById("shareModalTitle").textContent = "Do'stlarga yuborish";
  document.getElementById("shareNoteWrap").classList.remove("hidden");
  document.getElementById("shareNoteInput").value = "";
  document.getElementById("shareSearchInput").value = "";
  document.getElementById("btnShareCopyLink").classList.remove("hidden");

  const found = feedPostsCache.find((x) => x.id === postId) || reelsCache.find((x) => x.id === postId);
  const dlBtn = document.getElementById("btnShareDownload");
  if (!found || found.allow_download || found.is_mine) {
    dlBtn.href = `/api/posts/${postId}/download`;
    dlBtn.classList.remove("hidden");
  } else {
    dlBtn.classList.add("hidden");
  }
  document.getElementById("shareModal").classList.remove("hidden");
  if (!usersCache.length) await loadUsers();
  renderShareRecipients();
}

async function openForwardMessageModal(msgId) {
  shareMode = "message";
  shareTargetId = msgId;
  selectedShareIds = new Set();
  document.getElementById("shareModalTitle").textContent = "Xabarni uzatish";
  document.getElementById("shareNoteWrap").classList.add("hidden");
  document.getElementById("btnShareCopyLink").classList.add("hidden");
  document.getElementById("btnShareDownload").classList.add("hidden");
  document.getElementById("shareSearchInput").value = "";
  document.getElementById("shareModal").classList.remove("hidden");
  if (!usersCache.length) await loadUsers();
  renderShareRecipients();
}

function renderShareRecipients() {
  const q = (document.getElementById("shareSearchInput").value || "").trim().toLowerCase();
  const map = new Map();
  conversationsCache.forEach((c) => map.set(c.id, c));
  usersCache.forEach((u) => { if (!map.has(u.id)) map.set(u.id, u); });
  let list = Array.from(map.values()).filter((u) => u.id !== ME.id);
  if (q) list = list.filter((u) => u.full_name.toLowerCase().includes(q) || (u.username || "").toLowerCase().includes(q));

  const box = document.getElementById("shareRecipientsList");
  if (!list.length) { box.innerHTML = `<div class="empty-list">Foydalanuvchi topilmadi.</div>`; return; }
  box.innerHTML = list.map((u) => {
    const sel = selectedShareIds.has(u.id);
    return `
      <div class="share-user-row ${sel ? "selected" : ""}" onclick="toggleShareRecipient(${u.id})">
        <div class="avatar sm" style="background:${u.avatar_color}">${renderAvatarHtml(u)}</div>
        <div class="user-info">
          <div class="user-name">${escapeHtml(u.full_name)} ${verifiedHtml(u.is_verified, u.status_badge)}</div>
          <div class="user-sub">@${escapeHtml(u.username)} ${u.online && !u.status_hidden ? "• Online" : ""}</div>
        </div>
        <div class="share-check">${sel ? "✓" : ""}</div>
      </div>
    `;
  }).join("");
  document.getElementById("btnConfirmShare").textContent = selectedShareIds.size > 0 ? `Yuborish (${selectedShareIds.size})` : "Yuborish";
}

function toggleShareRecipient(uid) {
  if (selectedShareIds.has(uid)) selectedShareIds.delete(uid);
  else selectedShareIds.add(uid);
  renderShareRecipients();
}

async function confirmShareAction() {
  if (!selectedShareIds.size) return showToast("Kamida bitta qabul qiluvchi tanlang.");
  const ids = Array.from(selectedShareIds);
  if (shareMode === "post") {
    const note = document.getElementById("shareNoteInput").value.trim();
    const res = await fetch(`/api/posts/${shareTargetId}/share`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient_ids: ids, note })
    });
    const data = await res.json();
    if (!res.ok) return showToast(data.error || "Yuborib bo'lmadi");
    closeModal("shareModal");
    showToast(`${data.sent_count} ta chatga yuborildi!`);
  } else {
    const res = await fetch(`/api/messages/${shareTargetId}/forward`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipient_ids: ids })
    });
    const data = await res.json();
    if (!res.ok) return showToast(data.error || "Uzatib bo'lmadi");
    closeModal("shareModal");
    showToast(`Xabar ${data.sent_count} ta chatga uzatildi!`);
  }
}

function copySharedPostLink() {
  const link = `${window.location.origin}/?post=${shareTargetId}`;
  navigator.clipboard?.writeText(link).then(() => showToast("Havola nusxalandi!")).catch(() => showToast(link));
}

// ---------------- IZOHLAR ----------------

async function openCommentsModal(postId) {
  activeCommentPostId = postId;
  document.getElementById("commentsModal").classList.remove("hidden");
  await refreshComments();
}

async function refreshComments() {
  const box = document.getElementById("commentsList");
  const res = await fetch(`/api/posts/${activeCommentPostId}/comments`);
  if (!res.ok) return;
  const data = await res.json();
  document.getElementById("commentsClosedNotice").classList.toggle("hidden", !data.comments_disabled);
  document.getElementById("commentForm").classList.toggle("hidden", !!data.comments_disabled);
  if (!data.comments.length) { box.innerHTML = `<div class="empty-list">Hali izoh yo'q.</div>`; return; }
  box.innerHTML = data.comments.map((c) => `
    <div class="comment-item">
      <div class="avatar sm" style="background:${c.avatar_color}; cursor:pointer;" onclick="closeModal('commentsModal'); openUserProfileModal(${c.user_id})">${renderAvatarHtml(c)}</div>
      <div style="flex:1;">
        <div><strong>${escapeHtml(c.full_name)}</strong> ${verifiedHtml(c.is_verified, c.status_badge)} <span class="user-sub">${formatTime(c.created_at)}</span></div>
        <div>${escapeHtml(c.content)}</div>
      </div>
    </div>
  `).join("");
}

document.getElementById("commentForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("commentInput");
  const content = input.value.trim();
  if (!content || !activeCommentPostId) return;
  const res = await fetch(`/api/posts/${activeCommentPostId}/comments`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Xatolik");
  input.value = "";
  await refreshComments();
  [feedPostsCache, reelsCache].forEach((arr) => {
    const it = arr.find((x) => x.id === activeCommentPostId);
    if (it) it.comments_count = (it.comments_count || 0) + 1;
  });
  document.querySelectorAll(`[data-comment-cnt="${activeCommentPostId}"]`).forEach((el) => {
    el.textContent = String((parseInt(el.textContent, 10) || 0) + 1);
  });
});

// ---------------- REELS ----------------

function setReelSort(sort) {
  reelSort = sort;
  document.getElementById("reelSortAll").classList.toggle("active", sort === "all");
  document.getElementById("reelSortPop").classList.toggle("active", sort === "popular");
  loadReels();
}
function toggleGlobalReelMute() {
  globalReelMuted = !globalReelMuted;
  document.getElementById("btnGlobalReelMute").textContent = globalReelMuted ? "🔇" : "🔊";
  document.querySelectorAll(".reel-video").forEach((v) => { v.muted = globalReelMuted; });
}
function cycleReelSpeed(btn, reelId) {
  const vid = document.getElementById(`reel_vid_${reelId}`);
  if (!vid) return;
  const speeds = [1, 1.5, 2];
  const next = speeds[(speeds.indexOf(vid.playbackRate) + 1) % speeds.length];
  vid.playbackRate = next;
  btn.textContent = next + "x";
}
function seekReelVideo(input, reelId) {
  const vid = document.getElementById(`reel_vid_${reelId}`);
  if (vid && vid.duration) vid.currentTime = (input.value / 100) * vid.duration;
}

function buildReelSlideHtml(r) {
  return `
    <div class="reel-slide" data-reel-id="${r.id}">
      <video id="reel_vid_${r.id}" class="reel-video" src="${escapeHtml(r.media_url)}" loop playsinline preload="metadata" ${globalReelMuted ? "muted" : ""} onclick="this.paused ? this.play() : this.pause()"></video>
      <div class="reel-overlay-bottom">
        <div class="reel-author-row" onclick="openUserProfileModal(${r.user_id})">
          <div class="avatar sm" style="background:${r.avatar_color}">${renderAvatarHtml(r)}</div>
          <strong>@${escapeHtml(r.username)} ${verifiedHtml(r.is_verified, r.status_badge)}</strong>
        </div>
        <div style="font-size:13.5px;">${formatCaptionWithHashtags(r.caption)}</div>
      </div>

      <div class="reel-overlay-right">
        <div class="reel-action-wrap">
          <button class="reel-action-btn ${r.is_liked ? "liked" : ""}" data-like-btn="${r.id}" onclick="togglePostLike(${r.id})">${ICO_HEART(r.is_liked)}</button>
          <span data-reel-likes="${r.id}">${r.hide_likes_effective ? "" : r.likes_count}</span>
        </div>
        <div class="reel-action-wrap">
          <button class="reel-action-btn" onclick="openCommentsModal(${r.id})">${ICO_COMMENT}</button>
          <span data-comment-cnt="${r.id}">${r.comments_count}</span>
        </div>
        <div class="reel-action-wrap">
          <button class="reel-action-btn" onclick="openSharePostModal(${r.id})" title="Ulashish">${ICO_SHARE}</button>
          <span>${r.shares_count || ""}</span>
        </div>
        ${(r.allow_download || r.is_mine) ? `
        <div class="reel-action-wrap">
          <a class="reel-action-btn" href="/api/posts/${r.id}/download" download title="Yuklab olish">${ICO_DOWNLOAD}</a>
        </div>` : ""}
        <div class="reel-action-wrap">
          <button class="reel-action-btn ${r.is_saved ? "saved" : ""}" data-save-btn="${r.id}" onclick="togglePostSave(${r.id})">${ICO_BOOKMARK(r.is_saved)}</button>
        </div>
      </div>

      <div class="reel-controls-bar">
        <input type="range" class="reel-seek" id="reel_seek_${r.id}" min="0" max="100" value="0" oninput="seekReelVideo(this, ${r.id})" />
        <button class="reel-speed-btn" onclick="cycleReelSpeed(this, ${r.id})">1x</button>
      </div>
    </div>
  `;
}

let reelsObserver = null;
async function loadReels(append = false) {
  if (append && (reelsLoadingMore || !reelsHasMore)) return;
  if (append) reelsLoadingMore = true;
  else { reelsHasMore = false; reelsNextBeforeId = null; reelsNextOffset = null; }

  const params = new URLSearchParams({ sort: reelSort, limit: "15" });
  if (append) {
    if (reelSort === "popular" && reelsNextOffset != null) params.set("offset", String(reelsNextOffset));
    else if (reelsNextBeforeId != null) params.set("before_id", String(reelsNextBeforeId));
  }

  const res = await fetch("/api/reels?" + params.toString());
  reelsLoadingMore = false;
  if (!res.ok) return;
  const data = await res.json();
  const batch = data.reels || [];
  reelsHasMore = !!data.has_more;
  reelsNextBeforeId = data.next_before_id ?? null;
  reelsNextOffset = data.next_offset ?? null;

  const box = document.getElementById("reelsContainer");
  if (!append) {
    reelsCache = batch;
    if (!reelsCache.length) {
      box.innerHTML = `
        <div class="empty-list" style="margin-top:120px; color:#fff;">
          <h2>Reels bo'limi hali bo'sh</h2>
          <p style="margin:10px 0 16px; opacity:0.75;">Qisqa video yuklab birinchi Reels muallifi bo'ling.</p>
          <button class="btn btn-primary" onclick="openCreatePostModal('reel')">+ Reels yuklash</button>
        </div>
      `;
      return;
    }
    box.innerHTML = reelsCache.map(buildReelSlideHtml).join("");
  } else {
    const existingIds = new Set(reelsCache.map((r) => r.id));
    const fresh = batch.filter((r) => !existingIds.has(r.id));
    if (!fresh.length) return;
    reelsCache.push(...fresh);
    const frag = document.createElement("div");
    frag.innerHTML = fresh.map(buildReelSlideHtml).join("");
    while (frag.firstElementChild) box.appendChild(frag.firstElementChild);
  }

  reelsCache.forEach((r) => {
    const vid = document.getElementById(`reel_vid_${r.id}`);
    const seek = document.getElementById(`reel_seek_${r.id}`);
    if (vid && seek && !vid.dataset.boundSeek) {
      vid.dataset.boundSeek = "1";
      vid.ontimeupdate = () => { if (vid.duration) seek.value = Math.round((vid.currentTime / vid.duration) * 100); };
    }
  });

  if (reelsObserver) reelsObserver.disconnect();
  reelsObserver = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      const vid = entry.target.querySelector("video");
      if (!vid) return;
      if (entry.isIntersecting) {
        vid.muted = globalReelMuted;
        vid.play().catch(() => {});
        const rid = Number(entry.target.dataset.reelId);
        fetch(`/api/posts/${rid}/view`, { method: "POST" });
        const idx = reelsCache.findIndex((x) => x.id === rid);
        if (reelsHasMore && idx >= reelsCache.length - 2) loadReels(true);
      } else vid.pause();
    });
  }, { threshold: 0.7 });

  box.querySelectorAll(".reel-slide").forEach((s) => reelsObserver.observe(s));
}

// ---------------- 3. ODAMLAR (CLEAN DISCOVER — NO SWIPE, NO MATCHES) ----------------

let discoverSearchTimer = null;

function getCardGradient(color) {
  const c = color || "#3b82f6";
  return `linear-gradient(145deg, ${c} 0%, #111827 100%)`;
}

function onDiscoverSearchInput() {
  const val = (document.getElementById("filterQ")?.value || "").trim();
  document.getElementById("btnClearSearchQ")?.classList.toggle("hidden", !val);
  clearTimeout(discoverSearchTimer);
  discoverSearchTimer = setTimeout(() => loadUsers(), 260);
}

function clearDiscoverSearch() {
  const inp = document.getElementById("filterQ");
  if (inp) inp.value = "";
  document.getElementById("btnClearSearchQ")?.classList.add("hidden");
  loadUsers();
}

function openDiscoverFilterModal() {
  const g = document.getElementById("filterGender")?.value || "";
  document.querySelectorAll(".g-seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.g === g));
  document.getElementById("discoverFilterModal")?.classList.remove("hidden");
}
function selectFilterGender(g) {
  document.getElementById("filterGender").value = g;
  document.querySelectorAll(".g-seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.g === g));
}
function applyDiscoverFilterModal() {
  closeModal("discoverFilterModal");
  loadUsers();
}

function applyQuickChip(chip) {
  document.getElementById("filterGender").value = "";
  document.getElementById("filterOnlineOnly").checked = false;
  document.getElementById("filterVerifiedOnly").checked = false;
  if (chip === "online") document.getElementById("filterOnlineOnly").checked = true;
  else if (chip === "verified") document.getElementById("filterVerifiedOnly").checked = true;
  else if (chip === "ayol") document.getElementById("filterGender").value = "ayol";
  else if (chip === "erkak") document.getElementById("filterGender").value = "erkak";
  loadUsers();
}

function resetDiscoverFilters(fromModal = false) {
  if (document.getElementById("filterQ")) document.getElementById("filterQ").value = "";
  document.getElementById("btnClearSearchQ")?.classList.add("hidden");
  document.getElementById("filterGender").value = "";
  document.getElementById("filterRegion").value = "";
  document.getElementById("filterMinAge").value = "18";
  document.getElementById("filterMaxAge").value = "60";
  document.getElementById("filterOnlineOnly").checked = false;
  document.getElementById("filterVerifiedOnly").checked = false;
  document.querySelectorAll(".g-seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.g === ""));
  if (fromModal) closeModal("discoverFilterModal");
  loadUsers();
}

function syncDiscoverFilterBadges() {
  const q = (document.getElementById("filterQ")?.value || "").trim();
  const gender = document.getElementById("filterGender")?.value || "";
  const region = document.getElementById("filterRegion")?.value || "";
  const minAge = Number(document.getElementById("filterMinAge")?.value || 18);
  const maxAge = Number(document.getElementById("filterMaxAge")?.value || 60);
  const online = !!document.getElementById("filterOnlineOnly")?.checked;
  const verified = !!document.getElementById("filterVerifiedOnly")?.checked;

  let cnt = 0;
  if (gender) cnt++;
  if (region) cnt++;
  if (minAge > 18 || maxAge < 60) cnt++;
  if (online) cnt++;
  if (verified) cnt++;

  const badge = document.getElementById("activeFilterCount");
  if (badge) { badge.textContent = cnt; badge.classList.toggle("hidden", cnt === 0); }
  document.getElementById("btnOpenFilterModal")?.classList.toggle("has-filters", cnt > 0);
  document.getElementById("btnResetAllFilters")?.classList.toggle("hidden", cnt === 0 && !q);

  const isAll = !gender && !region && !online && !verified;
  document.getElementById("chipAll")?.classList.toggle("active", isAll);
  document.getElementById("chipOnline")?.classList.toggle("active", online);
  document.getElementById("chipVerified")?.classList.toggle("active", verified);
  document.getElementById("chipFemale")?.classList.toggle("active", gender === "ayol");
  document.getElementById("chipMale")?.classList.toggle("active", gender === "erkak");
}

async function loadUsers() {
  syncDiscoverFilterBadges();
  renderDiscoverSkeleton();
  const params = new URLSearchParams({
    q: (document.getElementById("filterQ")?.value || "").trim(),
    gender: document.getElementById("filterGender")?.value || "",
    region: document.getElementById("filterRegion")?.value || "",
    min_age: document.getElementById("filterMinAge")?.value || "18",
    max_age: document.getElementById("filterMaxAge")?.value || "99",
    online_only: document.getElementById("filterOnlineOnly")?.checked ? "1" : "0",
    verified_only: document.getElementById("filterVerifiedOnly")?.checked ? "1" : "0"
  });
  const res = await fetch("/api/users?" + params.toString());
  if (!res.ok) return;
  const data = await res.json();
  usersCache = data.users || [];

  if (typeof data.online_total === "number") document.getElementById("onlineCounter").textContent = data.online_total;
  const cntEl = document.getElementById("discoverCountLabel");
  if (cntEl) cntEl.textContent = `${usersCache.length} kishi`;

  renderAsideSuggestions();
  renderGridUsers();
}

function renderAsideSuggestions() {
  const box = document.getElementById("asideSuggestions");
  if (!box) return;
  if (!usersCache.length) { box.innerHTML = `<div class="user-sub">Hozircha foydalanuvchilar yo'q.</div>`; return; }
  box.innerHTML = usersCache.slice(0, 6).map((u) => `
    <div class="aside-user">
      <div class="avatar-wrap" onclick="openUserProfileModal(${u.id})" style="cursor:pointer;">
        <div class="avatar sm" style="background:${u.avatar_color}">${renderAvatarHtml(u)}</div>
        ${u.status_hidden ? "" : `<span class="status-dot ${getBeaconClass(u)}"></span>`}
      </div>
      <div class="user-info" onclick="openUserProfileModal(${u.id})" style="cursor:pointer;">
        <div class="user-name">${formatNameAge(u)} ${verifiedHtml(u.is_verified, u.status_badge)}</div>
        <div class="user-sub">${u.online && !u.status_hidden ? getPresenceLabel(u) : escapeHtml(u.region || "Yaqin")}</div>
      </div>
      <button class="btn btn-outline btn-sm" onclick="openChatFromAnywhere(${u.id})">Yozish</button>
    </div>
  `).join("");
}

function buildPortraitCardHtml(u) {
  const onlinePill = u.online && !u.status_hidden
    ? `<span class="portrait-online-pill"><span class="p-lamp beacon-${u.presence_status || "online"}" style="width:8px; height:8px;"></span> ${u.presence_status === "busy" ? "Band" : (u.presence_status === "dnd" ? "Band" : "Online")}</span>`
    : `<span></span>`;
  const gLbl = formatGenderLabel(u);
  const genderPill = gLbl ? `<span class="portrait-gender-pill">${gLbl}</span>` : "";

  return `
    <div class="portrait-card" onclick="openUserProfileModal(${u.id})">
      <div class="portrait-bg" style="background:${getCardGradient(u.avatar_color)}">
        ${u.avatar_url ? `<img src="${escapeHtml(u.avatar_url)}" alt="avatar" loading="lazy" />` : escapeHtml(u.full_name[0]).toUpperCase()}
      </div>
      <div class="portrait-grad"></div>

      <div class="portrait-top">
        ${onlinePill}
        ${genderPill}
      </div>

      <div class="portrait-bottom">
        <div class="portrait-name">${formatNameAge(u)} ${verifiedHtml(u.is_verified, u.status_badge)}</div>
        <div class="portrait-meta">${escapeHtml(u.region || "@" + u.username)}</div>
        <div class="portrait-actions">
          <button type="button" class="portrait-chat-btn" onclick="event.stopPropagation(); openChatFromAnywhere(${u.id})">Yozish</button>
          <button type="button" class="portrait-prof-btn ${u.is_following ? "following" : ""}" data-follow-btn="${u.id}" onclick="event.stopPropagation(); toggleFollow(${u.id})">${u.is_following ? "Obuna ✓" : "+ Obuna"}</button>
        </div>
      </div>
    </div>
  `;
}

function renderGridUsers() {
  const box = document.getElementById("gridSearchView");
  if (!box) return;
  if (!usersCache.length) {
    box.innerHTML = `
      <div class="discover-empty-card">
        <h3>Mos foydalanuvchilar topilmadi</h3>
        <p class="user-sub">Boshqa filtr tanlab ko'ring yoki barcha filtrlarni tozalang.</p>
        <button class="btn btn-primary btn-sm" style="margin-top:6px;" onclick="resetDiscoverFilters()">Filtrlarni tozalash</button>
      </div>
    `;
    return;
  }
  box.innerHTML = usersCache.map(buildPortraitCardHtml).join("");
}

async function toggleFollow(targetId) {
  const res = await fetch(`/api/follow/${targetId}`, { method: "POST" });
  const data = await res.json();
  if (res.ok) {
    const flw = !!data.following;
    feedPostsCache.forEach((p) => { if (p.user_id === targetId) p.is_following = flw; });
    usersCache.forEach((u) => { if (u.id === targetId) u.is_following = flw; });
    document.querySelectorAll(`[data-follow-btn="${targetId}"]`).forEach((btn) => {
      btn.textContent = flw ? "Obuna ✓" : (btn.classList.contains("portrait-prof-btn") ? "+ Obuna" : "Obuna");
      btn.classList.toggle("following", flw);
    });
    showToast(flw ? "Obuna bo'ldingiz" : "Obuna bekor qilindi");
  }
}

document.getElementById("filterQ")?.addEventListener("keydown", (e) => { if (e.key === "Enter") loadUsers(); });

// ---------------- 4. TELEGRAM CHAT ----------------

async function loadConversations() {
  renderConversationsSkeleton();
  const res = await fetch("/api/conversations");
  if (!res.ok) return;
  conversationsCache = (await res.json()).conversations || [];
  renderConversations();
}

function renderConversations() {
  const list = document.getElementById("conversationsList");
  const totalUnread = conversationsCache.reduce((sum, c) => sum + (c.unread_count || 0), 0);
  const badge = document.getElementById("totalUnreadBadge");
  const botBadge = document.getElementById("botUnreadBadge");
  if (totalUnread > 0) {
    badge.textContent = totalUnread; badge.classList.remove("hidden");
    if (botBadge) { botBadge.textContent = totalUnread; botBadge.classList.remove("hidden"); }
  } else {
    badge.classList.add("hidden");
    if (botBadge) botBadge.classList.add("hidden");
  }

  const q = (document.getElementById("chatSearchInput")?.value || "").trim().toLowerCase();
  const filtered = q ? conversationsCache.filter((c) => c.full_name.toLowerCase().includes(q) || (c.last_message || "").toLowerCase().includes(q)) : conversationsCache;

  if (!filtered.length) {
    list.innerHTML = `<div class="empty-list">Hali suhbatlar yo'q.<br/>Odamlar bo'limidan yozishma boshlang!</div>`;
    return;
  }
  list.innerHTML = filtered.map((c) => `
    <div class="user-card ${currentPartner && currentPartner.id === c.id ? "active" : ""}" onclick="openChat(${c.id})">
      <div class="avatar-wrap">
        <div class="avatar" style="background:${c.avatar_color}">${renderAvatarHtml(c)}</div>
        ${c.status_hidden ? "" : `<span class="status-dot ${getBeaconClass(c)}"></span>`}
      </div>
      <div class="user-info">
        <div class="user-top">
          <span class="user-name">${escapeHtml(c.full_name)} ${verifiedHtml(c.is_verified, c.status_badge)}</span>
          ${c.unread_count > 0 ? `<span class="badge">${c.unread_count}</span>` : `<span class="user-sub">${formatTime(c.last_message_at)}</span>`}
        </div>
        <div class="user-sub">${escapeHtml(c.last_message)}</div>
      </div>
    </div>
  `).join("");
}

function openChatFromAnywhere(userId) {
  closeModal("userProfileModal");
  closeModal("postDetailModal");
  switchSection("chats");
  openChat(userId);
}

async function openChat(userId) {
  chatHasMore = false;
  chatOldestId = null;
  chatLoadingOlder = false;
  const res = await fetch(`/api/messages/${userId}?limit=60`);
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Chatni ochib bo'lmadi");

  currentPartner = data.partner;
  chatHasMore = !!data.has_more;
  chatOldestId = data.oldest_id ?? null;
  clearReplyOrEdit();
  toggleChatMsgSearch(false);

  document.getElementById("chatEmpty").classList.add("hidden");
  document.getElementById("chatActive").classList.remove("hidden");
  document.getElementById("typingIndicator").classList.add("hidden");
  document.getElementById("emojiBar").classList.add("hidden");

  if (window.innerWidth <= 768) {
    document.getElementById("sidebar").classList.add("mobile-hidden");
    document.getElementById("chatArea").classList.remove("mobile-hidden");
    document.body.classList.add("mobile-chat-open");
  }

  updatePartnerHeader();

  const container = document.getElementById("messagesContainer");
  container.innerHTML = "";
  if (!data.messages.length) {
    container.innerHTML = `<div class="empty-list">Salomlashishdan boshlang!</div>`;
  } else {
    if (chatHasMore) {
      const olderWrap = document.createElement("div");
      olderWrap.id = "loadOlderMsgsWrap";
      olderWrap.style.cssText = "text-align:center; padding:4px 0 10px;";
      olderWrap.innerHTML = `<button type="button" class="btn btn-outline btn-sm" onclick="loadOlderMessages()">Oldingi xabarlarni yuklash</button>`;
      container.appendChild(olderWrap);
    }
    data.messages.forEach((m) => appendMessage(m));
  }

  loadConversations();
  document.getElementById("messageInput").focus();
}

async function loadOlderMessages() {
  if (!currentPartner || !chatHasMore || !chatOldestId || chatLoadingOlder) return;
  chatLoadingOlder = true;
  const container = document.getElementById("messagesContainer");
  const prevHeight = container.scrollHeight;
  const wrap = document.getElementById("loadOlderMsgsWrap");
  if (wrap) wrap.innerHTML = `<span class="user-sub">Yuklanmoqda...</span>`;

  const res = await fetch(`/api/messages/${currentPartner.id}?limit=60&before_id=${chatOldestId}`);
  chatLoadingOlder = false;
  if (!res.ok) return;
  const data = await res.json();
  chatHasMore = !!data.has_more;
  chatOldestId = data.oldest_id ?? chatOldestId;

  const olderMsgs = data.messages || [];
  if (wrap) wrap.remove();

  const frag = document.createDocumentFragment();
  if (chatHasMore) {
    const newWrap = document.createElement("div");
    newWrap.id = "loadOlderMsgsWrap";
    newWrap.style.cssText = "text-align:center; padding:4px 0 10px;";
    newWrap.innerHTML = `<button type="button" class="btn btn-outline btn-sm" onclick="loadOlderMessages()">Oldingi xabarlarni yuklash</button>`;
    frag.appendChild(newWrap);
  }
  olderMsgs.forEach((m) => frag.appendChild(buildMessageRowElement(m)));
  container.insertBefore(frag, container.firstChild);
  container.scrollTop = container.scrollHeight - prevHeight;
}

function closeMobileChat() {
  document.getElementById("sidebar").classList.remove("mobile-hidden");
  document.getElementById("chatArea").classList.add("mobile-hidden");
  document.body.classList.remove("mobile-chat-open");
  closeChatMoreMenu();
}
function toggleChatMoreMenu(e) { e.stopPropagation(); document.getElementById("chatMoreMenu")?.classList.toggle("hidden"); }
function closeChatMoreMenu() { document.getElementById("chatMoreMenu")?.classList.add("hidden"); }
document.addEventListener("click", () => closeChatMoreMenu());

function updatePartnerHeader() {
  if (!currentPartner) return;
  const av = document.getElementById("partnerAvatar");
  av.innerHTML = renderAvatarHtml(currentPartner);
  av.style.background = currentPartner.avatar_color;
  const dot = document.getElementById("partnerDot");
  dot.className = "status-dot " + getBeaconClass(currentPartner);
  dot.classList.toggle("hidden", !!currentPartner.status_hidden);

  document.getElementById("partnerName").innerHTML = `${formatNameAge(currentPartner)} ${verifiedHtml(currentPartner.is_verified, currentPartner.status_badge)}`;
  const st = getPresenceLabel(currentPartner);
  document.getElementById("partnerMeta").textContent = currentPartner.region ? `${st} • ${currentPartner.region}` : st;
}

function renderReactionsInner(msgId, reactions) {
  if (!reactions || !reactions.length) return "";
  const counts = {};
  reactions.forEach((r) => { counts[r.emoji] = (counts[r.emoji] || 0) + 1; });
  return Object.entries(counts).map(([em, c]) =>
    `<button class="react-pill" onclick="reactMsg(${msgId}, '${em}')">${em}${c > 1 ? " " + c : ""}</button>`
  ).join("");
}

function renderSharedPostCardHtml(sp) {
  if (!sp) return "";
  if (sp.deleted) return `<div class="shared-post-card" style="padding:10px; font-size:12px; color:var(--muted);">Ulashilgan post o'chirilgan</div>`;
  const media = sp.media_kind === "video"
    ? `<video src="${escapeHtml(sp.media_url)}" muted preload="metadata"></video><span class="reel-badge-overlay">${sp.post_type === "reel" ? "Reels" : "Video"}</span>`
    : `<img src="${escapeHtml(sp.media_url)}" alt="post" loading="lazy" />`;
  return `
    <div class="shared-post-card" onclick="openPostDetailModal(${sp.id})">
      <div class="shared-post-head">
        <div class="mini-avatar" style="width:22px; height:22px; font-size:10px; background:${sp.author_color}">${renderAvatarHtml({ full_name: sp.author_name, avatar_url: sp.author_avatar })}</div>
        <span>@${escapeHtml(sp.author_username)} ${verifiedHtml(sp.author_verified, sp.author_badge)}</span>
      </div>
      <div class="shared-post-media">${media}</div>
      ${sp.caption ? `<div class="shared-post-cap">${escapeHtml(sp.caption)}</div>` : `<div class="shared-post-cap">Ko'rish uchun bosing</div>`}
    </div>
  `;
}

function buildMessageRowElement(msg) {
  const container = document.getElementById("messagesContainer");
  const isMine = msg.sender_id === ME.id;
  const row = document.createElement("div");
  row.className = "msg-row " + (isMine ? "mine" : "theirs");
  row.setAttribute("data-msg-id", msg.id);

  if (msg.is_deleted) {
    row.innerHTML = `<div class="msg-bubble deleted"><div>Xabar o'chirildi</div></div>`;
  } else {
    const fwdHtml = msg.forwarded_from_name ? `<div class="msg-fwd-tag">↪️ Uzatilgan: ${escapeHtml(msg.forwarded_from_name)}</div>` : "";
    let replyHtml = "";
    if (msg.reply_to_id && msg.reply_sender_name) {
      const rTxt = msg.reply_audio ? "Ovozli xabar" : (msg.reply_content || (msg.reply_image ? "Rasm" : ""));
      replyHtml = `<div class="msg-reply-quote"><div class="msg-reply-name">${escapeHtml(msg.reply_sender_name)}</div><div class="msg-reply-text">${escapeHtml(rTxt)}</div></div>`;
    }
    const sharedHtml = msg.shared_post ? renderSharedPostCardHtml(msg.shared_post) : "";
    const imgHtml = msg.image_url ? `<img class="msg-img" src="${escapeHtml(msg.image_url)}" loading="lazy" onclick="openLightbox('${escapeHtml(msg.image_url)}')" />` : "";
    const audioHtml = msg.audio_url ? `<audio class="msg-audio" controls src="${escapeHtml(msg.audio_url)}"></audio>` : "";
    const textHtml = msg.content ? `<div class="msg-text-body">${escapeHtml(msg.content)}</div>` : "";
    const editedTag = `<span class="msg-edited-tag ${msg.is_edited ? "" : "hidden"}">tahrir.</span>`;
    const ticksHtml = isMine ? `<span class="msg-ticks ${msg.is_read ? "read" : ""}">${msg.is_read ? "✓✓" : "✓"}</span>` : "";

    const preview = msg.content || (msg.shared_post_id ? "Post" : (msg.audio_url ? "Ovozli xabar" : "Rasm"));
    const senderLabel = isMine ? ME.full_name : (currentPartner ? currentPartner.full_name : "Foydalanuvchi");

    const toolsHtml = `
      <div class="msg-hover-tools">
        <button type="button" class="tiny-tool" data-action="reply" title="Javob">↩️</button>
        <button type="button" class="tiny-tool" data-action="forward" title="Uzatish">↪️</button>
        <button type="button" class="tiny-tool" data-action="react" title="❤️">❤️</button>
        ${isMine && msg.content && !msg.shared_post_id ? `<button type="button" class="tiny-tool" data-action="edit" title="Tahrirlash">✏️</button>` : ""}
        ${isMine ? `<button type="button" class="tiny-tool" data-action="delete" title="O'chirish">🗑️</button>` : ""}
      </div>
    `;

    const bubbleHtml = `
      <div class="msg-bubble">
        ${fwdHtml}${replyHtml}${sharedHtml}${imgHtml}${audioHtml}${textHtml}
        <div class="msg-reactions">${renderReactionsInner(msg.id, msg.reactions)}</div>
        <div class="msg-footer">${editedTag}<span>${formatTime(msg.created_at)}</span>${ticksHtml}</div>
      </div>
    `;
    row.innerHTML = isMine ? (toolsHtml + bubbleHtml) : (bubbleHtml + toolsHtml);

    row.querySelector('[data-action="reply"]')?.addEventListener("click", () => setReply(msg.id, senderLabel, preview));
    row.querySelector('[data-action="forward"]')?.addEventListener("click", () => openForwardMessageModal(msg.id));
    row.querySelector('[data-action="react"]')?.addEventListener("click", () => reactMsg(msg.id, "❤️"));
    row.querySelector('[data-action="edit"]')?.addEventListener("click", () => {
      const liveText = row.querySelector(".msg-text-body")?.textContent || msg.content || "";
      startEditMessage(msg.id, liveText);
    });
    row.querySelector('[data-action="delete"]')?.addEventListener("click", () => deleteMessage(msg.id));
  }
  const bub = row.querySelector(".msg-bubble");
  if (bub && !msg.is_deleted) {
    bub.addEventListener("click", (ev) => {
      if (ev.target.closest("button, a, audio, img, .shared-post-card")) return;
      const wasOpen = row.classList.contains("tools-open");
      container.querySelectorAll(".msg-row.tools-open").forEach((el) => el.classList.remove("tools-open"));
      if (!wasOpen) row.classList.add("tools-open");
    });
  }
  return row;
}

function appendMessage(msg) {
  const container = document.getElementById("messagesContainer");
  container.querySelector(".empty-list")?.remove();
  container.appendChild(buildMessageRowElement(msg));
  container.scrollTop = container.scrollHeight;
}

function setReply(msgId, senderName, text) {
  editingMessageId = null;
  replyTarget = { id: msgId, name: senderName, text };
  document.getElementById("replyBarName").textContent = senderName;
  document.getElementById("replyBarText").textContent = text;
  document.getElementById("replyBar").classList.remove("hidden");
  document.getElementById("btnSendMsg").innerHTML = SEND_ICON_SVG;
  document.getElementById("messageInput").focus();
}
function startEditMessage(msgId, currentText) {
  replyTarget = null;
  editingMessageId = msgId;
  document.getElementById("replyBarName").textContent = "Xabarni tahrirlash";
  document.getElementById("replyBarText").textContent = currentText;
  document.getElementById("replyBar").classList.remove("hidden");
  document.getElementById("messageInput").value = currentText;
  document.getElementById("btnSendMsg").innerHTML = CHECK_ICON_SVG;
  document.getElementById("messageInput").focus();
}
function clearReplyOrEdit() {
  replyTarget = null;
  if (editingMessageId) { editingMessageId = null; document.getElementById("messageInput").value = ""; }
  document.getElementById("replyBar").classList.add("hidden");
  document.getElementById("btnSendMsg").innerHTML = SEND_ICON_SVG;
}

function reactMsg(msgId, emoji) { socket.emit("react_message", { message_id: msgId, emoji }); }
async function deleteMessage(msgId) {
  if (await showConfirmDialog("Bu xabarni o'chirasizmi?", "Xabarni o'chirish", "O'chirish", true)) {
    await fetch(`/api/messages/${msgId}`, { method: "DELETE" });
  }
}
function toggleEmojiBar() { document.getElementById("emojiBar").classList.toggle("hidden"); }
function insertEmoji(em) { const i = document.getElementById("messageInput"); i.value += em; i.focus(); }

// Chat ichida xabar qidirish
let chatSearchMatches = [];
let chatSearchIdx = -1;
function toggleChatMsgSearch(forceState = null) {
  const bar = document.getElementById("chatMsgSearchBar");
  if (!bar) return;
  const open = forceState !== null ? forceState : bar.classList.contains("hidden");
  bar.classList.toggle("hidden", !open);
  if (open) { document.getElementById("chatMsgSearchInput")?.focus(); runChatMsgSearch(); }
  else {
    const inp = document.getElementById("chatMsgSearchInput");
    if (inp) inp.value = "";
    const cnt = document.getElementById("chatMsgSearchCount");
    if (cnt) cnt.textContent = "";
    document.querySelectorAll(".msg-row.search-match, .msg-row.search-current").forEach((r) => r.classList.remove("search-match", "search-current"));
    chatSearchMatches = []; chatSearchIdx = -1;
  }
}
function runChatMsgSearch() {
  const q = (document.getElementById("chatMsgSearchInput")?.value || "").trim().toLowerCase();
  document.querySelectorAll(".msg-row.search-match, .msg-row.search-current").forEach((r) => r.classList.remove("search-match", "search-current"));
  chatSearchMatches = []; chatSearchIdx = -1;
  const cnt = document.getElementById("chatMsgSearchCount");
  if (!q) { if (cnt) cnt.textContent = ""; return; }
  document.querySelectorAll("#messagesContainer .msg-row").forEach((row) => {
    const body = row.querySelector(".msg-text-body");
    if (body && body.textContent.toLowerCase().includes(q)) { row.classList.add("search-match"); chatSearchMatches.push(row); }
  });
  if (chatSearchMatches.length) { chatSearchIdx = chatSearchMatches.length - 1; focusChatSearchMatch(); }
  else if (cnt) cnt.textContent = "0/0";
}
function stepChatMsgSearch(dir) {
  if (!chatSearchMatches.length) return;
  chatSearchIdx = (chatSearchIdx + dir + chatSearchMatches.length) % chatSearchMatches.length;
  focusChatSearchMatch();
}
function focusChatSearchMatch() {
  document.querySelectorAll(".msg-row.search-current").forEach((r) => r.classList.remove("search-current"));
  const target = chatSearchMatches[chatSearchIdx];
  if (target) { target.classList.add("search-current"); target.scrollIntoView({ behavior: "smooth", block: "center" }); }
  const cnt = document.getElementById("chatMsgSearchCount");
  if (cnt) cnt.textContent = `${chatSearchIdx + 1}/${chatSearchMatches.length}`;
}

// Chat image preview + caption
let pendingChatImageFile = null;
let pendingChatImageUrl = null;
function uploadChatImage(e) {
  const file = e.target.files[0]; e.target.value = "";
  if (!file || !currentPartner) return;
  pendingChatImageFile = file;
  if (pendingChatImageUrl) URL.revokeObjectURL(pendingChatImageUrl);
  pendingChatImageUrl = URL.createObjectURL(file);
  document.getElementById("chatImagePreviewEl").src = pendingChatImageUrl;
  document.getElementById("chatImageCaptionInput").value = "";
  document.getElementById("chatImagePreviewModal").classList.remove("hidden");
  setTimeout(() => document.getElementById("chatImageCaptionInput")?.focus(), 80);
}
function cancelChatImagePreview() {
  pendingChatImageFile = null;
  if (pendingChatImageUrl) { URL.revokeObjectURL(pendingChatImageUrl); pendingChatImageUrl = null; }
  document.getElementById("chatImagePreviewModal")?.classList.add("hidden");
}
document.getElementById("chatImagePreviewForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingChatImageFile || !currentPartner) return;
  const btn = document.getElementById("btnSendChatImagePreview");
  btn.disabled = true; btn.textContent = "Yuklanmoqda...";
  const caption = (document.getElementById("chatImageCaptionInput").value || "").trim();
  const fd = new FormData(); fd.append("image", pendingChatImageFile);
  try {
    const res = await fetch("/api/chat/upload", { method: "POST", body: fd });
    const data = await res.json();
    if (!res.ok) return showToast(data.error || "Rasm yuklanmadi");
    socket.emit("send_message", { receiver_id: currentPartner.id, content: caption, image_url: data.image_url, reply_to_id: replyTarget ? replyTarget.id : null });
    SoundEngine.playSmsSent();
    clearReplyOrEdit();
    cancelChatImagePreview();
  } finally {
    btn.disabled = false; btn.textContent = "Yuborish";
  }
});

// Voice recording
async function startVoiceRecording() {
  if (!currentPartner) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return showToast("Brauzer mikrofonni qo'llab-quvvatlamaydi.");
  try {S
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = []; recCancelled = false;
    mediaRecorder = new MediaRecorder(stream);
    mediaRecorder.ondataavailable = (ev) => { if (ev.data.size > 0) audioChunks.push(ev.data); };
    mediaRecorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      if (recCancelled || !audioChunks.length) return;
      const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType || "audio/webm" });
      const fd = new FormData(); fd.append("audio", blob, "voice_audio.webm");
      const res = await fetch("/api/chat/upload", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || "Ovozli xabar yuklanmadi");
      socket.emit("send_message", { receiver_id: currentPartner.id, content: "", audio_url: data.audio_url, reply_to_id: replyTarget ? replyTarget.id : null });
      clearReplyOrEdit();
    };
    mediaRecorder.start();
    recSeconds = 0;
    document.getElementById("voiceRecTimer").textContent = "00:00";
    document.getElementById("voiceRecBar").classList.remove("hidden");
    recInterval = setInterval(() => {
      recSeconds++;
      document.getElementById("voiceRecTimer").textContent = `${String(Math.floor(recSeconds / 60)).padStart(2, "0")}:${String(recSeconds % 60).padStart(2, "0")}`;
    }, 1000);
  } catch (err) { showToast("Mikrofonga ruxsat berilmadi."); }
}
function stopAndSendVoice() { clearInterval(recInterval); document.getElementById("voiceRecBar").classList.add("hidden"); if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop(); }
function cancelVoiceRecording() { recCancelled = true; clearInterval(recInterval); document.getElementById("voiceRecBar").classList.add("hidden"); if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop(); }

document.getElementById("messageForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentPartner) return;
  const input = document.getElementById("messageInput");
  const content = input.value.trim();
  if (!content) return;

  if (editingMessageId) {
    const res = await fetch(`/api/messages/${editingMessageId}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content })
    });
    if (res.ok) { clearReplyOrEdit(); showToast("Xabar tahrirlandi"); }
    return;
  }

  socket.emit("send_message", { receiver_id: currentPartner.id, content, reply_to_id: replyTarget ? replyTarget.id : null });
  SoundEngine.playSmsSent();
  socket.emit("typing", { receiver_id: currentPartner.id, is_typing: false });
  document.getElementById("emojiBar").classList.add("hidden");
  clearReplyOrEdit();
  input.value = "";
});

document.getElementById("messageInput").addEventListener("input", () => {
  if (!currentPartner) return;
  socket.emit("typing", { receiver_id: currentPartner.id, is_typing: true });
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => { if (currentPartner) socket.emit("typing", { receiver_id: currentPartner.id, is_typing: false }); }, 1200);
});

// ---------------- 5. PROFIL VA SOZLAMALAR ----------------

async function loadMyProfile() {
  const res = await fetch(`/api/profile/${ME.id}`);
  if (!res.ok) return;
  myProfileData = await res.json();
  const p = myProfileData.profile;
  ME = p;

  document.getElementById("myStatPosts").textContent = p.posts_count;
  document.getElementById("myStatFollowers").textContent = p.followers_count;
  document.getElementById("myStatFollowing").textContent = p.following_count;
  document.getElementById("myProfileName").innerHTML = `${escapeHtml(p.full_name)} ${verifiedHtml(p.is_verified, p.status_badge)}`;
  document.getElementById("myProfileUsername").textContent = "@" + p.username;
  const metaParts = [];
  if (p.age >= 18) metaParts.push(`${p.age} yosh`);
  const gLbl = formatGenderLabel(p);
  if (gLbl) metaParts.push(gLbl);
  if (p.region) metaParts.push(p.region);
  document.getElementById("myProfileMeta").textContent = metaParts.join(" • ") || "Profil ma'lumotlari to'ldirilmagan";
  document.getElementById("myProfileBio").textContent = p.bio || "";
  document.getElementById("myProfileInterests").textContent = p.interests || "";
  renderMyProfileTab();
}

function switchMyProfileTab(tab) {
  myProfileTab = tab;
  ["posts", "reels", "saved", "settings"].forEach((t) => {
    document.getElementById("pTab" + t.charAt(0).toUpperCase() + t.slice(1))?.classList.toggle("active", t === tab);
  });
  document.getElementById("myMediaGrid").classList.toggle("hidden", tab === "settings");
  document.getElementById("mySettingsPanel").classList.toggle("hidden", tab !== "settings");
  if (tab !== "settings") renderMyProfileTab();
}

function renderMyProfileTab() {
  const grid = document.getElementById("myMediaGrid");
  if (!myProfileData) return;
  const items = myProfileData[myProfileTab] || [];
  if (!items.length) { grid.innerHTML = `<div class="empty-list" style="grid-column:1/-1;">Bu bo'limda hali kontent yo'q.</div>`; return; }
  grid.innerHTML = items.map((p) => `
    <div class="ig-grid-item" onclick="openPostDetailModal(${p.id})">
      ${p.is_pinned ? `<span class="ig-pin-badge">Pin</span>` : ""}
      ${p.media_kind === "video"
        ? `<video src="${escapeHtml(p.media_url)}" muted preload="metadata"></video><span class="ig-grid-badge">Reels</span>`
        : `<img src="${escapeHtml(p.media_url)}" alt="post" loading="lazy" />`}
      <div class="ig-grid-overlay">❤️ ${p.likes_count} &nbsp; 💬 ${p.comments_count}</div>
    </div>
  `).join("");
}

async function openUserProfileModal(userId) {
  if (userId === ME.id) { switchSection("profile"); return; }
  document.getElementById("userProfileModal").classList.remove("hidden");
  document.getElementById("upModalBody").innerHTML = `<div class="empty-list">Yuklanmoqda...</div>`;
  const res = await fetch(`/api/profile/${userId}`);
  const data = await res.json();
  if (!res.ok) { document.getElementById("upModalBody").innerHTML = `<div class="empty-list">${escapeHtml(data.error || "Xatolik")}</div>`; return; }

  const p = data.profile;
  document.getElementById("upModalTitle").textContent = "@" + p.username;
  const allMedia = [...data.posts, ...data.reels];
  const avatarZoomAttr = p.avatar_url ? `style="background:${p.avatar_color}; cursor:zoom-in;" onclick="openLightbox('${escapeHtml(p.avatar_url)}')"` : `style="background:${p.avatar_color}"`;
  const metaParts = [];
  if (p.online && !p.status_hidden) metaParts.push("Online");
  const gLbl = formatGenderLabel(p);
  if (gLbl) metaParts.push(gLbl);
  if (p.region) metaParts.push(p.region);

  document.getElementById("upModalBody").innerHTML = `
    <div class="ig-profile-header" style="margin-bottom:14px;">
      <div class="avatar lg" ${avatarZoomAttr}>${renderAvatarHtml(p)}</div>
      <div class="ig-info-col">
        <div class="ig-top-row">
          <h3>${formatNameAge(p)} ${verifiedHtml(p.is_verified, p.status_badge)}</h3>
        </div>
        <div class="user-sub" style="margin-bottom:8px;">${escapeHtml(metaParts.join(" • "))}</div>
        <div class="ig-stats-row">
          <span><strong>${p.posts_count}</strong> post</span>
          <span><strong>${p.followers_count}</strong> obunachi</span>
          <span><strong>${p.following_count}</strong> obuna</span>
        </div>
        ${p.bio ? `<div class="bio-text">${escapeHtml(p.bio)}</div>` : ""}
        ${p.interests ? `<div class="user-tags">${escapeHtml(p.interests)}</div>` : ""}
        <div style="display:flex; gap:8px; margin-top:12px; flex-wrap:wrap;">
          <button class="btn btn-primary btn-sm" onclick="openChatFromAnywhere(${p.id})">Yozish</button>
          <button class="btn btn-outline btn-sm" onclick="toggleFollow(${p.id}).then(()=>openUserProfileModal(${p.id}))">${p.is_following ? "Obuna ✓" : "+ Obuna"}</button>
          <button class="btn btn-outline btn-sm" onclick="callUserFromProfile(${p.id}, 'audio')">Audio</button>
          <button class="btn btn-outline btn-sm" onclick="callUserFromProfile(${p.id}, 'video')">Video</button>
        </div>
      </div>
    </div>
    <div class="ig-grid">
      ${allMedia.length ? allMedia.map((m) => `
        <div class="ig-grid-item" onclick="closeModal('userProfileModal'); openPostDetailModal(${m.id})">
          ${m.is_pinned ? `<span class="ig-pin-badge">Pin</span>` : ""}
          ${m.media_kind === "video"
            ? `<video src="${escapeHtml(m.media_url)}" muted preload="metadata"></video><span class="ig-grid-badge">Reels</span>`
            : `<img src="${escapeHtml(m.media_url)}" alt="post" loading="lazy" />`}
          <div class="ig-grid-overlay">❤️ ${m.likes_count} &nbsp; 💬 ${m.comments_count}</div>
        </div>
      `).join("") : `<div class="empty-list" style="grid-column:1/-1;">Hali post joylamagan.</div>`}
    </div>
  `;
}

function updateMyAvatarUI(user) {
  ME = user;
  document.getElementById("myNameLabel").textContent = user.full_name;
  document.getElementById("myMiniAvatar").innerHTML = renderAvatarHtml(user);
  document.getElementById("settingsAvatarPreview").innerHTML = renderAvatarHtml(user);
  document.getElementById("myProfileBigAvatar").innerHTML = renderAvatarHtml(user);
  const lockAv = document.getElementById("lockUserAvatar");
  if (lockAv) lockAv.innerHTML = renderAvatarHtml(user);
  const lockNm = document.getElementById("lockUserName");
  if (lockNm) lockNm.textContent = user.full_name;
  const setupAv = document.getElementById("setupAvatarPreview");
  if (setupAv) setupAv.innerHTML = renderAvatarHtml(user);
  if (user.profile_completed) document.getElementById("profileCompleteBanner")?.classList.add("hidden");
}

async function uploadAvatar(e) {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const fd = new FormData(); fd.append("avatar", file);
  const res = await fetch("/api/profile/avatar", { method: "POST", body: fd });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Rasm yuklanmadi");
  updateMyAvatarUI(data.user); showToast("Avatar yangilandi!");
}
async function deleteAvatar() {
  const res = await fetch("/api/profile/avatar", { method: "DELETE" });
  const data = await res.json();
  if (res.ok) { updateMyAvatarUI(data.user); showToast("Avatar o'chirildi."); }
}
async function uploadVerifySelfie(e) {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const fd = new FormData(); fd.append("selfie", file);
  const res = await fetch("/api/profile/verify", { method: "POST", body: fd });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Yuborilmadi");
  document.getElementById("verifyStatusDesc").textContent = "Arizangiz tekshiruvda...";
  showToast("Verifikatsiya arizasi yuborildi!");
}

document.getElementById("profileForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msgEl = document.getElementById("profileMsg"); msgEl.classList.add("hidden");
  const res = await fetch("/api/profile", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      full_name: document.getElementById("editName").value,
      username: document.getElementById("editUsername").value,
      age: document.getElementById("editAge").value,
      gender: document.getElementById("editGender")?.value || ME.gender || "",
      region: document.getElementById("editRegion").value,
      interests: document.getElementById("editInterests").value,
      bio: document.getElementById("editBio").value
    })
  });
  const data = await res.json();
  if (!res.ok) { msgEl.textContent = data.error || "Xatolik"; msgEl.classList.remove("hidden"); return; }
  updateMyAvatarUI(data.user); loadMyProfile(); showToast("Profil saqlandi!");
});

async function saveAppSettings(extra = {}) {
  const theme = document.getElementById("setTheme")?.value || ME.theme || "dark";
  applyThemeColorMeta(theme);

  const payload = {
    hide_online: document.getElementById("setHideOnline")?.checked ?? !!ME.hide_online,
    hide_like_counts: document.getElementById("setHideLikes")?.checked ?? !!ME.hide_like_counts,
    call_privacy: document.getElementById("setCallPrivacy")?.value || ME.call_privacy || "everyone",
    otp_login_enabled: document.getElementById("setOtpLogin")?.checked ?? true,
    app_lock_timeout: Number(document.getElementById("setLockTimeout")?.value ?? ME.app_lock_timeout ?? 5),
    is_paused: document.getElementById("setPaused")?.checked ?? !!ME.is_paused,
    sound_enabled: document.getElementById("setSound")?.checked ?? true,
    ringtone: document.getElementById("setRingtone")?.value || ME.ringtone || "iphone",
    status_badge: ME.status_badge || "",
    presence_status: ME.presence_status || "online",
    theme,
    ...extra
  };

  if (!("presence_status" in extra)) {
    if (payload.hide_online) payload.presence_status = "hidden";
    else if (payload.presence_status === "hidden") payload.presence_status = "online";
  }

  const res = await fetch("/api/settings", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (res.ok) {
    ME = data.user;
    if (document.getElementById("setHideOnline")) document.getElementById("setHideOnline").checked = !!ME.hide_online;
    syncBadgesAndBeaconsUI();
    resetAutoLockTimer();
    showToast("Sozlamalar saqlandi");
  }
}

document.getElementById("passwordForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/account/password", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ current_password: document.getElementById("curPassword").value, new_password: document.getElementById("newPassword").value })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Xatolik");
  document.getElementById("passwordForm").reset(); showToast("Parol yangilandi!");
});

async function deleteAccount() {
  const password = document.getElementById("deleteAccPassword").value;
  if (!password) return showToast("Parolingizni kiriting.");
  if (!(await showConfirmDialog("Rostdan ham akkauntingizni butunlay o'chirmoqchimisiz?", "Akkauntni o'chirish", "O'chirish", true))) return;
  const res = await fetch("/api/account", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password }) });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Xatolik");
  window.location.href = "/auth";
}

async function loadNotifications() {
  const res = await fetch("/api/notifications");
  if (!res.ok) return;
  const data = await res.json();
  const badge = document.getElementById("notifBadge");
  if (data.unread_count > 0) { badge.textContent = data.unread_count; badge.classList.remove("hidden"); }
  else badge.classList.add("hidden");
  const box = document.getElementById("notifList");
  if (!data.notifications.length) { box.innerHTML = `<div class="empty-list">Bildirishnomalar yo'q.</div>`; return; }
  box.innerHTML = data.notifications.map((n) => `
    <div class="notif-item">
      <div class="avatar sm" style="background:${n.actor_color}">${renderAvatarHtml({ full_name: n.actor_name, avatar_url: n.actor_avatar })}</div>
      <div style="flex:1;"><div>${escapeHtml(n.text)}</div><div class="user-sub">${formatTime(n.created_at)}</div></div>
    </div>
  `).join("");
}

async function openNotificationsModal() {
  document.getElementById("notifModal").classList.remove("hidden");
  await loadNotifications();
  await fetch("/api/notifications/read", { method: "POST" });
  document.getElementById("notifBadge").classList.add("hidden");
}

async function blockCurrentPartner() {
  if (!currentPartner) return;
  if (!(await showConfirmDialog(`${currentPartner.full_name} foydalanuvchisini bloklaysizmi?`, "Bloklash", "Bloklash", true))) return;
  if ((await fetch(`/api/block/${currentPartner.id}`, { method: "POST" })).ok) {
    currentPartner = null;
    document.getElementById("chatActive").classList.add("hidden");
    document.getElementById("chatEmpty").classList.remove("hidden");
    showToast("Foydalanuvchi bloklandi.");
    loadUsers(); loadConversations(); loadFeed();
  }
}

async function loadBlockedList() {
  const box = document.getElementById("blockedList");
  if (!box) return;
  const res = await fetch("/api/blocked");
  if (!res.ok) return;
  const data = await res.json();
  if (!data.blocked.length) { box.innerHTML = `<div class="user-sub">Bloklanganlar yo'q.</div>`; return; }
  box.innerHTML = data.blocked.map((b) => `
    <div class="blocked-item">
      <span>${escapeHtml(b.full_name)} ${b.region ? "(" + escapeHtml(b.region) + ")" : ""}</span>
      <button class="btn btn-outline btn-sm" onclick="unblockUser(${b.id})">Chiqarish</button>
    </div>
  `).join("");
}

async function unblockUser(id) {
  if ((await fetch(`/api/unblock/${id}`, { method: "POST" })).ok) { showToast("Blokdan chiqarildi."); loadBlockedList(); loadUsers(); }
}

function openReportModal() { if (currentPartner) document.getElementById("reportModal").classList.remove("hidden"); }
document.getElementById("reportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentPartner) return;
  const res = await fetch(`/api/report/${currentPartner.id}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: document.getElementById("reportReason").value, details: document.getElementById("reportDetails").value })
  });
  if (res.ok) { showToast("Shikoyatingiz qabul qilindi."); document.getElementById("reportForm").reset(); closeModal("reportModal"); }
});

// ADMIN
async function loadAdminOverview() {
  const res = await fetch("/api/admin/overview");
  if (!res.ok) return;
  const data = await res.json();
  const s = data.stats;
  document.getElementById("adminStats").innerHTML = `
    <div class="stat-card"><div class="stat-label">Foydalanuvchilar</div><div class="stat-val">${s.total_users}</div></div>
    <div class="stat-card"><div class="stat-label">Hozir onlayn</div><div class="stat-val" style="color:var(--online)">${s.online_now}</div></div>
    <div class="stat-card"><div class="stat-label">Post / Reels</div><div class="stat-val">${s.total_posts}</div></div>
    <div class="stat-card"><div class="stat-label">Faol Stories</div><div class="stat-val">${s.active_stories}</div></div>
    <div class="stat-card"><div class="stat-label">Xabarlar</div><div class="stat-val">${s.total_messages}</div></div>
    <div class="stat-card"><div class="stat-label">Ochiq shikoyatlar</div><div class="stat-val" style="color:var(--danger)">${s.open_reports}</div></div>
  `;
  const vBox = document.getElementById("adminVerifyList");
  vBox.innerHTML = data.verify_requests.length ? data.verify_requests.map((v) => `
    <div class="admin-item">
      <div style="display:flex; gap:10px; align-items:center;">
        <img src="${escapeHtml(v.verify_photo_url)}" style="width:42px; height:42px; border-radius:8px; object-fit:cover; cursor:zoom-in;" onclick="openLightbox('${escapeHtml(v.verify_photo_url)}')" />
        <div><strong>${escapeHtml(v.full_name)}</strong><div class="user-sub">@${escapeHtml(v.username)} • ${escapeHtml(v.region)}</div></div>
      </div>
      <div style="display:flex; gap:6px;">
        <button class="btn btn-primary btn-sm" onclick="adminVerify(${v.id}, true)">Tasdiqlash</button>
        <button class="btn btn-danger btn-sm" onclick="adminVerify(${v.id}, false)">Rad</button>
      </div>
    </div>
  `).join("") : `<div class="empty-list">Kutilayotgan arizalar yo'q.</div>`;

  const repBox = document.getElementById("adminReportsList");
  repBox.innerHTML = data.reports.length ? data.reports.map((r) => `
    <div class="admin-item">
      <div>
        <div><strong>${escapeHtml(r.reported_name)}</strong> <span class="tag-pill ${r.status === "open" ? "red" : "green"}">${r.status === "open" ? "Ochiq" : "Yopilgan"}</span></div>
        <div class="user-sub">${escapeHtml(r.reason)} ${r.details ? "• " + escapeHtml(r.details) : ""}</div>
      </div>
      <div style="display:flex; gap:6px;">
        ${r.status === "open" ? `<button class="btn btn-outline btn-sm" onclick="adminResolveReport(${r.id})">Yopish</button>` : ""}
        <button class="btn btn-danger btn-sm" onclick="adminToggleBan(${r.reported_id})">${r.reported_banned ? "Unban" : "Ban"}</button>
      </div>
    </div>
  `).join("") : `<div class="empty-list">Shikoyatlar yo'q.</div>`;

  const usrBox = document.getElementById("adminUsersList");
  usrBox.innerHTML = data.users.map((u) => `
    <div class="admin-item">
      <div>
        <div><strong>${escapeHtml(u.full_name)}</strong> (@${escapeHtml(u.username)}) ${verifiedHtml(u.is_verified, u.status_badge)} ${u.is_admin ? '<span class="tag-pill">Admin</span>' : ''} ${u.is_banned ? '<span class="tag-pill red">Ban</span>' : ''}</div>
        <div class="user-sub">${escapeHtml(u.email)} • ${escapeHtml(u.region)}</div>
      </div>
      <div style="display:flex; gap:6px;">
        ${!u.is_verified ? `<button class="btn btn-outline btn-sm" onclick="adminVerify(${u.id}, true)">Verify</button>` : ""}
        ${u.id !== ME.id ? `<button class="btn ${u.is_banned ? "btn-outline" : "btn-danger"} btn-sm" onclick="adminToggleBan(${u.id})">${u.is_banned ? "Unban" : "Ban"}</button>` : ""}
      </div>
    </div>
  `).join("");
}

async function adminVerify(userId, approve) {
  if ((await fetch(`/api/admin/users/${userId}/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approve }) })).ok) {
    showToast(approve ? "Tasdiqlandi!" : "Rad etildi."); loadAdminOverview();
  }
}
async function adminToggleBan(userId) {
  if ((await fetch(`/api/admin/users/${userId}/ban`, { method: "POST" })).ok) { showToast("Holat o'zgartirildi."); loadAdminOverview(); }
}
async function adminResolveReport(reportId) {
  if ((await fetch(`/api/admin/reports/${reportId}/resolve`, { method: "POST" })).ok) { showToast("Shikoyat yopildi."); loadAdminOverview(); }
}

function openLightbox(src) { document.getElementById("lightboxImg").src = src; document.getElementById("lightboxModal").classList.remove("hidden"); }
async function logout() { await fetch("/api/logout", { method: "POST" }); window.location.href = "/auth"; }

const urlPostParam = new URLSearchParams(window.location.search).get("post");
if (urlPostParam) setTimeout(() => openPostDetailModal(Number(urlPostParam)), 300);

if (!initialDataLoaded) {
  initialDataLoaded = true;
  loadInitialAppData();
}

// ---------------- WEBRTC AUDIO / VIDEO QO'NG'IROQLAR ----------------

let RTC_CONFIG = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ]
};
fetch("/api/rtc-config").then((r) => r.ok ? r.json() : null).then((d) => { if (d && Array.isArray(d.iceServers)) RTC_CONFIG = { iceServers: d.iceServers }; }).catch(() => {});

const CALL_QUALITY_PRESETS = {
  eco: { label: "ECO 360p", width: 640, height: 360, fps: 20, bitrate: 550000 },
  hd:  { label: "HD 720p",  width: 1280, height: 720, fps: 30, bitrate: 2500000 },
  fhd: { label: "FHD 1080p", width: 1920, height: 1080, fps: 30, bitrate: 4200000 }
};

let rtcPeer = null;
let localCallStream = null;
let callState = {
  active: false, peerUser: null, callType: "audio", isCaller: false,
  muted: false, camOff: false, screenSharing: false, quality: "hd", fitMode: "auto", lightBoost: false,
  facingMode: "user", incomingOffer: null, pendingIce: [], timerInterval: null, statsInterval: null,
  ringTimeout: null, disconnectGrace: null, seconds: 0
};

function startRingtone(isIncoming) { if (isIncoming) SoundEngine.startIncoming(); else SoundEngine.startOutgoing(); }
function stopRingtone() { SoundEngine.stopLoop(); }

function callUserFromProfile(userId, callType) {
  closeModal("userProfileModal");
  openChatFromAnywhere(userId);
  setTimeout(() => startCall(callType), 450);
}

async function acquireCallStream(callType, facingMode = "user", qualityKey = "hd") {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("HTTPS ulanish kerak.");
  const preset = CALL_QUALITY_PRESETS[qualityKey] || CALL_QUALITY_PRESETS.hd;
  const audioConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (callType !== "video") return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: { facingMode: { ideal: facingMode }, width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: 30 } }
    });
  } catch (videoErr) {
    showToast("Kamera ochilmadi, audio rejimda ulanmoqda...");
    return await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
  }
}

function updateRealQualityBadge() {
  const btn = document.getElementById("btnCallQuality");
  if (!btn) return;
  const preset = CALL_QUALITY_PRESETS[callState.quality] || CALL_QUALITY_PRESETS.hd;
  let actualTag = preset.label;
  if (localCallStream) {
    const vt = localCallStream.getVideoTracks()[0];
    if (vt && vt.getSettings) { const s = vt.getSettings(); if (s.height) actualTag = `${callState.quality.toUpperCase()} ${s.height}p`; }
  }
  btn.textContent = actualTag;
}

function applySmartRemoteVideoFit() {
  const rv = document.getElementById("remoteVideo");
  const screen = document.getElementById("activeCallScreen");
  if (!rv || !screen) return;
  rv.classList.remove("fit-contain", "fit-cover");
  if (callState.fitMode === "contain") { rv.classList.add("fit-contain"); return; }
  if (callState.fitMode === "cover") { rv.classList.add("fit-cover"); return; }
  const videoRatio = (rv.videoWidth || 16) / (rv.videoHeight || 9);
  const boxRatio = (screen.clientWidth || 1) / (screen.clientHeight || 1);
  rv.classList.add(Math.max(videoRatio / boxRatio, boxRatio / videoRatio) > 1.45 ? "fit-contain" : "fit-cover");
}
function toggleCallVideoFit() { callState.fitMode = callState.fitMode === "cover" ? "contain" : "cover"; applySmartRemoteVideoFit(); }
function toggleCallLightBoost() {
  callState.lightBoost = !callState.lightBoost;
  document.getElementById("remoteVideo")?.classList.toggle("video-light-boost", callState.lightBoost);
  document.getElementById("localVideo")?.classList.toggle("video-light-boost", callState.lightBoost);
  document.getElementById("btnCallLight")?.classList.toggle("active-boost", callState.lightBoost);
}

async function applyCallVideoBitrate(qualityKey, forceReacquire = false) {
  const preset = CALL_QUALITY_PRESETS[qualityKey] || CALL_QUALITY_PRESETS.hd;
  if (localCallStream && !callState.screenSharing && !callState.camOff) {
    const vTrack = localCallStream.getVideoTracks()[0];
    if (vTrack) {
      let needReplace = forceReacquire;
      if (!needReplace && vTrack.applyConstraints) {
        try { await vTrack.applyConstraints({ width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: 30 } }); }
        catch (e) { needReplace = true; }
      }
      if (needReplace && rtcPeer) {
        try {
          const fresh = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: callState.facingMode }, width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: 30 } }, audio: false });
          const newTrack = fresh.getVideoTracks()[0];
          if (newTrack) {
            const sender = rtcPeer.getSenders().find((s) => s.track && s.track.kind === "video");
            if (sender) await sender.replaceTrack(newTrack);
            localCallStream.getVideoTracks().forEach((t) => { t.stop(); localCallStream.removeTrack(t); });
            localCallStream.addTrack(newTrack);
            const locVid = document.getElementById("localVideo");
            if (locVid) { locVid.srcObject = localCallStream; locVid.play().catch(() => {}); }
          }
        } catch (e) {}
      }
    }
  }
  if (rtcPeer) {
    const sender = rtcPeer.getSenders().find((s) => s.track && s.track.kind === "video");
    if (sender && sender.getParameters && sender.setParameters) {
      try {
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = preset.bitrate;
        params.encodings[0].maxFramerate = preset.fps;
        await sender.setParameters(params);
      } catch (e) {}
    }
  }
  updateRealQualityBadge();
}

async function cycleCallQuality() {
  if (!callState.active || callState.callType !== "video") return;
  const order = ["eco", "hd", "fhd"];
  const next = order[(order.indexOf(callState.quality) + 1) % order.length];
  callState.quality = next;
  await applyCallVideoBitrate(next, true);
  showToast("Sifat: " + (document.getElementById("btnCallQuality")?.textContent || CALL_QUALITY_PRESETS[next].label));
}

function startCallStatsMonitor() {
  clearInterval(callState.statsInterval);
  const badge = document.getElementById("callSignalBadge");
  if (badge) badge.classList.remove("hidden");
  callState.statsInterval = setInterval(async () => {
    if (!rtcPeer || !callState.active) return;
    try {
      const stats = await rtcPeer.getStats();
      let rttMs = null;
      stats.forEach((report) => {
        if (report.type === "candidate-pair" && report.state === "succeeded" && typeof report.currentRoundTripTime === "number") {
          rttMs = Math.round(report.currentRoundTripTime * 1000);
        }
      });
      if (badge && rttMs !== null) {
        badge.textContent = rttMs < 120 ? `A'lo (${rttMs}ms)` : (rttMs < 280 ? `O'rtacha (${rttMs}ms)` : `Sust (${rttMs}ms)`);
      }
    } catch (e) {}
  }, 3000);
}

function setupCallPeerConnection(targetUserId) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  pc.onicecandidate = (ev) => { if (ev.candidate) socket.emit("call_ice", { target_id: targetUserId, candidate: ev.candidate }); };
  pc.ontrack = (ev) => {
    const stream = ev.streams[0];
    if (!stream) return;
    const remVid = document.getElementById("remoteVideo");
    const remAud = document.getElementById("remoteAudio");
    remAud.srcObject = stream; remAud.play().catch(() => {});
    if (callState.callType === "video" && stream.getVideoTracks().length > 0) {
      remVid.srcObject = stream;
      remVid.onloadedmetadata = () => applySmartRemoteVideoFit();
      remVid.classList.remove("hidden");
      document.getElementById("audioCallBackdrop").classList.add("hidden");
      applySmartRemoteVideoFit();
      remVid.play().catch(() => {});
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      clearTimeout(callState.disconnectGrace); clearTimeout(callState.ringTimeout); stopRingtone();
      SoundEngine.playCallConnect();
      document.getElementById("callStateText").textContent = "Ulandi";
      document.getElementById("activePulseRing").classList.add("hidden");
      startCallTimer(); startCallStatsMonitor();
      if (callState.callType === "video") applyCallVideoBitrate(callState.quality);
    } else if (pc.connectionState === "disconnected") {
      clearTimeout(callState.disconnectGrace);
      if (pc.restartIce) { try { pc.restartIce(); } catch (e) {} }
      callState.disconnectGrace = setTimeout(() => {
        if (callState.active && rtcPeer && ["disconnected", "failed", "closed"].includes(rtcPeer.connectionState)) {
          socket.emit("call_end", {}); showToast("Tarmoq uzildi."); cleanupCallUI();
        }
      }, 6500);
    } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      if (callState.active) { socket.emit("call_end", {}); cleanupCallUI(); }
    }
  };
  return pc;
}

function showActiveCallUI(peerUser, callType, statusLabel) {
  document.getElementById("incomingCallModal").classList.add("hidden");
  document.getElementById("activeCallModal").classList.remove("hidden");
  const av = document.getElementById("callPeerAvatar");
  av.innerHTML = renderAvatarHtml(peerUser); av.style.background = peerUser.avatar_color || "#3b82f6";
  document.getElementById("callPeerName").textContent = peerUser.full_name;
  document.getElementById("callTopName").textContent = peerUser.full_name;
  document.getElementById("callStateText").textContent = statusLabel;
  document.getElementById("callTimerLabel").textContent = "00:00";
  document.getElementById("callModeBadge").textContent = callType === "video" ? "Video" : "Audio";
  document.getElementById("callSignalBadge")?.classList.add("hidden");

  const isVid = callType === "video";
  document.getElementById("audioCallBackdrop").classList.remove("hidden");
  document.getElementById("activePulseRing").classList.remove("hidden");
  document.getElementById("remoteVideo").classList.add("hidden");
  ["btnCallCam", "btnCallFlip", "btnCallFit", "btnCallLight", "btnCallScreen", "btnCallQuality", "localVideo"].forEach((id) => {
    document.getElementById(id)?.classList.toggle("hidden", !isVid);
  });
  if (isVid) {
    const qPreset = CALL_QUALITY_PRESETS[callState.quality] || CALL_QUALITY_PRESETS.hd;
    document.getElementById("btnCallQuality").textContent = qPreset.label;
  }
  document.getElementById("btnCallMute").classList.remove("off");
  document.getElementById("btnCallMute").textContent = "🎙️";
  document.getElementById("btnCallCam").classList.remove("off");
  document.getElementById("btnCallCam").textContent = "📷";
}

function startCallTimer() {
  if (callState.timerInterval) return;
  callState.seconds = 0;
  callState.timerInterval = setInterval(() => {
    callState.seconds++;
    document.getElementById("callTimerLabel").textContent = `${String(Math.floor(callState.seconds / 60)).padStart(2, "0")}:${String(callState.seconds % 60).padStart(2, "0")}`;
  }, 1000);
}

async function startCall(callType) {
  if (!currentPartner) return showToast("Avval suhbatdoshni tanlang.");
  if (callState.active) return showToast("Siz allaqachon qo'ng'iroqdasiz.");
  try { localCallStream = await acquireCallStream(callType, "user", "hd"); }
  catch (err) { return showToast(err.message || "Mikrofon/kameraga ruxsat berilmadi."); }

  const effectiveType = (callType === "video" && localCallStream.getVideoTracks().length > 0) ? "video" : "audio";
  try {
    callState = {
      active: true, peerUser: currentPartner, callType: effectiveType, isCaller: true,
      muted: false, camOff: false, screenSharing: false, quality: "hd", fitMode: "auto", lightBoost: false,
      facingMode: "user", incomingOffer: null, pendingIce: [], timerInterval: null, statsInterval: null,
      ringTimeout: null, disconnectGrace: null, seconds: 0
    };
    showActiveCallUI(currentPartner, effectiveType, "Chaqirilmoqda...");
    if (effectiveType === "video") {
      const locVid = document.getElementById("localVideo");
      locVid.srcObject = localCallStream; locVid.style.transform = "scaleX(-1)"; locVid.play().catch(() => {});
    }
    rtcPeer = setupCallPeerConnection(currentPartner.id);
    localCallStream.getTracks().forEach((track) => rtcPeer.addTrack(track, localCallStream));
    const offer = await rtcPeer.createOffer();
    await rtcPeer.setLocalDescription(offer);
    socket.emit("call_offer", { target_id: currentPartner.id, call_type: effectiveType, sdp: offer });
    startRingtone(false);
    callState.ringTimeout = setTimeout(() => {
      if (callState.active && !callState.timerInterval) { socket.emit("call_end", {}); showToast("Javob berilmadi."); cleanupCallUI(); }
    }, 45000);
  } catch (err) {
    socket.emit("call_end", {}); cleanupCallUI(); showToast("Qo'ng'iroq boshlanmadi.");
  }
}

async function acceptIncomingCall() {
  if (!callState.incomingOffer || !callState.peerUser) return;
  stopRingtone();
  try { localCallStream = await acquireCallStream(callState.callType, "user", "hd"); }
  catch (err) { showToast(err.message || "Mikrofon/kameraga ruxsat berilmadi."); rejectIncomingCall(); return; }
  try {
    callState.active = true; callState.quality = "hd";
    showActiveCallUI(callState.peerUser, callState.callType, "Ulanmoqda...");
    if (callState.callType === "video" && localCallStream.getVideoTracks().length > 0) {
      const locVid = document.getElementById("localVideo");
      locVid.srcObject = localCallStream; locVid.style.transform = "scaleX(-1)"; locVid.play().catch(() => {});
    }
    rtcPeer = setupCallPeerConnection(callState.peerUser.id);
    localCallStream.getTracks().forEach((track) => rtcPeer.addTrack(track, localCallStream));
    await rtcPeer.setRemoteDescription(new RTCSessionDescription(callState.incomingOffer));
    for (const cand of callState.pendingIce) { try { await rtcPeer.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {} }
    callState.pendingIce = [];
    const answer = await rtcPeer.createAnswer();
    await rtcPeer.setLocalDescription(answer);
    socket.emit("call_answer", { target_id: callState.peerUser.id, sdp: answer });
  } catch (err) {
    socket.emit("call_end", {}); cleanupCallUI(); showToast("Ulanishda xatolik.");
  }
}

function rejectIncomingCall() { stopRingtone(); socket.emit("call_reject", {}); cleanupCallUI(); }
function endActiveCall() { stopRingtone(); socket.emit("call_end", {}); cleanupCallUI(); }

function toggleCallMute() {
  if (!localCallStream) return;
  callState.muted = !callState.muted;
  localCallStream.getAudioTracks().forEach((t) => { t.enabled = !callState.muted; });
  const btn = document.getElementById("btnCallMute");
  btn.classList.toggle("off", callState.muted); btn.textContent = callState.muted ? "🔇" : "🎙️";
  socket.emit("call_toggle_media", { video_enabled: !callState.camOff, audio_enabled: !callState.muted });
}
function toggleCallCamera() {
  if (!localCallStream || callState.callType !== "video") return;
  callState.camOff = !callState.camOff;
  localCallStream.getVideoTracks().forEach((t) => { t.enabled = !callState.camOff; });
  const btn = document.getElementById("btnCallCam");
  btn.classList.toggle("off", callState.camOff); btn.textContent = callState.camOff ? "🚫" : "📷";
  document.getElementById("localVideo").classList.toggle("hidden", callState.camOff);
  socket.emit("call_toggle_media", { video_enabled: !callState.camOff, audio_enabled: !callState.muted });
}
async function flipCallCamera() {
  if (!localCallStream || !rtcPeer || callState.callType !== "video") return;
  const nextFacing = callState.facingMode === "user" ? "environment" : "user";
  const preset = CALL_QUALITY_PRESETS[callState.quality] || CALL_QUALITY_PRESETS.hd;
  try {
    const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: nextFacing }, width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps } }, audio: false });
    const newTrack = newStream.getVideoTracks()[0];
    const sender = rtcPeer.getSenders().find((s) => s.track && s.track.kind === "video");
    if (sender) await sender.replaceTrack(newTrack);
    localCallStream.getVideoTracks().forEach((t) => { t.stop(); localCallStream.removeTrack(t); });
    localCallStream.addTrack(newTrack);
    callState.facingMode = nextFacing; callState.screenSharing = false;
    const locVid = document.getElementById("localVideo");
    locVid.srcObject = localCallStream; locVid.style.transform = nextFacing === "user" ? "scaleX(-1)" : "none";
  } catch (err) { showToast("Ikkinchi kamera topilmadi."); }
}
async function toggleCallScreenShare() {
  if (!rtcPeer || callState.callType !== "video" || !navigator.mediaDevices?.getDisplayMedia) return;
  if (callState.screenSharing) { callState.facingMode = callState.facingMode === "user" ? "environment" : "user"; await flipCallCamera(); return; }
  try {
    const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const screenTrack = screenStream.getVideoTracks()[0];
    const sender = rtcPeer.getSenders().find((s) => s.track && s.track.kind === "video");
    if (sender) await sender.replaceTrack(screenTrack);
    localCallStream.getVideoTracks().forEach((t) => { t.stop(); localCallStream.removeTrack(t); });
    localCallStream.addTrack(screenTrack);
    callState.screenSharing = true;
    const locVid = document.getElementById("localVideo");
    locVid.srcObject = localCallStream; locVid.style.transform = "none";
    screenTrack.onended = () => { if (callState.active) toggleCallScreenShare(); };
  } catch (e) {}
}

function cleanupCallUI() {
  stopRingtone();
  clearInterval(callState.timerInterval); clearInterval(callState.statsInterval);
  clearTimeout(callState.ringTimeout); clearTimeout(callState.disconnectGrace);
  if (rtcPeer) { try { rtcPeer.onconnectionstatechange = null; rtcPeer.close(); } catch (e) {} rtcPeer = null; }
  if (localCallStream) { localCallStream.getTracks().forEach((t) => t.stop()); localCallStream = null; }
  ["remoteVideo", "localVideo", "remoteAudio"].forEach((id) => { const el = document.getElementById(id); if (el) el.srcObject = null; });
  document.getElementById("incomingCallModal").classList.add("hidden");
  document.getElementById("activeCallModal").classList.add("hidden");
  callState = {
    active: false, peerUser: null, callType: "audio", isCaller: false,
    muted: false, camOff: false, screenSharing: false, quality: "hd", fitMode: "auto", lightBoost: false,
    facingMode: "user", incomingOffer: null, pendingIce: [], timerInterval: null, statsInterval: null,
    ringTimeout: null, disconnectGrace: null, seconds: 0
  };
}

window.addEventListener("beforeunload", () => { if (callState.active || callState.incomingOffer) socket.emit("call_end", {}); });
socket.on("incoming_call", (data) => {
  if (callState.active) { socket.emit("call_reject", {}); return; }
  callState.peerUser = data.from_user; callState.callType = data.call_type || "audio"; callState.incomingOffer = data.sdp; callState.pendingIce = [];
  const av = document.getElementById("incCallerAvatar");
  av.innerHTML = renderAvatarHtml(data.from_user); av.style.background = data.from_user.avatar_color || "#3b82f6";
  document.getElementById("incCallerName").textContent = data.from_user.full_name;
  document.getElementById("incCallTypeLabel").textContent = callState.callType === "video" ? "Video qo'ng'iroq..." : "Audio qo'ng'iroq...";
  document.getElementById("incomingCallModal").classList.remove("hidden");
  startRingtone(true);
});
socket.on("call_answered", async (data) => {
  if (!rtcPeer) return;
  clearTimeout(callState.ringTimeout); stopRingtone();
  document.getElementById("callStateText").textContent = "Ulanmoqda...";
  await rtcPeer.setRemoteDescription(new RTCSessionDescription(data.sdp));
  for (const cand of callState.pendingIce) { try { await rtcPeer.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {} }
  callState.pendingIce = []; startCallTimer();
});
socket.on("call_ice", async (data) => {
  if (!data.candidate) return;
  if (rtcPeer && rtcPeer.remoteDescription) { try { await rtcPeer.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (e) {} }
  else callState.pendingIce.push(data.candidate);
});
socket.on("call_peer_media", (data) => {
  if (callState.callType !== "video") return;
  document.getElementById("remoteVideo").classList.toggle("hidden", !data.video_enabled);
  document.getElementById("audioCallBackdrop").classList.toggle("hidden", data.video_enabled);
});
socket.on("call_busy", (data) => { showToast(data.error || "Suhbatdosh band."); cleanupCallUI(); });
socket.on("call_error", (data) => { showToast(data.error || "Qo'ng'iroq amalga oshmadi."); cleanupCallUI(); });
socket.on("call_ended", (data) => { SoundEngine.playCallEnd(); showToast(data.reason === "rejected" ? "Qo'ng'iroq rad etildi." : "Qo'ng'iroq yakunlandi."); cleanupCallUI(); });

// Story hold-to-pause
(function initStoryTouchHold() {
  const stage = document.getElementById("storyMediaStage");
  if (!stage) return;
  let holdTimer = null, heldPaused = false;
  stage.addEventListener("touchstart", () => { holdTimer = setTimeout(() => { if (!storyPaused) { toggleStoryPause(); heldPaused = true; } }, 220); }, { passive: true });
  stage.addEventListener("touchend", () => { clearTimeout(holdTimer); if (heldPaused && storyPaused) { toggleStoryPause(); heldPaused = false; } });
})();

// ---------------- PIN LOCK SCREEN ----------------

let isScreenLocked = !!ME.screen_locked;
let lockPinBuffer = "";
let lockSubmitting = false;
let autoLockTimer = null;

function syncPasscodeSettingsUI() {
  const hasPin = !!ME.has_app_passcode;
  ["btnQuickLock", "btnLockNowSettings", "btnRemovePasscode", "lockTimeoutRow"].forEach((id) => {
    document.getElementById(id)?.classList.toggle("hidden", !hasPin);
  });
  const pill = document.getElementById("passcodeStatusPill");
  if (pill) { pill.textContent = hasPin ? "Yoqilgan" : "O'chiq"; pill.classList.toggle("green", hasPin); }
  const desc = document.getElementById("passcodeStatusDesc");
  if (desc) desc.textContent = hasPin ? "Yoqilgan — ilova ekrani PIN-kod bilan himoyalangan" : "O'chirilgan — qo'shimcha himoya uchun o'rnating";
  const btnSet = document.getElementById("btnOpenPasscodeSet");
  if (btnSet) btnSet.textContent = hasPin ? "PIN-kodni almashtirish" : "PIN-kod o'rnatish";
  const sel = document.getElementById("setLockTimeout");
  if (sel && typeof ME.app_lock_timeout === "number") sel.value = String(ME.app_lock_timeout);
}

function openPasscodeModal(mode) {
  document.getElementById("passcodeSetupForm").reset();
  document.getElementById("pmMode").value = mode;
  const hasPin = !!ME.has_app_passcode;
  if (mode === "remove") {
    document.getElementById("passcodeModalTitle").textContent = "PIN-kodni o'chirish";
    document.getElementById("pmCurrentWrap").classList.remove("hidden");
    ["pmNewWrap", "pmConfirmWrap", "pmTimeoutWrap"].forEach((id) => document.getElementById(id).classList.add("hidden"));
    document.getElementById("pmSubmitBtn").textContent = "O'chirish";
    document.getElementById("pmSubmitBtn").className = "btn btn-danger btn-full";
  } else {
    document.getElementById("passcodeModalTitle").textContent = hasPin ? "PIN-kodni almashtirish" : "PIN-kod o'rnatish";
    document.getElementById("pmCurrentWrap").classList.toggle("hidden", !hasPin);
    ["pmNewWrap", "pmConfirmWrap", "pmTimeoutWrap"].forEach((id) => document.getElementById(id).classList.remove("hidden"));
    document.getElementById("pmTimeout").value = String(ME.app_lock_timeout ?? 5);
    document.getElementById("pmSubmitBtn").textContent = "Saqlash";
    document.getElementById("pmSubmitBtn").className = "btn btn-primary btn-full";
  }
  document.getElementById("passcodeSetupModal").classList.remove("hidden");
}

document.getElementById("passcodeSetupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const mode = document.getElementById("pmMode").value;
  const curPin = (document.getElementById("pmCurrentPin").value || "").replace(/\D/g, "");
  if (mode === "remove") {
    if (curPin.length !== 4) return showToast("4 xonali PIN-kodni kiriting.");
    const res = await fetch("/api/passcode/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ current_passcode: curPin }) });
    const data = await res.json();
    if (!res.ok) return showToast(data.error || "Xatolik");
    ME = data.user; syncPasscodeSettingsUI(); resetAutoLockTimer(); closeModal("passcodeSetupModal"); showToast("PIN-kod o'chirildi.");
    return;
  }
  const newPin = (document.getElementById("pmNewPin").value || "").replace(/\D/g, "");
  const confPin = (document.getElementById("pmConfirmPin").value || "").replace(/\D/g, "");
  const timeout = Number(document.getElementById("pmTimeout").value || 5);
  if (newPin.length !== 4) return showToast("Aniq 4 ta raqam kiriting.");
  if (newPin !== confPin) return showToast("PIN-kodlar mos kelmadi.");
  const res = await fetch("/api/passcode/set", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ current_passcode: curPin, new_passcode: newPin, timeout }) });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Saqlanmadi");
  ME = data.user; syncPasscodeSettingsUI(); resetAutoLockTimer(); closeModal("passcodeSetupModal"); showToast("PIN-kod o'rnatildi!");
});

function lockAppScreen() {
  if (!ME.has_app_passcode) { openPasscodeModal("set"); return; }
  isScreenLocked = true; lockPinBuffer = ""; renderLockDots();
  document.getElementById("lockErrorMsg").innerHTML = "&nbsp;";
  document.getElementById("appLockOverlay").classList.remove("hidden");
  clearTimeout(autoLockTimer);
  fetch("/api/passcode/lock", { method: "POST" }).catch(() => {});
}
function renderLockDots(isError = false) {
  document.querySelectorAll("#lockPinDots .pin-dot").forEach((d, idx) => {
    d.classList.toggle("filled", idx < lockPinBuffer.length && !isError);
    d.classList.toggle("error", isError);
  });
}
function lockKeyPress(digit) {
  if (!isScreenLocked || lockSubmitting || lockPinBuffer.length >= 4) return;
  lockPinBuffer += String(digit);
  document.getElementById("lockErrorMsg").innerHTML = "&nbsp;";
  renderLockDots();
  if (lockPinBuffer.length === 4) submitUnlockPin();
}
function lockBackspace() { if (!isScreenLocked || lockSubmitting) return; lockPinBuffer = lockPinBuffer.slice(0, -1); renderLockDots(); }
function lockClearAll() { if (!isScreenLocked || lockSubmitting) return; lockPinBuffer = ""; document.getElementById("lockErrorMsg").innerHTML = "&nbsp;"; renderLockDots(); }

async function submitUnlockPin() {
  lockSubmitting = true;
  const res = await fetch("/api/passcode/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ passcode: lockPinBuffer }) });
  const data = await res.json();
  lockSubmitting = false;
  if (!res.ok) {
    renderLockDots(true);
    const w = document.getElementById("lockPinDots"); w.classList.remove("shake"); void w.offsetWidth; w.classList.add("shake");
    document.getElementById("lockErrorMsg").textContent = data.error || "PIN-kod noto'g'ri!";
    setTimeout(() => { lockPinBuffer = ""; renderLockDots(false); }, 450);
    return;
  }
  isScreenLocked = false; lockPinBuffer = ""; renderLockDots();
  document.getElementById("appLockOverlay").classList.add("hidden");
  resetAutoLockTimer();
}

async function forgotPasscodeLogout() {
  if (!(await showConfirmDialog("Tizimdan chiqib qayta kirasizmi?", "Chiqish", "Chiqish", false))) return;
  await fetch("/api/logout", { method: "POST" });
  window.location.href = "/auth";
}

document.addEventListener("keydown", (e) => {
  if (!isScreenLocked) return;
  if (e.key >= "0" && e.key <= "9") { e.preventDefault(); lockKeyPress(e.key); }
  else if (e.key === "Backspace") { e.preventDefault(); lockBackspace(); }
  else if (e.key === "Escape") { e.preventDefault(); lockClearAll(); }
});

function resetAutoLockTimer() {
  clearTimeout(autoLockTimer);
  if (!ME.has_app_passcode || isScreenLocked) return;
  const mins = Number(ME.app_lock_timeout || 0);
  if (mins <= 0) return;
  autoLockTimer = setTimeout(() => { if (!isScreenLocked && ME.has_app_passcode && !callState.active) lockAppScreen(); }, mins * 60 * 1000);
}
["mousedown", "touchstart", "keydown", "scroll"].forEach((ev) => window.addEventListener(ev, resetAutoLockTimer, { passive: true }));
syncPasscodeSettingsUI();
resetAutoLockTimer();

// ---------------- PROFILNI TEZ SOZLASH ----------------

function openProfileSetupModal() {
  document.getElementById("psAge").value = ME.age >= 18 ? ME.age : 20;
  document.getElementById("psGender").value = ME.gender || "";
  document.getElementById("psRegion").value = ME.region || "";
  document.getElementById("psInterests").value = ME.interests || "";
  document.getElementById("psBio").value = ME.bio || "";
  const av = document.getElementById("setupAvatarPreview");
  if (av) av.innerHTML = renderAvatarHtml(ME);
  document.getElementById("profileSetupModal").classList.remove("hidden");
}
function dismissCompleteBanner() {
  document.getElementById("profileCompleteBanner")?.classList.add("hidden");
  sessionStorage.setItem("yaqin_banner_dismissed", "1");
}
if (sessionStorage.getItem("yaqin_banner_dismissed") === "1") document.getElementById("profileCompleteBanner")?.classList.add("hidden");

document.getElementById("profileSetupForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/profile", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      age: document.getElementById("psAge").value,
      gender: document.getElementById("psGender").value,
      region: document.getElementById("psRegion").value,
      interests: document.getElementById("psInterests").value,
      bio: document.getElementById("psBio").value
    })
  });
  const data = await res.json();
  if (!res.ok) return showToast(data.error || "Saqlashda xatolik");
  ME = data.user; updateMyAvatarUI(ME);
  document.getElementById("profileCompleteBanner")?.classList.add("hidden");
  if (document.getElementById("editAge")) document.getElementById("editAge").value = ME.age;
  if (document.getElementById("editGender")) document.getElementById("editGender").value = ME.gender;
  if (document.getElementById("editRegion")) document.getElementById("editRegion").value = ME.region;
  if (document.getElementById("editInterests")) document.getElementById("editInterests").value = ME.interests;
  if (document.getElementById("editBio")) document.getElementById("editBio").value = ME.bio;
  closeModal("profileSetupModal");
  showToast("Profilingiz saqlandi!");
});

// ---------------- PRO CAMERA STUDIO ----------------

const CAM_QUALITY_PRESETS = {
  sd:  { width: 854, height: 480, fps: 24, bitrate: 1200000 },
  hd:  { width: 1280, height: 720, fps: 30, bitrate: 2500000 },
  fhd: { width: 1920, height: 1080, fps: 30, bitrate: 4500000 }
};
let studioState = {
  target: "story", mode: "photo", quality: "hd", facingMode: "user", torchOn: false,
  stream: null, recorder: null, chunks: [], recording: false, recSec: 0, recTimer: null,
  capturedBlob: null, capturedKind: null, capturedObjectUrl: null
};

async function openCameraStudio(target) {
  if (target === "chat" && !currentPartner) return showToast("Avval suhbatdoshni tanlang.");
  if (!navigator.mediaDevices?.getUserMedia) return showToast("Kamera faqat HTTPS yoki localhostda ishlaydi.");
  studioState.target = target || "story";
  studioState.mode = target === "reel" ? "video" : "photo";
  studioState.capturedBlob = null; studioState.capturedKind = null; studioState.torchOn = false;
  const labels = { story: "Story", post: "Post", reel: "Reels", chat: "Chat", avatar: "Avatar" };
  document.getElementById("camTargetLabel").textContent = labels[studioState.target] || "Kamera";
  document.getElementById("camCaptionInput").value = "";
  document.getElementById("camModeSwitch").classList.toggle("hidden", ["avatar", "chat", "reel"].includes(studioState.target));
  document.getElementById("cameraStudioModal").classList.remove("hidden");
  syncCameraUI();
  await startStudioCameraStream();
}

function syncCameraUI() {
  document.querySelectorAll(".cam-q-btn").forEach((b) => b.classList.toggle("active", b.dataset.q === studioState.quality));
  document.getElementById("camModePhoto").classList.toggle("active", studioState.mode === "photo");
  document.getElementById("camModeVideo").classList.toggle("active", studioState.mode === "video");
  const shutter = document.getElementById("btnCamShutter");
  shutter.classList.toggle("video-mode", studioState.mode === "video");
  shutter.classList.toggle("recording", studioState.recording);
  const hasCapture = !!studioState.capturedBlob;
  document.getElementById("studioPreviewVideo").classList.toggle("hidden", hasCapture);
  document.getElementById("studioCapturedImg").classList.toggle("hidden", !hasCapture || studioState.capturedKind !== "image");
  document.getElementById("studioCapturedVideo").classList.toggle("hidden", !hasCapture || studioState.capturedKind !== "video");
  document.getElementById("camLiveControls").classList.toggle("hidden", hasCapture);
  document.getElementById("camReviewControls").classList.toggle("hidden", !hasCapture);
  document.getElementById("camCaptionWrap").classList.toggle("hidden", !(hasCapture && ["story", "post", "reel"].includes(studioState.target)));
}

function stopStudioStream() {
  if (studioState.stream) { studioState.stream.getTracks().forEach((t) => t.stop()); studioState.stream = null; }
  const pv = document.getElementById("studioPreviewVideo");
  if (pv) pv.srcObject = null;
}

async function startStudioCameraStream() {
  stopStudioStream();
  const preset = CAM_QUALITY_PRESETS[studioState.quality] || CAM_QUALITY_PRESETS.hd;
  const needAudio = studioState.mode === "video";
  try {
    studioState.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: studioState.facingMode }, width: { ideal: preset.width }, height: { ideal: preset.height }, frameRate: { ideal: preset.fps, max: 30 } },
      audio: needAudio ? { echoCancellation: true, noiseSuppression: true } : false
    });
  } catch (err) {
    try { studioState.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: studioState.facingMode } }, audio: needAudio }); }
    catch (err2) { showToast("Kameraga ruxsat berilmadi."); closeCameraStudio(); return; }
  }
  const pv = document.getElementById("studioPreviewVideo");
  pv.srcObject = studioState.stream;
  pv.style.transform = studioState.facingMode === "user" ? "scaleX(-1)" : "none";
  pv.play().catch(() => {});
  const vTrack = studioState.stream.getVideoTracks()[0];
  const caps = vTrack && vTrack.getCapabilities ? vTrack.getCapabilities() : {};
  document.getElementById("btnCamTorch").classList.toggle("hidden", !caps.torch);
}

function toggleStudioLightBoost() {
  const pv = document.getElementById("studioPreviewVideo");
  const on = !pv.classList.contains("video-light-boost");
  pv.classList.toggle("video-light-boost", on);
  document.getElementById("btnCamLight")?.classList.toggle("active-boost", on);
}
async function setCameraQuality(q) { if (studioState.recording || studioState.capturedBlob) return; studioState.quality = q; syncCameraUI(); await startStudioCameraStream(); }
async function setCameraMode(m) { if (studioState.recording || studioState.capturedBlob) return; studioState.mode = m; syncCameraUI(); await startStudioCameraStream(); }
async function flipStudioCamera() { if (studioState.recording || studioState.capturedBlob) return; studioState.facingMode = studioState.facingMode === "user" ? "environment" : "user"; studioState.torchOn = false; await startStudioCameraStream(); }
async function toggleCameraTorch() {
  const vTrack = studioState.stream?.getVideoTracks()[0];
  if (!vTrack?.applyConstraints) return;
  studioState.torchOn = !studioState.torchOn;
  try { await vTrack.applyConstraints({ advanced: [{ torch: studioState.torchOn }] }); } catch (e) {}
}
function handleCameraShutter() {
  if (!studioState.stream) return;
  if (studioState.mode === "photo") captureStudioPhoto();
  else { if (studioState.recording) stopStudioVideoRecording(); else startStudioVideoRecording(); }
}
function captureStudioPhoto() {
  const pv = document.getElementById("studioPreviewVideo");
  if (!pv || !pv.videoWidth) return;
  const canvas = document.createElement("canvas");
  canvas.width = pv.videoWidth; canvas.height = pv.videoHeight;
  const ctx = canvas.getContext("2d");
  if (studioState.facingMode === "user") { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
  if (pv.classList.contains("video-light-boost")) ctx.filter = "brightness(1.22) contrast(1.08) saturate(1.06)";
  ctx.drawImage(pv, 0, 0, canvas.width, canvas.height);
  canvas.toBlob((blob) => {
    if (!blob) return;
    studioState.capturedBlob = blob; studioState.capturedKind = "image";
    if (studioState.capturedObjectUrl) URL.revokeObjectURL(studioState.capturedObjectUrl);
    studioState.capturedObjectUrl = URL.createObjectURL(blob);
    document.getElementById("studioCapturedImg").src = studioState.capturedObjectUrl;
    stopStudioStream(); syncCameraUI();
  }, "image/jpeg", 0.9);
}
function startStudioVideoRecording() {
  const preset = CAM_QUALITY_PRESETS[studioState.quality] || CAM_QUALITY_PRESETS.hd;
  studioState.chunks = [];
  let chosenMime = ["video/mp4;codecs=avc1,mp4a.40.2", "video/webm;codecs=vp8,opus", "video/webm"].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";
  const opts = { videoBitsPerSecond: preset.bitrate };
  if (chosenMime) opts.mimeType = chosenMime;
  try { studioState.recorder = new MediaRecorder(studioState.stream, opts); } catch (e) { studioState.recorder = new MediaRecorder(studioState.stream); }
  studioState.recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) studioState.chunks.push(ev.data); };
  studioState.recorder.onstop = () => {
    clearInterval(studioState.recTimer); studioState.recording = false;
    document.getElementById("camRecIndicator").classList.add("hidden");
    if (!studioState.chunks.length) return;
    const blob = new Blob(studioState.chunks, { type: studioState.recorder.mimeType || chosenMime || "video/webm" });
    studioState.capturedBlob = blob; studioState.capturedKind = "video";
    if (studioState.capturedObjectUrl) URL.revokeObjectURL(studioState.capturedObjectUrl);
    studioState.capturedObjectUrl = URL.createObjectURL(blob);
    const cv = document.getElementById("studioCapturedVideo");
    cv.src = studioState.capturedObjectUrl; cv.play().catch(() => {});
    stopStudioStream(); syncCameraUI();
  };
  studioState.recorder.start(250);
  studioState.recording = true; studioState.recSec = 0;
  document.getElementById("camRecTimer").textContent = "00:00";
  document.getElementById("camRecIndicator").classList.remove("hidden");
  syncCameraUI();
  studioState.recTimer = setInterval(() => {
    studioState.recSec++;
    document.getElementById("camRecTimer").textContent = `${String(Math.floor(studioState.recSec / 60)).padStart(2, "0")}:${String(studioState.recSec % 60).padStart(2, "0")}`;
    if (studioState.recSec >= 60) stopStudioVideoRecording();
  }, 1000);
}
function stopStudioVideoRecording() { if (studioState.recorder && studioState.recorder.state !== "inactive") studioState.recorder.stop(); }
async function retakeCameraCapture() {
  studioState.capturedBlob = null; studioState.capturedKind = null;
  const cv = document.getElementById("studioCapturedVideo"); if (cv) { cv.pause(); cv.src = ""; }
  syncCameraUI(); await startStudioCameraStream();
}
async function sendCameraCapture() {
  if (!studioState.capturedBlob) return;
  const btn = document.getElementById("btnCamConfirmSend");
  btn.disabled = true; btn.textContent = "Yuklanmoqda...";
  const isVid = studioState.capturedKind === "video";
  const ext = isVid ? (studioState.capturedBlob.type.includes("mp4") ? ".mp4" : ".webm") : ".jpg";
  const fileName = `yaqin_cam_${Date.now()}${ext}`;
  const caption = (document.getElementById("camCaptionInput").value || "").trim();
  try {
    if (studioState.target === "avatar") {
      const fd = new FormData(); fd.append("avatar", studioState.capturedBlob, fileName);
      const res = await fetch("/api/profile/avatar", { method: "POST", body: fd });
      const data = await res.json(); if (!res.ok) throw new Error(data.error || "Yuklanmadi");
      updateMyAvatarUI(data.user); showToast("Avatar yangilandi!");
    } else if (studioState.target === "chat") {
      const fd = new FormData(); fd.append("image", studioState.capturedBlob, fileName);
      const res = await fetch("/api/chat/upload", { method: "POST", body: fd });
      const data = await res.json(); if (!res.ok) throw new Error(data.error || "Rasm yuborilmadi");
      socket.emit("send_message", { receiver_id: currentPartner.id, content: "", image_url: data.image_url, reply_to_id: replyTarget ? replyTarget.id : null });
      clearReplyOrEdit(); showToast("Rasm yuborildi!");
    } else if (studioState.target === "story") {
      const fd = new FormData(); fd.append("media", studioState.capturedBlob, fileName); fd.append("text_content", caption);
      const res = await fetch("/api/stories", { method: "POST", body: fd });
      const data = await res.json(); if (!res.ok) throw new Error(data.error || "Joylanmadi");
      showToast("Story joylandi!"); loadStories();
    } else {
      const fd = new FormData();
      fd.append("post_type", studioState.target === "reel" ? "reel" : "post");
      fd.append("media", studioState.capturedBlob, fileName); fd.append("caption", caption); fd.append("allow_download", "1");
      const res = await fetch("/api/posts", { method: "POST", body: fd });
      const data = await res.json(); if (!res.ok) throw new Error(data.error || "Joylanmadi");
      showToast(studioState.target === "reel" ? "Reels joylandi!" : "Post joylandi!");
      loadFeed(); if (activeSection === "reels") loadReels(); if (activeSection === "profile") loadMyProfile();
    }
    closeCameraStudio();
  } catch (err) { showToast(err.message || "Yuklashda xatolik"); }
  finally { btn.disabled = false; btn.textContent = "Yuborish"; }
}
function closeCameraStudio() {
  clearInterval(studioState.recTimer);
  if (studioState.recording && studioState.recorder && studioState.recorder.state !== "inactive") { studioState.chunks = []; try { studioState.recorder.stop(); } catch (e) {} }
  studioState.recording = false; studioState.capturedBlob = null; studioState.capturedKind = null;
  stopStudioStream();
  const cv = document.getElementById("studioCapturedVideo"); if (cv) { cv.pause(); cv.src = ""; }
  document.getElementById("camRecIndicator").classList.add("hidden");
  document.getElementById("cameraStudioModal").classList.add("hidden");
}

// ---------------- SOZLAMALAR NAVIGATSIYASI VA RINGTONE PREVIEW ----------------

const SETTINGS_PANE_TITLES = {
  account: "Profil va Avatar",
  badges: "Belgilar va Chiroqcha",
  privacy: "Maxfiylik",
  security: "Xavfsizlik",
  appearance: "Ko'rinish va Ovoz"
};

function openSettingsPane(pane) {
  document.querySelectorAll(".settings-nav-item").forEach((btn) => btn.classList.toggle("active", btn.dataset.pane === pane));
  document.querySelectorAll(".settings-pane").forEach((el) => el.classList.toggle("hidden", el.id !== "pane_" + pane));
  const titleEl = document.getElementById("settingsDetailTitle");
  if (titleEl) titleEl.textContent = SETTINGS_PANE_TITLES[pane] || "Sozlamalar";
  document.getElementById("mySettingsPanel")?.classList.add("pane-open");
  if (pane === "badges") renderBadgePicker();
  if (pane === "privacy") loadBlockedList();
}

function renderBadgePicker() {
  const grid = document.getElementById("badgePickerGrid");
  if (!grid) return;
  const cur = ME.status_badge || "";
  grid.innerHTML = STATUS_BADGES.map((b) => `
    <button type="button" class="badge-opt ${cur === b.key ? "active" : ""}" onclick="selectStatusBadge('${b.key}')">
      <span class="badge-opt-ico">${b.icon}</span>
      <span class="badge-opt-label">${b.label}</span>
    </button>
  `).join("");
  syncBadgesAndBeaconsUI();
}

async function selectStatusBadge(badgeKey) {
  ME.status_badge = badgeKey;
  renderBadgePicker();
  await saveAppSettings({ status_badge: badgeKey });
  loadMyProfile();
}

async function selectPresenceStatus(pStatus) {
  ME.presence_status = pStatus;
  ME.hide_online = (pStatus === "hidden");
  syncBadgesAndBeaconsUI();
  await saveAppSettings({ presence_status: pStatus, hide_online: pStatus === "hidden" });
}

function syncBadgesAndBeaconsUI() {
  const p = ME.presence_status || (ME.hide_online ? "hidden" : "online");
  document.querySelectorAll(".presence-opt").forEach((btn) => btn.classList.toggle("active", btn.dataset.p === p));

  const prevName = document.getElementById("badgePreviewName");
  if (prevName) prevName.innerHTML = `${escapeHtml(ME.full_name)} ${verifiedHtml(ME.is_verified, ME.status_badge)}`;
  const prevAv = document.getElementById("badgePreviewAvatar");
  if (prevAv) { prevAv.innerHTML = renderAvatarHtml(ME); prevAv.style.background = ME.avatar_color; }

  const pLabels = {
    online: "🟢 Onlayn — yashil chiroqcha yonib turibdi",
    busy:   "🟡 Bandman — sariq chiroqcha yonib turibdi",
    dnd:    "🔴 Bezovta qilmang — qizil chiroqcha yonib turibdi",
    hidden: "⚫ Ko'rinmas — chiroqcha yashirin"
  };
  const prevDesc = document.getElementById("badgePreviewPresence");
  if (prevDesc) prevDesc.textContent = pLabels[p] || pLabels.online;

  [["myTopBeacon", "beacon-sm"], ["myProfileBeacon", "beacon-lg"], ["badgePreviewBeacon", "beacon-md"]].forEach(([id, sizeCls]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = p === "hidden" ? `status-dot ${sizeCls} hidden` : `status-dot ${sizeCls} beacon-${p}`;
  });

  const profName = document.getElementById("myProfileName");
  if (profName) profName.innerHTML = `${escapeHtml(ME.full_name)} ${verifiedHtml(ME.is_verified, ME.status_badge)}`;
}

function closeSettingsPaneMobile() {
  SoundEngine.stopLoop();
  document.getElementById("mySettingsPanel")?.classList.remove("pane-open");
}

let previewAutoStop = null;
function previewSound(kind) {
  clearTimeout(previewAutoStop);
  SoundEngine.stopLoop();
  if (kind === "incoming") {
    const rt = document.getElementById("setRingtone")?.value || ME.ringtone || "iphone";
    SoundEngine.startIncoming(rt, true);
    previewAutoStop = setTimeout(() => SoundEngine.stopLoop(), 4000);
  }
}

async function selectRingtone(rt) {
  ME.ringtone = rt;
  previewSound("incoming");
  await saveAppSettings({ ringtone: rt });
}

renderBadgePicker();
syncBadgesAndBeaconsUI();
S
