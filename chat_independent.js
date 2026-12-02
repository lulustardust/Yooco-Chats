/*
 * Eigenständiger Chat für Yooco-Seiten (unabhängig von Yoocos Chat-Backend).
 *
 * Einbindung in einer Yooco-Box (Quellcode-Modus), pro Raum eine Box:
 *
 *   <link rel="stylesheet" href="https://DEIN-HOST/chat_independent.css">
 *   <div id="cc-chat-root"></div>
 *   <script type="module" src="https://DEIN-HOST/chat_independent.js"
 *           data-room="dungeon" data-title="[RP] Dungeon"></script>
 *
 * data-room  = feste Raum-ID (nur Kleinbuchstaben/Ziffern/Bindestrich empfohlen)
 * data-title = angezeigter Raumname (optional)
 *
 * Identität kommt aus dem Yooco-Account-Menü (.myUsername, #myUserImage),
 * Admin-Status aus #admin_menu / #admin_menu_small.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, collection, doc, setDoc, deleteDoc, addDoc, getDocs,
  query, where, orderBy, limit, startAfter, onSnapshot,
  serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ---- HIER DEINE FIREBASE-CONFIG EINTRAGEN ----
const firebaseConfig = {
  apiKey: "AIzaSyAfK6fSF4RqHUweyyFjQG3m0vkAThwXwd8",
  authDomain: "openchat-d524b.firebaseapp.com",
  projectId: "openchat-d524b",
  storageBucket: "openchat-d524b.firebasestorage.app",
  messagingSenderId: "371283149951",
  appId: "1:371283149951:web:0ae2a45a1c3aa8755e6b4a"
};
// -----------------------------------------------

const HISTORY_COUNT = 10;        // so viele ältere Nachrichten sieht man beim Öffnen
const HEARTBEAT_MS = 30000;      // Anwesenheits-Signal
const PRESENCE_STALE_MS = 180000; // ohne Signal länger als das = offline (großzügig, weil Hintergrund-Tabs gebremst werden)
const SOUND_STALE_MS = 300000;   // Verlassen-Ton erst, wenn jemand 5 Min. kein Signal mehr sendet
const TYPING_TTL_MS = 5000;      // "schreibt …" verschwindet nach dieser Zeit
const TYPING_THROTTLE_MS = 3000; // höchstens alle 3 s ein Schreib-Signal senden
const KICK_MINUTES = 15;         // Dauer der Sperre nach "Kicken"

(function main() {
  const scriptEl = document.querySelector("script[data-room]");
  const ROOM = scriptEl && scriptEl.dataset.room;
  if (!ROOM) { console.error("chat_independent.js: data-room fehlt am <script>-Tag."); return; }
  const ROOM_TITLE = (scriptEl.dataset.title || ROOM);

  const app = initializeApp(firebaseConfig);
  const db = getFirestore(app);

  // ---------- Identität & Admin aus dem Yooco-DOM ----------
  const nameLink = document.querySelector(".myUsername");
  const me = nameLink ? {
    username: nameLink.textContent.trim(),
    profileUrl: nameLink.getAttribute("href") || "",
    avatar: (document.querySelector("#myUserImage") || {}).src || ""
  } : null;
  const isAdminUser = !!(document.getElementById("admin_menu") || document.getElementById("admin_menu_small"));

  const safeId = function (s) { return String(s).replace(/\//g, "_"); };
  const isHttp = function (u) { return /^https?:\/\//i.test(u || ""); };

  // ---------- UI aufbauen ----------
  let root = document.getElementById("cc-chat-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "cc-chat-root";
    scriptEl.parentNode.insertBefore(root, scriptEl);
  }
  root.classList.add("cc-root");
  root.innerHTML =
    '<div class="cc-head"><span class="cc-title"></span>' +
    '<span class="cc-head-right"><span class="cc-count">0 online</span>' +
    '<button type="button" class="cc-btn cc-afk-btn" title="Als abwesend markieren">AFK</button>' +
    '<button type="button" class="cc-btn cc-sound-btn" title="Ton an/aus"></button></span></div>' +
    '<div class="cc-body"><div class="cc-messages"></div><ul class="cc-users"></ul></div>' +
    '<div class="cc-typing"></div>' +
    '<div class="cc-notice"></div>' +
    '<form class="cc-form"><input type="text" maxlength="500" autocomplete="off" placeholder="Nachricht schreiben…">' +
    '<button type="submit">Senden</button></form>';

  const titleEl = root.querySelector(".cc-title");
  const countEl = root.querySelector(".cc-count");
  const afkBtn = root.querySelector(".cc-afk-btn");
  const soundBtn = root.querySelector(".cc-sound-btn");
  const messagesEl = root.querySelector(".cc-messages");
  const usersEl = root.querySelector(".cc-users");
  const typingEl = root.querySelector(".cc-typing");
  const noticeEl = root.querySelector(".cc-notice");
  const formEl = root.querySelector(".cc-form");
  const inputEl = formEl.querySelector("input");
  const sendBtn = formEl.querySelector("button");
  titleEl.textContent = ROOM_TITLE;

  // ---------- Firestore-Referenzen ----------
  const msgCol = collection(db, "rooms", ROOM, "messages");
  const presenceCol = collection(db, "presence");
  const presenceRef = me ? doc(db, "presence", safeId(ROOM + "_" + me.username)) : null;
  const banRef = me ? doc(db, "bans", safeId(ROOM + "_" + me.username)) : null;

  // ---------- Ton ----------
  let soundOn = true;
  try { soundOn = localStorage.getItem("cc_sound") !== "off"; } catch (e) {}
  let audioCtx = null;

  function getCtx() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) {}
    }
    return audioCtx;
  }
  // Browser erlauben Ton erst nach einer Benutzeraktion (Klick/Taste)
  function unlockAudio() { const c = getCtx(); if (c && c.state === "suspended") c.resume(); }
  document.addEventListener("pointerdown", unlockAudio);
  document.addEventListener("keydown", unlockAudio);

  function tone(freq, start, dur, vol) {
    const c = getCtx();
    if (!c) return;
    if (c.state === "suspended") c.resume();
    const o = c.createOscillator();
    const g = c.createGain();
    const t0 = c.currentTime + start;
    o.type = "sine";
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(c.destination);
    o.start(t0); o.stop(t0 + dur + 0.02);
  }

  function playSound(kind, who) {
    console.info("[chat] Ton:", kind, who || "");
    if (!soundOn) return;
    if (kind === "msg") { tone(880, 0, 0.12, 0.15); tone(1175, 0.10, 0.16, 0.15); }
    else if (kind === "join") { tone(523, 0, 0.10, 0.12); tone(784, 0.10, 0.16, 0.12); }
    else if (kind === "leave") { tone(784, 0, 0.10, 0.12); tone(523, 0.10, 0.16, 0.12); }
  }

  function renderSoundBtn() {
    soundBtn.textContent = soundOn ? "🔔 Ton" : "🔕 Ton";
    soundBtn.classList.toggle("active", soundOn);
  }
  soundBtn.addEventListener("click", function () {
    soundOn = !soundOn;
    try { localStorage.setItem("cc_sound", soundOn ? "on" : "off"); } catch (e) {}
    renderSoundBtn();
    if (soundOn) playSound("msg"); // kurze Hörprobe
  });
  renderSoundBtn();

  // ---------- AFK ----------
  let afk = false;
  function setAfk(v) {
    afk = v;
    afkBtn.classList.toggle("active", afk);
    afkBtn.textContent = afk ? "AFK ✓" : "AFK";
    beat();
  }
  afkBtn.addEventListener("click", function () { if (me) setAfk(!afk); });
  if (!me) afkBtn.disabled = true;

  // ---------- Geschlecht/Alter aus dem eigenen Profil holen ----------
  // ACHTUNG: Die Selektoren hier sind Annahmen (aus CSS-Klassen wie .profile-age abgeleitet).
  // Falls im Chat "?" statt Alter/Geschlecht steht: HTML der Profilseite prüfen und anpassen.
  async function loadOwnMeta() {
    const key = "cc_meta_" + me.username;
    try { const c = sessionStorage.getItem(key); if (c) return JSON.parse(c); } catch (e) {}
    const meta = { gender: "", age: "" };
    try {
      const res = await fetch(me.profileUrl, { credentials: "same-origin" });
      const html = await res.text();
      const d = new DOMParser().parseFromString(html, "text/html");

      const ageCell = d.querySelector("tr.profile-age td:last-child, .profile-age td:nth-child(2)");
      let age = ageCell ? (ageCell.textContent.match(/\d{1,2}/) || [""])[0] : "";
      const text = d.body ? d.body.textContent : "";
      if (!age) { const m = text.match(/Alter\s*:?\s*(\d{1,2})/i); if (m) age = m[1]; }
      meta.age = age;

      let g = "";
      const gCell = d.querySelector("tr.profile-gender td:last-child, .profile-gender td:nth-child(2)");
      const gText = (gCell ? gCell.textContent : (text.match(/Geschlecht\s*:?\s*(männlich|weiblich|divers)/i) || [""])[0]).toLowerCase();
      if (gText.indexOf("männ") !== -1) g = "Male";
      else if (gText.indexOf("weib") !== -1) g = "Female";
      else if (gText.indexOf("divers") !== -1) g = "Diverse";
      meta.gender = g;

      console.info("[chat] Profil-Daten gefunden:", meta);
    } catch (e) { console.warn("[chat] Profil konnte nicht gelesen werden:", e); }
    try { sessionStorage.setItem(key, JSON.stringify(meta)); } catch (e) {}
    return meta;
  }

  let ownMeta = { gender: "", age: "" };

  // ---------- Sperre (Kick) ----------
  let banUntil = 0;
  let wasBanned = false;
  function isBanned() { return Date.now() < banUntil; }

  function fmtTime(ms) {
    const d = new Date(ms);
    const hm = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    if (new Date().toDateString() === d.toDateString()) return hm;
    return d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" }) + " " + hm;
  }

  function applyBanState() {
    const banned = isBanned();
    const locked = banned || !me;
    inputEl.disabled = locked;
    sendBtn.disabled = locked;
    if (!me) {
      noticeEl.textContent = "Bitte einloggen, um mitzuschreiben.";
    } else if (banned) {
      noticeEl.textContent = "Du wurdest gekickt und kannst bis " + fmtTime(banUntil) + " nicht schreiben.";
    } else {
      noticeEl.textContent = "";
    }
    if (banned && !wasBanned && presenceRef) deleteDoc(presenceRef).catch(function () {});
    if (!banned && wasBanned) beat();
    wasBanned = banned;
  }

  // ---------- Anwesenheit ----------
  function beat() {
    if (!me || isBanned()) return;
    setDoc(presenceRef, {
      room_id: ROOM,
      username: me.username,
      gender: ownMeta.gender,
      age: ownMeta.age,
      avatar: me.avatar,
      profileUrl: me.profileUrl,
      afk: afk,
      lastSeen: serverTimestamp()
    }, { merge: true }).catch(function (e) { console.error("[chat] Presence fehlgeschlagen:", e); });
  }

  let presenceRows = [];
  let presenceLoaded = false;
  let prevNames = null;

  function genderSymbol(g) { return g === "Male" ? "♂" : g === "Female" ? "♀" : g === "Diverse" ? "⚧" : ""; }

  function avatarNode(url, name, cls) {
    if (isHttp(url)) {
      const img = document.createElement("img");
      img.src = url; img.alt = ""; img.className = cls;
      return img;
    }
    const span = document.createElement("span");
    span.className = cls + " cc-avatar-fallback";
    span.textContent = (name || "?").charAt(0);
    return span;
  }

  function userNode(u) {
    const li = document.createElement("li");
    li.className = "cc-user" + (u.afk ? " cc-afk" : "");
    li.appendChild(avatarNode(u.avatar, u.username, "cc-avatar-sm"));

    const a = document.createElement("a");
    a.className = "cc-user-name";
    a.textContent = u.username;
    if (u.profileUrl && (u.profileUrl.charAt(0) === "/" || isHttp(u.profileUrl))) {
      a.href = u.profileUrl; a.target = "_blank";
    }
    li.appendChild(a);

    if (u.afk) {
      const tag = document.createElement("span");
      tag.className = "cc-afk-tag"; tag.textContent = "AFK";
      li.appendChild(tag);
    }

    const metaText = [genderSymbol(u.gender), u.age].filter(Boolean).join(" ");
    if (metaText) {
      const m = document.createElement("span");
      m.className = "cc-age"; m.textContent = metaText;
      li.appendChild(m);
    }

    if (isAdminUser && me && u.username !== me.username) {
      const k = document.createElement("a");
      k.href = "#"; k.className = "cc-kick"; k.textContent = "kicken";
      k.addEventListener("click", function (e) { e.preventDefault(); kickUser(u.username); });
      li.appendChild(k);
    }
    return li;
  }

  function freshRows() {
    const now = Date.now();
    return presenceRows.filter(function (u) {
      return u.username && u.lastSeen && (now - u.lastSeen.toMillis()) < PRESENCE_STALE_MS;
    });
  }

  function renderUsers() {
    if (!presenceLoaded) return;
    const rows = freshRows().sort(function (a, b) { return a.username.localeCompare(b.username); });

    // Betreten/Verlassen erkennen (erste Auswertung ist nur die Ausgangslage, ohne Ton)
    // Für die Töne gilt eine längere Schwelle als für die Anzeige, damit kurze Aussetzer
    // (z. B. Hintergrund-Tabs) keinen Betreten-/Verlassen-Ton auslösen.
    const nowMs = Date.now();
    const names = new Set(presenceRows.filter(function (u) {
      return u.username && u.lastSeen && (nowMs - u.lastSeen.toMillis()) < SOUND_STALE_MS;
    }).map(function (u) { return u.username; }));
    if (prevNames) {
      names.forEach(function (n) { if (!prevNames.has(n) && (!me || n !== me.username)) playSound("join", n); });
      prevNames.forEach(function (n) { if (!names.has(n) && (!me || n !== me.username)) playSound("leave", n); });
    }
    prevNames = names;

    countEl.textContent = rows.length + " online";
    usersEl.replaceChildren.apply(usersEl, rows.map(userNode));
  }

  function renderTyping() {
    const now = Date.now();
    const names = freshRows().filter(function (u) {
      return (!me || u.username !== me.username) && u.typingAt && (now - u.typingAt.toMillis()) < TYPING_TTL_MS;
    }).map(function (u) { return u.username; });
    let text = "";
    if (names.length === 1) text = names[0] + " schreibt …";
    else if (names.length === 2) text = names[0] + " und " + names[1] + " schreiben …";
    else if (names.length > 2) text = names.length + " Personen schreiben …";
    typingEl.textContent = text;
  }

  onSnapshot(query(presenceCol, where("room_id", "==", ROOM)), function (snap) {
    presenceRows = snap.docs.map(function (d) { return d.data({ serverTimestamps: "estimate" }); });
    presenceLoaded = true;
    renderUsers();
    renderTyping();
  }, function (err) { console.error("[chat] Presence-Abo fehlgeschlagen:", err); });

  // ---------- Nachrichten ----------
  function msgNode(m, t) {
    const own = me && m.username === me.username;
    const wrap = document.createElement("div");
    wrap.className = "cc-msg" + (own ? " cc-mine" : "");
    wrap.appendChild(avatarNode(m.avatar, m.username, "cc-avatar"));

    const bubble = document.createElement("span");
    bubble.className = "cc-bubble";
    const name = document.createElement("span");
    name.className = "cc-name"; name.textContent = m.username || "?";
    const text = document.createElement("span");
    text.className = "cc-text"; text.textContent = m.text || "";
    const time = document.createElement("span");
    time.className = "cc-time"; time.textContent = fmtTime(t);
    bubble.append(name, text, time);
    wrap.appendChild(bubble);
    return wrap;
  }

  function sysNode(m, t) {
    const div = document.createElement("div");
    div.className = "cc-notification";
    div.textContent = fmtTime(t) + " – " + (m.text || "");
    return div;
  }

  function toNode(m) {
    const t = m.createdAt ? m.createdAt.toMillis() : Date.now();
    return m.system ? sysNode(m, t) : msgNode(m, t);
  }

  let initialNodes = [];
  let liveNodes = [];

  function redraw(forceScroll) {
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
    messagesEl.replaceChildren.apply(messagesEl, initialNodes.concat(liveNodes));
    if (forceScroll || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // Beim Öffnen: nur die letzten HISTORY_COUNT Nachrichten laden, danach live alles Neue.
  async function initMessages() {
    let initSnap;
    try {
      initSnap = await getDocs(query(msgCol, orderBy("createdAt", "desc"), limit(HISTORY_COUNT)));
    } catch (err) {
      console.error("[chat] Nachrichten konnten nicht geladen werden:", err);
      return;
    }
    initialNodes = initSnap.docs.slice().reverse().map(function (d) {
      return toNode(d.data({ serverTimestamps: "estimate" }));
    });
    redraw(true);

    const liveQuery = initSnap.empty
      ? query(msgCol, orderBy("createdAt", "asc"))
      : query(msgCol, orderBy("createdAt", "asc"), startAfter(initSnap.docs[0]));

    let firstLive = true;
    onSnapshot(liveQuery, function (snap) {
      liveNodes = snap.docs.map(function (d) { return toNode(d.data({ serverTimestamps: "estimate" })); });
      if (!firstLive) {
        snap.docChanges().forEach(function (ch) {
          if (ch.type !== "added") return;
          const m = ch.doc.data();
          if (!m.system && (!me || m.username !== me.username)) playSound("msg", m.username);
        });
      }
      firstLive = false;
      redraw(false);
    }, function (err) { console.error("[chat] Nachrichten-Abo fehlgeschlagen:", err); });
  }
  initMessages();

  // ---------- "schreibt …" senden ----------
  let lastTypingWrite = 0;
  inputEl.addEventListener("input", function () {
    if (!me || isBanned()) return;
    if (afk) setAfk(false); // wer tippt, ist nicht mehr AFK
    const now = Date.now();
    if (inputEl.value && now - lastTypingWrite > TYPING_THROTTLE_MS) {
      lastTypingWrite = now;
      setDoc(presenceRef, { typingAt: serverTimestamp() }, { merge: true }).catch(function () {});
    }
  });

  // ---------- Senden ----------
  formEl.addEventListener("submit", async function (e) {
    e.preventDefault();
    if (!me || isBanned()) return;
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    if (afk) setAfk(false);
    lastTypingWrite = 0;
    setDoc(presenceRef, { typingAt: null }, { merge: true }).catch(function () {});
    try {
      await addDoc(msgCol, {
        username: me.username,
        avatar: me.avatar,
        text: text.slice(0, 500),
        createdAt: serverTimestamp()
      });
    } catch (err) {
      console.error("[chat] Senden fehlgeschlagen:", err);
      noticeEl.textContent = "Senden fehlgeschlagen.";
    }
  });

  // ---------- Kick (nur Admin-Anzeige, siehe Sicherheitshinweis) ----------
  async function kickUser(username) {
    if (!isAdminUser || !me) return;
    if (!confirm(username + " für " + KICK_MINUTES + " Minuten aus diesem Raum sperren?")) return;
    try {
      await setDoc(doc(db, "bans", safeId(ROOM + "_" + username)), {
        room_id: ROOM,
        username: username,
        by: me.username,
        until: Timestamp.fromMillis(Date.now() + KICK_MINUTES * 60000)
      });
      await deleteDoc(doc(db, "presence", safeId(ROOM + "_" + username))).catch(function () {});
      await addDoc(msgCol, {
        system: true,
        text: username + " wurde von " + me.username + " gekickt.",
        createdAt: serverTimestamp()
      });
    } catch (err) { console.error("[chat] Kick fehlgeschlagen:", err); }
  }

  // ---------- Start ----------
  applyBanState();
  if (me) {
    onSnapshot(banRef, function (s) {
      banUntil = s.exists() && s.data().until ? s.data().until.toMillis() : 0;
      applyBanState();
    });
    loadOwnMeta().then(function (meta) {
      ownMeta = meta;
      beat();
    });
    setInterval(beat, HEARTBEAT_MS);
    setInterval(applyBanState, 5000);
    window.addEventListener("pagehide", function () { deleteDoc(presenceRef).catch(function () {}); });
  }
  setInterval(renderUsers, 15000);  // veraltete Einträge ausblenden / Verlassen erkennen
  setInterval(renderTyping, 1500);  // "schreibt …" nach Ablauf ausblenden
  // Sobald ein Tab wieder sichtbar wird, sofort ein Lebenszeichen senden
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) { beat(); renderUsers(); }
  });
})();
