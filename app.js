(() => {
  'use strict';

/* ============================================================================
   KNOWT WEB FOR PHONE — app.js
   - Cấu hình & State toàn cục (đã sửa sạch URL Google Apps Script /exec)
   - Lưu trữ localStorage (SRS schema 4, WORD_EDITS, Settings, SyncMeta)
   - Bộ máy SRS 9 bậc: Lv0, Lv1, Lv2, Lv3, Lv5, Lv6, Lv8, Lv9, Lv10
   - Đồng nhất timestamp Unix giây & tách riêng thẻ chưa học khỏi thẻ đến hạn
   - Nạp tươi decks_index.js + JSON + Tự dọn bản sửa cục bộ khi JSON đã khớp
   - Đồng bộ hai chiều Google Sheets (SRS_DATA & WORD_EDITS)
   - Điều hướng thư mục, Quiz, Tiến độ, Sửa từ, Audio & Import
============================================================================ */

// ================= CẤU HÌNH & HẰNG SỐ =================
const DEFAULT_SYNC_URL = 'https://script.google.com/macros/s/AKfycbzpZOWMNyASBKkNQKHRWJOV-sckHMmG75JEFa6IQkxPNP0p5gimG05hHfD8X5w0mXfe/exec';
const DEFAULT_SYNC_TOKEN = '';

const STORAGE_KEYS = {
  srs: 'knowt_srs_v4',
  legacySrs: ['knowt_srs_v1', 'knowt_srs_v3', 'knowt_srs_data', 'knowt_srs', 'srs_data'],
  edits: 'knowt_edits_v1',
  settings: 'knowt_settings_v4',
  syncMeta: 'knowt_sync_meta_v4',
  indexCache: 'knowt_deck_index_cache_v1',
  lobbyState: 'knowt_lobby_state_v1'
};

const DAY_SEC = 86400;
const DAY_MS = 24 * 60 * 60 * 1000;

function nowUnixSec() {
  return Math.floor(Date.now() / 1000);
}

function toUnixSec(rawTs) {
  const n = Math.max(0, Math.floor(Number(rawTs) || 0));
  if (n >= 1e12) return Math.floor(n / 1000); // Tự quy đổi nếu dính mili-giây từ bản cũ
  return n;
}

// Thang 9 bậc SRS (bỏ số 4 và số 7, khớp Code.gs)
const LEVEL_STEPS = [0, 1, 2, 3, 5, 6, 8, 9, 10];

const LEVEL_LABELS = {
  0: 'Mới / Chưa nhớ',
  1: 'Mới chạm',
  2: 'Nhận mặt',
  3: 'Đang nhớ',
  5: 'Khá quen',
  6: 'Quen thuộc',
  8: 'Vững vàng',
  9: 'Chuyên gia',
  10: 'Thuộc sâu'
};

// Khoảng cách ôn cơ bản (ngày) theo từng bậc
const LEVEL_INTERVAL_DAYS = {
  0: 0,
  1: 0.25, // 6 giờ
  2: 1,
  3: 2,
  5: 4,
  6: 7,
  8: 14,
  9: 30,
  10: 60
};

const AUTO_SYNC_DEBOUNCE_MS = 4000;
const PROGRESS_RENDER_BATCH = 200;

const DEFAULT_SETTINGS = {
  syncUrl: DEFAULT_SYNC_URL,
  syncToken: DEFAULT_SYNC_TOKEN,
  autoSync: true,

  questionLimit: 20,
  quizMode: 'srs',         // 'srs' | 'due' | 'all'
  collapseMeaning: true,
  autoNext: false,

  voice: 'auto',
  autoQ: true,
  delay: 1.5,
  autoAns: false,

  fsHira: 50,
  ffHira: 'sans-serif',
  fwHira: 'bold',

  fsKanji: 33,
  ffKanji: 'sans-serif',
  fwKanji: 'normal',

  fsMean: 19,
  fsMeanNote: 13,
  ffMean: 'sans-serif'
};

// MP3 im lặng rất ngắn để mở khóa audio autoplay trên iOS/Safari
const AUDIO_UNLOCK_SILENT_MP3 =
  'data:audio/mp3;base64,//OExAAAAANIAAAAAExBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';

// ================= STATE TOÀN CỤC =================
const cloudAudio = new Audio();
cloudAudio.setAttribute('playsinline', '');

let settings = loadSettings();
let srsData = loadSrsData();       // { [deckId]: { [cardKey]: [lastRevSec, total, streak, interval, ease, level, lvlOk, hard] } }
let wordEdits = loadWordEdits();   // { [uid]: { uid, deckId, cardKey, hira_kata, kanji, meaning, updatedAt, appliedAt, syncedAt, dirty } }
let syncMeta = loadSyncMeta();     // { lastSrsSync, lastEditsSync, lastSyncAt, lastError, dirtyDecks: { [deckId]: ts } }

let deckIndex = {
  generatedAt: 0,
  totalGroups: 0,
  totalDecks: 0,
  totalCards: 0,
  groups: [],
  decks: []
};

// Cache nội dung thẻ đã tải trong phiên: { [deckId]: { rawCards, cards, loadedAt } }
const deckCardsCache = {};

const appState = {
  isAudioUnlocked: false,
  isSyncing: false,
  syncTimer: null,

  // Trạng thái Lobby (lưu nhẹ để quay lại không mất vị trí thư mục)
  currentFolderPath: '',
  searchQuery: '',
  sortType: 'due',

  // Trạng thái phiên Quiz
  quizCards: [],
  quizDistractorPool: [],
  quizBaseSnapshot: [],
  quizDeckTitle: '',
  quizIndex: 0,
  quizIsAnswered: false,
  quizTotalInitial: 0,
  quizCorrectDone: 0,
  quizSessionId: 0,
  quizSpeechTimer: null,
  quizAutoNextTimer: null,

  // Trạng thái Modal Tiến độ
  progressAllItems: [],
  progressFilteredItems: [],
  progressRenderLimit: PROGRESS_RENDER_BATCH,
  progressLoading: false,

  // Trạng thái Modal Sửa từ
  editTarget: null, // { deckId, cardKey, rawCard }

  // Trạng thái Modal Import
  importCards: []
};

// ================= TIỆN ÍCH CHUNG =================
function $(id) {
  return document.getElementById(id);
}

function normalizeText(val) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function round2(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

function round4(num) {
  return Math.round((Number(num) || 0) * 10000) / 10000;
}

function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'vi', {
    numeric: true,
    sensitivity: 'base'
  });
}

function shuffleArray(list) {
  const arr = Array.isArray(list) ? list.slice() : [];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function debounce(fn, waitMs) {
  let timer = null;
  return function debounced(...args) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn.apply(this, args);
    }, waitMs);
  };
}

function encodeDeckUrl(relPath) {
  return String(relPath || '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function getCardKey(card, idx) {
  const rawId = card && card.id;
  if (rawId === null || rawId === undefined || String(rawId).trim() === '') {
    return String(idx + 1);
  }
  return String(rawId).trim();
}

function makeEditUid(deckId, cardKey) {
  return `${String(deckId || '').trim()}::${String(cardKey || '').trim()}`;
}

function splitMeaningParts(rawMeaning) {
  const normalized = normalizeText(rawMeaning);
  if (!normalized) return { main: '', note: '', hasNote: false };
  const lines = normalized.split('\n');
  const main = lines[0].trim();
  const note = lines.slice(1).join('\n').trim();
  return { main, note, hasNote: note.length > 0 };
}

function normalizeRawCardFields(rawCard) {
  const c = rawCard && typeof rawCard === 'object' ? rawCard : {};
  const hira = normalizeText(
    c.hira_kata !== undefined ? c.hira_kata : (c.front ?? c.term ?? c.question ?? '')
  );
  const kanji = normalizeText(c.kanji ?? '');
  const meaning = normalizeText(
    c.meaning !== undefined ? c.meaning : (c.back ?? c.definition ?? c.answer ?? '')
  );
  return { hira_kata: hira, kanji, meaning };
}

function buildEffectiveCard(deckId, deckName, rawCard, idx) {
  const cardKey = getCardKey(rawCard, idx);
  const uid = makeEditUid(deckId, cardKey);
  const rawFields = normalizeRawCardFields(rawCard);
  const edit = wordEdits[uid];

  const effectiveFields = edit
    ? {
        hira_kata: normalizeText(edit.hira_kata),
        kanji: normalizeText(edit.kanji),
        meaning: normalizeText(edit.meaning)
      }
    : rawFields;

  return {
    uid,
    deckId,
    deckName: deckName || deckId.split('/').pop() || deckId,
    cardKey,
    index: idx,
    raw: rawFields,
    hira_kata: effectiveFields.hira_kata,
    kanji: effectiveFields.kanji,
    meaning: effectiveFields.meaning,
    isEdited: Boolean(
      edit && (
        edit.hira_kata !== rawFields.hira_kata ||
        edit.kanji !== rawFields.kanji ||
        edit.meaning !== rawFields.meaning
      )
    )
  };
}

function formatRelativeTime(tsMs) {
  const ts = Number(tsMs) || 0;
  if (ts <= 0) return 'Chưa từng';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return 'vừa xong';
  if (diffSec < 60) return `${diffSec} giây trước`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ trước`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} ngày trước`;
  const d = new Date(ts);
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

function formatIntervalShort(days) {
  const d = Number(days) || 0;
  if (d <= 0) return 'Học ngay';
  if (d < 1) {
    const hrs = Math.max(1, Math.round(d * 24));
    return `${hrs}g`;
  }
  if (d < 30) return `${Math.round(d)}n`;
  const mo = Math.round((d / 30) * 10) / 10;
  return `${mo}th`;
}

function showToast(message, type = 'info', durationMs = 2600) {
  const container = $('toast-container');
  if (!container) return;

  const el = document.createElement('div');
  el.className = 'toast-item';
  if (type === 'ok') el.classList.add('toast-ok');
  else if (type === 'err') el.classList.add('toast-err');
  else if (type === 'warn') el.classList.add('toast-warn');
  el.textContent = String(message || '');

  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 260);
  }, durationMs);
}

function clearQuizTimers() {
  if (appState.quizSpeechTimer) {
    clearTimeout(appState.quizSpeechTimer);
    appState.quizSpeechTimer = null;
  }
  if (appState.quizAutoNextTimer) {
    clearTimeout(appState.quizAutoNextTimer);
    appState.quizAutoNextTimer = null;
  }
  try {
    window.speechSynthesis.cancel();
  } catch (_) {}
  try {
    cloudAudio.pause();
  } catch (_) {}
}

// ================= BỘ MÁY SRS 9 BẬC (KHỚP Code.gs, LƯU UNIX GIÂY) =================
function normalizeLevel(rawLv) {
  const n = Math.floor(Number(rawLv) || 0);
  if (n >= 10) return 10;
  if (n >= 9) return 9;
  if (n >= 8) return 8;
  if (n >= 6) return 6;   // Bỏ số 7
  if (n === 5) return 5;
  if (n === 4 || n === 3) return 3; // Bỏ số 4 -> quy về 3
  if (n === 2) return 2;
  if (n === 1) return 1;
  return 0;
}

function sanitizeCardEntry(val) {
  if (!Array.isArray(val) || val.length < 5) return null;
  const lastRev = toUnixSec(val[0]);
  const total = Math.max(0, Math.floor(Number(val[1]) || 0));
  const streak = Math.max(0, Math.floor(Number(val[2]) || 0));
  const interval = Math.max(0, round4(val[3]));
  const ease = Math.min(3.5, Math.max(1.3, round2(Number(val[4]) || 2.5)));

  let level = 0;
  let lvlOk = 0;
  let hard = 0;

  if (val.length >= 8) {
    level = normalizeLevel(val[5]);
    lvlOk = Math.min(2, Math.max(0, Math.floor(Number(val[6]) || 0)));
    hard = Number(val[7]) ? 1 : 0;
  } else {
    if (streak >= 2) {
      level = 5; lvlOk = 0; hard = 0;
    } else if (streak === 1) {
      level = 2; lvlOk = 1; hard = 0;
    } else if (total > 0) {
      level = 1; lvlOk = 0; hard = 1;
    }
  }

  return [lastRev, total, streak, interval, ease, level, lvlOk, hard];
}

function defaultSrsEntry() {
  return [0, 0, 0, 0, 2.5, 0, 0, 0];
}

function isCardLearned(entry) {
  return Boolean(entry && (Number(entry[1]) > 0 || normalizeLevel(entry[5]) >= 1));
}

function getSrsEntry(deckId, cardKey) {
  const deckMap = srsData[deckId];
  const entry = deckMap && deckMap[cardKey];
  return entry ? entry.slice() : defaultSrsEntry();
}

function getCardLevel(deckId, cardKey) {
  const deckMap = srsData[deckId];
  if (!deckMap || !deckMap[cardKey]) return 0;
  return normalizeLevel(deckMap[cardKey][5]);
}

function getNextDueTimestamp(entry) {
  if (!isCardLearned(entry)) return Infinity; // Thẻ chưa học không có mốc đến hạn
  const lastRevSec = toUnixSec(entry[0]);
  const intervalDays = Number(entry[3]) || 0;
  if (lastRevSec <= 0 || intervalDays <= 0) return 0; // Đã học nhưng cần ôn lại ngay
  return lastRevSec + intervalDays * DAY_SEC;
}

function isCardDue(deckId, cardKey, nowTs = nowUnixSec()) {
  const deckMap = srsData[deckId];
  const entry = deckMap && deckMap[cardKey];
  if (!isCardLearned(entry)) return false; // Thẻ chưa học KHÔNG bị coi là đến hạn
  if (Number(entry[7]) === 1 && Number(entry[3]) <= 0) return true;
  const nowSec = toUnixSec(nowTs);
  return getNextDueTimestamp(entry) <= nowSec;
}

function getNextLevelStep(currentLv, delta) {
  const idx = LEVEL_STEPS.indexOf(normalizeLevel(currentLv));
  const safeIdx = idx >= 0 ? idx : 0;
  const targetIdx = Math.min(LEVEL_STEPS.length - 1, Math.max(0, safeIdx + delta));
  return LEVEL_STEPS[targetIdx];
}

function markDeckDirty(deckId) {
  if (!deckId) return;
  if (!syncMeta.dirtyDecks || typeof syncMeta.dirtyDecks !== 'object') {
    syncMeta.dirtyDecks = {};
  }
  syncMeta.dirtyDecks[deckId] = Date.now();
  saveSyncMeta();
}

function updateSrsOnAnswer(deckId, cardKey, isCorrect) {
  const nowSec = nowUnixSec();
  const prev = getSrsEntry(deckId, cardKey);
  let [lastRev, total, streak, interval, ease, level, lvlOk, hard] = prev;
  const prevLevel = normalizeLevel(level);

  lastRev = nowSec;
  total += 1;

  if (isCorrect) {
    streak += 1;
    ease = Math.min(3.5, round2(ease + 0.08));
    hard = 0;

    // Bậc thấp (0->1->2->3->5) lên ngay khi đúng; bậc cao (5->6->8->9->10) cần 2 lần đúng
    const requiredOk = prevLevel <= 3 ? 1 : 2;
    lvlOk += 1;

    if (prevLevel < 10 && lvlOk >= requiredOk) {
      level = getNextLevelStep(prevLevel, 1);
      lvlOk = 0;
    } else if (prevLevel === 10) {
      level = 10;
      lvlOk = 2;
    } else {
      level = prevLevel;
    }

    const baseFloor = LEVEL_INTERVAL_DAYS[level] || 0.25;
    if (level >= 5 && interval > 0) {
      interval = round4(Math.max(baseFloor, interval * ease));
    } else {
      interval = round4(baseFloor);
    }
  } else {
    streak = 0;
    lvlOk = 0;
    hard = 1;
    ease = Math.max(1.3, round2(ease - 0.2));

    // Sai thì tụt bậc (bậc rất cao >= 8 tụt 2 nấc để nhắc lại nhanh hơn)
    const dropSteps = prevLevel >= 8 ? -2 : -1;
    level = getNextLevelStep(prevLevel, dropSteps);
    interval = 0; // Đưa về cần ôn ngay
  }

  const nextEntry = sanitizeCardEntry([lastRev, total, streak, interval, ease, level, lvlOk, hard]);
  if (!srsData[deckId]) srsData[deckId] = {};
  srsData[deckId][cardKey] = nextEntry;

  saveSrsData();
  markDeckDirty(deckId);
  scheduleAutoSync();

  return {
    prevLevel,
    newLevel: nextEntry[5],
    lvlOk: nextEntry[6],
    interval: nextEntry[3],
    entry: nextEntry
  };
}

function setCardLevelManual(deckId, cardKey, targetLevel) {
  const lv = normalizeLevel(targetLevel);
  const nowSec = nowUnixSec();
  const prev = getSrsEntry(deckId, cardKey);
  const nextTotal = prev[1] + 1; // Tăng total để khớp rule merge trên Code.gs
  const nextStreak = lv >= 5 ? Math.max(prev[2], 2) : (lv >= 2 ? 1 : 0);
  const nextInterval = LEVEL_INTERVAL_DAYS[lv] || 0;
  const nextHard = lv <= 1 && prev[7] ? 1 : 0;

  const nextEntry = sanitizeCardEntry([
    nowSec, nextTotal, nextStreak, nextInterval, prev[4] || 2.5, lv, 0, nextHard
  ]);

  if (!srsData[deckId]) srsData[deckId] = {};
  srsData[deckId][cardKey] = nextEntry;

  saveSrsData();
  markDeckDirty(deckId);
  scheduleAutoSync();
  return nextEntry;
}

function stepCardLevel(deckId, cardKey, delta) {
  const curLv = getCardLevel(deckId, cardKey);
  const nextLv = getNextLevelStep(curLv, delta >= 0 ? 1 : -1);
  if (nextLv === curLv) return null;
  return setCardLevelManual(deckId, cardKey, nextLv);
}

function shouldAcceptIncomingSrs(cur, inc) {
  if (!inc) return false;
  if (!cur) return true;
  const curTs = toUnixSec(cur[0]);
  const incTs = toUnixSec(inc[0]);
  if (incTs > curTs) return true;
  if (incTs === curTs && Number(inc[1]) > Number(cur[1])) return true;
  return false;
}

function createEmptyLevelCounts() {
  return { 0: 0, 1: 0, 2: 0, 3: 0, 5: 0, 6: 0, 8: 0, 9: 0, 10: 0 };
}

function renderDistBarHtml(lvCounts, total, lv0WrongCount = 0) {
  const order = [10, 9, 8, 6, 5, 3, 2, 1];
  const wrong0 = Math.max(0, Number(lv0WrongCount) || 0);
  const rawLv0 = Math.max(0, Number(lvCounts && lvCounts[0]) || 0);
  const pureLv0 = Math.max(0, rawLv0 - wrong0);

  const sumColored = order.reduce(
    (sum, lvl) => sum + Math.max(0, Number(lvCounts && lvCounts[lvl]) || 0),
    0
  );
  const denom = Math.max(1, Number(total) || 0, sumColored + wrong0 + pureLv0);
  const pct = (n) => ((n / denom) * 100).toFixed(2);

  let html = '';
  order.forEach((lvl) => {
    const cnt = Math.max(0, Number(lvCounts && lvCounts[lvl]) || 0);
    if (cnt > 0) {
      html += `<span class="lv-seg-${lvl}" style="width:${pct(cnt)}%" title="${escapeHtml(LEVEL_LABELS[lvl] || '')} (Lv${lvl}): ${cnt}"></span>`;
    }
  });
  if (wrong0 > 0) {
    html += `<span class="lv-seg-0-wrong" style="width:${pct(wrong0)}%" title="Đã làm nhưng sai (Lv0): ${wrong0}"></span>`;
  }
  if (pureLv0 > 0) {
    html += `<span class="lv-seg-0" style="width:${pct(pureLv0)}%" title="Chưa học (Lv0): ${pureLv0}"></span>`;
  }
  if (!html) {
    html = '<span class="lv-seg-0" style="width:100%" title="Chưa có thẻ"></span>';
  }
  return html;
}

function renderStatusBadgesHtml(stats, hasError = false) {
  if (hasError) {
    return '<div class="srs-badge-row"><span class="srs-badge srs-due">Lỗi JSON</span></div>';
  }
  const badges = [];
  const learningAll = (stats.learning || 0) + (stats.lv0Wrong || 0);
  if (stats.dueReview > 0) badges.push(`<span class="srs-badge srs-due">Cần ôn ${stats.dueReview}</span>`);
  if (learningAll > 0) badges.push(`<span class="srs-badge lv-2">Đang học ${learningAll}</span>`);
  if (stats.familiar > 0) badges.push(`<span class="srs-badge lv-6">Thuộc ${stats.familiar}</span>`);
  if (stats.newCount > 0) badges.push(`<span class="srs-badge lv-0">Mới ${stats.newCount}</span>`);
  return badges.length ? `<div class="srs-badge-row">${badges.join('')}</div>` : '';
}

function computeDeckStats(deck) {
  const nowSec = nowUnixSec();
  const totalCount = Math.max(0, Number(deck && deck.count) || 0);
  const deckMap = (deck && srsData[deck.id]) || {};
  const keys = Object.keys(deckMap);
  const lv = createEmptyLevelCounts();

  let tracked = 0;
  let learned = 0;     // Lv >= 1 hoặc đã từng trả lời (entry[1] > 0)
  let learning = 0;    // Lv1–Lv3
  let lv0Wrong = 0;    // Đã làm nhưng sai ngay ở Lv0
  let familiar = 0;    // Lv5–Lv10 (Đã thuộc)
  let mastered = 0;    // Lv8–Lv10 (Thuộc sâu)
  let dueReview = 0;   // Đã học nhưng đến hạn ôn

  keys.forEach((k) => {
    const entry = deckMap[k];
    if (!entry) return;
    const cardLv = normalizeLevel(entry[5]);
    tracked += 1;
    lv[cardLv] = (lv[cardLv] || 0) + 1;

    if (isCardLearned(entry)) {
      learned += 1;
      if (cardLv >= 8) mastered += 1;
      if (cardLv >= 5) familiar += 1;
      else if (cardLv >= 1) learning += 1;
      else lv0Wrong += 1;

      if (getNextDueTimestamp(entry) <= nowSec || (Number(entry[7]) === 1 && Number(entry[3]) <= 0)) {
        dueReview += 1;
      }
    }
  });

  lv[0] += Math.max(0, totalCount - tracked);
  const newCount = Math.max(0, lv[0] - lv0Wrong);
  const unseen = Math.max(0, totalCount - learned);
  const due = dueReview; // CHỈ tính thẻ đã học bị đến hạn, KHÔNG cộng thẻ chưa học
  const barTotal = Math.max(totalCount, tracked, 1);
  const pct = totalCount > 0 ? Math.min(100, Math.round((mastered / totalCount) * 100)) : 0;
  const learnedPct = totalCount > 0 ? Math.min(100, Math.round((learned / totalCount) * 100)) : 0;

  return {
    total: totalCount,
    barTotal,
    lv,
    learned,
    learning,
    lv0Wrong,
    familiar,
    mastered,
    newCount,
    unseen,
    dueReview,
    due,
    pct,
    learnedPct
  };
}

function computeFolderStats(decks) {
  const agg = {
    total: 0,
    barTotal: 0,
    lv: createEmptyLevelCounts(),
    learned: 0,
    learning: 0,
    lv0Wrong: 0,
    familiar: 0,
    mastered: 0,
    newCount: 0,
    unseen: 0,
    dueReview: 0,
    due: 0,
    pct: 0,
    learnedPct: 0
  };
  (decks || []).forEach((d) => {
    const s = computeDeckStats(d);
    agg.total += s.total;
    agg.barTotal += s.barTotal;
    agg.learned += s.learned;
    agg.learning += s.learning;
    agg.lv0Wrong += s.lv0Wrong;
    agg.familiar += s.familiar;
    agg.mastered += s.mastered;
    agg.newCount += s.newCount;
    agg.unseen += s.unseen;
    agg.dueReview += s.dueReview;
    agg.due += s.due;
    LEVEL_STEPS.forEach((lvl) => {
      agg.lv[lvl] += s.lv[lvl] || 0;
    });
  });
  agg.barTotal = Math.max(agg.barTotal, agg.total, 1);
  agg.pct = agg.total > 0 ? Math.min(100, Math.round((agg.mastered / agg.total) * 100)) : 0;
  agg.learnedPct = agg.total > 0 ? Math.min(100, Math.round((agg.learned / agg.total) * 100)) : 0;
  return agg;
}

// ================= LƯU TRỮ LOCALSTORAGE =================
function safeReadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function safeWriteJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn('Không lưu được localStorage:', key, err);
    return false;
  }
}

function sanitizeSyncUrl(url) {
  const cleaned = String(url || '').trim();
  if (!cleaned) return '';
  // Tự vá nếu dính ký tự 'ơ' thừa cũ ở cuối /exec
  if (cleaned.endsWith('/execơ')) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

function loadSettings() {
  const saved = safeReadJson(STORAGE_KEYS.settings, null);
  const merged = Object.assign({}, DEFAULT_SETTINGS, saved && typeof saved === 'object' ? saved : {});
  merged.syncUrl = sanitizeSyncUrl(merged.syncUrl || DEFAULT_SYNC_URL);
  merged.questionLimit = Math.min(200, Math.max(4, Math.floor(Number(merged.questionLimit) || 20)));
  merged.delay = Math.min(8, Math.max(0, Number(merged.delay) || 0));
  merged.fsMean = Math.min(45, Math.max(12, Math.floor(Number(merged.fsMean) || DEFAULT_SETTINGS.fsMean)));
  merged.fsMeanNote = Math.min(36, Math.max(10, Math.floor(Number(merged.fsMeanNote) || DEFAULT_SETTINGS.fsMeanNote)));
  if (!['srs', 'due', 'all'].includes(merged.quizMode)) merged.quizMode = 'srs';
  return merged;
}

function saveSettings() {
  settings.syncUrl = sanitizeSyncUrl(settings.syncUrl);
  safeWriteJson(STORAGE_KEYS.settings, settings);
}

function loadSrsData() {
  const clean = {};
  const raw = safeReadJson(STORAGE_KEYS.srs, null);

  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach((deckId) => {
      const cardsObj = raw[deckId];
      if (!cardsObj || typeof cardsObj !== 'object') return;
      const cleanDeck = {};
      Object.keys(cardsObj).forEach((cardKey) => {
        const entry = sanitizeCardEntry(cardsObj[cardKey]);
        if (entry) cleanDeck[cardKey] = entry;
      });
      if (Object.keys(cleanDeck).length > 0) clean[deckId] = cleanDeck;
    });
    return clean;
  }

  // Di trú an toàn từ khóa SRS cũ nếu người dùng mới cập nhật từ bản trước
  for (let i = 0; i < STORAGE_KEYS.legacySrs.length; i += 1) {
    const legacy = safeReadJson(STORAGE_KEYS.legacySrs[i], null);
    if (!legacy || typeof legacy !== 'object') continue;
    let migrated = 0;
    Object.keys(legacy).forEach((deckId) => {
      const src = legacy[deckId] && legacy[deckId].cards ? legacy[deckId].cards : legacy[deckId];
      if (!src || typeof src !== 'object') return;
      const cleanDeck = {};
      Object.keys(src).forEach((cardKey) => {
        const entry = sanitizeCardEntry(src[cardKey]);
        if (entry) {
          cleanDeck[cardKey] = entry;
          migrated += 1;
        }
      });
      if (Object.keys(cleanDeck).length > 0) clean[deckId] = cleanDeck;
    });
    if (migrated > 0) {
      safeWriteJson(STORAGE_KEYS.srs, clean);
      break;
    }
  }
  return clean;
}

function saveSrsData() {
  safeWriteJson(STORAGE_KEYS.srs, srsData);
}

function sanitizeEditEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const deckId = String(raw.deckId || '').trim();
  const cardKey = String(raw.cardKey === null || raw.cardKey === undefined ? '' : raw.cardKey).trim();
  if (!deckId || !cardKey) return null;
  const uid = String(raw.uid || makeEditUid(deckId, cardKey)).trim();
  return {
    uid,
    deckId,
    cardKey,
    hira_kata: normalizeText(raw.hira_kata),
    kanji: normalizeText(raw.kanji),
    meaning: normalizeText(raw.meaning),
    updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
    appliedAt: Math.max(0, Number(raw.appliedAt) || 0),
    syncedAt: Math.max(0, Number(raw.syncedAt) || 0),
    dirty: Boolean(raw.dirty)
  };
}

function loadWordEdits() {
  const raw = safeReadJson(STORAGE_KEYS.edits, {});
  const out = {};
  if (raw && typeof raw === 'object') {
    Object.keys(raw).forEach((k) => {
      const item = sanitizeEditEntry(raw[k]);
      if (item) out[item.uid] = item;
    });
  }
  return out;
}

function saveWordEdits() {
  safeWriteJson(STORAGE_KEYS.edits, wordEdits);
}

function loadSyncMeta() {
  const raw = safeReadJson(STORAGE_KEYS.syncMeta, null);
  return {
    lastSrsSync: Number(raw && raw.lastSrsSync) || 0,
    lastEditsSync: Number(raw && raw.lastEditsSync) || 0,
    lastSyncAt: Number(raw && raw.lastSyncAt) || 0,
    lastError: String((raw && raw.lastError) || ''),
    dirtyDecks: raw && raw.dirtyDecks && typeof raw.dirtyDecks === 'object' ? raw.dirtyDecks : {}
  };
}

function saveSyncMeta() {
  safeWriteJson(STORAGE_KEYS.syncMeta, syncMeta);
}

function saveLobbyState() {
  safeWriteJson(STORAGE_KEYS.lobbyState, {
    currentFolderPath: appState.currentFolderPath,
    sortType: appState.sortType
  });
}

function restoreLobbyState() {
  const saved = safeReadJson(STORAGE_KEYS.lobbyState, null);
  if (!saved || typeof saved !== 'object') return;
  appState.currentFolderPath = String(saved.currentFolderPath || '');
  if (['due', 'date-added', 'date-modified', 'az', 'za'].includes(saved.sortType)) {
    appState.sortType = saved.sortType;
  }
}

function getAllEditsList() {
  return Object.keys(wordEdits).map((uid) => wordEdits[uid]);
}

function countPendingSyncItems() {
  const dirtyDeckCount = Object.keys(syncMeta.dirtyDecks || {}).length;
  const dirtyEditCount = getAllEditsList().filter((e) => e.dirty).length;
  return { dirtyDeckCount, dirtyEditCount, total: dirtyDeckCount + dirtyEditCount };
}

function exportBackupJson() {
  const payload = {
    app: 'knowt-web-for-phone',
    schema: 4,
    exportedAt: Date.now(),
    srsData,
    wordEdits,
    settings: Object.assign({}, settings, { syncToken: '' }) // Tránh lộ token khi chia sẻ file backup
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  a.href = url;
  a.download = `knowt_backup_${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast('Đã xuất file backup JSON!', 'ok');
}

function importBackupJson(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(String(reader.result || '{}'));
      let srsMerged = 0;
      let editsMerged = 0;

      if (parsed.srsData && typeof parsed.srsData === 'object') {
        Object.keys(parsed.srsData).forEach((deckId) => {
          const cardsObj = parsed.srsData[deckId];
          if (!cardsObj || typeof cardsObj !== 'object') return;
          if (!srsData[deckId]) srsData[deckId] = {};
          let touched = false;
          Object.keys(cardsObj).forEach((k) => {
            const inc = sanitizeCardEntry(cardsObj[k]);
            if (shouldAcceptIncomingSrs(srsData[deckId][k], inc)) {
              srsData[deckId][k] = inc;
              srsMerged += 1;
              touched = true;
            }
          });
          if (touched) markDeckDirty(deckId);
        });
        saveSrsData();
      }

      if (parsed.wordEdits && typeof parsed.wordEdits === 'object') {
        Object.keys(parsed.wordEdits).forEach((k) => {
          const inc = sanitizeEditEntry(parsed.wordEdits[k]);
          if (!inc) return;
          const cur = wordEdits[inc.uid];
          if (!cur || inc.updatedAt > cur.updatedAt) {
            inc.dirty = true;
            wordEdits[inc.uid] = inc;
            editsMerged += 1;
          }
        });
        saveWordEdits();
      }

      // Làm mới cache để áp dụng bản sửa vừa nhập
      Object.keys(deckCardsCache).forEach((deckId) => {
        refreshCachedDeckCards(deckId);
      });

      updateSyncStatusUI();
      if (typeof renderLobby === 'function') renderLobby();
      showToast(`Đã nhập backup (+${srsMerged} SRS, +${editsMerged} từ sửa).`, 'ok', 3500);
      scheduleAutoSync();
    } catch (err) {
      showToast('File backup không hợp lệ!', 'err');
    }
  };
  reader.readAsText(file, 'utf-8');
}

// ================= NẠP TƯƠI decks_index.js & FILE JSON =================
function loadDeckIndex({ force = true } = {}) {
  return new Promise((resolve) => {
    const finishWithIndex = (rawIndex, fromCache = false) => {
      if (rawIndex && Array.isArray(rawIndex.decks)) {
        deckIndex = {
          generatedAt: Number(rawIndex.generatedAt) || 0,
          totalGroups: Number(rawIndex.totalGroups) || 0,
          totalDecks: Number(rawIndex.totalDecks) || rawIndex.decks.length,
          totalCards: Number(rawIndex.totalCards) || 0,
          groups: Array.isArray(rawIndex.groups) ? rawIndex.groups : [],
          decks: rawIndex.decks
        };
        if (!fromCache) {
          safeWriteJson(STORAGE_KEYS.indexCache, deckIndex);
        }
        // Xóa cache cũ nếu không có trong danh sách mới
        const validIds = new Set(deckIndex.decks.map((d) => d.id));
        Object.keys(deckCardsCache).forEach((id) => {
          if (!validIds.has(id)) delete deckCardsCache[id];
        });
        resolve(deckIndex);
        return;
      }
      resolve(deckIndex);
    };

    const existing = document.querySelectorAll('script[data-deck-index="1"]');
    existing.forEach((node) => node.remove());

    const script = document.createElement('script');
    script.src = force ? `decks_index.js?t=${Date.now()}` : 'decks_index.js';
    script.async = true;
    script.setAttribute('data-deck-index', '1');

    script.onload = () => {
      if (window.DECK_INDEX && Array.isArray(window.DECK_INDEX.decks)) {
        finishWithIndex(window.DECK_INDEX, false);
      } else {
        const cached = safeReadJson(STORAGE_KEYS.indexCache, null);
        finishWithIndex(cached, true);
      }
    };

    script.onerror = () => {
      const cached = safeReadJson(STORAGE_KEYS.indexCache, null);
      if (cached) {
        showToast('Đang dùng danh sách bài học đã lưu offline.', 'warn');
        finishWithIndex(cached, true);
      } else {
        showToast('Không tải được decks_index.js!', 'err');
        finishWithIndex(null, true);
      }
    };

    document.head.appendChild(script);
  });
}

function getDeckMeta(deckId) {
  return deckIndex.decks.find((d) => d.id === deckId) || null;
}

function refreshCachedDeckCards(deckId) {
  const cached = deckCardsCache[deckId];
  if (!cached) return;
  const meta = getDeckMeta(deckId);
  const deckName = meta ? meta.name : deckId.split('/').pop();
  cached.cards = cached.rawCards.map((rawCard, idx) =>
    buildEffectiveCard(deckId, deckName, rawCard, idx)
  );
}

// Tự dọn dữ liệu cục bộ trong knowt_edits_v1 khi file data/**/*.json đã chứa nội dung khớp
function pruneMatchedLocalEdits(deckId, rawCards) {
  if (!deckId || !Array.isArray(rawCards)) return 0;
  const genAt = Number(deckIndex.generatedAt) || 0;
  let removed = 0;

  rawCards.forEach((rawCard, idx) => {
    const cardKey = getCardKey(rawCard, idx);
    const uid = makeEditUid(deckId, cardKey);
    const edit = wordEdits[uid];
    if (!edit) return;

    const rawFields = normalizeRawCardFields(rawCard);
    const isExactMatch =
      edit.hira_kata === rawFields.hira_kata &&
      edit.kanji === rawFields.kanji &&
      edit.meaning === rawFields.meaning;

    if (!isExactMatch) return;

    // Không xóa nếu bản sửa vẫn đang chờ đẩy lên Sheets
    if (edit.dirty) return;

    const appliedByPython = edit.appliedAt > 0 && edit.appliedAt >= edit.updatedAt;
    const syncedBeforeIndexBuild =
      edit.syncedAt >= edit.updatedAt && genAt > 0 && genAt >= edit.updatedAt;

    if (appliedByPython || syncedBeforeIndexBuild) {
      delete wordEdits[uid];
      removed += 1;
    }
  });

  if (removed > 0) {
    saveWordEdits();
    updateSyncStatusUI();
  }
  return removed;
}

function applyWordEditToCard(deckId, cardKey) {
  refreshCachedDeckCards(deckId);
  if (typeof refreshCurrentQuizAfterEdit === 'function') {
    refreshCurrentQuizAfterEdit(deckId, cardKey);
  }
}


async function loadDeckCards(deckId, { forceRefresh = false } = {}) {
  const meta = getDeckMeta(deckId);
  if (!meta) return [];

  if (!forceRefresh && deckCardsCache[deckId] && Array.isArray(deckCardsCache[deckId].cards)) {
    return deckCardsCache[deckId].cards;
  }

  let filePath = String(meta.path || meta.file || '').replace(/^\/+/, '');
  if (filePath && !filePath.startsWith('data/')) {
    filePath = `data/${filePath}`;
  }

  const sep = filePath.includes('?') ? '&' : '?';
  const versionStamp = meta.version || deckIndex.generatedAt || Date.now();
  const stamp = forceRefresh ? Date.now() : versionStamp;
  const url = `${encodeDeckUrl(filePath)}${sep}v=${encodeURIComponent(versionStamp)}&t=${encodeURIComponent(stamp)}`;

  const resp = await fetch(url, { cache: 'no-store' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} khi tải ${filePath}`);
  }
  const rawJson = await resp.json();
  const rawCards = Array.isArray(rawJson)
    ? rawJson
    : (rawJson && Array.isArray(rawJson.cards) ? rawJson.cards : []);

  pruneMatchedLocalEdits(deckId, rawCards);

  const cards = rawCards.map((rawCard, idx) =>
    buildEffectiveCard(deckId, meta.name, rawCard, idx)
  );

  deckCardsCache[deckId] = {
    rawCards,
    cards,
    loadedAt: Date.now()
  };

  return cards;
}




async function loadMultipleDecks(deckIds, { forceRefresh = false, concurrency = 4 } = {}) {
  const uniqueIds = Array.from(new Set(deckIds.filter(Boolean)));
  const resultMap = {};
  let cursor = 0;

  async function worker() {
    while (cursor < uniqueIds.length) {
      const id = uniqueIds[cursor];
      cursor += 1;
      try {
        resultMap[id] = await loadDeckCards(id, { forceRefresh });
      } catch (err) {
        console.warn('Lỗi tải bài:', id, err);
        resultMap[id] = [];
      }
    }
  }

  const workers = [];
  const count = Math.min(concurrency, uniqueIds.length);
  for (let i = 0; i < count; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return resultMap;
}

// ================= ĐỒNG BỘ HAI CHIỀU GOOGLE SHEETS =================
function buildSyncGetUrl(params) {
  const baseUrl = sanitizeSyncUrl(settings.syncUrl);
  const query = new URLSearchParams();
  Object.keys(params).forEach((k) => {
    const val = params[k];
    if (val !== undefined && val !== null && val !== '') {
      query.set(k, String(val));
    }
  });
  return `${baseUrl}?${query.toString()}`;
}

async function getJsonWithQuery(params) {
  const url = buildSyncGetUrl(params);
  const resp = await fetch(url, { method: 'GET', cache: 'no-store' });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Apps Script trả về HTML/dữ liệu lạ (kiểm tra quyền Anyone)');
  }
  if (!data || !data.ok) {
    throw new Error((data && data.error) || 'Lỗi phản hồi từ Google Sheets');
  }
  return data;
}

async function postJsonTextPlain(payload) {
  const baseUrl = sanitizeSyncUrl(settings.syncUrl);
  const resp = await fetch(baseUrl, {
    method: 'POST',
    // Dùng text/plain để tránh CORS preflight trên Google Apps Script
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload)
  });
  const text = await resp.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error('Apps Script trả về HTML/dữ liệu lạ (kiểm tra Deploy mới)');
  }
  if (!data || !data.ok) {
    throw new Error((data && data.error) || 'Lỗi ghi dữ liệu lên Google Sheets');
  }
  return data;
}

async function pingSyncServer() {
  const url = sanitizeSyncUrl(settings.syncUrl);
  if (!url || !url.startsWith('https://script.google.com/')) {
    throw new Error('URL Web App không hợp lệ');
  }
  return getJsonWithQuery({
    action: 'ping',
    token: settings.syncToken || ''
  });
}

function updateSyncStatusUI(customState = null) {
  const dot = $('sync-status-dot');
  const text = $('sync-status-text');
  const badge = $('sync-pending-badge');
  const lobbySyncBtn = $('btn-sync-lobby');
  const pending = countPendingSyncItems();

  if (lobbySyncBtn) {
    lobbySyncBtn.classList.toggle('is-syncing', appState.isSyncing);
  }

  if (badge) {
    if (pending.total > 0) {
      badge.classList.remove('hidden');
      const parts = [];
      if (pending.dirtyDeckCount > 0) parts.push(`${pending.dirtyDeckCount} bài`);
      if (pending.dirtyEditCount > 0) parts.push(`${pending.dirtyEditCount} từ sửa`);
      badge.textContent = `${parts.join(', ')} chờ`;
    } else {
      badge.classList.add('hidden');
    }
  }

  if (dot && text) {
    dot.className = 'sync-dot';
    if (customState === 'syncing' || appState.isSyncing) {
      dot.classList.add('syncing');
      text.textContent = 'Đang đồng bộ Google Sheets...';
    } else if (syncMeta.lastError) {
      dot.classList.add('error');
      text.textContent = `Lỗi đồng bộ: ${syncMeta.lastError}`;
    } else if (pending.total > 0) {
      dot.classList.add('pending');
      text.textContent = syncMeta.lastSyncAt
        ? `Có thay đổi chưa đẩy • Lần cuối ${formatRelativeTime(syncMeta.lastSyncAt)}`
        : 'Có thay đổi cục bộ chưa đẩy lên Sheets';
    } else if (syncMeta.lastSyncAt > 0) {
      dot.classList.add('synced');
      text.textContent = `Đã đồng bộ • ${formatRelativeTime(syncMeta.lastSyncAt)}`;
    } else {
      text.textContent = sanitizeSyncUrl(settings.syncUrl)
        ? 'Sẵn sàng đồng bộ'
        : 'Chưa gắn URL Apps Script';
    }
  }

  updateSyncStatsInfo();
}

function updateSyncStatsInfo() {
  const el = $('sync-stats-info');
  if (!el) return;
  const totalSrsCards = Object.keys(srsData).reduce(
    (sum, deckId) => sum + Object.keys(srsData[deckId] || {}).length,
    0
  );
  const localEdits = getAllEditsList();
  const dirtyEdits = localEdits.filter((e) => e.dirty).length;
  const pendingDecks = Object.keys(syncMeta.dirtyDecks || {}).length;
  el.textContent =
    `SRS đã lưu: ${totalSrsCards} thẻ • Từ sửa cục bộ: ${localEdits.length} ` +
    `(chờ đẩy: ${pendingDecks} bài, ${dirtyEdits} từ sửa) • ` +
    `Đồng bộ gần nhất: ${formatRelativeTime(syncMeta.lastSyncAt)}`;
}

async function syncSrsWithSheet(forceFull = false) {
  const dirtyMap = Object.assign({}, syncMeta.dirtyDecks || {});
  const dirtyIds = Object.keys(dirtyMap);
  const since = forceFull ? 0 : (syncMeta.lastSrsSync || 0);

  let resp;
  if (dirtyIds.length > 0) {
    const decksPayload = {};
    dirtyIds.forEach((deckId) => {
      if (srsData[deckId]) {
        decksPayload[deckId] = { cards: srsData[deckId] };
      }
    });
    resp = await postJsonTextPlain({
      action: 'sync',
      token: settings.syncToken || '',
      since,
      decks: decksPayload
    });

    // Chỉ xóa cờ dirty nếu không phát sinh thay đổi mới hơn trong lúc đang gửi
    dirtyIds.forEach((deckId) => {
      const sentAt = dirtyMap[deckId];
      if (syncMeta.dirtyDecks[deckId] && syncMeta.dirtyDecks[deckId] <= sentAt) {
        delete syncMeta.dirtyDecks[deckId];
      }
    });
  } else {
    resp = await getJsonWithQuery({
      action: 'pull',
      token: settings.syncToken || '',
      since
    });
  }

  let updatedCardsCount = 0;
  const remoteDecks = resp && resp.decks && typeof resp.decks === 'object' ? resp.decks : {};
  Object.keys(remoteDecks).forEach((deckId) => {
    const remoteEntry = remoteDecks[deckId];
    const remoteCards = remoteEntry && remoteEntry.cards ? remoteEntry.cards : remoteEntry;
    if (!remoteCards || typeof remoteCards !== 'object') return;
    if (!srsData[deckId]) srsData[deckId] = {};

    Object.keys(remoteCards).forEach((cardKey) => {
      const inc = sanitizeCardEntry(remoteCards[cardKey]);
      if (shouldAcceptIncomingSrs(srsData[deckId][cardKey], inc)) {
        srsData[deckId][cardKey] = inc;
        updatedCardsCount += 1;
      }
    });
  });

  if (updatedCardsCount > 0) saveSrsData();
  if (Number(resp.serverTime) > 0) {
    syncMeta.lastSrsSync = Number(resp.serverTime);
  }
  return updatedCardsCount;
}

async function syncEditsWithSheet(forceFull = false) {
  const localList = getAllEditsList();
  const dirtyEdits = localList.filter((it) => it.dirty);
  const sentTimestamps = {};
  const since = forceFull ? 0 : (syncMeta.lastEditsSync || 0);

  let resp;
  if (dirtyEdits.length > 0) {
    const payloadEdits = dirtyEdits.map((it) => {
      sentTimestamps[it.uid] = it.updatedAt;
      return {
        uid: it.uid,
        deckId: it.deckId,
        cardKey: it.cardKey,
        hira_kata: it.hira_kata,
        kanji: it.kanji,
        meaning: it.meaning,
        updatedAt: it.updatedAt
      };
    });

    resp = await postJsonTextPlain({
      action: 'push_edits',
      token: settings.syncToken || '',
      since,
      edits: payloadEdits
    });

    const syncedServerTime = Number(resp.serverTime) || Date.now();
    Object.keys(sentTimestamps).forEach((uid) => {
      const cur = wordEdits[uid];
      if (cur && cur.updatedAt <= sentTimestamps[uid]) {
        cur.dirty = false;
        cur.syncedAt = syncedServerTime;
      }
    });
  } else {
    resp = await getJsonWithQuery({
      action: 'pull_edits',
      token: settings.syncToken || '',
      since
    });
  }

  let updatedEditsCount = 0;
  const touchedDecks = new Set();
  const remoteEdits = Array.isArray(resp && resp.edits) ? resp.edits : [];

  remoteEdits.forEach((raw) => {
    const inc = sanitizeEditEntry(raw);
    if (!inc) return;
    const cur = wordEdits[inc.uid];

    if (!cur || inc.updatedAt > cur.updatedAt) {
      wordEdits[inc.uid] = {
        uid: inc.uid,
        deckId: inc.deckId,
        cardKey: inc.cardKey,
        hira_kata: inc.hira_kata,
        kanji: inc.kanji,
        meaning: inc.meaning,
        updatedAt: inc.updatedAt,
        appliedAt: inc.appliedAt,
        syncedAt: Number(resp.serverTime) || Date.now(),
        dirty: false
      };
      touchedDecks.add(inc.deckId);
      updatedEditsCount += 1;
    } else if (inc.updatedAt === cur.updatedAt) {
      const nextApplied = Math.max(cur.appliedAt || 0, inc.appliedAt || 0);
      if (nextApplied !== cur.appliedAt) {
        cur.appliedAt = nextApplied;
      }
      if (!cur.dirty) {
        cur.syncedAt = Math.max(cur.syncedAt || 0, Number(resp.serverTime) || 0);
      }
      touchedDecks.add(inc.deckId);
    }
  });

  saveWordEdits();

  // Cập nhật cache & tự dọn các bản sửa đã khớp trong file .json
  touchedDecks.forEach((deckId) => {
    const cached = deckCardsCache[deckId];
    if (cached) {
      pruneMatchedLocalEdits(deckId, cached.rawCards);
      refreshCachedDeckCards(deckId);
    }
  });

  if (Number(resp.serverTime) > 0) {
    syncMeta.lastEditsSync = Number(resp.serverTime);
  }
  return updatedEditsCount;
}

async function syncAll({ silent = false, forceFull = false } = {}) {
  const url = sanitizeSyncUrl(settings.syncUrl);
  if (!url || !url.startsWith('https://script.google.com/')) {
    if (!silent) showToast('Vui lòng nhập URL Web App hợp lệ trong Cài đặt.', 'warn');
    updateSyncStatusUI();
    return false;
  }
  if (appState.isSyncing) return false;

  appState.isSyncing = true;
  syncMeta.lastError = '';
  updateSyncStatusUI('syncing');

  try {
    const srsUpdated = await syncSrsWithSheet(forceFull);
    const editsUpdated = await syncEditsWithSheet(forceFull);

    syncMeta.lastSyncAt = Date.now();
    syncMeta.lastError = '';
    saveSyncMeta();

    // Cập nhật lại giao diện nếu đang mở Lobby hoặc Tiến độ
    if (typeof renderLobby === 'function' && !$('lobby-screen').classList.contains('hidden')) {
      renderLobby();
    }
    if (!$('progress-modal').classList.contains('hidden')) {
      buildProgressDatasetFromCache();
      renderProgressList();
    }

    if (!silent) {
      const msg = (srsUpdated > 0 || editsUpdated > 0)
        ? `Đồng bộ xong! (+${srsUpdated} SRS, +${editsUpdated} từ sửa)`
        : 'Đồng bộ xong! Dữ liệu đã khớp mới nhất.';
      showToast(msg, 'ok');
    }
    return true;
  } catch (err) {
    syncMeta.lastError = String(err && err.message ? err.message : 'Lỗi mạng');
    saveSyncMeta();
    if (!silent) showToast(`Lỗi đồng bộ: ${syncMeta.lastError}`, 'err', 3500);
    return false;
  } finally {
    appState.isSyncing = false;
    updateSyncStatusUI();
  }
}

function scheduleAutoSync() {
  updateSyncStatusUI();
  if (!settings.autoSync) return;
  if (!sanitizeSyncUrl(settings.syncUrl)) return;
  if (appState.syncTimer) clearTimeout(appState.syncTimer);
  appState.syncTimer = setTimeout(() => {
    appState.syncTimer = null;
    syncAll({ silent: true, forceFull: false });
  }, AUTO_SYNC_DEBOUNCE_MS);
}

// ================= TYPOGRAPHY & ĐIỀU HƯỚNG MÀN HÌNH =================
function applyTypographySettings() {
  const root = document.documentElement;
  root.style.setProperty('--fs-hira', `${settings.fsHira}px`);
  root.style.setProperty('--ff-hira', settings.ffHira);
  root.style.setProperty('--fw-hira', settings.fwHira);

  root.style.setProperty('--fs-kanji', `${settings.fsKanji}px`);
  root.style.setProperty('--ff-kanji', settings.ffKanji);
  root.style.setProperty('--fw-kanji', settings.fwKanji);

  root.style.setProperty('--fs-mean', `${settings.fsMean}px`);
  root.style.setProperty('--ff-mean', settings.ffMean);

  const quizScreen = $('quiz-screen');
  if (quizScreen) {
    quizScreen.classList.toggle('collapse-meanings', Boolean(settings.collapseMeaning));
  }
  const qHint = $('q-hint');
  if (qHint) {
    qHint.classList.toggle('hidden', !settings.collapseMeaning);
  }
}

function closeAllModals() {
  const settingsModal = $('settings-modal');
  const settingsContent = $('settings-content');
  if (settingsContent) settingsContent.classList.remove('open');
  if (settingsModal) settingsModal.classList.add('hidden');

  const progressModal = $('progress-modal');
  if (progressModal) progressModal.classList.add('hidden');

  const editModal = $('edit-word-modal');
  if (editModal) editModal.classList.add('hidden');
  appState.editTarget = null;

  const importModal = $('import-modal');
  if (importModal) importModal.classList.add('hidden');
}

function unlockAudioOnce() {
  if (appState.isAudioUnlocked) return;
  try {
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  } catch (_) {}
  try {
    cloudAudio.src = AUDIO_UNLOCK_SILENT_MP3;
    cloudAudio.play().then(() => {
      appState.isAudioUnlocked = true;
    }).catch(() => {});
  } catch (_) {}
}

function showLobby() {
  clearQuizTimers();
  const banner = $('quiz-feedback-banner');
  if (banner) banner.classList.add('hidden');

  $('quiz-screen').classList.add('hidden');
  $('lobby-screen').classList.remove('hidden');

  appState.quizIsAnswered = false;
  appState.quizSessionId += 1;

  if (typeof renderLobby === 'function') renderLobby();
  updateSyncStatusUI();

  if (settings.autoSync && countPendingSyncItems().total > 0) {
    scheduleAutoSync();
  }
}

function showQuizScreen(deckTitle) {
  unlockAudioOnce();
  closeAllModals();

  $('lobby-screen').classList.add('hidden');
  $('quiz-screen').classList.remove('hidden');

  const titleEl = $('current-deck-name');
  if (titleEl) titleEl.textContent = deckTitle || 'Đang học...';
  appState.quizDeckTitle = deckTitle || '';
}

// ================= MODAL TIẾN ĐỘ TỪ VỰNG (9 BẬC SRS) =================
function populateProgressDeckFilter() {
  const sel = $('progress-deck-filter');
  if (!sel) return;
  const prevVal = sel.value || 'all';
  const sorted = deckIndex.decks.slice().sort((a, b) => naturalCompare(a.id, b.id));

  let html = '<option value="all">Tất cả bài học</option>';
  sorted.forEach((d) => {
    const prefix = d.groupPath ? `[${escapeHtml(d.group)}] ` : '';
    html += `<option value="${escapeHtml(d.id)}">${prefix}${escapeHtml(d.name)} (${d.count})</option>`;
  });
  sel.innerHTML = html;

  if (prevVal === 'all' || sorted.some((d) => d.id === prevVal)) {
    sel.value = prevVal;
  } else {
    sel.value = 'all';
  }
}

function buildProgressDatasetFromCache() {
  const deckFilter = $('progress-deck-filter') ? $('progress-deck-filter').value : 'all';
  const targetDecks = deckFilter === 'all'
    ? deckIndex.decks
    : deckIndex.decks.filter((d) => d.id === deckFilter);

  const items = [];
  targetDecks.forEach((d) => {
    const cached = deckCardsCache[d.id];
    if (!cached || !Array.isArray(cached.cards)) return;
    cached.cards.forEach((c) => items.push(c));
  });
  appState.progressAllItems = items;
}

async function ensureProgressDecksLoaded() {
  const deckFilter = $('progress-deck-filter') ? $('progress-deck-filter').value : 'all';
  const targetIds = deckFilter === 'all'
    ? deckIndex.decks.map((d) => d.id)
    : [deckFilter];

  const missingIds = targetIds.filter((id) => !deckCardsCache[id]);
  if (missingIds.length > 0) {
    appState.progressLoading = true;
    const listEl = $('progress-list');
    if (listEl) {
      listEl.innerHTML = `<p class="text-center text-gray-400 text-sm py-8">Đang tải ${missingIds.length} bài học...</p>`;
    }
    await loadMultipleDecks(missingIds, { forceRefresh: false, concurrency: 5 });
    appState.progressLoading = false;
  }
  buildProgressDatasetFromCache();
}

function renderProgressSummary(allItems) {
  const summaryEl = $('progress-summary');
  if (!summaryEl) return;

  const nowSec = nowUnixSec();
  const counts = createEmptyLevelCounts();
  let dueCount = 0;
  let lv0Wrong = 0;

  allItems.forEach((item) => {
    const entry = getSrsEntry(item.deckId, item.cardKey);
    const lv = normalizeLevel(entry[5]);
    counts[lv] = (counts[lv] || 0) + 1;
    if (lv === 0 && entry[1] > 0) lv0Wrong += 1;
    if (isCardDue(item.deckId, item.cardKey, nowSec)) dueCount += 1;
  });

  let html = `<span class="progress-chip text-sky-300 border-sky-500/40">Tổng: ${allItems.length}</span>`;
  html += `<span class="progress-chip text-amber-300 border-amber-500/40">Đến hạn: ${dueCount}</span>`;
  LEVEL_STEPS.forEach((lv) => {
    if (counts[lv] > 0) {
      html += `<span class="progress-chip lv-${lv}">Lv${lv}: ${counts[lv]}</span>`;
    }
  });
  html += `<div class="lv-dist-bar mt-1">${renderDistBarHtml(counts, allItems.length, lv0Wrong)}</div>`;
  summaryEl.innerHTML = html;
}

function renderProgressList() {
  const listEl = $('progress-list');
  const footerCountEl = $('progress-footer-count');
  if (!listEl) return;
  if (appState.progressLoading) return;

  const query = ($('progress-search') ? $('progress-search').value : '').toLowerCase().trim();
  const levelFilter = $('progress-level-filter') ? $('progress-level-filter').value : 'all';
  const nowSec = nowUnixSec();

  renderProgressSummary(appState.progressAllItems);

  const filtered = appState.progressAllItems.filter((item) => {
    const lv = getCardLevel(item.deckId, item.cardKey);
    if (levelFilter === 'due' && !isCardDue(item.deckId, item.cardKey, nowSec)) return false;
    if (levelFilter !== 'all' && levelFilter !== 'due' && lv !== Number(levelFilter)) return false;

    if (query) {
      const hay = `${item.hira_kata} ${item.kanji} ${item.meaning} ${item.deckName}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  // Ưu tiên từ đến hạn rồi đến bậc thấp lên trên
  filtered.sort((a, b) => {
    const dueA = isCardDue(a.deckId, a.cardKey, nowSec) ? 0 : 1;
    const dueB = isCardDue(b.deckId, b.cardKey, nowSec) ? 0 : 1;
    if (dueA !== dueB) return dueA - dueB;
    const lvA = getCardLevel(a.deckId, a.cardKey);
    const lvB = getCardLevel(b.deckId, b.cardKey);
    if (lvA !== lvB) return lvA - lvB;
    return naturalCompare(a.hira_kata, b.hira_kata);
  });

  appState.progressFilteredItems = filtered;
  if (footerCountEl) footerCountEl.textContent = `${filtered.length} từ`;

  if (filtered.length === 0) {
    listEl.innerHTML = '<p class="text-center text-gray-500 text-sm italic py-10">Không có từ vựng khớp bộ lọc.</p>';
    return;
  }

  const visibleSlice = filtered.slice(0, appState.progressRenderLimit);
  let html = '';

  visibleSlice.forEach((item) => {
    const entry = getSrsEntry(item.deckId, item.cardKey);
    const lv = normalizeLevel(entry[5]);
    const parts = splitMeaningParts(item.meaning);
    const dueNow = isCardDue(item.deckId, item.cardKey, nowSec);
    const nextText = !isCardLearned(entry)
      ? 'Chưa học'
      : (dueNow ? 'Đến hạn ôn' : `Ôn sau ${formatIntervalShort(entry[3])}`);

    html += `
      <div class="progress-row" data-deck="${escapeHtml(item.deckId)}" data-key="${escapeHtml(item.cardKey)}">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex items-baseline flex-wrap gap-x-2 gap-y-0.5">
              <span class="font-bold text-white text-base break-words">${escapeHtml(item.hira_kata || '(Trống)')}</span>
              ${item.kanji ? `<span class="text-sm text-emerald-300 break-words">${escapeHtml(item.kanji)}</span>` : ''}
            </div>
            <div class="text-sm text-gray-200 mt-0.5 break-words">${escapeHtml(parts.main || '')}</div>
            ${parts.hasNote ? `<div class="text-xs text-gray-400 mt-0.5 whitespace-pre-line break-words">${escapeHtml(parts.note)}</div>` : ''}
          </div>
          <span class="lv-badge lv-${lv} shrink-0">Lv${lv}</span>
        </div>

        <div class="flex items-center justify-between gap-2 pt-1.5 border-t border-[#27272d]">
          <div class="flex items-center gap-2 min-w-0 text-[11px] text-gray-400">
            <span class="truncate max-w-[140px] text-sky-300/90">${escapeHtml(item.deckName)}</span>
            <span class="${dueNow ? 'text-amber-300 font-semibold' : ''}">${escapeHtml(nextText)}</span>
            ${item.isEdited ? '<span class="text-purple-300 font-semibold">• đã sửa</span>' : ''}
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" class="progress-lv-btn" data-action="edit" title="Sửa từ">✏️</button>
            <button type="button" class="progress-lv-btn" data-action="dec" title="Giảm 1 bậc">−</button>
            <button type="button" class="progress-lv-btn" data-action="inc" title="Tăng 1 bậc">+</button>
          </div>
        </div>
      </div>
    `;
  });

  if (filtered.length > visibleSlice.length) {
    html += `
      <button type="button" id="btn-progress-load-more" class="w-full py-2.5 rounded-xl bg-[#24242a] hover:bg-[#303038] text-sm font-semibold text-sky-300 border border-[#34343e] my-2">
        Xem thêm (${filtered.length - visibleSlice.length} từ còn lại)
      </button>
    `;
  }

  listEl.innerHTML = html;
}

async function openProgressModal(preselectDeckId = null) {
  closeAllModals();
  const modal = $('progress-modal');
  if (!modal) return;
  modal.classList.remove('hidden');

  populateProgressDeckFilter();
  if (preselectDeckId && $('progress-deck-filter')) {
    $('progress-deck-filter').value = preselectDeckId;
  } else if ($('progress-deck-filter') && appState.currentFolderPath === '' && !preselectDeckId) {
    // Giữ nguyên bộ lọc người dùng đã chọn trước đó
  }

  appState.progressRenderLimit = PROGRESS_RENDER_BATCH;
  await ensureProgressDecksLoaded();
  renderProgressList();
}

function closeProgressModal() {
  const modal = $('progress-modal');
  if (modal) modal.classList.add('hidden');
  if (typeof renderLobby === 'function') renderLobby();
}

function bindProgressEvents() {
  const btnOpen = $('btn-open-progress');
  if (btnOpen) btnOpen.addEventListener('click', () => openProgressModal(null));

  const btnClose = $('btn-close-progress');
  if (btnClose) btnClose.addEventListener('click', closeProgressModal);

  const searchInput = $('progress-search');
  if (searchInput) {
    searchInput.addEventListener('input', debounce(() => {
      appState.progressRenderLimit = PROGRESS_RENDER_BATCH;
      renderProgressList();
    }, 150));
  }

  const deckFilter = $('progress-deck-filter');
  if (deckFilter) {
    deckFilter.addEventListener('change', async () => {
      appState.progressRenderLimit = PROGRESS_RENDER_BATCH;
      await ensureProgressDecksLoaded();
      renderProgressList();
    });
  }

  const levelFilter = $('progress-level-filter');
  if (levelFilter) {
    levelFilter.addEventListener('change', () => {
      appState.progressRenderLimit = PROGRESS_RENDER_BATCH;
      renderProgressList();
    });
  }

  const listEl = $('progress-list');
  if (listEl) {
    listEl.addEventListener('click', (e) => {
      const moreBtn = e.target.closest('#btn-progress-load-more');
      if (moreBtn) {
        appState.progressRenderLimit += PROGRESS_RENDER_BATCH;
        renderProgressList();
        return;
      }

      const actionBtn = e.target.closest('button[data-action]');
      if (!actionBtn) return;
      const row = actionBtn.closest('.progress-row');
      if (!row) return;
      const deckId = row.getAttribute('data-deck');
      const cardKey = row.getAttribute('data-key');
      const action = actionBtn.getAttribute('data-action');

      if (action === 'edit') {
        if (typeof openEditWordModal === 'function') {
          openEditWordModal(deckId, cardKey);
        }
        return;
      }

      if (action === 'inc' || action === 'dec') {
        const res = stepCardLevel(deckId, cardKey, action === 'inc' ? 1 : -1);
        if (res) {
          showToast(`Đã chuyển về Lv${res[5]}`, 'ok', 1200);
          renderProgressList();
        }
      }
    });
  }

  const studyFilteredBtn = $('btn-progress-study-filtered');
  if (studyFilteredBtn) {
    studyFilteredBtn.addEventListener('click', () => {
      if (appState.progressFilteredItems.length < 4) {
        showToast('Cần tối thiểu 4 từ để tạo câu hỏi trắc nghiệm!', 'warn');
        return;
      }
      if (typeof startQuizFromCards === 'function') {
        const pool = appState.progressFilteredItems.slice();
        startQuizFromCards(pool, 'Ôn nhóm lọc', pool);
      }
    });
  }
}

// Tiện ích tìm phần tử hỗ trợ tương thích nếu tên ID khác nhau giữa các bản HTML
function elAny(...ids) {
  for (let i = 0; i < ids.length; i += 1) {
    const node = $(ids[i]);
    if (node) return node;
  }
  return null;
}

function getDeckGroupPath(deck) {
  if (deck && typeof deck.groupPath === 'string') {
    return deck.groupPath.trim().replace(/^\/+|\/+$/g, '');
  }
  if (deck && typeof deck.group === 'string') {
    const g = deck.group.trim().replace(/^\/+|\/+$/g, '');
    if (g && g !== 'Chung') return g;
  }
  const idParts = String((deck && deck.id) || '').split('/');
  if (idParts.length > 1) return idParts.slice(0, -1).join('/');
  return '';
}

function getDeckTimestamp(deck, field) {
  if (!deck) return 0;
  if (field === 'added') {
    return Number(deck.birthtime || deck.ctime || deck.createdAt || deck.mtime || 0);
  }
  return Number(deck.mtime || deck.updatedAt || deck.birthtime || 0);
}

function setOptionNoteExpanded(btn, expanded) {
  if (!btn) return;
  btn.classList.toggle('note-expanded', Boolean(expanded));
  btn.classList.toggle('expanded', Boolean(expanded));
  btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

function bindButton(ids, handler) {
  const node = Array.isArray(ids) ? elAny(...ids) : $(ids);
  if (node) node.addEventListener('click', handler);
  return node;
}

// ================= LOBBY: CÂY THƯ MỤC, TÌM KIẾM, SẮP XẾP & ÔN CHÉO =================
function getDecksUnderFolder(folderPath, recursive = true) {
  const target = String(folderPath || '').replace(/^\/+|\/+$/g, '');
  if (!target) return deckIndex.decks.slice();
  return deckIndex.decks.filter((d) => {
    const gp = getDeckGroupPath(d);
    if (recursive) return gp === target || gp.startsWith(`${target}/`);
    return gp === target;
  });
}

function getImmediateChildFolders(parentPath) {
  const base = String(parentPath || '').replace(/^\/+|\/+$/g, '');
  const prefix = base ? `${base}/` : '';
  const map = new Map();

  deckIndex.decks.forEach((d) => {
    const gp = getDeckGroupPath(d);
    if (!gp) return;
    if (base) {
      if (!gp.startsWith(prefix)) return;
    }
    const rest = base ? gp.slice(prefix.length) : gp;
    if (!rest) return;
    const childName = rest.split('/')[0];
    if (!childName) return;
    const fullChildPath = base ? `${base}/${childName}` : childName;
    if (!map.has(fullChildPath)) {
      map.set(fullChildPath, { name: childName, path: fullChildPath, decks: [] });
    }
    map.get(fullChildPath).decks.push(d);
  });

  return Array.from(map.values()).sort((a, b) => naturalCompare(a.name, b.name));
}

function sortDecksList(decks) {
  const sortType = appState.sortType || 'due';
  const copy = decks.slice();
  copy.sort((a, b) => {
    if (sortType === 'az') return naturalCompare(a.name, b.name);
    if (sortType === 'za') return naturalCompare(b.name, a.name);
    if (sortType === 'date-added') {
      const diff = getDeckTimestamp(b, 'added') - getDeckTimestamp(a, 'added');
      return diff !== 0 ? diff : naturalCompare(a.name, b.name);
    }
    if (sortType === 'date-modified') {
      const diff = getDeckTimestamp(b, 'modified') - getDeckTimestamp(a, 'modified');
      return diff !== 0 ? diff : naturalCompare(a.name, b.name);
    }
    // Mặc định: ưu tiên bài có nhiều từ đã học bị đến hạn nhất
    const sa = computeDeckStats(a);
    const sb = computeDeckStats(b);
    if (sb.due !== sa.due) return sb.due - sa.due;
    return naturalCompare(a.name, b.name);
  });
  return copy;
}

function buildBreadcrumbHtml(currentPath) {
  if (!currentPath) {
    return '<button type="button" class="breadcrumb-btn active" data-folder="">🏠 Tất cả</button>';
  }
  const parts = currentPath.split('/').filter(Boolean);
  let html = '<button type="button" class="breadcrumb-btn" data-folder="">🏠 Tất cả</button>';
  let acc = '';
  parts.forEach((seg, idx) => {
    acc = acc ? `${acc}/${seg}` : seg;
    const isLast = idx === parts.length - 1;
    html += `<span class="text-gray-600 mx-1">/</span>`;
    html += `<button type="button" class="breadcrumb-btn ${isLast ? 'active' : ''}" data-folder="${escapeHtml(acc)}">${escapeHtml(seg)}</button>`;
  });
  return html;
}

function renderLobbyStats(visibleDecks) {
  const statsEl = elAny('lobby-stats', 'lobby-summary');
  if (!statsEl) return;
  const agg = computeFolderStats(visibleDecks);
  statsEl.innerHTML =
    `<span class="progress-chip text-sky-300 border-sky-500/30">${visibleDecks.length} bài</span>` +
    `<span class="progress-chip text-amber-300 border-amber-500/30">Đến hạn: ${agg.due}</span>` +
    (agg.newCount > 0 ? `<span class="progress-chip text-gray-300 border-gray-500/30">Mới: ${agg.newCount}</span>` : '') +
    `<span class="progress-chip text-emerald-300 border-emerald-500/30">Thuộc sâu: ${agg.mastered}/${agg.total} (${agg.pct}%)</span>`;
}

function renderLobby() {
  const container = $('deck-list');
  if (!container) return;

  // Nếu thư mục đang lưu không còn tồn tại sau khi cập nhật index -> quay về gốc
  if (appState.currentFolderPath && getDecksUnderFolder(appState.currentFolderPath, true).length === 0) {
    appState.currentFolderPath = '';
    saveLobbyState();
  }

  const query = (appState.searchQuery || '').toLowerCase().trim();
  const externalBreadcrumb = elAny('lobby-breadcrumb', 'breadcrumb-bar');
  if (externalBreadcrumb) {
    externalBreadcrumb.innerHTML = query
      ? `<span class="text-xs text-gray-400">Kết quả tìm kiếm: <strong class="text-white">"${escapeHtml(query)}"</strong></span>`
      : buildBreadcrumbHtml(appState.currentFolderPath);
  }

  if (deckIndex.decks.length === 0) {
    container.innerHTML =
      '<p class="text-gray-400 text-center py-10 text-sm">Chưa tìm thấy bài học nào trong <code>decks_index.js</code>.</p>';
    renderLobbyStats([]);
    return;
  }

  let html = '';

  // Chế độ tìm kiếm: quét toàn bộ bài ở mọi thư mục
  if (query) {
    const matched = sortDecksList(
      deckIndex.decks.filter((d) => {
        const gp = getDeckGroupPath(d);
        return `${d.name} ${gp}`.toLowerCase().includes(query);
      })
    );
    renderLobbyStats(matched);

    if (matched.length === 0) {
      container.innerHTML = '<p class="text-gray-500 text-center italic py-10">Không tìm thấy bài học phù hợp.</p>';
      return;
    }
    matched.forEach((d) => {
      html += buildDeckCardHtml(d, true);
    });
    container.innerHTML = html;
    return;
  }

  const childFolders = getImmediateChildFolders(appState.currentFolderPath);
  const directDecks = sortDecksList(getDecksUnderFolder(appState.currentFolderPath, false));
  const scopeDecks = getDecksUnderFolder(appState.currentFolderPath, true);
  renderLobbyStats(scopeDecks);

  // Thanh điều hướng phụ (chỉ chèn trong #deck-list khi HTML không có container breadcrumb riêng)
  if (!externalBreadcrumb && appState.currentFolderPath) {
    html += `
      <div class="lobby-inline-nav flex items-center justify-between gap-2 pb-2 mb-1 border-b border-[#26262c]" style="grid-column: 1 / -1;">
        <div class="flex items-center flex-wrap text-sm min-w-0">${buildBreadcrumbHtml(appState.currentFolderPath)}</div>
        <button type="button" class="interleave-btn shrink-0" data-action="interleave-folder" data-folder="${escapeHtml(appState.currentFolderPath)}">
          🔀 Ôn chéo (${scopeDecks.length} bài)
        </button>
      </div>
    `;
  } else if (externalBreadcrumb && appState.currentFolderPath && scopeDecks.length > 1) {
    html += `
      <div class="flex items-center justify-between gap-2 pb-1" style="grid-column: 1 / -1;">
        <button type="button" class="text-xs text-gray-400 hover:text-white transition" data-folder="${escapeHtml(getParentFolder(appState.currentFolderPath))}">
          ← Lên thư mục cha
        </button>
        <button type="button" class="interleave-btn shrink-0" data-action="interleave-folder" data-folder="${escapeHtml(appState.currentFolderPath)}">
          🔀 Ôn chéo thư mục này (${scopeDecks.length} bài)
        </button>
      </div>
    `;
  }

  // Danh sách thư mục con
  childFolders.forEach((folder) => {
    const fStats = computeFolderStats(folder.decks);
    let dueClass = 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10';
    let dueLabel = 'Đã ôn hết';
    if (fStats.due > 0) {
      dueClass = 'text-amber-300 border-amber-500/40 bg-amber-500/10';
      dueLabel = `${fStats.due} đến hạn`;
    } else if (fStats.learned === 0 && fStats.total > 0) {
      dueClass = 'text-gray-300 border-gray-500/40 bg-gray-500/10';
      dueLabel = 'Chưa học';
    } else if (fStats.newCount > 0) {
      dueClass = 'text-sky-300 border-sky-500/40 bg-sky-500/10';
      dueLabel = `${fStats.newCount} mới`;
    }

    html += `
      <div class="folder-card bg-[#1c1c1e] hover:bg-[#242429] border border-[#2f2f36] rounded-2xl p-4 flex flex-col gap-3 transition cursor-pointer shadow-lg" data-action="open-folder" data-folder="${escapeHtml(folder.path)}">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <span class="text-xl shrink-0">📁</span>
              <span class="text-lg font-bold text-white truncate">${escapeHtml(folder.name)}</span>
            </div>
            <div class="text-xs text-gray-400 mt-1">
              ${folder.decks.length} bài • ${fStats.total} thẻ • Đã học ${fStats.learned} • Thuộc sâu ${fStats.mastered} (${fStats.pct}%)
            </div>
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded-full border shrink-0 ${dueClass}">
            ${dueLabel}
          </span>
        </div>

        ${renderStatusBadgesHtml(fStats)}
        <div class="lv-dist-bar">${renderDistBarHtml(fStats.lv, fStats.barTotal, fStats.lv0Wrong)}</div>

        <div class="flex items-center justify-between gap-2 pt-0.5">
          <span class="text-xs text-sky-300 font-semibold">Mở thư mục →</span>
          <button type="button" class="interleave-btn" data-action="interleave-folder" data-folder="${escapeHtml(folder.path)}" title="Học xen kẽ các bài trong thư mục này">
            🔀 Ôn chéo
          </button>
        </div>
      </div>
    `;
  });

  // Danh sách bài học trực tiếp trong thư mục hiện tại
  directDecks.forEach((d) => {
    html += buildDeckCardHtml(d, false);
  });

  if (!html) {
    html = '<p class="text-gray-500 text-center italic py-10">Thư mục trống.</p>';
  }

  container.innerHTML = html;
}

function getParentFolder(folderPath) {
  const parts = String(folderPath || '').split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

function buildDeckCardHtml(deck, showGroupTag) {
  const s = computeDeckStats(deck);
  const groupPath = getDeckGroupPath(deck);
  let dueClass = 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10';
  let dueText = 'Xong hôm nay';
  if (s.due > 0) {
    dueClass = 'text-amber-300 border-amber-500/40 bg-amber-500/10';
    dueText = `${s.due} đến hạn`;
  } else if (s.learned === 0 && s.total > 0) {
    dueClass = 'text-gray-300 border-gray-500/40 bg-gray-500/10';
    dueText = 'Chưa học';
  } else if (s.newCount > 0) {
    dueClass = 'text-sky-300 border-sky-500/40 bg-sky-500/10';
    dueText = `${s.newCount} mới`;
  }

  return `
    <div class="deck-card bg-[#1c1c1e] hover:bg-[#242429] border border-[#2c2c32] rounded-2xl p-4 flex flex-col gap-2.5 transition cursor-pointer shadow-lg" data-action="start-deck" data-deck="${escapeHtml(deck.id)}">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          ${showGroupTag && groupPath ? `<div class="text-[11px] text-sky-300/80 mb-0.5 truncate">📁 ${escapeHtml(groupPath)}</div>` : ''}
          <div class="text-base font-bold text-gray-100 leading-snug break-words">${escapeHtml(deck.name)}</div>
          <div class="text-xs text-gray-400 mt-1">
            ${s.total} thẻ • Đã học ${s.learned} • Lv8+ ${s.mastered} (${s.pct}%)
          </div>
        </div>
        <span class="text-[11px] font-semibold px-2.5 py-1 rounded-full border shrink-0 ${dueClass}">
          ${dueText}
        </span>
      </div>

      ${renderStatusBadgesHtml(s, Boolean(deck.error))}
      <div class="lv-dist-bar">${renderDistBarHtml(s.lv, s.barTotal, s.lv0Wrong)}</div>

      <div class="flex items-center justify-between gap-2 pt-0.5">
        <button type="button" class="text-xs text-gray-400 hover:text-sky-300 transition py-0.5" data-action="deck-progress" data-deck="${escapeHtml(deck.id)}">
          📊 Xem tiến độ
        </button>
        <span class="text-xs text-[#14d45e] font-bold">Học ngay ➔</span>
      </div>
    </div>
  `;
}

// Ưu tiên thẻ yếu / đến hạn / chưa học theo chế độ quizMode
function selectCardsForMode(cards, limit, mode) {
  const nowSec = nowUnixSec();
  const safeLimit = Math.max(1, Number(limit) || settings.questionLimit || 20);

  if (mode === 'all') {
    return shuffleArray(cards).slice(0, safeLimit);
  }

  const hardDue = [];
  const reviewDue = [];
  const unseen = [];
  const future = [];

  cards.forEach((c) => {
    const entry = srsData[c.deckId] && srsData[c.deckId][c.cardKey];
    if (!isCardLearned(entry)) {
      unseen.push(c);
    } else if (Number(entry[7]) === 1 && Number(entry[3]) <= 0) {
      hardDue.push(c);
    } else if (getNextDueTimestamp(entry) <= nowSec) {
      reviewDue.push({ card: c, lv: normalizeLevel(entry[5]), lastRev: toUnixSec(entry[0]) });
    } else {
      future.push({ card: c, dueAt: getNextDueTimestamp(entry), lv: normalizeLevel(entry[5]) });
    }
  });

  reviewDue.sort((a, b) => {
    if (a.lv !== b.lv) return a.lv - b.lv;
    return a.lastRev - b.lastRev;
  });
  future.sort((a, b) => {
    if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
    return a.lv - b.lv;
  });

  // Chế độ 'due': CHỈ lấy thẻ đã học bị đến hạn ôn, KHÔNG gom thẻ chưa học
  if (mode === 'due') {
    return [
      ...shuffleArray(hardDue),
      ...reviewDue.map((x) => x.card)
    ].slice(0, safeLimit);
  }

  // Chế độ 'srs': ưu tiên đến hạn -> chưa học -> nếu còn thiếu chỗ đắp thêm thẻ sắp đến hạn
  const ordered = [
    ...shuffleArray(hardDue),
    ...reviewDue.map((x) => x.card),
    ...shuffleArray(unseen)
  ];
  const filled = ordered.concat(future.map((x) => x.card));
  return filled.slice(0, safeLimit);
}

// Thuật toán xen kẽ vòng tròn (Round-Robin) qua nhiều bài trong cùng thư mục
function buildInterleavedQueue(decks, cardsByDeck, limit, mode) {
  const safeLimit = Math.max(4, Number(limit) || settings.questionLimit || 20);
  const buckets = [];

  decks.forEach((deck) => {
    const cards = cardsByDeck[deck.id] || [];
    if (cards.length === 0) return;
    const picked = selectCardsForMode(cards, cards.length, mode);
    if (picked.length > 0) buckets.push(picked);
  });

  const shuffledBuckets = shuffleArray(buckets);
  const queue = [];
  let cursor = 0;

  while (queue.length < safeLimit) {
    let addedInRound = false;
    for (let i = 0; i < shuffledBuckets.length; i += 1) {
      if (cursor < shuffledBuckets[i].length) {
        queue.push(shuffledBuckets[i][cursor]);
        addedInRound = true;
        if (queue.length >= safeLimit) break;
      }
    }
    if (!addedInRound) break;
    cursor += 1;
  }

  return queue;
}

async function startDeckQuiz(deckId) {
  const meta = getDeckMeta(deckId);
  if (!meta) {
    showToast('Không tìm thấy bài học!', 'err');
    return;
  }
  showQuizScreen(meta.name);
  const hiraEl = $('q-hira');
  const kanjiEl = $('q-kanji');
  const optEl = $('options-container');
  if (hiraEl) hiraEl.textContent = 'Đang tải...';
  if (kanjiEl) kanjiEl.textContent = '';
  if (optEl) optEl.innerHTML = '';

  try {
    const cards = await loadDeckCards(deckId, { forceRefresh: false });
    if (cards.length < 4) {
      if (hiraEl) hiraEl.textContent = 'Cần ít nhất 4 từ để học';
      showToast('Bài học này có ít hơn 4 từ!', 'warn');
      return;
    }

    let queue = selectCardsForMode(cards, settings.questionLimit, settings.quizMode);
    if (queue.length === 0 && settings.quizMode === 'due') {
      showToast('Bài này không còn thẻ đến hạn — chuyển sang ôn toàn bộ SRS.', 'info', 2800);
      queue = selectCardsForMode(cards, settings.questionLimit, 'srs');
    }

    startQuizFromCards(queue, meta.name, cards, { applyLimit: false });
  } catch (err) {
    if (hiraEl) hiraEl.textContent = 'Lỗi tải bài học!';
    showToast(`Không tải được bài: ${err.message || err}`, 'err');
  }
}

async function startInterleavedFolderQuiz(folderPath, customTitle = null) {
  const decks = getDecksUnderFolder(folderPath, true);
  if (decks.length === 0) {
    showToast('Không có bài học nào trong thư mục này!', 'warn');
    return;
  }
  const title = customTitle || (folderPath ? `Ôn chéo: ${folderPath.split('/').pop()}` : 'Ôn chéo tất cả');
  showQuizScreen(title);

  const hiraEl = $('q-hira');
  const kanjiEl = $('q-kanji');
  const optEl = $('options-container');
  if (hiraEl) hiraEl.textContent = `Đang nạp ${decks.length} bài...`;
  if (kanjiEl) kanjiEl.textContent = '';
  if (optEl) optEl.innerHTML = '';

  try {
    const cardsByDeck = await loadMultipleDecks(decks.map((d) => d.id), { forceRefresh: false, concurrency: 5 });
    const allPool = [];
    decks.forEach((d) => {
      (cardsByDeck[d.id] || []).forEach((c) => allPool.push(c));
    });

    if (allPool.length < 4) {
      if (hiraEl) hiraEl.textContent = 'Cần tối thiểu 4 từ!';
      showToast('Thư mục này chưa đủ 4 từ để tạo trắc nghiệm.', 'warn');
      return;
    }

    let queue = buildInterleavedQueue(decks, cardsByDeck, settings.questionLimit, settings.quizMode);
    if (queue.length === 0 && settings.quizMode === 'due') {
      showToast('Không còn thẻ đến hạn — lấy ngẫu nhiên theo ưu tiên SRS.', 'info', 2800);
      queue = buildInterleavedQueue(decks, cardsByDeck, settings.questionLimit, 'srs');
    }

    startQuizFromCards(queue, title, allPool, { applyLimit: false });
  } catch (err) {
    if (hiraEl) hiraEl.textContent = 'Lỗi tải thư mục!';
    showToast(`Lỗi tải bài ôn chéo: ${err.message || err}`, 'err');
  }
}

function bindLobbyEvents() {
  const searchInput = $('search-deck');
  if (searchInput) {
    searchInput.value = appState.searchQuery;
    searchInput.addEventListener('input', debounce(() => {
      appState.searchQuery = searchInput.value;
      renderLobby();
    }, 120));
  }

  const sortSelect = $('sort-deck');
  if (sortSelect) {
    // Đảm bảo có tùy chọn sắp xếp theo thẻ đến hạn
    if (!sortSelect.querySelector('option[value="due"]')) {
      const opt = document.createElement('option');
      opt.value = 'due';
      opt.textContent = 'Đến hạn (Nhiều nhất)';
      sortSelect.insertBefore(opt, sortSelect.firstChild);
    }
    sortSelect.value = appState.sortType;
    sortSelect.addEventListener('change', () => {
      appState.sortType = sortSelect.value;
      saveLobbyState();
      renderLobby();
    });
  }

  const deckList = $('deck-list');
  if (deckList) {
    deckList.addEventListener('click', (e) => {
      const crumb = e.target.closest('button[data-folder]:not([data-action])');
      if (crumb) {
        appState.currentFolderPath = crumb.getAttribute('data-folder') || '';
        saveLobbyState();
        renderLobby();
        return;
      }

      const interleaveBtn = e.target.closest('[data-action="interleave-folder"]');
      if (interleaveBtn) {
        e.stopPropagation();
        startInterleavedFolderQuiz(interleaveBtn.getAttribute('data-folder') || '');
        return;
      }

      const progBtn = e.target.closest('[data-action="deck-progress"]');
      if (progBtn) {
        e.stopPropagation();
        openProgressModal(progBtn.getAttribute('data-deck'));
        return;
      }

      const folderCard = e.target.closest('[data-action="open-folder"]');
      if (folderCard) {
        appState.currentFolderPath = folderCard.getAttribute('data-folder') || '';
        saveLobbyState();
        renderLobby();
        return;
      }

      const deckCard = e.target.closest('[data-action="start-deck"]');
      if (deckCard) {
        startDeckQuiz(deckCard.getAttribute('data-deck'));
      }
    });
  }

  const externalBreadcrumb = elAny('lobby-breadcrumb', 'breadcrumb-bar');
  if (externalBreadcrumb) {
    externalBreadcrumb.addEventListener('click', (e) => {
      const crumb = e.target.closest('button[data-folder]');
      if (!crumb) return;
      appState.currentFolderPath = crumb.getAttribute('data-folder') || '';
      saveLobbyState();
      renderLobby();
    });
  }

  bindButton('btn-sync-lobby', () => syncAll({ silent: false, forceFull: false }));
  bindButton(['btn-interleave-all', 'btn-interleave-lobby', 'btn-study-folder'], () => {
    startInterleavedFolderQuiz(appState.currentFolderPath || '');
  });
  bindButton(['btn-refresh-decks', 'btn-reload-decks'], async () => {
    showToast('Đang làm mới danh sách bài học...', 'info', 1400);
    Object.keys(deckCardsCache).forEach((k) => delete deckCardsCache[k]);
    await loadDeckIndex({ force: true });
    renderLobby();
    showToast(`Đã nạp mới ${deckIndex.totalDecks} bài học!`, 'ok', 1800);
  });
}

// ================= QUIZ ENGINE =================
function startQuizFromCards(queueCards, deckTitle, distractorPool = null, opts = {}) {
  clearQuizTimers();
  const applyLimit = opts.applyLimit !== false;
  const sourcePool = Array.isArray(distractorPool) && distractorPool.length > 0
    ? distractorPool.slice()
    : (Array.isArray(queueCards) ? queueCards.slice() : []);

  let selected = Array.isArray(queueCards) ? queueCards.slice() : [];
  if (applyLimit && selected.length > settings.questionLimit) {
    selected = shuffleArray(selected).slice(0, settings.questionLimit);
  }

  if (selected.length === 0) {
    showToast('Không có thẻ nào để bắt đầu!', 'warn');
    showLobby();
    return;
  }

  appState.quizCards = selected;
  appState.quizDistractorPool = sourcePool;
  appState.quizBaseSnapshot = selected.slice();
  appState.quizIndex = 0;
  appState.quizIsAnswered = false;
  appState.quizCorrectDone = 0;
  appState.quizTotalInitial = selected.length;
  appState.quizSessionId += 1;

  showQuizScreen(deckTitle);
  renderQuestion();
}

function generateMultipleChoice(correctCard, distractorPool) {
  const pool = Array.isArray(distractorPool) && distractorPool.length > 0
    ? distractorPool
    : appState.quizCards;

  const targetMeaningKey = normalizeText(correctCard.meaning).toLowerCase();
  const seenMeanings = new Set([targetMeaningKey]);

  const sameDeck = [];
  const otherDeck = [];

  pool.forEach((c) => {
    if (!c || c.uid === correctCard.uid) return;
    const mKey = normalizeText(c.meaning).toLowerCase();
    if (!mKey || seenMeanings.has(mKey)) return;
    seenMeanings.add(mKey);
    if (c.deckId === correctCard.deckId) sameDeck.push(c);
    else otherDeck.push(c);
  });

  // Ưu tiên đáp án nhiễu cùng bài trước (nếu đủ phong phú), rồi pha thêm các bài khác
  const orderedCandidates = shuffleArray(sameDeck).concat(shuffleArray(otherDeck));
  const distractors = orderedCandidates.slice(0, 3);
  return shuffleArray([correctCard].concat(distractors));
}

function updateQuizProgressBar() {
  const bar = $('progress-bar');
  if (!bar) return;
  const pct = Math.min(
    100,
    Math.round((appState.quizCorrectDone / Math.max(1, appState.quizTotalInitial)) * 100)
  );
  bar.style.width = `${pct}%`;
}

function updateQuizLevelBadge(deckId, cardKey) {
  const lvBadge = elAny('q-level-badge', 'current-level-badge');
  if (!lvBadge) return;
  const lv = getCardLevel(deckId, cardKey);
  lvBadge.className = `lv-badge lv-${lv}`;
  lvBadge.textContent = `Lv${lv}`;
  lvBadge.title = LEVEL_LABELS[lv] || '';
}

function hideFeedbackBanner() {
  const banner = $('quiz-feedback-banner');
  if (!banner) return;
  banner.classList.add('hidden');
  banner.classList.remove('is-correct', 'is-wrong');
}

function showFeedbackBanner(isCorrect, text) {
  const banner = $('quiz-feedback-banner');
  if (!banner) return;
  banner.textContent = text;
  banner.classList.remove('hidden', 'is-correct', 'is-wrong');
  banner.classList.add(isCorrect ? 'is-correct' : 'is-wrong');
}

function renderQuestion() {
  clearQuizTimers();
  hideFeedbackBanner();

  const nextContainer = $('next-btn-container');
  if (nextContainer) nextContainer.classList.add('hidden');

  if (!appState.quizCards || appState.quizCards.length === 0) return;

  appState.quizIsAnswered = false;
  const currentCard = appState.quizCards[appState.quizIndex];

  const quizScreen = $('quiz-screen');
  if (quizScreen) quizScreen.classList.remove('has-answered');

  const hiraEl = $('q-hira');
  const kanjiEl = $('q-kanji');
  if (hiraEl) hiraEl.textContent = currentCard.hira_kata || currentCard.kanji || '(Trống)';
  if (kanjiEl) kanjiEl.textContent = currentCard.hira_kata ? (currentCard.kanji || '') : '';

  const deckNameEl = $('current-deck-name');
  if (deckNameEl) {
    deckNameEl.textContent = currentCard.deckName || appState.quizDeckTitle || '';
  }

  const counterEl = $('card-counter');
  if (counterEl) {
    counterEl.textContent = `${appState.quizIndex + 1}/${appState.quizCards.length}`;
  }

  updateQuizProgressBar();
  updateQuizLevelBadge(currentCard.deckId, currentCard.cardKey);

  const container = $('options-container');
  if (!container) return;
  container.innerHTML = '';

  const options = generateMultipleChoice(currentCard, appState.quizDistractorPool);

  options.forEach((opt, idx) => {
    const letter = String.fromCharCode(65 + idx);
    const parts = splitMeaningParts(opt.meaning);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'option-btn w-full text-left bg-[#1c1c1e] border-2 border-[#3a3a3c] hover:border-gray-500 rounded-2xl p-4 flex items-start gap-3.5 cursor-pointer select-none';
    btn.dataset.uid = opt.uid;
    btn.dataset.deck = opt.deckId;
    btn.dataset.key = opt.cardKey;
    btn.setAttribute('aria-expanded', 'false');

    btn.innerHTML = `
      <div class="icon w-8 h-8 rounded-full bg-[#2c3238] flex items-center justify-center font-bold text-gray-300 shrink-0 transition-colors mt-0.5">${letter}</div>
      <div class="flex-1 min-w-0">
        <div class="meaning-text leading-relaxed whitespace-pre-wrap break-words">${escapeHtml(parts.main || opt.meaning)}</div>
        ${parts.hasNote ? `<div class="meaning-note text-xs text-gray-400 mt-1.5 whitespace-pre-wrap break-words">${escapeHtml(parts.note)}</div>` : ''}
      </div>
      ${parts.hasNote ? '<span class="note-dot text-[10px] text-amber-300/80 shrink-0 mt-1" title="Ấn giữ để xem chú thích">•••</span>' : ''}
    `;

    // Ấn giữ để bung chú thích mà không vô tình chọn đáp án
    let longPressTimer = null;
    let longPressTriggered = false;
    let startX = 0;
    let startY = 0;

    const clearPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      longPressTriggered = false;
      startX = e.clientX;
      startY = e.clientY;
      clearPress();

      if (parts.hasNote && !appState.quizIsAnswered && settings.collapseMeaning) {
        longPressTimer = setTimeout(() => {
          longPressTriggered = true;
          const nextExpanded = !btn.classList.contains('note-expanded');
          setOptionNoteExpanded(btn, nextExpanded);
          if (navigator.vibrate) {
            try { navigator.vibrate(15); } catch (_) {}
          }
        }, 360);
      }
    });

    btn.addEventListener('pointermove', (e) => {
      if (!longPressTimer) return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
        clearPress();
      }
    });

    btn.addEventListener('pointerup', clearPress);
    btn.addEventListener('pointercancel', clearPress);
    btn.addEventListener('pointerleave', clearPress);

    btn.addEventListener('contextmenu', (e) => {
      if (parts.hasNote && settings.collapseMeaning) e.preventDefault();
    });

    btn.addEventListener('click', (e) => {
      if (longPressTriggered) {
        e.preventDefault();
        e.stopPropagation();
        longPressTriggered = false;
        return;
      }
      if (appState.quizIsAnswered) {
        // Sau khi chấm: chạm vào đáp án đúng để qua thẻ tiếp ngay
        if (btn.classList.contains('correct')) {
          goToNextQuestion();
        } else if (parts.hasNote) {
          setOptionNoteExpanded(btn, !btn.classList.contains('note-expanded'));
        }
        return;
      }
      handleAnswer(btn, opt, currentCard);
    });

    container.appendChild(btn);
  });

  if (settings.autoQ) {
    const sessId = appState.quizSessionId;
    const delayMs = Math.max(0, Number(settings.delay) * 1000);
    appState.quizSpeechTimer = setTimeout(() => {
      if (appState.quizSessionId === sessId && !$('quiz-screen').classList.contains('hidden')) {
        playQuestionAudio();
      }
    }, delayMs);
  }
}

function handleAnswer(clickedBtn, selectedCard, correctCard) {
  if (appState.quizIsAnswered) return;
  appState.quizIsAnswered = true;
  clearQuizTimers();

  const quizScreen = $('quiz-screen');
  if (quizScreen) quizScreen.classList.add('has-answered');

  const isCorrect = selectedCard.uid === correctCard.uid;
  const allBtns = document.querySelectorAll('#options-container .option-btn');

  allBtns.forEach((btn) => {
    setOptionNoteExpanded(btn, true);
    if (btn.dataset.uid === correctCard.uid) {
      btn.classList.add('correct');
    }
  });

  if (!isCorrect && clickedBtn) {
    clickedBtn.classList.add('wrong');
  }

  const srsRes = updateSrsOnAnswer(correctCard.deckId, correctCard.cardKey, isCorrect);
  updateQuizLevelBadge(correctCard.deckId, correctCard.cardKey);

  if (isCorrect) {
    appState.quizCorrectDone += 1;
    const progressSuffix = srsRes.newLevel === srsRes.prevLevel && srsRes.newLevel < 10
      ? ` (${srsRes.lvlOk}/2 đúng)`
      : '';
    showFeedbackBanner(
      true,
      `✅ Chính xác! Lv${srsRes.prevLevel} → Lv${srsRes.newLevel}${progressSuffix} • Chạm đáp án đúng để tiếp`
    );
  } else {
    // Sai: đẩy xuống cuối hàng đợi để bắt buộc ôn lại trong phiên
    appState.quizCards.push(correctCard);
    showFeedbackBanner(
      false,
      `❌ Chưa đúng! Lv${srsRes.prevLevel} → Lv${srsRes.newLevel} • Đã đưa xuống cuối • Chạm đáp án đúng để tiếp`
    );
  }

  updateQuizProgressBar();

  if (settings.autoAns) {
    const mainMeaning = splitMeaningParts(correctCard.meaning).main || correctCard.meaning;
    playCustomAudio(mainMeaning, true);
  }

  if (settings.autoNext) {
    const sessId = appState.quizSessionId;
    const waitMs = isCorrect ? 1350 : 2300;
    appState.quizAutoNextTimer = setTimeout(() => {
      if (appState.quizSessionId === sessId && appState.quizIsAnswered) {
        goToNextQuestion();
      }
    }, waitMs);
  } else {
    const nextContainer = $('next-btn-container');
    if (nextContainer) nextContainer.classList.remove('hidden');
  }
}

function renderSessionComplete() {
  clearQuizTimers();
  hideFeedbackBanner();
  const nextContainer = $('next-btn-container');
  if (nextContainer) nextContainer.classList.add('hidden');

  const hiraEl = $('q-hira');
  const kanjiEl = $('q-kanji');
  if (hiraEl) hiraEl.textContent = '🎉 Hoàn thành!';
  if (kanjiEl) kanjiEl.textContent = `${appState.quizCorrectDone}/${appState.quizTotalInitial} thẻ`;

  const container = $('options-container');
  if (!container) return;

  container.innerHTML = `
    <div class="flex flex-col gap-3 py-4">
      <div class="text-center text-sm text-gray-300 leading-relaxed">
        Tiến độ SRS 9 bậc đã được lưu cục bộ${settings.autoSync ? ' và đang chờ tự đồng bộ lên Google Sheets.' : '.'}
      </div>
      <button type="button" id="btn-quiz-restart" class="w-full py-3.5 rounded-2xl bg-[#14d45e] hover:bg-emerald-500 text-black font-bold text-base transition">
        🔁 Học lại lượt này
      </button>
      <button type="button" id="btn-quiz-back-lobby" class="w-full py-3.5 rounded-2xl bg-[#24242a] hover:bg-[#303038] text-white font-semibold text-base border border-[#3a3a44] transition">
        🏠 Về thư viện
      </button>
    </div>
  `;

  bindButton('btn-quiz-restart', () => {
    const base = appState.quizBaseSnapshot && appState.quizBaseSnapshot.length > 0
      ? shuffleArray(appState.quizBaseSnapshot)
      : shuffleArray(appState.quizCards);
    startQuizFromCards(base, appState.quizDeckTitle, appState.quizDistractorPool, { applyLimit: false });
  });
  bindButton('btn-quiz-back-lobby', showLobby);
}

function goToNextQuestion() {
  if (!appState.quizCards || appState.quizCards.length === 0) return;
  if (appState.quizIndex < appState.quizCards.length - 1) {
    appState.quizIndex += 1;
    renderQuestion();
  } else {
    renderSessionComplete();
  }
}

function refreshCurrentQuizAfterEdit(deckId, cardKey) {
  const cached = deckCardsCache[deckId];
  if (!cached || !Array.isArray(cached.cards)) return;
  const updated = cached.cards.find((c) => c.cardKey === String(cardKey));
  if (!updated) return;

  // Cập nhật các bản sao đang nằm trong hàng đợi quiz và kho đáp án nhiễu
  const syncList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (let i = 0; i < arr.length; i += 1) {
      if (arr[i] && arr[i].deckId === deckId && arr[i].cardKey === String(cardKey)) {
        arr[i] = updated;
      }
    }
  };
  syncList(appState.quizCards);
  syncList(appState.quizDistractorPool);
  syncList(appState.quizBaseSnapshot);

  if ($('quiz-screen').classList.contains('hidden')) return;
  const currentCard = appState.quizCards[appState.quizIndex];
  if (currentCard && currentCard.deckId === deckId && currentCard.cardKey === String(cardKey)) {
    const hiraEl = $('q-hira');
    const kanjiEl = $('q-kanji');
    if (hiraEl) hiraEl.textContent = updated.hira_kata || updated.kanji || '(Trống)';
    if (kanjiEl) kanjiEl.textContent = updated.hira_kata ? (updated.kanji || '') : '';
  }

  // Cập nhật nội dung nút đáp án nếu thẻ vừa sửa đang hiển thị
  const targetUid = makeEditUid(deckId, cardKey);
  const parts = splitMeaningParts(updated.meaning);
  document.querySelectorAll('#options-container .option-btn').forEach((btn) => {
    if (btn.dataset.uid !== targetUid) return;
    const meanEl = btn.querySelector('.meaning-text');
    if (meanEl) meanEl.textContent = parts.main || updated.meaning;
    let noteEl = btn.querySelector('.meaning-note');
    if (parts.hasNote) {
      if (!noteEl) {
        noteEl = document.createElement('div');
        noteEl.className = 'meaning-note text-xs text-gray-400 mt-1.5 whitespace-pre-wrap break-words';
        const wrap = meanEl ? meanEl.parentElement : btn;
        wrap.appendChild(noteEl);
      }
      noteEl.textContent = parts.note;
    } else if (noteEl) {
      noteEl.remove();
    }
  });
}

function bindQuizEvents() {
  bindButton('btn-exit', showLobby);
  bindButton('btn-manual-next', goToNextQuestion);
  bindButton('quiz-feedback-banner', () => {
    if (appState.quizIsAnswered) goToNextQuestion();
  });
  bindButton(['btn-play-q', 'btn-quiz-audio'], playQuestionAudio);
  bindButton(['btn-edit-current-word', 'btn-edit-word'], () => {
    const currentCard = appState.quizCards && appState.quizCards[appState.quizIndex];
    if (!currentCard) return;
    openEditWordModal(currentCard.deckId, currentCard.cardKey);
  });
}

// ================= MODAL SỬA TỪ TRỰC TIẾP (ĐỒNG BỘ WORD_EDITS) =================
async function openEditWordModal(deckId, cardKey) {
  let cached = deckCardsCache[deckId];
  if (!cached) {
    try {
      await loadDeckCards(deckId, { forceRefresh: false });
      cached = deckCardsCache[deckId];
    } catch (_) {
      showToast('Không tải được dữ liệu bài để sửa từ!', 'err');
      return;
    }
  }
  const card = cached && cached.cards.find((c) => c.cardKey === String(cardKey));
  if (!card) {
    showToast('Không tìm thấy thẻ từ cần sửa!', 'err');
    return;
  }

  const modal = $('edit-word-modal');
  if (!modal) return;

  appState.editTarget = {
    deckId: card.deckId,
    cardKey: card.cardKey,
    uid: card.uid,
    raw: Object.assign({}, card.raw)
  };

  const hiraInput = elAny('edit-hira', 'edit-word-hira');
  const kanjiInput = elAny('edit-kanji', 'edit-word-kanji');
  const meanInput = elAny('edit-meaning', 'edit-word-meaning');
  const metaEl = elAny('edit-word-meta', 'edit-word-info');
  const resetBtn = elAny('btn-reset-word-edit', 'btn-reset-edit-word');

  if (hiraInput) hiraInput.value = card.hira_kata;
  if (kanjiInput) kanjiInput.value = card.kanji;
  if (meanInput) meanInput.value = card.meaning;

  if (metaEl) {
    const editInfo = wordEdits[card.uid];
    const statusTxt = editInfo
      ? (editInfo.dirty ? 'Chờ đẩy lên Sheets' : 'Đã gửi lên Sheets (chờ Python ghi JSON)')
      : 'Khớp file JSON gốc';
    metaEl.textContent = `${card.deckName} • ID: ${card.cardKey} • ${statusTxt}`;
  }
  if (resetBtn) {
    resetBtn.classList.toggle('hidden', !wordEdits[card.uid]);
  }

  modal.classList.remove('hidden');
  if (hiraInput) hiraInput.focus();
}

function closeEditWordModal() {
  const modal = $('edit-word-modal');
  if (modal) modal.classList.add('hidden');
  appState.editTarget = null;
}

function saveWordEditFromModal() {
  const target = appState.editTarget;
  if (!target) return;

  const hiraInput = elAny('edit-hira', 'edit-word-hira');
  const kanjiInput = elAny('edit-kanji', 'edit-word-kanji');
  const meanInput = elAny('edit-meaning', 'edit-word-meaning');

  const hira = normalizeText(hiraInput ? hiraInput.value : '');
  const kanji = normalizeText(kanjiInput ? kanjiInput.value : '');
  const meaning = normalizeText(meanInput ? meanInput.value : '');

  if (!hira && !kanji) {
    showToast('Cần có Hiragana/Katakana hoặc Kanji!', 'warn');
    return;
  }
  if (!meaning) {
    showToast('Nghĩa không được để trống!', 'warn');
    return;
  }

  const matchesRaw =
    hira === target.raw.hira_kata &&
    kanji === target.raw.kanji &&
    meaning === target.raw.meaning;

  if (matchesRaw && !wordEdits[target.uid]) {
    closeEditWordModal();
    return;
  }

  wordEdits[target.uid] = {
    uid: target.uid,
    deckId: target.deckId,
    cardKey: target.cardKey,
    hira_kata: hira,
    kanji,
    meaning,
    updatedAt: Date.now(),
    appliedAt: 0,
    syncedAt: 0,
    dirty: true
  };

  saveWordEdits();
  applyWordEditToCard(target.deckId, target.cardKey);

  if (!$('progress-modal').classList.contains('hidden')) {
    buildProgressDatasetFromCache();
    renderProgressList();
  }

  updateSyncStatusUI();
  scheduleAutoSync();
  closeEditWordModal();
  showToast('Đã lưu chỉnh sửa từ! Sẽ tự đẩy lên tab WORD_EDITS.', 'ok', 2800);
}

function resetWordEditToRaw() {
  const target = appState.editTarget;
  if (!target) return;
  const hiraInput = elAny('edit-hira', 'edit-word-hira');
  const kanjiInput = elAny('edit-kanji', 'edit-word-kanji');
  const meanInput = elAny('edit-meaning', 'edit-word-meaning');

  if (hiraInput) hiraInput.value = target.raw.hira_kata;
  if (kanjiInput) kanjiInput.value = target.raw.kanji;
  if (meanInput) meanInput.value = target.raw.meaning;

  if (wordEdits[target.uid] && !wordEdits[target.uid].syncedAt) {
    delete wordEdits[target.uid];
    saveWordEdits();
    applyWordEditToCard(target.deckId, target.cardKey);
    if (!$('progress-modal').classList.contains('hidden')) {
      buildProgressDatasetFromCache();
      renderProgressList();
    }
    updateSyncStatusUI();
    closeEditWordModal();
    showToast('Đã hoàn tác về bản gốc trên JSON.', 'ok');
  } else {
    showToast('Đã điền lại bản gốc — bấm Lưu để đồng bộ ngược lại!', 'info', 2800);
  }
}

function bindEditWordEvents() {
  bindButton(['btn-close-edit-word', 'btn-cancel-edit-word'], closeEditWordModal);
  bindButton(['btn-save-word-edit', 'btn-save-edit-word'], saveWordEditFromModal);
  bindButton(['btn-reset-word-edit', 'btn-reset-edit-word'], resetWordEditToRaw);

  const form = $('edit-word-form');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveWordEditFromModal();
    });
  }
}

// ================= HỆ THỐNG ÂM THANH (GOOGLE MẠNG + WEB SPEECH) =================
let availableVoices = [];

function scoreJapaneseVoice(voice) {
  const nameLow = String((voice && voice.name) || '').toLowerCase();
  if (nameLow.includes('siri') && nameLow.includes('2')) return 100;
  if (nameLow.includes('siri')) return 90;
  if (nameLow.includes('otoya') && (nameLow.includes('nâng cao') || nameLow.includes('premium') || nameLow.includes('enhanced'))) return 80;
  if (nameLow.includes('otoya')) return 70;
  if (nameLow.includes('google')) return 50;
  if (nameLow.includes('kyoko')) return 10;
  return 1;
}

function loadDynamicVoices() {
  try {
    availableVoices = window.speechSynthesis.getVoices() || [];
  } catch (_) {
    availableVoices = [];
  }

  const voiceSelect = $('set-voice');
  if (!voiceSelect) return;

  voiceSelect.innerHTML = '';

  const optAuto = document.createElement('option');
  optAuto.value = 'auto';
  optAuto.textContent = '✨ Tự động (Ưu tiên Siri / Google Nhật)';
  voiceSelect.appendChild(optAuto);

  const optGroupCloud = document.createElement('optgroup');
  optGroupCloud.label = '☁️ Giọng Đám Mây (Google - Chuẩn nhất)';
  optGroupCloud.innerHTML = `
    <option value="api-ja">⭐ Google Mạng - Tiếng Nhật</option>
    <option value="api-en">⭐ Google Mạng - Tiếng Anh</option>
    <option value="api-zh-CN">⭐ Google Mạng - Tiếng Trung</option>
    <option value="api-vi">⭐ Google Mạng - Tiếng Việt</option>
  `;
  voiceSelect.appendChild(optGroupCloud);

  const groups = {
    ja: { label: '🇯🇵 Tiếng Nhật (Hệ thống)', voices: [] },
    en: { label: '🇺🇸 Tiếng Anh (Hệ thống)', voices: [] },
    zh: { label: '🇨🇳 Tiếng Trung (Hệ thống)', voices: [] },
    vi: { label: '🇻🇳 Tiếng Việt (Hệ thống)', voices: [] }
  };

  availableVoices.forEach((voice) => {
    const lang = String(voice.lang || '').toLowerCase();
    let cat = '';
    if (lang.includes('ja')) cat = 'ja';
    else if (lang.includes('en')) cat = 'en';
    else if (lang.includes('zh')) cat = 'zh';
    else if (lang.includes('vi')) cat = 'vi';
    if (!cat) return;

    const nameLow = String(voice.name || '').toLowerCase();
    let marker = '';
    if (nameLow.includes('siri')) marker = '🍎 ';
    else if (nameLow.includes('otoya') || nameLow.includes('premium') || nameLow.includes('enhanced') || nameLow.includes('nâng cao')) {
      marker = '🔥 ';
    } else if (nameLow.includes('google')) {
      marker = '⭐ ';
    }

    groups[cat].voices.push({
      voice,
      name: `${marker}${voice.name} (${voice.lang})`,
      score: cat === 'ja' ? scoreJapaneseVoice(voice) : 0
    });
  });

  ['ja', 'en', 'zh', 'vi'].forEach((key) => {
    if (groups[key].voices.length === 0) return;
    groups[key].voices.sort((a, b) => b.score - a.score);
    const grp = document.createElement('optgroup');
    grp.label = groups[key].label;
    groups[key].voices.forEach((item) => {
      const opt = document.createElement('option');
      opt.value = `sys:${item.voice.name}`;
      opt.textContent = item.name;
      grp.appendChild(opt);
    });
    voiceSelect.appendChild(grp);
  });

  const savedVoice = settings.voice || 'auto';
  const hasSaved = Array.from(voiceSelect.options).some((o) => o.value === savedVoice);
  voiceSelect.value = hasSaved ? savedVoice : 'auto';
}

function findBestJaSystemVoice() {
  const jaVoices = availableVoices.filter((v) => String(v.lang || '').toLowerCase().includes('ja'));
  if (jaVoices.length === 0) return null;
  jaVoices.sort((a, b) => scoreJapaneseVoice(b) - scoreJapaneseVoice(a));
  return jaVoices[0];
}

function playCloudAudio(text, langCode) {
  const url = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${encodeURIComponent(langCode)}&q=${encodeURIComponent(text)}`;
  cloudAudio.referrerPolicy = 'no-referrer';
  cloudAudio.src = url;
  cloudAudio.onerror = () => {
    speakFallback(text, langCode);
  };
  cloudAudio.play().catch(() => {
    speakFallback(text, langCode);
  });
}

function speakFallback(text, langCode) {
  try {
    const utter = new SpeechSynthesisUtterance(text);
    const match = availableVoices.filter((v) => String(v.lang || '').toLowerCase().includes(langCode.toLowerCase().split('-')[0]));
    if (langCode.startsWith('ja')) {
      const bestJa = findBestJaSystemVoice();
      if (bestJa) utter.voice = bestJa;
    } else if (match.length > 0) {
      utter.voice = match[0];
    }
    utter.lang = langCode === 'ja' ? 'ja-JP' : (langCode === 'vi' ? 'vi-VN' : langCode);
    window.speechSynthesis.speak(utter);
  } catch (_) {}
}

function playCustomAudio(text, isAnswer = false) {
  const cleanText = normalizeText(text);
  if (!cleanText) return;

  try {
    window.speechSynthesis.cancel();
  } catch (_) {}
  try {
    cloudAudio.pause();
    cloudAudio.currentTime = 0;
  } catch (_) {}

  if (isAnswer) {
    playCloudAudio(cleanText, 'vi');
    return;
  }

  const sel = settings.voice || 'auto';
  if (sel === 'auto') {
    const bestJa = findBestJaSystemVoice();
    if (bestJa && scoreJapaneseVoice(bestJa) >= 70) {
      const utter = new SpeechSynthesisUtterance(cleanText);
      utter.voice = bestJa;
      utter.lang = bestJa.lang || 'ja-JP';
      window.speechSynthesis.speak(utter);
    } else {
      playCloudAudio(cleanText, 'ja');
    }
    return;
  }

  if (sel.startsWith('api-')) {
    playCloudAudio(cleanText, sel.slice(4));
    return;
  }

  if (sel.startsWith('sys:')) {
    const vName = sel.slice(4);
    const found = availableVoices.find((v) => v.name === vName);
    if (found) {
      const utter = new SpeechSynthesisUtterance(cleanText);
      utter.voice = found;
      utter.lang = found.lang || 'ja-JP';
      window.speechSynthesis.speak(utter);
      return;
    }
  }

  playCloudAudio(cleanText, 'ja');
}

function playQuestionAudio() {
  const currentCard = appState.quizCards && appState.quizCards[appState.quizIndex];
  if (!currentCard) return;
  const text = currentCard.hira_kata || currentCard.kanji;
  playCustomAudio(text, false);
}

// ================= CÀI ĐẶT & BACKUP =================
function syncSettingsToInputs() {
  const setVal = (id, val) => { const n = $(id); if (n) n.value = val; };
  const setChk = (id, val) => { const n = $(id); if (n) n.checked = Boolean(val); };
  const setTxt = (id, val) => { const n = $(id); if (n) n.textContent = val; };

  setVal('set-sync-url', settings.syncUrl || DEFAULT_SYNC_URL);
  setVal('set-sync-token', settings.syncToken || '');
  setChk('set-auto-sync', settings.autoSync);

  setVal('set-question-limit', settings.questionLimit);
  setVal('set-quiz-mode', settings.quizMode);
  setChk('set-collapse-meaning', settings.collapseMeaning);
  setChk('set-auto-next', settings.autoNext);

  setVal('set-voice', settings.voice);
  setChk('set-auto-q', settings.autoQ);
  setVal('set-delay', settings.delay);
  setTxt('delay-val', `${settings.delay}s`);
  setChk('set-auto-ans', settings.autoAns);

  setVal('fs-hira', settings.fsHira);
  setTxt('fs-hira-val', `${settings.fsHira}px`);
  setVal('ff-hira', settings.ffHira);
  setVal('fw-hira', settings.fwHira);

  setVal('fs-kanji', settings.fsKanji);
  setTxt('fs-kanji-val', `${settings.fsKanji}px`);
  setVal('ff-kanji', settings.ffKanji);
  setVal('fw-kanji', settings.fwKanji);

  setVal('fs-mean', settings.fsMean);
  setTxt('fs-mean-val', `${settings.fsMean}px`);
  setVal('ff-mean', settings.ffMean);
}

function openSettingsModal() {
  syncSettingsToInputs();
  updateSyncStatusUI();
  const modal = $('settings-modal');
  const content = $('settings-content');
  if (!modal) return;
  modal.classList.remove('hidden');
  modal.classList.add('flex');
  if (content) setTimeout(() => content.classList.add('open'), 10);
}

function closeSettingsModal() {
  const modal = $('settings-modal');
  const content = $('settings-content');
  if (content) content.classList.remove('open');
  if (modal) {
    setTimeout(() => {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }, 240);
  }
}

function bindSettingsEvents() {
  bindButton(['btn-settings-lobby', 'btn-settings-lobby_1'], openSettingsModal);
  bindButton('btn-settings-quiz', openSettingsModal);
  bindButton('btn-close-settings', closeSettingsModal);

  const modal = $('settings-modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeSettingsModal();
    });
  }

  const wireInput = (id, eventName, handler) => {
    const n = $(id);
    if (n) n.addEventListener(eventName, () => { handler(n); saveSettings(); });
  };

  wireInput('set-sync-url', 'change', (n) => {
    settings.syncUrl = sanitizeSyncUrl(n.value);
    n.value = settings.syncUrl;
    updateSyncStatusUI();
  });
  wireInput('set-sync-token', 'change', (n) => {
    settings.syncToken = n.value.trim();
  });
  wireInput('set-auto-sync', 'change', (n) => {
    settings.autoSync = n.checked;
  });

  wireInput('set-question-limit', 'change', (n) => {
    settings.questionLimit = Math.min(200, Math.max(4, Math.floor(Number(n.value) || 20)));
    n.value = settings.questionLimit;
  });
  wireInput('set-quiz-mode', 'change', (n) => {
    if (['srs', 'due', 'all'].includes(n.value)) settings.quizMode = n.value;
  });
  wireInput('set-collapse-meaning', 'change', (n) => {
    settings.collapseMeaning = n.checked;
    applyTypographySettings();
  });
  wireInput('set-auto-next', 'change', (n) => {
    settings.autoNext = n.checked;
  });

  wireInput('set-voice', 'change', (n) => {
    settings.voice = n.value;
  });
  wireInput('set-auto-q', 'change', (n) => {
    settings.autoQ = n.checked;
  });
  wireInput('set-delay', 'input', (n) => {
    settings.delay = Math.min(8, Math.max(0, Number(n.value) || 0));
    const disp = $('delay-val');
    if (disp) disp.textContent = `${settings.delay}s`;
  });
  wireInput('set-auto-ans', 'change', (n) => {
    settings.autoAns = n.checked;
  });

  wireInput('fs-hira', 'input', (n) => {
    settings.fsHira = Number(n.value) || 50;
    const d = $('fs-hira-val'); if (d) d.textContent = `${settings.fsHira}px`;
    applyTypographySettings();
  });
  wireInput('fs-kanji', 'input', (n) => {
    settings.fsKanji = Number(n.value) || 33;
    const d = $('fs-kanji-val'); if (d) d.textContent = `${settings.fsKanji}px`;
    applyTypographySettings();
  });
  wireInput('fs-mean', 'input', (n) => {
    settings.fsMean = Number(n.value) || 19;
    const d = $('fs-mean-val'); if (d) d.textContent = `${settings.fsMean}px`;
    applyTypographySettings();
  });
  wireInput('ff-hira', 'change', (n) => { settings.ffHira = n.value; applyTypographySettings(); });
  wireInput('ff-kanji', 'change', (n) => { settings.ffKanji = n.value; applyTypographySettings(); });
  wireInput('ff-mean', 'change', (n) => { settings.ffMean = n.value; applyTypographySettings(); });
  wireInput('fw-hira', 'change', (n) => { settings.fwHira = n.value; applyTypographySettings(); });
  wireInput('fw-kanji', 'change', (n) => { settings.fwKanji = n.value; applyTypographySettings(); });

  bindButton('btn-reset-typography', () => {
    settings.fsHira = DEFAULT_SETTINGS.fsHira;
    settings.ffHira = DEFAULT_SETTINGS.ffHira;
    settings.fwHira = DEFAULT_SETTINGS.fwHira;
    settings.fsKanji = DEFAULT_SETTINGS.fsKanji;
    settings.ffKanji = DEFAULT_SETTINGS.ffKanji;
    settings.fwKanji = DEFAULT_SETTINGS.fwKanji;
    settings.fsMean = DEFAULT_SETTINGS.fsMean;
    settings.ffMean = DEFAULT_SETTINGS.ffMean;
    saveSettings();
    syncSettingsToInputs();
    applyTypographySettings();
    showToast('Đã đặt lại font chữ mặc định!', 'ok');
  });

  bindButton('btn-test-sync', async () => {
    const urlInput = $('set-sync-url');
    const tokInput = $('set-sync-token');
    if (urlInput) settings.syncUrl = sanitizeSyncUrl(urlInput.value);
    if (tokInput) settings.syncToken = tokInput.value.trim();
    saveSettings();
    try {
      const res = await pingSyncServer();
      showToast(`Kết nối OK! Schema ${res.schema || 4}`, 'ok');
    } catch (err) {
      showToast(`Lỗi kết nối: ${err.message || err}`, 'err', 3500);
    }
  });

  bindButton('btn-sync-now', () => syncAll({ silent: false, forceFull: false }));
  bindButton('btn-force-full-sync', () => syncAll({ silent: false, forceFull: true }));
  bindButton('btn-export-backup', exportBackupJson);

  const importFileInput = $('input-import-backup');
  bindButton('btn-import-backup', () => {
    if (importFileInput) importFileInput.click();
  });
  if (importFileInput) {
    importFileInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importBackupJson(file);
      importFileInput.value = '';
    });
  }
}

// ================= IMPORT KNOWT / QUIZLET =================
function unescapeDelimiter(str) {
  return String(str || '')
    .replace(/\\t/g, '\t')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r');
}

function getImportDelimiter(name, customId) {
  const checked = document.querySelector(`input[name="${name}"]:checked`);
  const selected = checked ? checked.value : (name === 'term_def' ? 'tab' : 'newline');
  if (selected === 'tab') return '\t';
  if (selected === 'comma') return ',';
  if (selected === 'newline') return '\n';
  if (selected === 'semicolon') return ';';
  const customNode = $(customId);
  const customVal = customNode ? unescapeDelimiter(customNode.value) : '';
  return customVal || (name === 'term_def' ? '\t' : '\n');
}

function renderImportPreview() {
  const textarea = $('import-textarea');
  const previewBox = $('import-preview-box');
  const previewCount = $('preview-count');
  if (!textarea || !previewBox) return;

  const text = textarea.value;
  if (!text.trim()) {
    previewBox.innerHTML = '<p class="text-gray-500 text-sm">Không có nội dung để xem trước</p>';
    if (previewCount) previewCount.textContent = '0 thẻ';
    appState.importCards = [];
    return;
  }

  const termDefSep = getImportDelimiter('term_def', 'custom-term-def');
  const cardSep = getImportDelimiter('card_sep', 'custom-card-sep');
  const rawCards = text.split(cardSep).filter((c) => c.trim() !== '');

  appState.importCards = [];
  let html = '';

  rawCards.forEach((raw, idx) => {
    const parts = raw.split(termDefSep);
    if (parts.length < 2) return;
    const termRaw = parts[0].trim();
    const meaning = normalizeText(parts.slice(1).join(termDefSep));
    if (!termRaw || !meaning) return;

    let hira = termRaw;
    let kanji = '';
    const match = termRaw.match(/^(.*?)(?:\s*[\(（](.*?)[\)）])?$/);
    if (match) {
      hira = match[1].trim();
      kanji = match[2] ? match[2].trim() : '';
    }

    appState.importCards.push({
      id: idx + 1,
      hira_kata: hira,
      kanji,
      meaning
    });

    html += `
      <div class="flex border-b border-[#2a2c41] pb-2 mb-2">
        <div class="w-1/2 pr-2 border-r border-[#2a2c41] min-w-0">
          <div class="font-bold text-[#3ca3f0] break-words">${escapeHtml(hira)}</div>
          <div class="text-gray-400 text-xs break-words">${escapeHtml(kanji)}</div>
        </div>
        <div class="w-1/2 pl-2 text-orange-300 text-sm whitespace-pre-wrap break-words min-w-0">${escapeHtml(meaning)}</div>
      </div>
    `;
  });

  previewBox.innerHTML = html || '<p class="text-red-400 text-sm">Không phân tích được dữ liệu. Kiểm tra lại dấu phân cách.</p>';
  if (previewCount) previewCount.textContent = `${appState.importCards.length} thẻ`;
}

function closeImportModal() {
  const modal = $('import-modal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
  const textarea = $('import-textarea');
  if (textarea) textarea.value = '';
  renderImportPreview();
}

function bindImportEvents() {
  bindButton('btn-open-import', () => {
    const modal = $('import-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
  });
  bindButton('btn-close-import', closeImportModal);
  bindButton('btn-cancel-import', closeImportModal);

  const inputs = document.querySelectorAll(
    '#import-textarea, input[name="term_def"], input[name="card_sep"], #custom-term-def, #custom-card-sep'
  );
  inputs.forEach((el) => {
    el.addEventListener('input', renderImportPreview);
    el.addEventListener('change', renderImportPreview);
  });

  bindButton('btn-save-import', async () => {
    if (!appState.importCards || appState.importCards.length === 0) {
      showToast('Chưa có thẻ hợp lệ để lưu!', 'warn');
      return;
    }
    const nameInput = $('import-filename');
    let fileName = (nameInput ? nameInput.value : '').trim() || 'bai_moi';
    if (!fileName.endsWith('.json')) fileName += '.json';
    const jsonString = JSON.stringify(appState.importCards, null, 2);

    try {
      if (window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{ description: 'JSON Files', accept: { 'application/json': ['.json'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(jsonString);
        await writable.close();
      } else {
        const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
      showToast(`Đã lưu ${fileName} (${appState.importCards.length} thẻ)!`, 'ok');
      closeImportModal();
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        showToast('Không thể lưu file JSON!', 'err');
      }
    }
  });

  bindButton('btn-try-import', () => {
    if (!appState.importCards || appState.importCards.length < 4) {
      showToast('Cần tối thiểu 4 thẻ để học thử!', 'warn');
      return;
    }
    const tempCards = appState.importCards.map((c, idx) =>
      buildEffectiveCard('__import_temp__', 'Học thử Import', c, idx)
    );
    closeImportModal();
    startQuizFromCards(tempCards, 'Học thử Import', tempCards, { applyLimit: false });
  });
}

// ================= PHÍM TẮT BÀN PHÍM =================
function isModalOpen() {
  return ['settings-modal', 'progress-modal', 'edit-word-modal', 'import-modal'].some((id) => {
    const node = $(id);
    return node && !node.classList.contains('hidden');
  });
}

function bindKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    const isTyping = active && (
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable
    );

    if (e.key === 'Escape') {
      if (isModalOpen()) {
        closeAllModals();
      } else if (!$('quiz-screen').classList.contains('hidden')) {
        showLobby();
      }
      return;
    }

    if (isTyping || isModalOpen()) return;
    if ($('quiz-screen').classList.contains('hidden')) return;

    if (e.code === 'Numpad0' || e.code === 'NumpadDecimal' || e.code === 'KeyR') {
      e.preventDefault();
      playQuestionAudio();
      return;
    }

    if (e.code === 'KeyE') {
      e.preventDefault();
      const currentCard = appState.quizCards && appState.quizCards[appState.quizIndex];
      if (currentCard) openEditWordModal(currentCard.deckId, currentCard.cardKey);
      return;
    }

    if (!appState.quizIsAnswered) {
      const idxMap = {
        Digit1: 0, Numpad1: 0,
        Digit2: 1, Numpad2: 1,
        Digit3: 2, Numpad3: 2,
        Digit4: 3, Numpad4: 3
      };
      if (e.code in idxMap) {
        e.preventDefault();
        const btns = document.querySelectorAll('#options-container .option-btn');
        const target = btns[idxMap[e.code]];
        if (target) target.click();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        playQuestionAudio();
      }
      return;
    }

    if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space') {
      e.preventDefault();
      goToNextQuestion();
    }
  }, true);
}

// ================= KHỞI TẠO ỨNG DỤNG =================
async function initApp() {
  applyTypographySettings();
  restoreLobbyState();

  bindLobbyEvents();
  bindQuizEvents();
  bindProgressEvents();
  bindEditWordEvents();
  bindSettingsEvents();
  bindImportEvents();
  bindKeyboardShortcuts();

  syncSettingsToInputs();
  updateSyncStatusUI();

  if ('speechSynthesis' in window) {
    try {
      window.speechSynthesis.onvoiceschanged = loadDynamicVoices;
    } catch (_) {}
    loadDynamicVoices();
    setTimeout(loadDynamicVoices, 600);
  }

  window.addEventListener('online', () => {
    if (settings.autoSync && sanitizeSyncUrl(settings.syncUrl)) {
      syncAll({ silent: true, forceFull: false });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'hidden' &&
      settings.autoSync &&
      countPendingSyncItems().total > 0
    ) {
      syncAll({ silent: true, forceFull: false });
    }
  });

  await loadDeckIndex({ force: true });
  renderLobby();

  if (settings.autoSync && sanitizeSyncUrl(settings.syncUrl)) {
    syncAll({ silent: true, forceFull: false });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}

})();
