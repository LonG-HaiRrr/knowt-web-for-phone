(() => {
  'use strict';

  // ================= CẤU HÌNH MẶC ĐỊNH =================
  // URL Web App Google Apps Script (/exec) của bạn
  const DEFAULT_SYNC_URL = 'https://script.google.com/macros/s/AKfycbzpZOWMNyASBKkNQKHRWJOV-sckHMmG75JEFa6IQkxPNP0p5gimG05hHfD8X5w0mXfe/execơ';
  const DEFAULT_SYNC_TOKEN = '';

  const STORAGE_KEYS = {
    srs: 'knowt_srs_v1',
    settings: 'knowt_settings_v1',
    activeGroup: 'knowt_active_group_v1'
  };

  const DAY_SEC = 86400;
  const DEFAULT_EASE = 2.5;
  const MIN_EASE = 1.3;
  const MAX_EASE = 3.5;

  // Thang 9 mức hợp lệ (bỏ số 4 và 7, thêm mới Lv9: Chuyên gia)
  const LEVEL_ORDER = [0, 1, 2, 3, 5, 6, 8, 9, 10];
  const MASTERED_LEVEL = 5;
  const MAX_LEVEL = 10;

  // Mốc thời gian lặp lại cho từ chưa thuộc (lưu 4 chữ số thập phân ~8.6s)
  const MIN_20_DAYS = Math.round((20 / 1440) * 10000) / 10000; // 0.0139 (~20 phút)
  const MIN_25_DAYS = Math.round((25 / 1440) * 10000) / 10000; // 0.0174 (~25 phút)
  const MIN_30_DAYS = Math.round((30 / 1440) * 10000) / 10000; // 0.0208 (~30 phút)

  const PROGRESS_PAGE_STEP = 80;
  const MAX_CROSS_DECK_FETCHES = 10;
  const IMPORT_PREVIEW_LIMIT = 150;

  const DEFAULT_SETTINGS = {
    questionLimit: 20,
    studyMode: 'smart', // smart | due-only | learning-only | new-only | mastered-only | random
    crossDeckCount: 2,  // Số từ đến hạn từ bài khác cùng/dưới thư mục chèn vào mỗi vòng SM-2
    voice: 'api-ja',
    autoNext: false,
    autoNextDelay: 1.5,
    autoQ: true,
    delay: 0.5,
    autoAns: false,
    fsHira: null,
    ffHira: 'sans-serif',
    fwHira: 'bold',
    fsKanji: null,
    ffKanji: 'sans-serif',
    fwKanji: 'normal',
    fsMean: null,
    ffMean: 'sans-serif',
    syncUrl: DEFAULT_SYNC_URL,
    syncToken: DEFAULT_SYNC_TOKEN,
    autoSync: true
  };

  // ================= TRẠNG THÁI ỨNG DỤNG =================
  let settings = loadSettings();
  let srsState = loadSrsState();

  let globalGroups = [];
  let globalDecks = [];
  let activeGroup = localStorage.getItem(STORAGE_KEYS.activeGroup) || '__ALL__';

  // Quiz state
  let currentDeckMeta = null;
  let fullDeck = [];
  let flashcards = [];
  let currentIndex = 0;
  let totalInitialCards = 0;
  let correctAnswersCount = 0;
  let totalAttemptsInSession = 0;
  let firstAttemptCorrectCount = 0;
  let failedInSession = new Set(); // Dùng card.uid (deckId::cardKey) tránh trùng ID khi ôn xen kẽ
  let firstAttemptDone = new Set();
  let isAnswered = false;
  let isSessionFinished = false;
  let sessionBuildToken = 0;
  let lastQuizScrollTime = 0;

  // Progress screen state
  const deckCardsCache = new Map();
  let progressReturnTo = 'lobby';
  let progressSelectedDeckId = '';
  let progressActiveFilter = 'all'; // all | lv0 | lv1 | lv2 | lv3 | lv5 | lv6 | lv8 | lv9 | lv10 | due | hard
  let progressSortMode = 'order';
  let progressRenderLimit = PROGRESS_PAGE_STEP;
  let progressLoadedItems = [];
  let progressLoadToken = 0;

  // Timers
  let audioTimeoutId = null;
  let autoNextTimeoutId = null;
  let settingsCloseTimer = null;
  let toastTimer = null;
  let syncDebounceTimer = null;

  // Đồng bộ Cloud
  let isSyncing = false;
  let pendingSync = false;
  let pendingSyncForce = false;

  // Audio
  const cloudAudio = new Audio();
  cloudAudio.setAttribute('playsinline', '');
  cloudAudio.referrerPolicy = 'no-referrer';
  let isAudioUnlocked = false;
  let audioRequestToken = 0;
  let availableVoices = [];

  // ================= TIỆN ÍCH DOM, CHUỖI & CẤP ĐỘ =================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function stripAccents(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
  }

  function normalizeGroupPath(path) {
    return String(path || '')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim();
  }

  function makeCardUid(deckId, cardKey) {
    return `${String(deckId)}::${String(cardKey)}`;
  }

  function formatDateVi(ms) {
    if (!ms || Number.isNaN(Number(ms))) return '';
    const d = new Date(Number(ms));
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }

  function encodeFilePath(relPath) {
    return String(relPath || '')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
  }

  function round2(num) {
    return Math.round((Number(num) || 0) * 100) / 100;
  }

  function round4(num) {
    return Math.round((Number(num) || 0) * 10000) / 10000;
  }

  function nowUnixSec() {
    return Math.floor(Date.now() / 1000);
  }

  function normalizeLevelNum(rawLv) {
    const n = Math.floor(Number(rawLv) || 0);
    if (n >= 10) return 10;
    if (n >= 9) return 9;
    if (n >= 8) return 8;
    if (n >= 6) return 6; // Bỏ số 7
    if (n === 5) return 5;
    if (n === 4 || n === 3) return 3; // Bỏ số 4
    if (n === 2) return 2;
    if (n === 1) return 1;
    return 0;
  }

  function prevLevelDown(lv) {
    if (lv >= 10) return 9;
    if (lv >= 9) return 8;
    if (lv >= 8) return 6;
    if (lv >= 6) return 5;
    if (lv >= 5) return 3;
    if (lv >= 3) return 2;
    return 1; // Lv0, Lv1, Lv2 -> về Lv1 (tối thiểu là Lv1)
  }

  function getBaseIntervalForLevel(lv) {
    if (lv >= 10) return 10;
    if (lv >= 9) return 8;
    if (lv >= 8) return 5;
    if (lv >= 6) return 3;
    if (lv >= 5) return 1;
    return MIN_25_DAYS;
  }

  function createEmptyLevelCounts() {
    return { 0: 0, 1: 0, 2: 0, 3: 0, 5: 0, 6: 0, 8: 0, 9: 0, 10: 0 };
  }

  function getMasteredTotal(lvCounts) {
    return (lvCounts[5] || 0) + (lvCounts[6] || 0) + (lvCounts[8] || 0) + (lvCounts[9] || 0) + (lvCounts[10] || 0);
  }

  function getLearningTotal(lvCounts) {
    return (lvCounts[1] || 0) + (lvCounts[2] || 0) + (lvCounts[3] || 0);
  }

  function showToast(message, durationMs = 2400) {
    const toast = $('app-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, durationMs);
  }

  function clearQuizTimers() {
    if (audioTimeoutId) {
      clearTimeout(audioTimeoutId);
      audioTimeoutId = null;
    }
    if (autoNextTimeoutId) {
      clearTimeout(autoNextTimeoutId);
      autoNextTimeoutId = null;
    }
  }

  function stopAllAudio() {
    audioRequestToken += 1;
    cloudAudio.onerror = null;
    cloudAudio.onended = null;
    try {
      cloudAudio.pause();
      cloudAudio.currentTime = 0;
    } catch (_) {}
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_) {}
    }
  }

  // ================= BOX NỔI ĐÚNG / SAI PHÍA TRÊN =================
  function showAnswerOverlay(isCorrect, title, subText) {
    const overlay = $('answer-overlay');
    if (!overlay) return;
    overlay.classList.remove('hidden', 'correct', 'wrong');
    overlay.classList.add(isCorrect ? 'correct' : 'wrong');
    $('answer-overlay-icon').textContent = isCorrect ? '✓' : '✕';
    $('answer-overlay-title').textContent = title;
    $('answer-overlay-sub').textContent = subText;
  }

  function hideAnswerOverlay() {
    const overlay = $('answer-overlay');
    if (!overlay) return;
    overlay.classList.add('hidden');
    overlay.classList.remove('correct', 'wrong');
  }

  // ================= LƯU TRỮ SETTINGS & SM-2 (SCHEMA 4) =================
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.settings);
      const parsed = raw ? JSON.parse(raw) : {};
      const merged = Object.assign({}, DEFAULT_SETTINGS, parsed && typeof parsed === 'object' ? parsed : {});
      if (DEFAULT_SYNC_URL) {
        merged.syncUrl = DEFAULT_SYNC_URL;
        merged.autoSync = true;
      }
      if (DEFAULT_SYNC_TOKEN) {
        merged.syncToken = DEFAULT_SYNC_TOKEN;
      }
      const crossVal = Number(merged.crossDeckCount);
      merged.crossDeckCount = Number.isFinite(crossVal) ? Math.max(0, Math.min(10, Math.floor(crossVal))) : 2;
      return merged;
    } catch (_) {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
    } catch (err) {
      console.warn('Không thể lưu cài đặt:', err);
    }
  }

  // Định dạng mỗi thẻ (8 phần tử): [lastRev, total, streak, interval, ease, level, lvlOk, hard]
  function sanitizeSrsEntry(val) {
    if (!Array.isArray(val) || val.length < 5) return null;
    const lastRev = Math.max(0, Math.floor(Number(val[0]) || 0));
    const total = Math.max(0, Math.floor(Number(val[1]) || 0));
    const streak = Math.max(0, Math.floor(Number(val[2]) || 0));
    const interval = Math.max(0, round4(val[3]));
    const ease = Math.min(MAX_EASE, Math.max(MIN_EASE, round2(val[4] || DEFAULT_EASE)));

    let level = 0;
    let lvlOk = 0;
    let hard = 0;

    if (val.length >= 8) {
      level = normalizeLevelNum(val[5]);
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

  function createEmptySrsState() {
    return {
      version: 4,
      lastSyncServerTime: 0,
      dirtyDecks: {},
      decks: {}
    };
  }

  function loadSrsState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.srs);
      if (!raw) return createEmptySrsState();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return createEmptySrsState();

      const clean = createEmptySrsState();
      clean.lastSyncServerTime = Number(parsed.lastSyncServerTime) || 0;

      if (parsed.dirtyDecks && typeof parsed.dirtyDecks === 'object') {
        Object.keys(parsed.dirtyDecks).forEach((deckId) => {
          clean.dirtyDecks[deckId] = Number(parsed.dirtyDecks[deckId]) || Date.now();
        });
      }

      if (parsed.decks && typeof parsed.decks === 'object') {
        Object.keys(parsed.decks).forEach((deckId) => {
          const entry = parsed.decks[deckId];
          if (!entry || typeof entry !== 'object') return;
          const cardsObj = entry.cards && typeof entry.cards === 'object' ? entry.cards : entry;
          const sanitizedCards = {};
          Object.keys(cardsObj).forEach((cardKey) => {
            const c = sanitizeSrsEntry(cardsObj[cardKey]);
            if (c) sanitizedCards[cardKey] = c;
          });
          clean.decks[deckId] = {
            updatedAt: Number(entry.updatedAt) || 0,
            cards: sanitizedCards
          };
        });
      }
      return clean;
    } catch (_) {
      return createEmptySrsState();
    }
  }

  function saveSrsState() {
    try {
      localStorage.setItem(STORAGE_KEYS.srs, JSON.stringify(srsState));
      updateStorageUsageUI();
      return true;
    } catch (err) {
      showToast('Bộ nhớ trình duyệt sắp đầy! Hãy xuất backup JSON.', 3500);
      console.error('Lỗi lưu SRS vào localStorage:', err);
      return false;
    }
  }

  function getDeckCardsMap(deckId) {
    return (srsState.decks[deckId] && srsState.decks[deckId].cards) || {};
  }

  function updateStorageUsageUI() {
    const el = $('storage-usage-info');
    if (!el) return;
    let totalCards = 0;
    Object.keys(srsState.decks).forEach((id) => {
      totalCards += Object.keys(srsState.decks[id].cards || {}).length;
    });
    const raw = localStorage.getItem(STORAGE_KEYS.srs) || '';
    const kb = (new Blob([raw]).size / 1024).toFixed(1);
    el.textContent = `Đã lưu ${totalCards} bản ghi thẻ • ${kb} KB / ~5 MB`;
  }

  function mergeDeckCardsIntoLocal(deckId, incomingCards, incomingUpdatedAt) {
    if (!srsState.decks[deckId]) {
      srsState.decks[deckId] = { updatedAt: 0, cards: {} };
    }
    const target = srsState.decks[deckId].cards;
    let changed = false;

    Object.keys(incomingCards || {}).forEach((cardKey) => {
      const inc = sanitizeSrsEntry(incomingCards[cardKey]);
      if (!inc) return;
      const cur = target[cardKey];
      if (!cur || inc[0] > cur[0] || (inc[0] === cur[0] && inc[1] > cur[1])) {
        if (!cur || JSON.stringify(cur) !== JSON.stringify(inc)) {
          target[cardKey] = inc;
          changed = true;
        }
      }
    });

    if (Number(incomingUpdatedAt) > (srsState.decks[deckId].updatedAt || 0)) {
      srsState.decks[deckId].updatedAt = Number(incomingUpdatedAt);
    }
    return changed;
  }

  // ================= HỆ 9 MỨC (Lv0, Lv1, Lv2, Lv3, Lv5, Lv6, Lv8, Lv9, Lv10) + SM-2 =================
  function getCardLevel(entry) {
    return entry ? normalizeLevelNum(entry[5]) : 0;
  }

  function isCardDue(entry, nowSec) {
    if (!entry || getCardLevel(entry) === 0) return false;
    return nowSec >= entry[0] + entry[3] * DAY_SEC;
  }

  function isCardHard(entry) {
    const lv = getCardLevel(entry);
    return Boolean(entry && entry[7] === 1 && lv >= 1 && lv < MASTERED_LEVEL);
  }

  function getDeckStats(deck) {
    const cardsMap = getDeckCardsMap(deck.id);
    const total = Math.max(0, Number(deck.count) || 0);
    const nowSec = nowUnixSec();
    const lv = createEmptyLevelCounts();
    let tracked = 0;
    let explicitNew = 0;
    let due = 0;
    let hardCount = 0;

    Object.keys(cardsMap).forEach((cardKey) => {
      const entry = cardsMap[cardKey];
      if (!entry) return;
      tracked += 1;
      const level = getCardLevel(entry);
      lv[level] += 1;
      if (level === 0) {
        explicitNew += 1;
      } else {
        if (isCardDue(entry, nowSec)) due += 1;
        if (isCardHard(entry)) hardCount += 1;
      }
    });

    const unseen = Math.max(0, total - tracked);
    lv[0] = unseen + explicitNew;
    const learning = getLearningTotal(lv);
    const mastered = getMasteredTotal(lv);
    const pct = total > 0 ? Math.min(100, Math.round((mastered / total) * 100)) : 0;

    return {
      total,
      due,
      hardCount,
      newCount: lv[0],
      learning,
      mastered,
      lv,
      pct
    };
  }

  function renderDistBarHtml(lvCounts, total) {
    const denom = Math.max(1, Number(total) || 0);
    const pct = (n) => (((Number(n) || 0) / denom) * 100).toFixed(2);
    return `
      <span class="lv-seg-10" style="width:${pct(lvCounts[10])}%" title="Tiềm thức (Lv10): ${lvCounts[10] || 0}"></span>
      <span class="lv-seg-9" style="width:${pct(lvCounts[9])}%" title="Chuyên gia (Lv9): ${lvCounts[9] || 0}"></span>
      <span class="lv-seg-8" style="width:${pct(lvCounts[8])}%" title="Siêu nhớ (Lv8): ${lvCounts[8] || 0}"></span>
      <span class="lv-seg-6" style="width:${pct(lvCounts[6])}%" title="Thuộc làu (Lv6): ${lvCounts[6] || 0}"></span>
      <span class="lv-seg-5" style="width:${pct(lvCounts[5])}%" title="Đã thuộc (Lv5): ${lvCounts[5] || 0}"></span>
      <span class="lv-seg-3" style="width:${pct(lvCounts[3])}%" title="Sắp thuộc (Lv3): ${lvCounts[3] || 0}"></span>
      <span class="lv-seg-2" style="width:${pct(lvCounts[2])}%" title="Đang nhớ (Lv2): ${lvCounts[2] || 0}"></span>
      <span class="lv-seg-1" style="width:${pct(lvCounts[1])}%" title="Mới tập / Học lại (Lv1): ${lvCounts[1] || 0}"></span>
      <span class="lv-seg-0" style="width:${pct(lvCounts[0])}%" title="Từ mới (Lv0): ${lvCounts[0] || 0}"></span>
    `;
  }

  function formatIntervalLabel(intervalDays) {
    if (intervalDays <= 0) return 'lặp lại ngay';
    if (intervalDays < 59.5 / 1440) {
      const mins = Math.max(1, Math.round(intervalDays * 1440));
      return `${mins} phút`;
    }
    if (intervalDays < 0.99) {
      const hours = Math.max(1, Math.round(intervalDays * 24));
      return `${hours} giờ`;
    }
    const daysRounded = Math.round(intervalDays * 10) / 10;
    if (daysRounded <= 365) {
      return `${daysRounded} ngày`;
    }
    return `${round2(intervalDays / 365)} năm`;
  }

  function getLevelLabelShort(entry) {
    const level = getCardLevel(entry);
    const progress = entry && entry[6] > 0 ? ` ${entry[6]}/2` : '';
    if (level === 0) return 'Từ mới (Lv0)';
    if (level === 5) return `Đã thuộc (Lv5${progress})`;
    if (level === 6) return `Thuộc làu (Lv6${progress})`;
    if (level === 8) return `Siêu nhớ (Lv8${progress})`;
    if (level === 9) return `Chuyên gia (Lv9${progress})`;
    if (level === 10) return 'Tiềm thức (Lv10)';
    return `Lv${level}${progress}`;
  }

  function recordSrsReview(deckId, cardKey, isCorrect, isRetryInSession) {
    if (!srsState.decks[deckId]) {
      srsState.decks[deckId] = { updatedAt: 0, cards: {} };
    }
    const cardsMap = srsState.decks[deckId].cards;
    const prev = sanitizeSrsEntry(cardsMap[cardKey]) || [0, 0, 0, 0, DEFAULT_EASE, 0, 0, 0];
    const nowSec = nowUnixSec();

    const total = prev[1] + 1;
    let streak = prev[2];
    let interval = prev[3];
    let ease = prev[4];
    let level = normalizeLevelNum(prev[5]);
    let lvlOk = prev[6];
    let hard = prev[7];

    if (!isCorrect) {
      // Sai: lặp cuối vòng, reset 0/2 và tụt 1 bậc:
      // Lv0/Lv1 -> Lv1 | Lv2 -> Lv1 | Lv3 -> Lv2 | Lv5 -> Lv3 | Lv6 -> Lv5 | Lv8 -> Lv6 | Lv9 -> Lv8 | Lv10 -> Lv9
      // Chỉ gắn cờ Khó khi tụt xuống dưới Lv5 (Lv1–Lv3)
      streak = 0;
      interval = 0;
      ease = Math.max(MIN_EASE, round2(ease - 0.2));
      lvlOk = 0;
      level = prevLevelDown(level);
      hard = level < MASTERED_LEVEL ? 1 : 0;
    } else if (isRetryInSession) {
      // Sửa đúng ở cuối vòng:
      // - Nếu vẫn >= Lv5: hẹn đúng mốc ngày cơ bản (Lv5: 1 ngày, Lv6: 3 ngày, Lv8: 5 ngày, Lv9: 8 ngày)
      // - Nếu sai liên tục tụt < Lv5 (Lv1–Lv3): hẹn 25 phút và giữ cờ Khó
      streak = Math.max(1, streak);
      if (level === 0) level = 1;
      if (level >= MASTERED_LEVEL) {
        interval = getBaseIntervalForLevel(level);
        hard = 0;
      } else {
        interval = MIN_25_DAYS;
        hard = 1;
      }
    } else {
      // Trả lời đúng lượt chính (cộng dồn tính từ lần gặp cuối cùng)
      streak += 1;
      ease = Math.min(MAX_EASE, round2(ease + 0.05));

      if (level === 0) {
        // Lv0 đúng lần 1 -> nhảy Lv2 (1/2), hẹn 30 phút
        level = 2;
        lvlOk = 1;
        hard = 0;
        interval = MIN_30_DAYS;
      } else if (level === 1) {
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = 2;
          lvlOk = 0;
          interval = MIN_25_DAYS;
        } else {
          interval = MIN_20_DAYS;
        }
      } else if (level === 2) {
        lvlOk += 1;
        if (hard === 0) {
          // Chế độ thường: Lv2 (1/2) -> đúng lần nữa lên thẳng Lv5 (1 ngày)
          if (lvlOk >= 2) {
            level = 5;
            lvlOk = 0;
            hard = 0;
            interval = 1;
          } else {
            interval = MIN_30_DAYS;
          }
        } else {
          // Chế độ Khó: bắt buộc qua bước Lv3 (30 phút)
          if (lvlOk >= 2) {
            level = 3;
            lvlOk = 0;
            interval = MIN_30_DAYS;
          } else {
            interval = MIN_30_DAYS;
          }
        }
      } else if (level === 3) {
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = 5;
          lvlOk = 0;
          hard = 0; // Đã leo lại tới Lv5 -> tắt cờ Khó
          interval = 1;
        } else {
          interval = MIN_30_DAYS;
        }
      } else if (level === 5) {
        hard = 0;
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = 6;
          lvlOk = 0;
          interval = 3;
        } else {
          interval = 1.5;
        }
      } else if (level === 6) {
        hard = 0;
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = 8;
          lvlOk = 0;
          interval = 5;
        } else {
          interval = 3.5;
        }
      } else if (level === 8) {
        hard = 0;
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = 9;
          lvlOk = 0;
          interval = 8;
        } else {
          interval = 5.5;
        }
      } else if (level === 9) {
        hard = 0;
        lvlOk += 1;
        if (lvlOk >= 2) {
          level = MAX_LEVEL;
          lvlOk = 0;
          interval = 10;
        } else {
          interval = 8.5;
        }
      } else {
        // Lv10 (Tiềm thức): mỗi lần đúng cộng thêm +2 ngày (10 -> 12 -> 14 -> 16 -> 18 -> ... tối đa 365 ngày)
        level = MAX_LEVEL;
        lvlOk = 0;
        hard = 0;
        const base = Math.max(10, Math.round(interval));
        interval = Math.min(365, base + 2);
      }
    }

    const updated = [nowSec, total, streak, round4(interval), ease, level, lvlOk, hard];
    cardsMap[cardKey] = updated;
    const nowMs = Date.now();
    srsState.decks[deckId].updatedAt = nowMs;
    srsState.dirtyDecks[deckId] = nowMs;

    saveSrsState();
    scheduleAutoSync(3500);
    return updated;
  }

  // Nút chỉnh nhanh: targetLevel = 5 (Đã thuộc) | 1 (Đang học Lv1 - Khó) | 0 (Từ mới)
  function setManualCardLevel(deckId, cardKey, targetLevel) {
    if (!srsState.decks[deckId]) {
      srsState.decks[deckId] = { updatedAt: 0, cards: {} };
    }
    const cardsMap = srsState.decks[deckId].cards;
    const prev = sanitizeSrsEntry(cardsMap[cardKey]) || [0, 0, 0, 0, DEFAULT_EASE, 0, 0, 0];
    const nowSec = nowUnixSec();

    let updated;
    if (targetLevel >= 5) {
      updated = [
        nowSec,
        Math.max(1, prev[1]),
        Math.max(2, prev[2]),
        1,
        prev[4] || DEFAULT_EASE,
        5,
        0,
        0
      ];
    } else if (targetLevel === 1) {
      updated = [
        nowSec,
        Math.max(1, prev[1]),
        0,
        0,
        prev[4] || DEFAULT_EASE,
        1,
        0,
        1
      ];
    } else {
      updated = [nowSec, 0, 0, 0, DEFAULT_EASE, 0, 0, 0];
    }

    cardsMap[cardKey] = updated;
    const nowMs = Date.now();
    srsState.decks[deckId].updatedAt = nowMs;
    srsState.dirtyDecks[deckId] = nowMs;

    saveSrsState();
    scheduleAutoSync(2500);
    return updated;
  }

  // ================= ĐỒNG BỘ GOOGLE SHEETS =================
  function setSyncIndicator(status, labelText) {
    const apply = (dotEl, labelEl) => {
      if (dotEl) {
        dotEl.className = 'sync-dot';
        if (status && status !== 'idle') dotEl.classList.add(status);
      }
      if (labelEl && labelText) {
        labelEl.textContent = labelText;
      }
    };

    apply($('sync-dot'), $('sync-label'));
    apply($('progress-sync-dot'), $('progress-sync-label'));

    const settingsText = $('settings-sync-status');
    if (settingsText && labelText) {
      settingsText.textContent = labelText;
      settingsText.className = 'font-semibold';
      if (status === 'synced') settingsText.classList.add('text-[#14d45e]');
      else if (status === 'syncing') settingsText.classList.add('text-[#3ca3f0]');
      else if (status === 'offline') settingsText.classList.add('text-amber-400');
      else if (status === 'error') settingsText.classList.add('text-red-400');
      else settingsText.classList.add('text-gray-400');
    }
  }

  function hasPendingDirtyDecks() {
    return Object.keys(srsState.dirtyDecks).length > 0;
  }

  function scheduleAutoSync(delayMs = 3500) {
    if (!settings.autoSync || !settings.syncUrl) return;
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      syncWithCloud({ showToastMsg: false });
    }, delayMs);
  }

  async function syncWithCloud({ forceFull = false, showToastMsg = false } = {}) {
    const urlStr = (settings.syncUrl || '').trim();
    if (!urlStr) {
      setSyncIndicator('idle', 'Chưa bật Cloud');
      if (showToastMsg) showToast('Chưa dán URL Google Apps Script trong Cài đặt.');
      return false;
    }

    if (!navigator.onLine) {
      setSyncIndicator('offline', 'Offline • lưu máy');
      if (showToastMsg) showToast('Đang mất mạng — tiến độ vẫn lưu an toàn trên máy.');
      return false;
    }

    if (isSyncing) {
      pendingSync = true;
      if (forceFull) pendingSyncForce = true;
      return false;
    }

    isSyncing = true;
    setSyncIndicator('syncing', 'Đang đồng bộ...');

    try {
      const dirtyIds = Object.keys(srsState.dirtyDecks);
      const sinceParam = forceFull ? 0 : (srsState.lastSyncServerTime || 0);
      let data = null;

      if (dirtyIds.length > 0) {
        const sentSnapshots = {};
        const outgoingDecks = {};

        dirtyIds.forEach((deckId) => {
          sentSnapshots[deckId] = srsState.dirtyDecks[deckId];
          const entry = srsState.decks[deckId];
          if (entry && entry.cards) {
            outgoingDecks[deckId] = {
              updatedAt: entry.updatedAt || Date.now(),
              cards: entry.cards
            };
          }
        });

        const response = await fetch(urlStr, {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({
            token: (settings.syncToken || '').trim(),
            since: sinceParam,
            decks: outgoingDecks
          })
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || 'Phản hồi không hợp lệ');

        dirtyIds.forEach((deckId) => {
          if (srsState.dirtyDecks[deckId] === sentSnapshots[deckId]) {
            delete srsState.dirtyDecks[deckId];
          }
        });
      } else {
        const pullUrl = new URL(urlStr);
        pullUrl.searchParams.set('action', 'pull');
        pullUrl.searchParams.set('since', String(sinceParam));
        const tok = (settings.syncToken || '').trim();
        if (tok) pullUrl.searchParams.set('token', tok);

        const response = await fetch(pullUrl.toString(), {
          method: 'GET',
          redirect: 'follow'
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || 'Phản hồi không hợp lệ');
      }

      let anyMerged = false;
      if (data.decks && typeof data.decks === 'object') {
        Object.keys(data.decks).forEach((deckId) => {
          const remoteDeck = data.decks[deckId];
          if (!remoteDeck) return;
          const remoteCards = remoteDeck.cards && typeof remoteDeck.cards === 'object'
            ? remoteDeck.cards
            : remoteDeck;
          if (mergeDeckCardsIntoLocal(deckId, remoteCards, remoteDeck.updatedAt)) {
            anyMerged = true;
          }
        });
      }

      srsState.lastSyncServerTime = Number(data.serverTime) || Date.now();
      saveSrsState();

      const timeStr = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
      const dirtyLeft = hasPendingDirtyDecks();
      setSyncIndicator('synced', dirtyLeft ? 'Còn dữ liệu chờ...' : `Đã đồng bộ ${timeStr}`);

      if (anyMerged) {
        if (!$('lobby-screen').classList.contains('hidden')) handleSearchAndSort();
        if (!$('progress-screen').classList.contains('hidden')) renderProgressView();
      }
      if (showToastMsg) {
        showToast(anyMerged ? 'Đồng bộ xong & đã cập nhật tiến độ mới!' : 'Tiến độ đã ở bản mới nhất.');
      }
      return true;
    } catch (err) {
      console.error('Lỗi đồng bộ Google Sheets:', err);
      setSyncIndicator('error', 'Lỗi đồng bộ');
      if (showToastMsg) {
        showToast(`Lỗi đồng bộ: ${err.message || err}`, 3500);
      }
      return false;
    } finally {
      isSyncing = false;
      if (pendingSync) {
        const nextForce = pendingSyncForce;
        pendingSync = false;
        pendingSyncForce = false;
        setTimeout(() => syncWithCloud({ forceFull: nextForce }), 400);
      }
    }
  }

  async function testCloudConnection() {
    settings.syncUrl = ($('set-sync-url').value || '').trim();
    settings.syncToken = ($('set-sync-token').value || '').trim();
    saveSettings();

    if (!settings.syncUrl) {
      setSyncIndicator('idle', 'Chưa bật Cloud');
      showToast('Hãy dán URL Web App Google Apps Script trước.');
      return;
    }
    if (!settings.syncUrl.startsWith('http')) {
      setSyncIndicator('error', 'URL không hợp lệ');
      showToast('URL phải bắt đầu bằng https://');
      return;
    }

    setSyncIndicator('syncing', 'Đang kiểm tra...');
    try {
      const pingUrl = new URL(settings.syncUrl);
      pingUrl.searchParams.set('action', 'ping');
      if (settings.syncToken) pingUrl.searchParams.set('token', settings.syncToken);

      const res = await fetch(pingUrl.toString(), { method: 'GET', redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || !data.ok) throw new Error((data && data.error) || 'Sai phản hồi');

      showToast(data.message || 'Kết nối thành công!');
      await syncWithCloud({ forceFull: true, showToastMsg: true });
    } catch (err) {
      setSyncIndicator('error', 'Không kết nối được');
      showToast(`Test thất bại: ${err.message || err}`, 3800);
    }
  }

  function flushSyncOnPageHide() {
    if (!settings.autoSync || !settings.syncUrl || !navigator.onLine) return;
    if (!hasPendingDirtyDecks() || !navigator.sendBeacon) return;

    const outgoingDecks = {};
    Object.keys(srsState.dirtyDecks).forEach((deckId) => {
      const entry = srsState.decks[deckId];
      if (entry && entry.cards) {
        outgoingDecks[deckId] = {
          updatedAt: entry.updatedAt || Date.now(),
          cards: entry.cards
        };
      }
    });

    const payload = JSON.stringify({
      token: (settings.syncToken || '').trim(),
      since: srsState.lastSyncServerTime || 0,
      decks: outgoingDecks
    });

    if (payload.length < 60000) {
      const blob = new Blob([payload], { type: 'text/plain;charset=utf-8' });
      navigator.sendBeacon(settings.syncUrl.trim(), blob);
    }
  }

  function exportProgressBackup() {
    const payload = JSON.stringify(srsState, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateStamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `knowt_progress_${dateStamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Đã xuất file backup tiến độ!');
  }

  function importProgressBackupFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        const decksObj = parsed && parsed.decks && typeof parsed.decks === 'object' ? parsed.decks : null;
        if (!decksObj) throw new Error('File backup không đúng định dạng.');

        let mergedCount = 0;
        Object.keys(decksObj).forEach((deckId) => {
          const entry = decksObj[deckId];
          const cards = entry && entry.cards && typeof entry.cards === 'object' ? entry.cards : entry;
          if (mergeDeckCardsIntoLocal(deckId, cards, entry && entry.updatedAt)) {
            srsState.dirtyDecks[deckId] = Date.now();
            mergedCount += 1;
          }
        });
        saveSrsState();
        if (!$('lobby-screen').classList.contains('hidden')) handleSearchAndSort();
        if (!$('progress-screen').classList.contains('hidden')) renderProgressView();
        showToast(`Đã trộn backup (${mergedCount} bài có cập nhật mới).`);
        scheduleAutoSync(1000);
      } catch (err) {
        showToast(`Lỗi đọc backup: ${err.message || err}`, 3500);
      } finally {
        $('input-import-progress').value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  // ================= ĐIỀU HƯỚNG MÀN HÌNH & MODAL HƯỚNG DẪN =================
  const lobbyScreen = $('lobby-screen');
  const progressScreen = $('progress-screen');
  const quizScreen = $('quiz-screen');

  function showOnlyScreen(target) {
    [lobbyScreen, progressScreen, quizScreen].forEach((scr) => {
      if (!scr) return;
      if (scr === target) {
        scr.classList.remove('hidden');
        scr.classList.add('flex');
      } else {
        scr.classList.add('hidden');
        scr.classList.remove('flex');
      }
    });
  }

  function openGuideModal() {
    const modal = $('lv-guide-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
  }

  function closeGuideModal() {
    const modal = $('lv-guide-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }

  function showLobby() {
    sessionBuildToken += 1;
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    showOnlyScreen(lobbyScreen);

    currentDeckMeta = null;
    fullDeck = [];
    flashcards = [];
    isSessionFinished = false;
    updateResetDeckButtonState();

    handleSearchAndSort();
    if (hasPendingDirtyDecks()) {
      scheduleAutoSync(500);
    }
  }

  function unlockAudioOnce() {
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(''));
      } catch (_) {}
    }
    if (!isAudioUnlocked) {
      cloudAudio.src = 'data:audio/mp3;base64,//OExAAAAANIAAAAAExBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      cloudAudio.play().then(() => { isAudioUnlocked = true; }).catch(() => {});
    }
  }

  function showQuiz(deckMeta) {
    unlockAudioOnce();
    sessionBuildToken += 1;
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    currentDeckMeta = deckMeta;
    isSessionFinished = false;
    updateResetDeckButtonState();

    showOnlyScreen(quizScreen);

    $('quiz-card-box').classList.remove('hidden');
    $('quiz-card-box').scrollTop = 0;
    $('session-summary').classList.add('hidden');
    $('session-summary').classList.remove('flex');

    $('current-deck-name').textContent = `◯ ${deckMeta.name}`;
    $('q-cross-tag').classList.add('hidden');
    $('q-hira').textContent = 'Đang tải...';
    $('q-kanji').textContent = '';
    $('q-kanji').classList.add('hidden');
    $('options-container').innerHTML = '';

    loadDeckForQuiz(deckMeta);
  }

  function updateResetDeckButtonState() {
    const btn = $('btn-reset-deck-progress');
    if (btn) btn.disabled = !currentDeckMeta;
  }

  // ================= NẠP FILE BÀI HỌC (DÙNG CHUNG & CACHE) =================
  function normalizeCard(rawCard, idx) {
    const idRaw = rawCard && rawCard.id !== undefined && rawCard.id !== null && rawCard.id !== ''
      ? rawCard.id
      : idx + 1;
    const hira = rawCard.hira_kata ?? rawCard.front ?? rawCard.term ?? rawCard.question ?? '';
    const kanji = rawCard.kanji ?? '';
    const meaning = rawCard.meaning ?? rawCard.back ?? rawCard.definition ?? rawCard.answer ?? '';
    return {
      cardKey: String(idRaw),
      hira_kata: String(hira).trim(),
      kanji: String(kanji).trim(),
      meaning: String(meaning).replace(/\\n/g, '\n').trim()
    };
  }

  async function fetchDeckCards(deckMeta, { forceRefresh = false } = {}) {
    if (!forceRefresh && deckCardsCache.has(deckMeta.id)) {
      return deckCardsCache.get(deckMeta.id);
    }
    const encodedUrl = encodeFilePath(deckMeta.file);
    const response = await fetch(`${encodedUrl}?t=${Date.now()}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const rawData = await response.json();
    const rawList = Array.isArray(rawData)
      ? rawData
      : (rawData && Array.isArray(rawData.cards) ? rawData.cards : []);
    const normalized = rawList.map((card, idx) => normalizeCard(card, idx));
    deckCardsCache.set(deckMeta.id, normalized);
    return normalized;
  }

  // ================= MÀN HÌNH TIẾN ĐỘ TỪ VỰNG =================
  function populateProgressDeckSelect(selectedId) {
    const sel = $('progress-deck-select');
    if (!sel) return;

    const validDecks = globalDecks.filter((d) => !d.error);
    let html = `<option value="__ALL_DECKS__">📚 Tất cả bài (${validDecks.length} bài)</option>`;

    if (globalGroups.length > 1) {
      globalGroups.forEach((grp) => {
        const gDecks = validDecks.filter((d) => d.groupPath === grp.path);
        if (gDecks.length === 0) return;
        html += `<optgroup label="${escapeHtml(grp.name)}">`;
        gDecks.forEach((d) => {
          html += `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)} (${d.count} từ)</option>`;
        });
        html += '</optgroup>';
      });
    } else {
      validDecks.forEach((d) => {
        html += `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)} (${d.count} từ)</option>`;
      });
    }

    sel.innerHTML = html;

    if (selectedId && (selectedId === '__ALL_DECKS__' || validDecks.some((d) => d.id === selectedId))) {
      sel.value = selectedId;
    } else if (validDecks.length > 0) {
      sel.value = validDecks[0].id;
    } else {
      sel.value = '__ALL_DECKS__';
    }
    progressSelectedDeckId = sel.value;
  }

  async function openProgressScreen(deckId = null, returnTo = 'lobby') {
    if (globalDecks.length === 0) {
      showToast('Chưa có danh sách bài học để xem tiến độ.');
      return;
    }
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    progressReturnTo = returnTo;
    progressActiveFilter = 'all';
    progressRenderLimit = PROGRESS_PAGE_STEP;
    $('progress-search').value = '';
    $('progress-clear-search').classList.add('hidden');

    const initialDeck = deckId || (currentDeckMeta ? currentDeckMeta.id : (globalDecks[0] && globalDecks[0].id));
    populateProgressDeckSelect(initialDeck);

    showOnlyScreen(progressScreen);
    $('progress-list-scroll').scrollTop = 0;

    await loadProgressDeckData(progressSelectedDeckId);
  }

  function closeProgressScreen() {
    stopAllAudio();
    if (progressReturnTo === 'quiz' && currentDeckMeta) {
      showOnlyScreen(quizScreen);
      updateCurrentQuizSrsBadge();
    } else {
      showLobby();
    }
  }

  async function loadProgressDeckData(targetId) {
    const token = ++progressLoadToken;
    const container = $('progress-list-container');
    $('progress-load-more-wrap').classList.add('hidden');
    container.innerHTML = '<p class="text-gray-400 text-center py-8 text-sm col-span-full">Đang nạp danh sách từ vựng...</p>';
    $('progress-summary-text').textContent = 'Đang tải...';

    const validDecks = globalDecks.filter((d) => !d.error);
    const targets = targetId === '__ALL_DECKS__'
      ? validDecks
      : validDecks.filter((d) => d.id === targetId);

    const items = [];
    const batchSize = 8;

    try {
      for (let i = 0; i < targets.length; i += batchSize) {
        if (token !== progressLoadToken) return;
        const batch = targets.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (d) => {
            try {
              const cards = await fetchDeckCards(d);
              return { deck: d, cards };
            } catch (_) {
              return { deck: d, cards: [] };
            }
          })
        );
        results.forEach(({ deck, cards }) => {
          cards.forEach((c) => {
            items.push({
              deckId: deck.id,
              deckName: deck.name,
              cardKey: c.cardKey,
              hira_kata: c.hira_kata,
              kanji: c.kanji,
              meaning: c.meaning,
              meaningLower: c.meaning.toLowerCase(),
              meaningPlain: stripAccents(c.meaning),
              hiraLower: c.hira_kata.toLowerCase(),
              kanjiLower: c.kanji.toLowerCase(),
              orderIdx: items.length
            });
          });
        });
      }
    } catch (err) {
      if (token !== progressLoadToken) return;
      container.innerHTML = `<p class="text-red-400 text-center py-8 text-sm col-span-full">Lỗi tải dữ liệu: ${escapeHtml(err.message || err)}</p>`;
      return;
    }

    if (token !== progressLoadToken) return;
    progressLoadedItems = items;
    progressRenderLimit = PROGRESS_PAGE_STEP;
    renderProgressView();
  }

  function renderProgressView() {
    const queryRaw = ($('progress-search').value || '').trim().toLowerCase();
    const queryPlain = stripAccents(queryRaw);
    const nowSec = nowUnixSec();

    const searchMatched = progressLoadedItems.filter((item) => {
      if (!queryRaw) return true;
      return (
        item.hiraLower.includes(queryRaw) ||
        item.kanjiLower.includes(queryRaw) ||
        item.meaningLower.includes(queryRaw) ||
        item.meaningPlain.includes(queryPlain)
      );
    });

    const counts = {
      all: searchMatched.length,
      lv: createEmptyLevelCounts(),
      due: 0,
      hard: 0
    };

    const enriched = searchMatched.map((item) => {
      const entry = getDeckCardsMap(item.deckId)[item.cardKey] || null;
      const level = getCardLevel(entry);
      const due = isCardDue(entry, nowSec);
      const hard = isCardHard(entry);

      counts.lv[level] += 1;
      if (due) counts.due += 1;
      if (hard) counts.hard += 1;

      return { item, entry, level, due, hard };
    });

    const masteredAll = getMasteredTotal(counts.lv);
    const pctMastered = counts.all > 0 ? Math.round((masteredAll / counts.all) * 100) : 0;
    const scopeLabel = progressSelectedDeckId === '__ALL_DECKS__' ? 'tất cả bài' : 'bài này';
    $('progress-summary-text').textContent = `${counts.all} từ (${scopeLabel}) • Đã thuộc ${masteredAll} (${pctMastered}%) • Đến hạn ${counts.due}`;
    $('progress-dist-bar').innerHTML = renderDistBarHtml(counts.lv, counts.all);

    const chipsDef = [
      ['all', `Tất cả (${counts.all})`],
      ['due', `Đến hạn (${counts.due})`],
      ['hard', `Khó (${counts.hard})`],
      ['lv0', `Mới (${counts.lv[0]})`],
      ['lv1', `Lv1 (${counts.lv[1]})`],
      ['lv2', `Lv2 (${counts.lv[2]})`],
      ['lv3', `Lv3 (${counts.lv[3]})`],
      ['lv5', `Lv5 (${counts.lv[5]})`],
      ['lv6', `Lv6 (${counts.lv[6]})`],
      ['lv8', `Lv8 (${counts.lv[8]})`],
      ['lv9', `Lv9 (${counts.lv[9]})`],
      ['lv10', `Lv10 (${counts.lv[10]})`]
    ];
    const chipsBar = $('progress-level-chips');
    chipsBar.innerHTML = chipsDef.map(([key, label]) => `
      <button type="button" class="group-chip ${progressActiveFilter === key ? 'active' : ''}" data-filter="${key}">${label}</button>
    `).join('');

    const filtered = enriched.filter((x) => {
      if (progressActiveFilter === 'all') return true;
      if (progressActiveFilter === 'due') return x.due;
      if (progressActiveFilter === 'hard') return x.hard;
      if (progressActiveFilter.startsWith('lv')) {
        return x.level === normalizeLevelNum(progressActiveFilter.slice(2));
      }
      return true;
    });

    const sortMode = progressSortMode;
    if (sortMode === 'lv-asc') {
      filtered.sort((a, b) => (a.level - b.level) || ((a.entry ? a.entry[6] : 0) - (b.entry ? b.entry[6] : 0)) || (a.item.orderIdx - b.item.orderIdx));
    } else if (sortMode === 'lv-desc') {
      filtered.sort((a, b) => (b.level - a.level) || ((b.entry ? b.entry[6] : 0) - (a.entry ? a.entry[6] : 0)) || (a.item.orderIdx - b.item.orderIdx));
    } else if (sortMode === 'due') {
      const rank = (x) => (x.due ? 0 : (x.level >= 1 && x.level < MASTERED_LEVEL ? 1 : (x.level === 0 ? 2 : 3)));
      filtered.sort((a, b) => (rank(a) - rank(b)) || (a.level - b.level));
    } else if (sortMode === 'hard') {
      filtered.sort((a, b) => (Number(b.hard) - Number(a.hard)) || (a.level - b.level) || (Number(b.due) - Number(a.due)));
    } else if (sortMode === 'recent') {
      filtered.sort((a, b) => ((b.entry ? b.entry[0] : 0) - (a.entry ? a.entry[0] : 0)) || (a.item.orderIdx - b.item.orderIdx));
    } else {
      filtered.sort((a, b) => a.item.orderIdx - b.item.orderIdx);
    }

    const container = $('progress-list-container');
    const loadMoreWrap = $('progress-load-more-wrap');
    const loadMoreBtn = $('btn-progress-load-more');

    if (filtered.length === 0) {
      container.innerHTML = '<p class="text-gray-500 text-center py-8 text-sm italic col-span-full">Không có từ nào khớp bộ lọc hiện tại.</p>';
      loadMoreWrap.classList.add('hidden');
      return;
    }

    const slice = filtered.slice(0, progressRenderLimit);
    const showDeckName = progressSelectedDeckId === '__ALL_DECKS__';

    container.innerHTML = slice.map(({ item, entry, level, due, hard }) => {
      let scheduleText = 'Chưa học';
      if (entry && level >= 1) {
        const dueAt = entry[0] + entry[3] * DAY_SEC;
        if (entry[3] <= 0) scheduleText = 'Ôn ngay';
        else if (nowSec >= dueAt) scheduleText = 'Đến hạn ôn';
        else scheduleText = `Ôn sau ${formatIntervalLabel((dueAt - nowSec) / DAY_SEC)}`;
      }

      const progressBadgeText = getLevelLabelShort(entry);
      const countTries = entry ? `${entry[1]} lượt` : '';
      const deckBadge = showDeckName
        ? `<span class="text-[10px] text-gray-500 bg-[#252529] px-1.5 py-0.5 rounded truncate max-w-[140px]">${escapeHtml(item.deckName)}</span>`
        : '';

      return `
        <div class="word-progress-card lv-border-${level}" data-deck-id="${escapeHtml(item.deckId)}" data-card-key="${escapeHtml(item.cardKey)}">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="flex items-baseline flex-wrap gap-x-2 gap-y-0.5">
                <span class="text-[16px] font-bold text-white break-words">${escapeHtml(item.hira_kata || item.kanji)}</span>
                ${item.kanji && item.kanji !== item.hira_kata ? `<span class="text-[13px] text-gray-300 break-words">${escapeHtml(item.kanji)}</span>` : ''}
              </div>
              <div class="text-[12.5px] text-gray-300 mt-0.5 whitespace-pre-wrap break-words leading-snug">${escapeHtml(item.meaning)}</div>
            </div>
            <button type="button" class="btn-word-audio w-8 h-8 rounded-full bg-[#26262b] hover:bg-[#32343d] border border-[#3a3a40] text-gray-200 flex items-center justify-center shrink-0 transition" data-speak="${escapeHtml(item.hira_kata || item.kanji)}" title="Nghe phát âm">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
              </svg>
            </button>
          </div>

          <div class="flex flex-wrap items-center gap-1.5 text-[10.5px]">
            <span class="srs-badge lv-${level}">${escapeHtml(progressBadgeText)}</span>
            ${hard ? '<span class="srs-badge srs-hard">Khó</span>' : ''}
            ${due && level >= 1 ? '<span class="srs-badge srs-due">Đến hạn</span>' : ''}
            ${deckBadge}
            <span class="text-gray-500 ml-auto">${escapeHtml(scheduleText)}${countTries ? ` • ${countTries}` : ''}</span>
          </div>

          <div class="flex items-center gap-1.5 pt-1 border-t border-[#26262b]">
            <span class="text-[10.5px] text-gray-500 mr-auto">Đặt nhanh:</span>
            <button type="button" class="word-action-btn set-mastered ${level === 5 ? 'is-current' : ''}" data-set-lv="5" title="Đặt về Đã thuộc (Lv5)">Đã thuộc</button>
            <button type="button" class="word-action-btn set-lv1 ${level === 1 ? 'is-current' : ''}" data-set-lv="1" title="Đặt về Lv1 (Khó)">Lv1</button>
            <button type="button" class="word-action-btn set-new ${level === 0 ? 'is-current' : ''}" data-set-lv="0" title="Đặt lại Từ mới (Lv0)">Từ mới</button>
          </div>
        </div>
      `;
    }).join('');

    const remaining = filtered.length - slice.length;
    if (remaining > 0) {
      loadMoreBtn.textContent = `Xem thêm ${Math.min(remaining, PROGRESS_PAGE_STEP)} từ (còn ${remaining})`;
      loadMoreWrap.classList.remove('hidden');
    } else {
      loadMoreWrap.classList.add('hidden');
    }
  }

  // ================= NẠP DANH SÁCH BÀI & LỌC THƯ MỤC (LOBBY) =================
  function normalizeLegacyList(list) {
    const groupsMap = {};
    const decks = list.map((item) => {
      const file = item.file || '';
      const cleanRel = file.replace(/^data\//, '');
      const parts = cleanRel.split('/');
      const groupPath = normalizeGroupPath(parts.length > 1 ? parts.slice(0, -1).join('/') : '');
      const groupName = groupPath ? parts.slice(0, -1).join(' / ') : 'Chung';
      const id = cleanRel.replace(/\.json$/i, '') || item.name;
      const count = Number(item.count) || 0;

      if (!groupsMap[groupPath]) {
        groupsMap[groupPath] = { name: groupName, path: groupPath, deckCount: 0, cardCount: 0 };
      }
      groupsMap[groupPath].deckCount += 1;
      groupsMap[groupPath].cardCount += count;

      return {
        id,
        name: item.name || id,
        group: groupName,
        groupPath,
        file,
        count,
        birthtime: Number(item.birthtime) || Number(item.mtime) || 0,
        mtime: Number(item.mtime) || 0
      };
    });

    return {
      groups: Object.values(groupsMap).sort((a, b) => (a.path === '' ? -1 : b.path === '' ? 1 : a.name.localeCompare(b.name, 'vi'))),
      decks
    };
  }

  async function loadDeckIndex() {
    try {
      if (window.DECK_INDEX && Array.isArray(window.DECK_INDEX.decks)) {
        globalDecks = window.DECK_INDEX.decks.map((d) => Object.assign({}, d, {
          groupPath: normalizeGroupPath(d.groupPath)
        }));
        globalGroups = Array.isArray(window.DECK_INDEX.groups)
          ? window.DECK_INDEX.groups.map((g) => Object.assign({}, g, {
              path: normalizeGroupPath(g.path)
            }))
          : normalizeLegacyList(globalDecks).groups;
      } else {
        const res = await fetch(`data/list.json?t=${Date.now()}`);
        if (!res.ok) throw new Error('Không tìm thấy decks_index.js hoặc data/list.json');
        const legacy = await res.json();
        const normalized = normalizeLegacyList(Array.isArray(legacy) ? legacy : []);
        globalDecks = normalized.decks;
        globalGroups = normalized.groups;
      }

      if (activeGroup !== '__ALL__' && !globalGroups.some((g) => g.path === activeGroup)) {
        activeGroup = '__ALL__';
        localStorage.setItem(STORAGE_KEYS.activeGroup, activeGroup);
      }

      renderGroupChips();
      handleSearchAndSort();
    } catch (_) {
      $('lobby-summary').textContent = 'Không tìm thấy chỉ mục bài học';
      $('deck-list').innerHTML = `
        <div class="col-span-full bg-[#1c1c1e] border border-red-500/40 rounded-2xl p-5 text-sm text-gray-300 text-center">
          <p class="text-red-400 font-bold mb-1">Chưa nạp được danh sách bài học</p>
          <p>Hãy chạy <code>python update_index.py</code> để tạo file <code>decks_index.js</code>.</p>
        </div>
      `;
    }
  }

  function renderGroupChips() {
    const bar = $('group-chips-bar');
    if (!bar) return;

    const totalCards = globalDecks.reduce((sum, d) => sum + (Number(d.count) || 0), 0);
    let html = `
      <button type="button" class="group-chip ${activeGroup === '__ALL__' ? 'active' : ''}" data-group="__ALL__" title="${globalDecks.length} bài • ${totalCards} thẻ">
        Tất cả (${globalDecks.length})
      </button>
    `;

    globalGroups.forEach((grp) => {
      const isActive = activeGroup === grp.path;
      html += `
        <button type="button" class="group-chip ${isActive ? 'active' : ''}" data-group="${escapeHtml(grp.path)}" title="${grp.deckCount} bài • ${grp.cardCount} thẻ">
          ${escapeHtml(grp.name)} (${grp.deckCount})
        </button>
      `;
    });

    bar.innerHTML = html;
    bar.querySelectorAll('.group-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        activeGroup = chip.dataset.group;
        localStorage.setItem(STORAGE_KEYS.activeGroup, activeGroup);
        renderGroupChips();
        handleSearchAndSort();
      });
    });
  }

  function updateLobbySummary() {
    const summaryEl = $('lobby-summary');
    if (!summaryEl) return;
    let totalCards = 0;
    let totalDue = 0;
    let totalMastered = 0;
    globalDecks.forEach((d) => {
      const st = getDeckStats(d);
      totalCards += st.total;
      totalDue += st.due;
      totalMastered += st.mastered;
    });
    summaryEl.textContent = `${globalDecks.length} bài • ${totalCards} từ • Thuộc ${totalMastered} • Ôn ${totalDue}`;
  }

  function sortDeckList(list, sortType) {
    const arr = list.slice();
    if (sortType === 'az') {
      arr.sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }));
    } else if (sortType === 'za') {
      arr.sort((a, b) => b.name.localeCompare(a.name, 'vi', { numeric: true }));
    } else if (sortType === 'date-added') {
      arr.sort((a, b) => (b.birthtime || 0) - (a.birthtime || 0));
    } else if (sortType === 'due') {
      arr.sort((a, b) => (b._stats.due - a._stats.due) || (a._stats.pct - b._stats.pct));
    } else if (sortType === 'progress') {
      arr.sort((a, b) => (a._stats.pct - b._stats.pct) || (b._stats.due - a._stats.due));
    } else {
      arr.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    }
    return arr;
  }

  function createDeckCardElement(deck, showGroupTag) {
    const st = deck._stats || getDeckStats(deck);
    const card = document.createElement('div');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.className = 'deck-card';
    if (deck.error) card.style.borderColor = 'rgba(248, 113, 113, 0.5)';

    const badges = [];
    if (deck.error) {
      badges.push('<span class="srs-badge srs-due">Lỗi JSON</span>');
    } else {
      if (st.due > 0) badges.push(`<span class="srs-badge srs-due">Cần ôn ${st.due}</span>`);
      if (st.learning > 0) badges.push(`<span class="srs-badge lv-2">Đang học ${st.learning}</span>`);
      if (st.newCount > 0) badges.push(`<span class="srs-badge lv-0">Mới ${st.newCount}</span>`);
      if (st.mastered > 0) badges.push(`<span class="srs-badge lv-5">Thuộc ${st.mastered}</span>`);
    }

    const groupHint = showGroupTag && deck.group
      ? `<span class="text-[11px] text-gray-500 font-medium">${escapeHtml(deck.group)}</span>`
      : '';

    const dateLabel = formatDateVi(deck.mtime);

    card.innerHTML = `
      <div class="flex justify-between items-start gap-2 w-full">
        <div class="min-w-0">
          <div class="text-lg font-bold text-gray-100 leading-snug break-words">${escapeHtml(deck.name)}</div>
          ${groupHint}
        </div>
        <span class="text-[#14d45e] text-sm font-bold shrink-0 mt-0.5">Học ➔</span>
      </div>
      <div class="flex flex-wrap gap-1.5 items-center w-full">${badges.join('')}</div>
      <div class="lv-dist-bar">${renderDistBarHtml(st.lv, st.total)}</div>
      <div class="flex justify-between items-center text-[11px] text-gray-500 w-full gap-2">
        <span>${st.total} từ • ${st.pct}% thuộc${dateLabel ? ` • ${dateLabel}` : ''}</span>
        ${deck.error ? '' : '<button type="button" class="btn-deck-words shrink-0">Xem từ</button>'}
      </div>
    `;

    const wordsBtn = card.querySelector('.btn-deck-words');
    if (wordsBtn) {
      wordsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openProgressScreen(deck.id, 'lobby');
      });
    }

    const openQuiz = () => {
      if (deck.error) {
        showToast('File JSON của bài này bị lỗi cú pháp, hãy kiểm tra lại!');
        return;
      }
      showQuiz(deck);
    };

    card.addEventListener('click', openQuiz);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openQuiz();
      }
    });

    return card;
  }

  function handleSearchAndSort() {
    updateLobbySummary();
    const query = ($('search-deck').value || '').toLowerCase().trim();
    const sortType = $('sort-deck').value;
    const container = $('deck-list');
    container.innerHTML = '';

    const enriched = globalDecks
      .filter((deck) => {
        if (activeGroup !== '__ALL__' && deck.groupPath !== activeGroup) return false;
        if (!query) return true;
        return deck.name.toLowerCase().includes(query) || (deck.group || '').toLowerCase().includes(query);
      })
      .map((deck) => Object.assign({}, deck, { _stats: getDeckStats(deck) }));

    if (enriched.length === 0) {
      container.innerHTML = '<p class="text-gray-500 text-center italic mt-6 col-span-full">Không tìm thấy bài học nào.</p>';
      return;
    }

    const showGroupedSections = activeGroup === '__ALL__' && globalGroups.length > 1 && sortType !== 'due' && sortType !== 'progress';

    if (showGroupedSections) {
      globalGroups.forEach((grp) => {
        const groupDecks = enriched.filter((d) => d.groupPath === grp.path);
        if (groupDecks.length === 0) return;
        const sortedGroupDecks = sortDeckList(groupDecks, sortType);
        const totalCardsInGrp = sortedGroupDecks.reduce((s, d) => s + d._stats.total, 0);
        const totalDueInGrp = sortedGroupDecks.reduce((s, d) => s + d._stats.due, 0);

        const header = document.createElement('div');
        header.className = 'group-section-title';
        header.innerHTML = `
          <span>📁 ${escapeHtml(grp.name)}</span>
          <span class="text-[11px] normal-case text-gray-500 shrink-0">${sortedGroupDecks.length} bài • ${totalCardsInGrp} từ${totalDueInGrp > 0 ? ` • Ôn ${totalDueInGrp}` : ''}</span>
        `;
        container.appendChild(header);

        sortedGroupDecks.forEach((deck) => {
          container.appendChild(createDeckCardElement(deck, false));
        });
      });
    } else {
      const sorted = sortDeckList(enriched, sortType);
      sorted.forEach((deck) => {
        container.appendChild(createDeckCardElement(deck, activeGroup === '__ALL__' && globalGroups.length > 1));
      });
    }
  }

  // ================= XEN KẼ TỪ ĐẾN HẠN THEO CÂY THƯ MỤC =================
  function isDeckInCrossScope(currentDeck, candidateDeck) {
    if (!currentDeck || !candidateDeck || candidateDeck.id === currentDeck.id || candidateDeck.error) {
      return false;
    }
    const curPath = normalizeGroupPath(currentDeck.groupPath);
    const candPath = normalizeGroupPath(candidateDeck.groupPath);
    // Thư mục Chung (gốc, path rỗng) là cấp cao nhất -> lấy tất cả các bài & thư mục con
    if (!curPath) return true;
    // Thư mục con -> chỉ lấy cùng thư mục hoặc thư mục con nhỏ hơn nằm bên trong nó
    return candPath === curPath || candPath.startsWith(`${curPath}/`);
  }

  async function collectCrossDeckDueCards(currentDeck, targetCount, token) {
    if (targetCount <= 0 || !currentDeck) return [];

    const nowSec = nowUnixSec();
    const scopedDecks = globalDecks.filter((d) => isDeckInCrossScope(currentDeck, d));
    if (scopedDecks.length === 0) return [];

    const candidates = [];
    scopedDecks.forEach((deck) => {
      const cardsMap = getDeckCardsMap(deck.id);
      Object.keys(cardsMap).forEach((cardKey) => {
        const entry = cardsMap[cardKey];
        const level = getCardLevel(entry);
        if (!entry || level === 0) return;
        const dueAt = entry[0] + entry[3] * DAY_SEC;
        if (nowSec >= dueAt) {
          candidates.push({
            deck,
            cardKey,
            level,
            hard: isCardHard(entry) ? 1 : 0,
            ease: entry[4] || DEFAULT_EASE,
            overdue: nowSec - dueAt
          });
        }
      });
    });

    if (candidates.length === 0) return [];

    // Ưu tiên từ Lv thấp, từ Khó, ease thấp và quá hạn lâu nhất
    candidates.sort((a, b) =>
      (a.level - b.level) ||
      (b.hard - a.hard) ||
      (a.ease - b.ease) ||
      (b.overdue - a.overdue)
    );

    const selected = [];
    const usedUids = new Set();
    const triedDecks = new Set();
    let fetchCount = 0;

    for (let i = 0; i < candidates.length && selected.length < targetCount; i += 1) {
      if (token !== sessionBuildToken) return [];
      const cand = candidates[i];
      const uid = makeCardUid(cand.deck.id, cand.cardKey);
      if (usedUids.has(uid)) continue;

      let deckCards = deckCardsCache.get(cand.deck.id);
      if (!deckCards) {
        if (triedDecks.has(cand.deck.id)) continue;
        if (fetchCount >= MAX_CROSS_DECK_FETCHES) continue;
        triedDecks.add(cand.deck.id);
        fetchCount += 1;
        try {
          deckCards = await fetchDeckCards(cand.deck);
        } catch (_) {
          continue;
        }
        if (token !== sessionBuildToken) return [];
      }

      const found = deckCards.find((c) => c.cardKey === cand.cardKey);
      if (!found) continue;

      usedUids.add(uid);
      selected.push({
        uid,
        deckId: cand.deck.id,
        deckName: cand.deck.name,
        cardKey: found.cardKey,
        hira_kata: found.hira_kata,
        kanji: found.kanji,
        meaning: found.meaning,
        isCross: true
      });
    }

    return selected;
  }

  function interleaveCrossCards(mainCards, crossCards) {
    if (crossCards.length === 0) return mainCards.slice();
    const queue = mainCards.slice();
    const slots = crossCards.length;
    const baseLen = queue.length;

    // Chèn rải đều trong vòng học thay vì dồn hết đầu hoặc cuối
    for (let i = 0; i < slots; i += 1) {
      const insertPos = Math.min(
        queue.length,
        Math.floor(((i + 1) * baseLen) / (slots + 1)) + i
      );
      queue.splice(insertPos, 0, crossCards[i]);
    }
    return queue;
  }

  // ================= NẠP BÀI HỌC & XỬ LÝ PHẦN QUIZ =================
  async function loadDeckForQuiz(deckMeta) {
    const token = sessionBuildToken;
    try {
      const list = await fetchDeckCards(deckMeta);
      if (token !== sessionBuildToken) return;
      if (list.length < 4) {
        $('q-hira').textContent = 'Cần ít nhất 4 thẻ trong bài!';
        return;
      }
      fullDeck = list.map((c) => ({
        uid: makeCardUid(deckMeta.id, c.cardKey),
        deckId: deckMeta.id,
        deckName: deckMeta.name,
        cardKey: c.cardKey,
        hira_kata: c.hira_kata,
        kanji: c.kanji,
        meaning: c.meaning,
        isCross: false
      }));
      await startSession();
    } catch (err) {
      if (token !== sessionBuildToken) return;
      const isFileProto = location.protocol === 'file:';
      $('q-hira').textContent = 'Lỗi tải bài học!';
      const kanjiEl = $('q-kanji');
      kanjiEl.classList.remove('hidden');
      kanjiEl.textContent = isFileProto
        ? 'Trình duyệt chặn đọc JSON khi mở file:// — hãy mở qua GitHub Pages hoặc Live Server.'
        : String(err.message || err);
    }
  }

  function shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function buildMainDeckQueue(limit) {
    const cardsMap = currentDeckMeta ? getDeckCardsMap(currentDeckMeta.id) : {};
    const nowSec = nowUnixSec();
    const mode = settings.studyMode || 'smart';

    if (mode === 'random') {
      return shuffleArray(fullDeck).slice(0, limit);
    }

    const dueCards = [];
    const newCards = [];
    const learningFuture = [];
    const masteredFuture = [];

    fullDeck.forEach((card) => {
      const entry = cardsMap[card.cardKey];
      const level = getCardLevel(entry);
      if (!entry || level === 0) {
        newCards.push(card);
      } else {
        const dueAt = entry[0] + entry[3] * DAY_SEC;
        if (nowSec >= dueAt) {
          dueCards.push({ card, overdue: nowSec - dueAt, ease: entry[4], level, hard: isCardHard(entry) ? 1 : 0 });
        } else if (level < MASTERED_LEVEL) {
          learningFuture.push({ card, dueAt, level });
        } else {
          masteredFuture.push({ card, dueAt, level });
        }
      }
    });

    dueCards.sort((a, b) => (a.level - b.level) || (b.hard - a.hard) || (a.ease - b.ease) || (b.overdue - a.overdue));
    learningFuture.sort((a, b) => (a.level - b.level) || (a.dueAt - b.dueAt));
    masteredFuture.sort((a, b) => (a.level - b.level) || (a.dueAt - b.dueAt));

    const dueSorted = dueCards.map((x) => x.card);
    const newShuffled = shuffleArray(newCards);
    const learningSorted = learningFuture.map((x) => x.card);
    const masteredSorted = masteredFuture.map((x) => x.card);

    if (mode === 'due-only') {
      if (dueSorted.length > 0) return dueSorted.slice(0, limit);
      showToast('Không có từ đến hạn — chuyển sang lộ trình SM-2.');
    } else if (mode === 'learning-only') {
      const dueLearning = dueCards.filter((x) => x.level < MASTERED_LEVEL).map((x) => x.card);
      const pool = dueLearning.concat(learningSorted);
      if (pool.length > 0) return pool.slice(0, limit);
      showToast('Chưa có từ đang học (Lv1–Lv3) — chuyển sang lộ trình SM-2.');
    } else if (mode === 'new-only') {
      if (newShuffled.length > 0) return newShuffled.slice(0, limit);
      showToast('Đã học hết từ mới — chuyển sang lộ trình SM-2.');
    } else if (mode === 'mastered-only') {
      const dueMastered = dueCards.filter((x) => x.level >= MASTERED_LEVEL).map((x) => x.card);
      const pool = dueMastered.concat(masteredSorted);
      if (pool.length > 0) return pool.slice(0, limit);
      showToast('Chưa có từ đã thuộc (Lv5–Lv10) — chuyển sang lộ trình SM-2.');
    }

    return dueSorted.concat(newShuffled, learningSorted, masteredSorted).slice(0, limit);
  }

  async function startSession() {
    if (fullDeck.length === 0 || !currentDeckMeta) return;
    const token = ++sessionBuildToken;

    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    isSessionFinished = false;
    $('quiz-card-box').classList.remove('hidden');
    $('quiz-card-box').scrollTop = 0;
    $('session-summary').classList.add('hidden');
    $('session-summary').classList.remove('flex');

    const limit = Math.max(4, Math.min(200, Number(settings.questionLimit) || 20));
    const mode = settings.studyMode || 'smart';
    const wantCross = mode === 'smart'
      ? Math.max(0, Math.min(10, Number(settings.crossDeckCount) || 0, Math.max(0, limit - 4)))
      : 0;

    let crossCards = [];
    if (wantCross > 0) {
      crossCards = await collectCrossDeckDueCards(currentDeckMeta, wantCross, token);
      if (token !== sessionBuildToken) return;
    }

    const mainLimit = Math.max(1, limit - crossCards.length);
    const mainCards = buildMainDeckQueue(mainLimit);
    flashcards = interleaveCrossCards(mainCards, crossCards);

    currentIndex = 0;
    totalInitialCards = flashcards.length;
    correctAnswersCount = 0;
    totalAttemptsInSession = 0;
    firstAttemptCorrectCount = 0;
    failedInSession = new Set();
    firstAttemptDone = new Set();

    renderQuestion();
  }

  function generateMultipleChoice(correctCard) {
    // Nếu là từ ôn xen kẽ, ưu tiên lấy đáp án nhiễu từ chính bài gốc của nó cho cùng chủ đề/ngôn ngữ
    let sourcePool = fullDeck;
    if (correctCard.isCross && deckCardsCache.has(correctCard.deckId)) {
      const originCards = deckCardsCache.get(correctCard.deckId);
      if (originCards && originCards.length >= 4) {
        sourcePool = originCards.map((c) => ({
          uid: makeCardUid(correctCard.deckId, c.cardKey),
          deckId: correctCard.deckId,
          deckName: correctCard.deckName,
          cardKey: c.cardKey,
          hira_kata: c.hira_kata,
          kanji: c.kanji,
          meaning: c.meaning,
          isCross: true
        }));
      }
    }

    const distractors = [];
    const usedMeanings = new Set([correctCard.meaning.toLowerCase()]);
    const usedUids = new Set([correctCard.uid]);

    const addFromPool = (pool) => {
      const shuffled = shuffleArray(pool);
      for (const candidate of shuffled) {
        if (usedUids.has(candidate.uid)) continue;
        const mKey = candidate.meaning.toLowerCase();
        if (!usedMeanings.has(mKey)) {
          distractors.push(candidate);
          usedMeanings.add(mKey);
          usedUids.add(candidate.uid);
        }
        if (distractors.length === 3) break;
      }
    };

    addFromPool(sourcePool);
    if (distractors.length < 3 && sourcePool !== fullDeck) {
      addFromPool(fullDeck);
    }
    if (distractors.length < 3) {
      const backup = shuffleArray(sourcePool.concat(fullDeck));
      for (const candidate of backup) {
        if (usedUids.has(candidate.uid)) continue;
        distractors.push(candidate);
        usedUids.add(candidate.uid);
        if (distractors.length === 3) break;
      }
    }

    return shuffleArray([correctCard].concat(distractors));
  }

  function updateQuizProgressBar() {
    const pct = totalInitialCards > 0 ? Math.min(100, (correctAnswersCount / totalInitialCards) * 100) : 0;
    $('progress-bar').style.width = `${pct}%`;
  }

  function updateCurrentQuizSrsBadge() {
    const currentCard = flashcards[currentIndex];
    const tagEl = $('q-srs-tag');
    if (!currentCard || !tagEl) return;

    const entry = getDeckCardsMap(currentCard.deckId)[currentCard.cardKey];
    const level = getCardLevel(entry);
    if (failedInSession.has(currentCard.uid)) {
      tagEl.className = `srs-badge lv-${level} shrink-0`;
      tagEl.textContent = `Lặp lại • Lv${level}`;
      return;
    }

    const label = getLevelLabelShort(entry);
    const hardSuffix = isCardHard(entry) ? ' • Khó' : '';
    tagEl.className = `srs-badge lv-${level} shrink-0`;
    tagEl.textContent = `${label}${hardSuffix}`;
  }

  function bindOptionInteraction(btn, opt, currentCard) {
    const cardBoxEl = $('quiz-card-box');
    let ptrStartX = 0;
    let ptrStartY = 0;
    let ptrStartScrollTop = 0;
    let ptrStartTime = 0;
    let ptrMoved = false;
    let ptrActive = false;

    btn.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (!t) return;
      ptrStartX = t.clientX;
      ptrStartY = t.clientY;
      ptrStartScrollTop = cardBoxEl ? cardBoxEl.scrollTop : 0;
      ptrStartTime = Date.now();
      ptrMoved = false;
    }, { passive: true });

    btn.addEventListener('touchmove', (e) => {
      const t = e.touches && e.touches[0];
      if (!t) return;
      const dist = Math.hypot(t.clientX - ptrStartX, t.clientY - ptrStartY);
      const scrollDelta = cardBoxEl ? Math.abs(cardBoxEl.scrollTop - ptrStartScrollTop) : 0;
      if (dist > 10 || scrollDelta > 4) {
        ptrMoved = true;
      }
    }, { passive: true });

    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      ptrActive = true;
      ptrMoved = false;
      ptrStartX = e.clientX;
      ptrStartY = e.clientY;
      ptrStartScrollTop = cardBoxEl ? cardBoxEl.scrollTop : 0;
      ptrStartTime = Date.now();
    });

    btn.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' || !ptrActive) return;
      const dist = Math.hypot(e.clientX - ptrStartX, e.clientY - ptrStartY);
      const scrollDelta = cardBoxEl ? Math.abs(cardBoxEl.scrollTop - ptrStartScrollTop) : 0;
      if (dist > 10 || scrollDelta > 4) {
        ptrMoved = true;
      }
    });

    btn.addEventListener('pointercancel', () => {
      ptrMoved = true;
      ptrActive = false;
    });

    btn.addEventListener('pointerup', () => {
      ptrActive = false;
    });

    btn.addEventListener('click', (e) => {
      // e.detail === 0 là thao tác từ bàn phím (1–4 / Enter / Space)
      if (e.detail > 0) {
        const scrollDelta = cardBoxEl ? Math.abs(cardBoxEl.scrollTop - ptrStartScrollTop) : 0;
        const scrolledDuringPress = ptrStartTime > 0 && lastQuizScrollTime >= ptrStartTime;
        if (ptrMoved || scrollDelta > 4 || scrolledDuringPress) {
          ptrMoved = false;
          return;
        }
      }
      ptrMoved = false;

      if (!isAnswered) {
        handleAnswer(btn, opt, currentCard);
      } else if (btn.classList.contains('is-next-trigger')) {
        goToNextQuestion();
      }
    });
  }

  function renderQuestion() {
    if (flashcards.length === 0) return;
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    isAnswered = false;
    $('quiz-card-box').scrollTop = 0;

    const currentCard = flashcards[currentIndex];
    $('current-deck-name').textContent = `◯ ${currentCard.deckName}`;
    $('q-cross-tag').classList.toggle('hidden', !currentCard.isCross);

    $('q-hira').textContent = currentCard.hira_kata || currentCard.kanji || '...';

    const kanjiEl = $('q-kanji');
    if (currentCard.kanji) {
      kanjiEl.textContent = currentCard.kanji;
      kanjiEl.classList.remove('hidden');
    } else {
      kanjiEl.textContent = '';
      kanjiEl.classList.add('hidden');
    }

    updateCurrentQuizSrsBadge();

    $('card-counter').textContent = String(Math.min(correctAnswersCount + 1, totalInitialCards));
    $('card-total').textContent = String(totalInitialCards);
    updateQuizProgressBar();

    const container = $('options-container');
    container.innerHTML = '';
    const options = generateMultipleChoice(currentCard);

    options.forEach((opt, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'option-btn w-full text-left bg-[#1c1c1e] border border-[#3a3a3c] hover:border-gray-500 flex items-center cursor-pointer';
      btn.dataset.uid = opt.uid;
      btn.dataset.cardKey = opt.cardKey;
      btn.dataset.optIndex = String(index + 1);
      btn.innerHTML = `
        <div class="icon rounded-full bg-[#2c3238] flex items-center justify-center font-bold text-gray-300 shrink-0 transition-colors">${index + 1}</div>
        <span class="meaning-text whitespace-pre-wrap break-words">${escapeHtml(opt.meaning)}</span>
      `;
      bindOptionInteraction(btn, opt, currentCard);
      container.appendChild(btn);
    });

    if (settings.autoQ) {
      const delayMs = Math.max(0, Number(settings.delay) || 0) * 1000;
      audioTimeoutId = setTimeout(() => {
        audioTimeoutId = null;
        if (!isSessionFinished) playQuestionAudio();
      }, delayMs);
    }
  }

  function handleAnswer(clickedBtn, selectedOpt, currentCard) {
    if (isAnswered || isSessionFinished) return;
    isAnswered = true;
    clearQuizTimers();

    const isCorrect = String(selectedOpt.uid) === String(currentCard.uid);
    const isFirstTry = !firstAttemptDone.has(currentCard.uid);
    const isRetry = failedInSession.has(currentCard.uid);

    totalAttemptsInSession += 1;
    if (isFirstTry) {
      firstAttemptDone.add(currentCard.uid);
      if (isCorrect) firstAttemptCorrectCount += 1;
    }

    // Không dùng btn.disabled = true để vẫn cuộn dọc mượt từ bất kỳ đáp án nào
    let correctOptionNum = '';
    const allBtns = document.querySelectorAll('.option-btn');
    allBtns.forEach((btn) => {
      btn.classList.add('is-locked');
      if (String(btn.dataset.uid) === String(currentCard.uid)) {
        btn.classList.add('correct', 'is-next-trigger');
        btn.setAttribute('aria-disabled', 'false');
        btn.setAttribute('title', 'Chạm / bấm để sang câu tiếp');
        correctOptionNum = btn.dataset.optIndex || '';
      } else {
        btn.setAttribute('aria-disabled', 'true');
      }
    });

    if (isCorrect) {
      clickedBtn.classList.add('correct');
      correctAnswersCount += 1;

      const updated = recordSrsReview(currentCard.deckId, currentCard.cardKey, true, isRetry);
      const lvText = getLevelLabelShort(updated);
      const hardNote = isCardHard(updated) ? ' (Khó)' : '';
      showAnswerOverlay(
        true,
        isRetry ? 'Đã sửa đúng!' : 'Chính xác!',
        `${lvText}${hardNote} • Ôn sau ${formatIntervalLabel(updated[3])}`
      );
    } else {
      clickedBtn.classList.add('wrong');
      failedInSession.add(currentCard.uid);
      flashcards.push(currentCard);

      const hintPrefix = correctOptionNum ? `Đáp án số ${correctOptionNum}` : 'Xem đáp án xanh';
      const updated = recordSrsReview(currentCard.deckId, currentCard.cardKey, false, false);
      const hardNote = isCardHard(updated) ? ' (Khó)' : '';
      showAnswerOverlay(
        false,
        'Chưa đúng!',
        `${hintPrefix} • Về Lv${getCardLevel(updated)}${hardNote}, lặp lại cuối vòng`
      );
    }

    updateCurrentQuizSrsBadge();
    updateQuizProgressBar();

    if (settings.autoAns) {
      playCustomAudio(currentCard.meaning.replace(/\n+/g, ', '), true);
    }

    if (settings.autoNext) {
      const waitMs = Math.max(500, (Number(settings.autoNextDelay) || 1.5) * 1000);
      autoNextTimeoutId = setTimeout(() => {
        autoNextTimeoutId = null;
        goToNextQuestion();
      }, waitMs);
    }
  }

  function showSessionSummary() {
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();
    isSessionFinished = true;

    const accuracy = totalInitialCards > 0
      ? Math.round((firstAttemptCorrectCount / totalInitialCards) * 100)
      : 0;
    const stats = currentDeckMeta
      ? getDeckStats(Object.assign({}, currentDeckMeta, { count: fullDeck.length }))
      : { due: 0, newCount: 0 };

    $('summary-accuracy').textContent = `${accuracy}%`;
    $('summary-reviewed').textContent = String(totalAttemptsInSession);
    $('summary-due-left').textContent = String(stats.due);
    $('summary-new-left').textContent = String(stats.newCount);

    $('quiz-card-box').classList.add('hidden');
    $('session-summary').classList.remove('hidden');
    $('session-summary').classList.add('flex');

    scheduleAutoSync(400);
  }

  function goToNextQuestion() {
    clearQuizTimers();
    if (currentIndex < flashcards.length - 1) {
      currentIndex += 1;
      renderQuestion();
    } else {
      showSessionSummary();
    }
  }

  // ================= HỆ THỐNG GIỌNG ĐỌC (TTS) =================
  function getVoiceStableKey(voice) {
    return `sys:${voice.voiceURI || `${voice.name}|${voice.lang}`}`;
  }

  function scoreJaVoice(voice) {
    const n = voice.name.toLowerCase();
    if (n.includes('siri') && n.includes('2')) return 100;
    if (n.includes('siri')) return 90;
    if (n.includes('otoya') && (n.includes('nâng cao') || n.includes('premium') || n.includes('enhanced'))) return 80;
    if (n.includes('otoya')) return 70;
    if (n.includes('google')) return 50;
    if (n.includes('kyoko')) return 10;
    return 20;
  }

  function loadDynamicVoices() {
    const voiceSelect = $('set-voice');
    if (!voiceSelect || !('speechSynthesis' in window)) return;

    availableVoices = window.speechSynthesis.getVoices() || [];
    const desiredVoice = settings.voice || 'api-ja';
    voiceSelect.innerHTML = '';

    const optGroupCloud = document.createElement('optgroup');
    optGroupCloud.label = '☁️ Giọng Đám Mây (Chuẩn nhất)';
    [
      ['api-ja', '⭐ Google Mạng - Tiếng Nhật'],
      ['api-en', '⭐ Google Mạng - Tiếng Anh'],
      ['api-zh-CN', '⭐ Google Mạng - Tiếng Trung'],
      ['api-vi', '⭐ Google Mạng - Tiếng Việt']
    ].forEach(([val, text]) => {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      optGroupCloud.appendChild(opt);
    });
    voiceSelect.appendChild(optGroupCloud);

    if (availableVoices.length > 0) {
      const groups = {
        ja: { label: '🇯🇵 Tiếng Nhật (Hệ thống)', voices: [] },
        en: { label: '🇺🇸 Tiếng Anh (Hệ thống)', voices: [] },
        zh: { label: '🇨🇳 Tiếng Trung (Hệ thống)', voices: [] },
        vi: { label: '🇻🇳 Tiếng Việt (Hệ thống)', voices: [] }
      };

      availableVoices.forEach((voice) => {
        const lang = (voice.lang || '').toLowerCase();
        let cat = null;
        if (lang.includes('ja')) cat = 'ja';
        else if (lang.includes('en')) cat = 'en';
        else if (lang.includes('zh')) cat = 'zh';
        else if (lang.includes('vi')) cat = 'vi';
        if (!cat) return;

        const nameLow = voice.name.toLowerCase();
        let marker = '';
        if (nameLow.includes('siri')) marker = '🍎 ';
        else if (nameLow.includes('otoya') || nameLow.includes('premium') || nameLow.includes('enhanced') || nameLow.includes('nâng cao')) marker = '🔥 ';
        else if (nameLow.includes('google')) marker = '⭐ ';

        groups[cat].voices.push({
          key: getVoiceStableKey(voice),
          label: `${marker}${voice.name} (${voice.lang})`,
          score: cat === 'ja' ? scoreJaVoice(voice) : 0
        });
      });

      ['ja', 'en', 'zh', 'vi'].forEach((cat) => {
        if (groups[cat].voices.length === 0) return;
        groups[cat].voices.sort((a, b) => b.score - a.score);
        const og = document.createElement('optgroup');
        og.label = groups[cat].label;
        groups[cat].voices.forEach((v) => {
          const opt = document.createElement('option');
          opt.value = v.key;
          opt.textContent = v.label;
          og.appendChild(opt);
        });
        voiceSelect.appendChild(og);
      });
    }

    const exists = Array.from(voiceSelect.options).some((opt) => opt.value === desiredVoice);
    voiceSelect.value = exists ? desiredVoice : 'api-ja';
  }

  function splitTextForTts(text, maxLen = 160) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    if (cleaned.length <= maxLen) return [cleaned];

    const chunks = [];
    const parts = cleaned.split(/(?<=[,.;!?、。！？])\s*/);
    let current = '';

    parts.forEach((part) => {
      if (!part) return;
      if ((current + ' ' + part).trim().length <= maxLen) {
        current = (current + ' ' + part).trim();
      } else {
        if (current) chunks.push(current);
        if (part.length <= maxLen) {
          current = part;
        } else {
          for (let i = 0; i < part.length; i += maxLen) {
            chunks.push(part.slice(i, i + maxLen));
          }
          current = '';
        }
      }
    });
    if (current) chunks.push(current);
    return chunks;
  }

  function speakSystemFallback(text, langCode, token) {
    if (token !== audioRequestToken || !('speechSynthesis' in window)) return;
    const utterance = new SpeechSynthesisUtterance(text);
    const shortLang = langCode.split('-')[0].toLowerCase();
    const match = availableVoices.find((v) => v.lang.toLowerCase().startsWith(shortLang));
    if (match) utterance.voice = match;
    utterance.lang = langCode;
    window.speechSynthesis.speak(utterance);
  }

  function playCloudAudio(text, langCode, token) {
    const chunks = splitTextForTts(text, 160);
    if (chunks.length === 0) return;

    let idx = 0;
    let fellBack = false;

    const triggerFallback = () => {
      if (fellBack || token !== audioRequestToken) return;
      fellBack = true;
      cloudAudio.onerror = null;
      cloudAudio.onended = null;
      speakSystemFallback(text, langCode, token);
    };

    const playNextChunk = () => {
      if (token !== audioRequestToken || idx >= chunks.length) return;
      const chunk = chunks[idx];
      idx += 1;
      const url = `https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8&tl=${encodeURIComponent(langCode)}&q=${encodeURIComponent(chunk)}`;

      cloudAudio.onerror = triggerFallback;
      cloudAudio.onended = () => {
        if (token !== audioRequestToken) return;
        playNextChunk();
      };

      cloudAudio.src = url;
      cloudAudio.play().catch((err) => {
        if (token !== audioRequestToken) return;
        if (err && err.name === 'AbortError') return;
        triggerFallback();
      });
    };

    playNextChunk();
  }

  function playCustomAudio(text, isAnswer = false) {
    if (!text) return;
    stopAllAudio();
    const token = audioRequestToken;

    if (isAnswer) {
      playCloudAudio(text, 'vi', token);
      return;
    }

    const selected = settings.voice || 'api-ja';
    if (selected.startsWith('api-')) {
      playCloudAudio(text, selected.slice(4), token);
    } else if (selected.startsWith('sys:')) {
      const voice = availableVoices.find((v) => getVoiceStableKey(v) === selected);
      if (voice && 'speechSynthesis' in window) {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.voice = voice;
        window.speechSynthesis.speak(utterance);
      } else {
        playCloudAudio(text, 'ja', token);
      }
    } else {
      playCloudAudio(text, 'ja', token);
    }
  }

  function playQuestionAudio() {
    const currentCard = flashcards[currentIndex];
    if (!currentCard) return;
    playCustomAudio(currentCard.hira_kata || currentCard.kanji, false);
  }
  window.playQuestionAudio = playQuestionAudio;

  // ================= SETTINGS UI & TYPOGRAPHY =================
  function applyTypographySettings() {
    const root = document.documentElement;
    const applyOrClear = (cssVar, val, suffix = '') => {
      if (val === null || val === undefined || val === '') root.style.removeProperty(cssVar);
      else root.style.setProperty(cssVar, `${val}${suffix}`);
    };

    applyOrClear('--fs-hira', settings.fsHira, 'px');
    applyOrClear('--ff-hira', settings.ffHira);
    applyOrClear('--fw-hira', settings.fwHira);
    applyOrClear('--fs-kanji', settings.fsKanji, 'px');
    applyOrClear('--ff-kanji', settings.ffKanji);
    applyOrClear('--fw-kanji', settings.fwKanji);
    applyOrClear('--fs-mean', settings.fsMean, 'px');
    applyOrClear('--ff-mean', settings.ffMean);

    $('fs-hira-val').textContent = settings.fsHira ? `${settings.fsHira}px` : 'Mặc định';
    $('fs-kanji-val').textContent = settings.fsKanji ? `${settings.fsKanji}px` : 'Mặc định';
    $('fs-mean-val').textContent = settings.fsMean ? `${settings.fsMean}px` : 'Mặc định';

    if (settings.fsHira) $('fs-hira').value = settings.fsHira;
    if (settings.fsKanji) $('fs-kanji').value = settings.fsKanji;
    if (settings.fsMean) $('fs-mean').value = settings.fsMean;
    $('ff-hira').value = settings.ffHira || 'sans-serif';
    $('fw-hira').value = settings.fwHira || 'bold';
    $('ff-kanji').value = settings.ffKanji || 'sans-serif';
    $('fw-kanji').value = settings.fwKanji || 'normal';
    $('ff-mean').value = settings.ffMean || 'sans-serif';
  }

  function populateSettingsUI() {
    $('set-question-limit').value = settings.questionLimit;
    $('set-study-mode').value = settings.studyMode;
    $('set-cross-deck-count').value = settings.crossDeckCount;
    $('set-auto-next').checked = Boolean(settings.autoNext);
    $('set-auto-next-delay').value = settings.autoNextDelay;
    $('auto-next-delay-val').textContent = `${settings.autoNextDelay}s`;
    $('set-auto-q').checked = Boolean(settings.autoQ);
    $('set-delay').value = settings.delay;
    $('delay-val').textContent = `${settings.delay}s`;
    $('set-auto-ans').checked = Boolean(settings.autoAns);
    $('set-sync-url').value = settings.syncUrl || '';
    $('set-sync-token').value = settings.syncToken || '';
    $('set-auto-sync').checked = Boolean(settings.autoSync);

    applyTypographySettings();
    loadDynamicVoices();
    updateStorageUsageUI();
    updateResetDeckButtonState();
  }

  function openSettings() {
    if (settingsCloseTimer) {
      clearTimeout(settingsCloseTimer);
      settingsCloseTimer = null;
    }
    const modal = $('settings-modal');
    const content = $('settings-content');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => content.classList.add('open'));
    });
    updateStorageUsageUI();
  }

  function closeSettings() {
    const modal = $('settings-modal');
    const content = $('settings-content');
    content.classList.remove('open');
    if (settingsCloseTimer) clearTimeout(settingsCloseTimer);
    settingsCloseTimer = setTimeout(() => {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
      settingsCloseTimer = null;
    }, 280);
  }

  // ================= IMPORT MODAL (QUIZLET ++/** | KNOWT 808/\n\n | TÙY CHỌN) =================
  let parsedImportData = [];

  function openImport() {
    $('import-modal').classList.remove('hidden');
    $('import-modal').classList.add('flex');
    updateImportModeUI();
  }

  function closeImport() {
    $('import-modal').classList.add('hidden');
    $('import-modal').classList.remove('flex');
    $('import-textarea').value = '';
    renderImportPreview();
  }

  function getTermDefMode() {
    const checked = document.querySelector('input[name="term_def"]:checked');
    return checked ? checked.value : 'quizz';
  }

  // Giải mã ký tự thoát người dùng gõ trong ô Tùy chỉnh (\n, \n\n, \t, \r, \\)
  function decodeEscapes(raw) {
    return String(raw ?? '').replace(/\\r\\n|\\([\\ntr])/g, (match, ch) => {
      if (match === '\\r\\n') return '\n';
      if (ch === 'n' || ch === 'r') return '\n';
      if (ch === 't') return '\t';
      return '\\';
    });
  }

  function getDelimiter(name, customId) {
    const checked = document.querySelector(`input[name="${name}"]:checked`);
    const selected = checked ? checked.value : (name === 'term_def' ? 'tab' : 'newline');
    if (selected === 'tab') return '\t';
    if (selected === 'comma') return ',';
    if (selected === 'newline') return '\n';
    if (selected === 'semicolon') return ';';
    if (selected === 'custom') return decodeEscapes($(customId).value);
    return '';
  }

  function updateImportModeUI() {
    const mode = getTermDefMode();
    const isPreset = mode === 'quizz' || mode === 'knowt';
    const cardSepGroup = $('card-sep-group');
    const hint = $('quizz-mode-hint');
    const textarea = $('import-textarea');

    if (cardSepGroup) {
      cardSepGroup.classList.toggle('opacity-40', isPreset);
      cardSepGroup.classList.toggle('pointer-events-none', isPreset);
    }

    if (hint) {
      if (mode === 'quizz') {
        hint.textContent = 'Quizlet: Hira/Kata xuống dòng Kanji (lặp 2 lần nếu không có kanji tự lọc gọn) ++ nghĩa & giải thích kanji ** (dính liền hoặc xuống dòng đều được, thẻ cuối không cần **).';
      } else if (mode === 'knowt') {
        hint.textContent = 'Knowt: Khớp đúng mẫu 808 tách Từ–Nghĩa và dòng trống (\\n\\n) tách giữa các thẻ như trên Knowt.';
      } else {
        hint.textContent = 'Chế độ tự tách: Hỗ trợ 2 dòng Hira/Kanji hoặc dạng "hira (kanji)". Trong ô Tùy chỉnh gõ được \\n, \\n\\n, \\t.';
      }
      hint.classList.remove('hidden');
    }

    if (textarea) {
      if (mode === 'quizz') {
        textarea.placeholder = 'こんや\n今夜 ++ Tối nay\n今 : kim (bây giờ)\n夜 : dạ (buổi tối) **テレビ\nテレビ ++ Tivi';
      } else if (mode === 'knowt') {
        textarea.placeholder = 'かじ\n火事808hỏa hoạn, cháy nhà\n火:hỏa(lửa)\n事:sự(việc)\n\nじこ\n事故808tai nạn, sự cố\n事:sự(việc)\n故:cố(tai nạn)';
      } else {
        textarea.placeholder = 'たべる (食べる)\tăn\nのむ (飲む)\tuống';
      }
    }
  }

  function splitParenTerm(termRaw) {
    const match = termRaw.match(/^([^\(（]*?)\s*[\(（]([^\)）]+)[\)）]\s*$/);
    if (match) {
      const hira = match[1].trim();
      const kanji = match[2].trim();
      return { hira, kanji: kanji === hira ? '' : kanji };
    }
    return { hira: termRaw, kanji: '' };
  }

  // Hỗ trợ từ 2 dòng (Hira \n Kanji), từ không có Kanji lặp 2 lần, và dạng "hira (kanji)"
  function splitTermHiraKanji(termRaw) {
    const lines = String(termRaw || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0) return { hira: '', kanji: '' };
    if (lines.length === 1) return splitParenTerm(lines[0]);

    const hira = lines[0];
    const kanjiRaw = lines.slice(1).join(' ');
    return {
      hira,
      kanji: kanjiRaw === hira ? '' : kanjiRaw
    };
  }

  function cleanMeaningText(raw) {
    return String(raw || '')
      .split('\n')
      .map((line) => line.trim())
      .join('\n')
      .trim();
  }

  function splitByCardDelimiter(text, cardSep) {
    if (!cardSep) return [];
    // \n\n hoặc nhiều dòng xuống dòng -> chịu được dòng trống có lẫn dấu cách/tab
    if (/^\n{2,}$/.test(cardSep)) return text.split(/\n[ \t]*\n+/);
    if (cardSep === '\n') return text.split(/\n+/);
    return text.split(cardSep);
  }

  function parseDelimitedCards(text, termDefSep, cardSep) {
    const cards = [];
    let skipped = 0;
    const rawCards = splitByCardDelimiter(text, cardSep);

    rawCards.forEach((raw) => {
      const cleanedRaw = raw.trim();
      if (!cleanedRaw) return;

      const sepIdx = cleanedRaw.indexOf(termDefSep);
      if (sepIdx === -1) {
        skipped += 1;
        return;
      }

      const termRaw = cleanedRaw.slice(0, sepIdx);
      const meaningRaw = cleanedRaw.slice(sepIdx + termDefSep.length);
      const { hira, kanji } = splitTermHiraKanji(termRaw);
      const meaning = cleanMeaningText(meaningRaw);

      if (!hira || !meaning) {
        skipped += 1;
        return;
      }

      cards.push({
        id: cards.length + 1,
        hira_kata: hira,
        kanji,
        meaning
      });
    });

    return { cards, skipped };
  }

  function renderImportPreview() {
    updateImportModeUI();
    const text = $('import-textarea').value
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/[\u200B\uFEFF]/g, '');
    const mode = getTermDefMode();
    const previewBox = $('import-preview-box');
    const previewCount = $('preview-count');

    if (!text.trim()) {
      previewBox.innerHTML = '<p class="text-gray-500 text-sm">Không có nội dung để xem trước</p>';
      previewCount.textContent = '0 thẻ';
      parsedImportData = [];
      return;
    }

    let termDefSep = '';
    let cardSep = '';

    if (mode === 'quizz') {
      termDefSep = '++';
      cardSep = '**';
    } else if (mode === 'knowt') {
      termDefSep = '808';
      cardSep = '\n\n';
    } else {
      termDefSep = getDelimiter('term_def', 'custom-term-def');
      cardSep = getDelimiter('card_sep', 'custom-card-sep');
    }

    if (!termDefSep) {
      parsedImportData = [];
      previewBox.innerHTML = '<p class="text-amber-300 text-sm">Hãy nhập ký tự tách Từ – Nghĩa vào ô Tùy chỉnh (vd: 808, ++, \\t).</p>';
      previewCount.textContent = '0 thẻ';
      return;
    }

    if (!cardSep) {
      parsedImportData = [];
      previewBox.innerHTML = '<p class="text-amber-300 text-sm">Hãy nhập ký tự tách giữa các thẻ vào ô Tùy chỉnh (vd: \\n\\n, **, //).</p>';
      previewCount.textContent = '0 thẻ';
      return;
    }

    const { cards, skipped } = parseDelimitedCards(text, termDefSep, cardSep);
    parsedImportData = cards;

    const shownCards = parsedImportData.slice(0, IMPORT_PREVIEW_LIMIT);
    let html = '';
    shownCards.forEach((card) => {
      html += `
        <div class="flex border-b border-[#2a2c41] pb-2 mb-2">
          <div class="w-1/2 pr-2 border-r border-[#2a2c41] break-words">
            <div class="font-bold text-[#3ca3f0]">${escapeHtml(card.hira_kata)}</div>
            ${card.kanji ? `<div class="text-gray-300 text-xs mt-0.5">${escapeHtml(card.kanji)}</div>` : ''}
          </div>
          <div class="w-1/2 pl-2 text-orange-400 text-sm whitespace-pre-wrap break-words">${escapeHtml(card.meaning)}</div>
        </div>
      `;
    });

    if (parsedImportData.length > IMPORT_PREVIEW_LIMIT) {
      html += `<p class="text-[11px] text-gray-400 text-center pt-1">Đang xem trước ${IMPORT_PREVIEW_LIMIT}/${parsedImportData.length} thẻ (file JSON vẫn lưu đầy đủ ${parsedImportData.length} thẻ).</p>`;
    }

    previewBox.innerHTML = html || '<p class="text-red-400 text-sm">Không phân tích được thẻ nào. Kiểm tra lại chế độ hoặc ký tự tách.</p>';
    previewCount.textContent = skipped > 0
      ? `${parsedImportData.length} thẻ (bỏ qua ${skipped} đoạn thiếu "${termDefSep}")`
      : `${parsedImportData.length} thẻ`;
  }

  async function saveImportJson() {
    if (parsedImportData.length === 0) {
      showToast('Chưa có thẻ hợp lệ nào để lưu.');
      return;
    }
    if (parsedImportData.length < 4) {
      showToast('Lưu ý: Bài học cần tối thiểu 4 thẻ để làm trắc nghiệm!', 3200);
    }

    let fileName = ($('import-filename').value || '').trim() || 'bai_moi';
    if (!fileName.toLowerCase().endsWith('.json')) fileName += '.json';
    const jsonString = JSON.stringify(parsedImportData, null, 2);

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
        const blob = new Blob([jsonString], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      showToast(`Đã lưu ${fileName} (${parsedImportData.length} thẻ)`);
      closeImport();
    } catch (err) {
      if (err && err.name !== 'AbortError') showToast('Không thể lưu file: ' + err.message);
    }
  }

  // ================= GẮN SỰ KIỆN =================
  function bindEvents() {
    // Điều hướng chính
    $('btn-exit').addEventListener('click', showLobby);
    $('btn-back-lobby').addEventListener('click', showLobby);
    $('btn-next-round').addEventListener('click', startSession);
    $('btn-manual-next').addEventListener('click', goToNextQuestion);
    $('btn-audio-top').addEventListener('click', playQuestionAudio);

    // Ghi nhận thời điểm cuộn khung quiz để chống bấm nhầm khi đang kéo xem đáp án dài
    $('quiz-card-box').addEventListener('scroll', () => {
      lastQuizScrollTime = Date.now();
    }, { passive: true });

    // Modal hướng dẫn Level & Cơ chế lặp lại
    $('btn-open-guide-lobby').addEventListener('click', openGuideModal);
    $('btn-open-guide-progress').addEventListener('click', openGuideModal);
    $('btn-open-guide-settings').addEventListener('click', openGuideModal);
    $('btn-close-guide').addEventListener('click', closeGuideModal);
    $('btn-close-guide-bottom').addEventListener('click', closeGuideModal);
    $('lv-guide-modal').addEventListener('click', (e) => {
      if (e.target === $('lv-guide-modal')) closeGuideModal();
    });

    // Mở trang Tiến độ từ vựng
    $('btn-open-progress').addEventListener('click', () => openProgressScreen(null, 'lobby'));
    $('btn-open-deck-progress').addEventListener('click', () => {
      const fromQuiz = !quizScreen.classList.contains('hidden');
      closeSettings();
      openProgressScreen(fromQuiz && currentDeckMeta ? currentDeckMeta.id : null, fromQuiz ? 'quiz' : 'lobby');
    });
    $('btn-progress-back').addEventListener('click', closeProgressScreen);

    // Sync buttons
    $('sync-status-btn').addEventListener('click', () => syncWithCloud({ forceFull: true, showToastMsg: true }));
    $('progress-sync-btn').addEventListener('click', () => syncWithCloud({ forceFull: true, showToastMsg: true }));

    // Lobby search & sort
    $('search-deck').addEventListener('input', handleSearchAndSort);
    $('sort-deck').addEventListener('change', handleSearchAndSort);

    // Progress controls
    $('progress-deck-select').addEventListener('change', (e) => {
      progressSelectedDeckId = e.target.value;
      progressRenderLimit = PROGRESS_PAGE_STEP;
      $('progress-list-scroll').scrollTop = 0;
      loadProgressDeckData(progressSelectedDeckId);
    });
    $('progress-sort-select').addEventListener('change', (e) => {
      progressSortMode = e.target.value;
      progressRenderLimit = PROGRESS_PAGE_STEP;
      renderProgressView();
    });
    $('progress-search').addEventListener('input', (e) => {
      const hasVal = e.target.value.length > 0;
      $('progress-clear-search').classList.toggle('hidden', !hasVal);
      progressRenderLimit = PROGRESS_PAGE_STEP;
      renderProgressView();
    });
    $('progress-clear-search').addEventListener('click', () => {
      $('progress-search').value = '';
      $('progress-clear-search').classList.add('hidden');
      progressRenderLimit = PROGRESS_PAGE_STEP;
      renderProgressView();
    });
    $('progress-level-chips').addEventListener('click', (e) => {
      const chip = e.target.closest('.group-chip');
      if (!chip || !chip.dataset.filter) return;
      progressActiveFilter = chip.dataset.filter;
      progressRenderLimit = PROGRESS_PAGE_STEP;
      $('progress-list-scroll').scrollTop = 0;
      renderProgressView();
    });
    $('btn-progress-load-more').addEventListener('click', () => {
      progressRenderLimit += PROGRESS_PAGE_STEP;
      renderProgressView();
    });

    // Event delegation cho nút loa & 3 nút chỉnh nhanh (Đã thuộc / Lv1 / Từ mới)
    $('progress-list-container').addEventListener('click', (e) => {
      const audioBtn = e.target.closest('.btn-word-audio');
      if (audioBtn) {
        unlockAudioOnce();
        playCustomAudio(audioBtn.dataset.speak || '', false);
        return;
      }
      const actionBtn = e.target.closest('[data-set-lv]');
      if (!actionBtn) return;
      const cardEl = actionBtn.closest('.word-progress-card');
      if (!cardEl) return;

      const deckId = cardEl.dataset.deckId;
      const cardKey = cardEl.dataset.cardKey;
      const targetLv = normalizeLevelNum(actionBtn.dataset.setLv);
      setManualCardLevel(deckId, cardKey, targetLv);
      renderProgressView();

      const msg = targetLv >= 5
        ? 'Đã đặt: Đã thuộc (Lv5)'
        : targetLv === 1
          ? 'Đã đặt: Đang học Lv1 (Khó)'
          : 'Đã đặt: Từ mới (Lv0)';
      showToast(msg, 1400);
    });

    // Settings modal
    $('btn-settings-lobby').addEventListener('click', openSettings);
    $('btn-settings-quiz').addEventListener('click', openSettings);
    $('btn-close-settings').addEventListener('click', closeSettings);
    $('settings-modal').addEventListener('click', (e) => {
      if (e.target === $('settings-modal')) closeSettings();
    });

    // Settings controls
    $('set-question-limit').addEventListener('change', (e) => {
      const val = Math.max(4, Math.min(200, parseInt(e.target.value, 10) || 20));
      settings.questionLimit = val;
      e.target.value = val;
      saveSettings();
    });
    $('set-study-mode').addEventListener('change', (e) => {
      settings.studyMode = e.target.value;
      saveSettings();
    });
    $('set-cross-deck-count').addEventListener('change', (e) => {
      const val = Math.max(0, Math.min(10, parseInt(e.target.value, 10) || 0));
      settings.crossDeckCount = val;
      e.target.value = val;
      saveSettings();
    });
    $('set-voice').addEventListener('change', (e) => {
      settings.voice = e.target.value;
      saveSettings();
    });
    $('set-auto-next').addEventListener('change', (e) => {
      settings.autoNext = e.target.checked;
      saveSettings();
    });
    $('set-auto-next-delay').addEventListener('input', (e) => {
      settings.autoNextDelay = parseFloat(e.target.value) || 1.5;
      $('auto-next-delay-val').textContent = `${settings.autoNextDelay}s`;
      saveSettings();
    });
    $('set-auto-q').addEventListener('change', (e) => {
      settings.autoQ = e.target.checked;
      saveSettings();
    });
    $('set-delay').addEventListener('input', (e) => {
      settings.delay = parseFloat(e.target.value) || 0;
      $('delay-val').textContent = `${settings.delay}s`;
      saveSettings();
    });
    $('set-auto-ans').addEventListener('change', (e) => {
      settings.autoAns = e.target.checked;
      saveSettings();
    });

    // Settings Sync
    $('set-sync-url').addEventListener('change', (e) => {
      settings.syncUrl = e.target.value.trim();
      saveSettings();
      setSyncIndicator('idle', settings.syncUrl ? 'Đã lưu URL' : 'Chưa bật Cloud');
    });
    $('set-sync-token').addEventListener('change', (e) => {
      settings.syncToken = e.target.value.trim();
      saveSettings();
    });
    $('set-auto-sync').addEventListener('change', (e) => {
      settings.autoSync = e.target.checked;
      saveSettings();
    });
    $('btn-test-sync').addEventListener('click', testCloudConnection);
    $('btn-sync-now').addEventListener('click', () => {
      settings.syncUrl = $('set-sync-url').value.trim();
      settings.syncToken = $('set-sync-token').value.trim();
      saveSettings();
      syncWithCloud({ forceFull: true, showToastMsg: true });
    });
    $('btn-export-progress').addEventListener('click', exportProgressBackup);
    $('btn-import-progress').addEventListener('click', () => $('input-import-progress').click());
    $('input-import-progress').addEventListener('change', (e) => {
      importProgressBackupFile(e.target.files && e.target.files[0]);
    });

    // Fonts & sizes
    $('fs-hira').addEventListener('input', (e) => {
      settings.fsHira = Number(e.target.value);
      applyTypographySettings();
      saveSettings();
    });
    $('fs-kanji').addEventListener('input', (e) => {
      settings.fsKanji = Number(e.target.value);
      applyTypographySettings();
      saveSettings();
    });
    $('fs-mean').addEventListener('input', (e) => {
      settings.fsMean = Number(e.target.value);
      applyTypographySettings();
      saveSettings();
    });
    $('ff-hira').addEventListener('change', (e) => {
      settings.ffHira = e.target.value;
      applyTypographySettings();
      saveSettings();
    });
    $('fw-hira').addEventListener('change', (e) => {
      settings.fwHira = e.target.value;
      applyTypographySettings();
      saveSettings();
    });
    $('ff-kanji').addEventListener('change', (e) => {
      settings.ffKanji = e.target.value;
      applyTypographySettings();
      saveSettings();
    });
    $('fw-kanji').addEventListener('change', (e) => {
      settings.fwKanji = e.target.value;
      applyTypographySettings();
      saveSettings();
    });
    $('ff-mean').addEventListener('change', (e) => {
      settings.ffMean = e.target.value;
      applyTypographySettings();
      saveSettings();
    });

    // Reset utilities
    $('btn-reset-settings').addEventListener('click', () => {
      const keepUrl = DEFAULT_SYNC_URL || settings.syncUrl;
      const keepToken = DEFAULT_SYNC_TOKEN || settings.syncToken;
      settings = Object.assign({}, DEFAULT_SETTINGS, {
        syncUrl: keepUrl,
        syncToken: keepToken,
        autoSync: true
      });
      saveSettings();
      populateSettingsUI();
      showToast('Đã khôi phục cài đặt giao diện & học tập.');
    });

    $('btn-reset-deck-progress').addEventListener('click', () => {
      if (!currentDeckMeta) return;
      const ok = window.confirm(`Đặt toàn bộ từ trong bài "${currentDeckMeta.name}" về Từ mới (Lv0)? Thao tác này sẽ đồng bộ sang Google Sheets.`);
      if (!ok) return;
      fullDeck.forEach((card) => {
        setManualCardLevel(currentDeckMeta.id, card.cardKey, 0);
      });
      closeSettings();
      startSession();
      showToast(`Đã đặt lại "${currentDeckMeta.name}" về Từ mới (Lv0).`);
    });

    // Import modal
    $('btn-open-import').addEventListener('click', openImport);
    $('btn-close-import').addEventListener('click', closeImport);
    $('btn-cancel-import').addEventListener('click', closeImport);
    $('btn-save-import').addEventListener('click', saveImportJson);

    document.querySelectorAll('#import-textarea, #custom-term-def, #custom-card-sep')
      .forEach((el) => el.addEventListener('input', renderImportPreview));
    document.querySelectorAll('input[name="term_def"], input[name="card_sep"]')
      .forEach((el) => {
        el.addEventListener('change', renderImportPreview);
        el.addEventListener('input', renderImportPreview);
      });

    $('custom-term-def').addEventListener('focus', () => {
      const radio = document.querySelector('input[name="term_def"][value="custom"]');
      if (radio) {
        radio.checked = true;
        renderImportPreview();
      }
    });
    $('custom-card-sep').addEventListener('focus', () => {
      const radio = document.querySelector('input[name="card_sep"][value="custom"]');
      if (radio) {
        radio.checked = true;
        renderImportPreview();
      }
    });

    // Phím tắt bàn phím
    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement ? document.activeElement.tagName : '';
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || (document.activeElement && document.activeElement.isContentEditable)) {
        if (e.code === 'Escape') document.activeElement.blur();
        return;
      }

      const importOpen = !$('import-modal').classList.contains('hidden');
      const guideOpen = !$('lv-guide-modal').classList.contains('hidden');
      const settingsOpen = !$('settings-modal').classList.contains('hidden');
      const progressOpen = !progressScreen.classList.contains('hidden');

      if (e.code === 'Escape') {
        if (importOpen) closeImport();
        else if (guideOpen) closeGuideModal();
        else if (settingsOpen) closeSettings();
        else if (progressOpen) closeProgressScreen();
        else if (!quizScreen.classList.contains('hidden')) showLobby();
        return;
      }

      if (importOpen || guideOpen || settingsOpen || progressOpen || quizScreen.classList.contains('hidden')) return;

      if (isSessionFinished) {
        if (['Enter', 'NumpadEnter'].includes(e.code)) {
          e.preventDefault();
          startSession();
        }
        return;
      }

      if (['Numpad0', 'NumpadDecimal', 'KeyR'].includes(e.code)) {
        e.preventDefault();
        playQuestionAudio();
        return;
      }

      const mapIdx = {
        Digit1: 0, Numpad1: 0,
        Digit2: 1, Numpad2: 1,
        Digit3: 2, Numpad3: 2,
        Digit4: 3, Numpad4: 3
      };
      if (Object.prototype.hasOwnProperty.call(mapIdx, e.code)) {
        const btns = document.querySelectorAll('.option-btn');
        const target = btns[mapIdx[e.code]];
        if (target && !isAnswered) target.click();
        return;
      }

      if (['Enter', 'NumpadEnter'].includes(e.code)) {
        const overlay = $('answer-overlay');
        if (isAnswered && overlay && !overlay.classList.contains('hidden')) {
          e.preventDefault();
          goToNextQuestion();
        }
      }
    });

    window.addEventListener('online', () => {
      if (settings.autoSync && settings.syncUrl) syncWithCloud();
    });
    window.addEventListener('offline', () => {
      if (settings.syncUrl) setSyncIndicator('offline', 'Offline • lưu máy');
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && settings.autoSync && settings.syncUrl) {
        syncWithCloud();
      } else if (document.visibilityState === 'hidden') {
        flushSyncOnPageHide();
      }
    });
    window.addEventListener('pagehide', flushSyncOnPageHide);
  }

  // ================= KHỞI CHẠY =================
  if ('speechSynthesis' in window && window.speechSynthesis.onvoiceschanged !== undefined) {
    window.speechSynthesis.onvoiceschanged = loadDynamicVoices;
  }

  populateSettingsUI();
  bindEvents();
  setTimeout(loadDynamicVoices, 400);

  loadDeckIndex();
  if (settings.syncUrl) {
    setSyncIndicator(navigator.onLine ? 'idle' : 'offline', navigator.onLine ? 'Sẵn sàng đồng bộ' : 'Offline • lưu máy');
    if (settings.autoSync && navigator.onLine) {
      syncWithCloud();
    }
  }
})();
