(() => {
  'use strict';

  // ================= CẤU HÌNH MẶC ĐỊNH =================
  // URL Web App Google Apps Script (/exec) của bạn
  const DEFAULT_SYNC_URL = 'https://script.google.com/macros/s/AKfycby2SQ_gT1H2tQe7Li2wqxlNyZemzbrb0TczzHDJTs7w2tFi8aY3e3pPQaXRDBkJmjE/exec';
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

  const DEFAULT_SETTINGS = {
    questionLimit: 20,
    studyMode: 'smart', // smart | due-only | new-only | random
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

  let currentDeckMeta = null;
  let fullDeck = [];
  let flashcards = [];
  let currentIndex = 0;
  let totalInitialCards = 0;
  let correctAnswersCount = 0;
  let totalAttemptsInSession = 0;
  let firstAttemptCorrectCount = 0;
  let failedInSession = new Set();
  let firstAttemptDone = new Set();
  let isAnswered = false;
  let isSessionFinished = false;

  // Timers (dọn sạch khi thoát hoặc đổi câu)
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

  // ================= TIỆN ÍCH DOM & AN TOÀN =================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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
    return Math.round(num * 100) / 100;
  }

  function nowUnixSec() {
    return Math.floor(Date.now() / 1000);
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
    } catch (_) {
      // Bỏ qua nếu audio chưa có src
    }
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

  // ================= LƯU TRỮ SETTINGS & SM-2 (LOCALSTORAGE) =================
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.settings);
      const parsed = raw ? JSON.parse(raw) : {};
      const merged = Object.assign({}, DEFAULT_SETTINGS, parsed && typeof parsed === 'object' ? parsed : {});
      // Luôn ưu tiên URL mặc định đã gắn trong app.js để mở máy nào cũng tự đồng bộ
      if (DEFAULT_SYNC_URL) {
        merged.syncUrl = DEFAULT_SYNC_URL;
        merged.autoSync = true;
      }
      if (DEFAULT_SYNC_TOKEN) {
        merged.syncToken = DEFAULT_SYNC_TOKEN;
      }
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

  function sanitizeSrsEntry(val) {
    if (!Array.isArray(val) || val.length < 5) return null;
    const lastRev = Math.max(0, Math.floor(Number(val[0]) || 0));
    const total = Math.max(0, Math.floor(Number(val[1]) || 0));
    const streak = Math.max(0, Math.floor(Number(val[2]) || 0));
    const interval = Math.max(0, round2(Number(val[3]) || 0));
    const ease = Math.min(MAX_EASE, Math.max(MIN_EASE, round2(Number(val[4]) || DEFAULT_EASE)));
    return [lastRev, total, streak, interval, ease];
  }

  function createEmptySrsState() {
    return {
      version: 1,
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
    el.textContent = `Đã lưu ${totalCards} thẻ • ${kb} KB / ~5 MB`;
  }

  // Trộn 2 map thẻ SM-2: thẻ nào có timestamp học mới hơn thì thắng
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

  // ================= THUẬT TOÁN SM-2 =================
  function getCardStatus(entry, nowSec) {
    if (!entry) return 'new';
    const dueAt = entry[0] + entry[3] * DAY_SEC;
    return nowSec >= dueAt ? 'due' : 'learned';
  }

  function getDeckStats(deck) {
    const cardsMap = getDeckCardsMap(deck.id);
    const total = Math.max(0, Number(deck.count) || 0);
    const nowSec = nowUnixSec();
    let due = 0;
    let learned = 0;
    let seen = 0;

    Object.keys(cardsMap).forEach((cardKey) => {
      const entry = cardsMap[cardKey];
      if (!entry) return;
      seen += 1;
      if (getCardStatus(entry, nowSec) === 'due') {
        due += 1;
      } else {
        learned += 1;
      }
    });

    const newCount = Math.max(0, total - seen);
    const pct = total > 0 ? Math.min(100, Math.round((learned / total) * 100)) : 0;
    return { total, seen, due, learned, newCount, pct };
  }

  function formatIntervalLabel(intervalDays) {
    if (intervalDays <= 0) return 'lặp lại ngay';
    if (intervalDays < 1) {
      const hours = Math.max(1, Math.round(intervalDays * 24));
      return `${hours} giờ`;
    }
    if (intervalDays === 1) return '1 ngày';
    if (intervalDays < 30) return `${Math.round(intervalDays)} ngày`;
    const months = round2(intervalDays / 30);
    return `${months} tháng`;
  }

  function recordSrsReview(deckId, cardKey, isCorrect, isRetryInSession) {
    if (!srsState.decks[deckId]) {
      srsState.decks[deckId] = { updatedAt: 0, cards: {} };
    }
    const cardsMap = srsState.decks[deckId].cards;
    const prev = sanitizeSrsEntry(cardsMap[cardKey]) || [0, 0, 0, 0, DEFAULT_EASE];
    const nowSec = nowUnixSec();

    const total = prev[1] + 1;
    let streak = prev[2];
    let interval = prev[3];
    let ease = prev[4];

    if (!isCorrect) {
      streak = 0;
      interval = 0;
      ease = Math.max(MIN_EASE, round2(ease - 0.2));
    } else if (isRetryInSession) {
      streak = 1;
      interval = 0.5;
    } else {
      streak += 1;
      if (streak === 1) interval = 1;
      else if (streak === 2) interval = 3;
      else if (streak === 3) interval = 7;
      else interval = Math.min(365, Math.max(Math.ceil(interval + 1), Math.round(interval * ease)));
      ease = Math.min(MAX_EASE, round2(ease + 0.05));
    }

    const updated = [nowSec, total, streak, interval, ease];
    cardsMap[cardKey] = updated;
    const nowMs = Date.now();
    srsState.decks[deckId].updatedAt = nowMs;
    srsState.dirtyDecks[deckId] = nowMs;

    saveSrsState();
    scheduleAutoSync(4000);
    return updated;
  }

  // ================= ĐỒNG BỘ GOOGLE SHEETS =================
  function setSyncIndicator(status, labelText) {
    const dot = $('sync-dot');
    const label = $('sync-label');
    const settingsText = $('settings-sync-status');

    if (dot) {
      dot.className = 'sync-dot';
      if (status && status !== 'idle') dot.classList.add(status);
    }
    if (label && labelText) {
      label.textContent = labelText;
    }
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

        // Dùng text/plain để né CORS preflight OPTIONS trên Google Apps Script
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

      if (anyMerged && !$('lobby-screen').classList.contains('hidden')) {
        handleSearchAndSort();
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

  // Backup Export / Import JSON tiến độ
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

  // ================= ĐIỀU HƯỚNG LOBBY / QUIZ =================
  const lobbyScreen = $('lobby-screen');
  const quizScreen = $('quiz-screen');

  function showLobby() {
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    quizScreen.classList.add('hidden');
    quizScreen.classList.remove('flex');
    lobbyScreen.classList.remove('hidden');
    lobbyScreen.classList.add('flex');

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
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    currentDeckMeta = deckMeta;
    isSessionFinished = false;
    updateResetDeckButtonState();

    lobbyScreen.classList.add('hidden');
    lobbyScreen.classList.remove('flex');
    quizScreen.classList.remove('hidden');
    quizScreen.classList.add('flex');

    $('quiz-card-box').classList.remove('hidden');
    $('quiz-card-box').scrollTop = 0;
    $('session-summary').classList.add('hidden');
    $('session-summary').classList.remove('flex');

    $('current-deck-name').textContent = `◯ ${deckMeta.name}`;
    $('q-hira').textContent = 'Đang tải...';
    $('q-kanji').textContent = '';
    $('q-kanji').classList.add('hidden');
    $('options-container').innerHTML = '';

    loadDeck(deckMeta);
  }

  function updateResetDeckButtonState() {
    const btn = $('btn-reset-deck-progress');
    if (!btn) return;
    btn.disabled = !currentDeckMeta;
  }

  // ================= NẠP DANH SÁCH BÀI & LỌC THEO THƯ MỤC =================
  function normalizeLegacyList(list) {
    const groupsMap = {};
    const decks = list.map((item) => {
      const file = item.file || '';
      const cleanRel = file.replace(/^data\//, '');
      const parts = cleanRel.split('/');
      const groupPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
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
        globalDecks = window.DECK_INDEX.decks.slice();
        globalGroups = Array.isArray(window.DECK_INDEX.groups)
          ? window.DECK_INDEX.groups.slice()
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
    globalDecks.forEach((d) => {
      const st = getDeckStats(d);
      totalCards += st.total;
      totalDue += st.due;
    });
    summaryEl.textContent = `${globalGroups.length} nhóm • ${globalDecks.length} bài • ${totalCards} thẻ • Cần ôn ${totalDue}`;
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'deck-card';
    if (deck.error) btn.style.borderColor = 'rgba(248, 113, 113, 0.5)';

    const badges = [];
    if (deck.error) {
      badges.push('<span class="srs-badge srs-due">Lỗi JSON</span>');
    } else {
      if (st.due > 0) badges.push(`<span class="srs-badge srs-due">Cần ôn ${st.due}</span>`);
      if (st.newCount > 0) badges.push(`<span class="srs-badge srs-new">Mới ${st.newCount}</span>`);
      if (st.learned > 0) badges.push(`<span class="srs-badge srs-learned">Đã nhớ ${st.learned}</span>`);
    }

    const groupHint = showGroupTag && deck.group
      ? `<span class="text-[11px] text-gray-500 font-medium">${escapeHtml(deck.group)}</span>`
      : '';

    const dateLabel = formatDateVi(deck.mtime);

    btn.innerHTML = `
      <div class="flex justify-between items-start gap-2 w-full">
        <div class="min-w-0">
          <div class="text-lg font-bold text-gray-100 leading-snug break-words">${escapeHtml(deck.name)}</div>
          ${groupHint}
        </div>
        <span class="text-[#14d45e] text-sm font-bold shrink-0 mt-0.5">Học ➔</span>
      </div>
      <div class="flex flex-wrap gap-1.5 items-center w-full">${badges.join('')}</div>
      <div class="deck-progress-track">
        <div class="deck-progress-fill" style="width:${st.pct}%"></div>
      </div>
      <div class="flex justify-between items-center text-[11px] text-gray-500 w-full">
        <span>${st.total} thẻ • ${st.pct}% đang nhớ</span>
        <span>${dateLabel}</span>
      </div>
    `;

    btn.addEventListener('click', () => {
      if (deck.error) {
        showToast('File JSON của bài này bị lỗi cú pháp, hãy kiểm tra lại!');
        return;
      }
      showQuiz(deck);
    });
    return btn;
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
          <span class="text-[11px] normal-case text-gray-500">${sortedGroupDecks.length} bài • ${totalCardsInGrp} thẻ${totalDueInGrp > 0 ? ` • Cần ôn ${totalDueInGrp}` : ''}</span>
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

  // ================= NẠP BÀI HỌC & XỬ LÝ PHẦN QUIZ =================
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

  async function loadDeck(deckMeta) {
    try {
      const encodedUrl = encodeFilePath(deckMeta.file);
      const response = await fetch(`${encodedUrl}?t=${Date.now()}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const rawData = await response.json();
      const rawList = Array.isArray(rawData)
        ? rawData
        : (rawData && Array.isArray(rawData.cards) ? rawData.cards : []);

      if (rawList.length < 4) {
        $('q-hira').textContent = 'Cần ít nhất 4 thẻ trong bài!';
        return;
      }

      fullDeck = rawList.map((card, idx) => normalizeCard(card, idx));
      startSession();
    } catch (err) {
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

  function buildSessionQueue() {
    const limit = Math.max(4, Math.min(200, Number(settings.questionLimit) || 20));
    const cardsMap = currentDeckMeta ? getDeckCardsMap(currentDeckMeta.id) : {};
    const nowSec = nowUnixSec();
    const mode = settings.studyMode || 'smart';

    if (mode === 'random') {
      return shuffleArray(fullDeck).slice(0, limit);
    }

    const dueCards = [];
    const newCards = [];
    const futureCards = [];

    fullDeck.forEach((card) => {
      const entry = cardsMap[card.cardKey];
      if (!entry) {
        newCards.push(card);
      } else {
        const dueAt = entry[0] + entry[3] * DAY_SEC;
        if (nowSec >= dueAt) {
          dueCards.push({ card, overdue: nowSec - dueAt, ease: entry[4], streak: entry[2] });
        } else {
          futureCards.push({ card, dueAt });
        }
      }
    });

    dueCards.sort((a, b) => (a.streak - b.streak) || (a.ease - b.ease) || (b.overdue - a.overdue));
    futureCards.sort((a, b) => a.dueAt - b.dueAt);

    const dueSorted = dueCards.map((x) => x.card);
    const newShuffled = shuffleArray(newCards);
    const futureSorted = futureCards.map((x) => x.card);

    if (mode === 'due-only') {
      if (dueSorted.length > 0) return dueSorted.slice(0, limit);
      showToast('Không có thẻ đến hạn — chuyển sang học thẻ mới/ôn sớm.');
    } else if (mode === 'new-only') {
      if (newShuffled.length > 0) return newShuffled.slice(0, limit);
      showToast('Đã học hết thẻ mới — chuyển sang ôn SM-2.');
    }

    return dueSorted.concat(newShuffled, futureSorted).slice(0, limit);
  }

  function startSession() {
    if (fullDeck.length === 0) return;
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    isSessionFinished = false;
    $('quiz-card-box').classList.remove('hidden');
    $('quiz-card-box').scrollTop = 0;
    $('session-summary').classList.add('hidden');
    $('session-summary').classList.remove('flex');

    flashcards = buildSessionQueue();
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
    const distractors = [];
    const usedMeanings = new Set([correctCard.meaning.toLowerCase()]);
    const shuffled = shuffleArray(fullDeck);

    for (const candidate of shuffled) {
      if (candidate.cardKey === correctCard.cardKey) continue;
      const mKey = candidate.meaning.toLowerCase();
      if (!usedMeanings.has(mKey)) {
        distractors.push(candidate);
        usedMeanings.add(mKey);
      }
      if (distractors.length === 3) break;
    }

    if (distractors.length < 3) {
      for (const candidate of shuffled) {
        if (candidate.cardKey === correctCard.cardKey) continue;
        if (!distractors.some((d) => d.cardKey === candidate.cardKey)) {
          distractors.push(candidate);
        }
        if (distractors.length === 3) break;
      }
    }

    return shuffleArray([correctCard].concat(distractors));
  }

  function updateQuizProgressBar() {
    const pct = totalInitialCards > 0 ? Math.min(100, (correctAnswersCount / totalInitialCards) * 100) : 0;
    $('progress-bar').style.width = `${pct}%`;
  }

  function renderQuestion() {
    if (flashcards.length === 0) return;
    clearQuizTimers();
    stopAllAudio();
    hideAnswerOverlay();

    isAnswered = false;
    $('quiz-card-box').scrollTop = 0;

    const currentCard = flashcards[currentIndex];
    $('q-hira').textContent = currentCard.hira_kata || currentCard.kanji || '...';

    const kanjiEl = $('q-kanji');
    if (currentCard.kanji) {
      kanjiEl.textContent = currentCard.kanji;
      kanjiEl.classList.remove('hidden');
    } else {
      kanjiEl.textContent = '';
      kanjiEl.classList.add('hidden');
    }

    const tagEl = $('q-srs-tag');
    const entry = currentDeckMeta ? getDeckCardsMap(currentDeckMeta.id)[currentCard.cardKey] : null;
    if (failedInSession.has(currentCard.cardKey)) {
      tagEl.className = 'srs-badge srs-due shrink-0';
      tagEl.textContent = 'Lặp lại';
    } else if (!entry) {
      tagEl.className = 'srs-badge srs-new shrink-0';
      tagEl.textContent = 'Mới';
    } else if (getCardStatus(entry, nowUnixSec()) === 'due') {
      tagEl.className = 'srs-badge srs-due shrink-0';
      tagEl.textContent = entry[2] === 0 ? 'Hay sai' : 'Đến hạn';
    } else {
      tagEl.className = 'srs-badge srs-learned shrink-0';
      tagEl.textContent = `Chuỗi ${entry[2]}`;
    }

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
      btn.dataset.cardKey = opt.cardKey;
      btn.dataset.optIndex = String(index + 1);
      btn.innerHTML = `
        <div class="icon rounded-full bg-[#2c3238] flex items-center justify-center font-bold text-gray-300 shrink-0 transition-colors">${index + 1}</div>
        <span class="meaning-text whitespace-pre-wrap break-words">${escapeHtml(opt.meaning)}</span>
      `;
      btn.addEventListener('click', () => handleAnswer(btn, opt.cardKey, currentCard));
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

  function handleAnswer(clickedBtn, selectedKey, currentCard) {
    if (isAnswered || isSessionFinished) return;
    isAnswered = true;
    clearQuizTimers();

    const isCorrect = String(selectedKey) === String(currentCard.cardKey);
    const isFirstTry = !firstAttemptDone.has(currentCard.cardKey);
    const isRetry = failedInSession.has(currentCard.cardKey);

    totalAttemptsInSession += 1;
    if (isFirstTry) {
      firstAttemptDone.add(currentCard.cardKey);
      if (isCorrect) firstAttemptCorrectCount += 1;
    }

    let correctOptionNum = '';
    const allBtns = document.querySelectorAll('.option-btn');
    allBtns.forEach((btn) => {
      btn.disabled = true;
      if (String(btn.dataset.cardKey) === String(currentCard.cardKey)) {
        btn.classList.add('correct');
        correctOptionNum = btn.dataset.optIndex || '';
      }
    });

    if (isCorrect) {
      clickedBtn.classList.add('correct');
      correctAnswersCount += 1;

      if (currentDeckMeta) {
        const updated = recordSrsReview(currentDeckMeta.id, currentCard.cardKey, true, isRetry);
        showAnswerOverlay(
          true,
          isRetry ? 'Đã sửa đúng!' : 'Chính xác!',
          `Ôn lại sau ${formatIntervalLabel(updated[3])} • Chuỗi: ${updated[2]}`
        );
      } else {
        showAnswerOverlay(true, 'Chính xác!', 'Tiếp tục câu tiếp theo.');
      }
    } else {
      clickedBtn.classList.add('wrong');
      failedInSession.add(currentCard.cardKey);
      flashcards.push(currentCard);

      const hintPrefix = correctOptionNum ? `Đáp án đúng: số ${correctOptionNum}` : 'Xem đáp án xanh bên dưới';
      if (currentDeckMeta) {
        const updated = recordSrsReview(currentDeckMeta.id, currentCard.cardKey, false, false);
        showAnswerOverlay(
          false,
          'Chưa đúng!',
          `${hintPrefix} • lặp lại cuối vòng (Ease ${updated[4]})`
        );
      } else {
        showAnswerOverlay(false, 'Chưa đúng!', `${hintPrefix} • lặp lại cuối vòng`);
      }
    }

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
      const apiLang = selected.slice(4);
      playCloudAudio(text, apiLang, token);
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

  // ================= SETTINGS UI & LƯU FONT / CẤU HÌNH =================
  function applyTypographySettings() {
    const root = document.documentElement;

    const applyOrClear = (cssVar, val, suffix = '') => {
      if (val === null || val === undefined || val === '') {
        root.style.removeProperty(cssVar);
      } else {
        root.style.setProperty(cssVar, `${val}${suffix}`);
      }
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

  // ================= IMPORT MODAL (QUIZZ 2 DÒNG TỪ + TAB / TAB / TÙY CHỌN) =================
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

  function getDelimiter(name, customId) {
    const checked = document.querySelector(`input[name="${name}"]:checked`);
    const selected = checked ? checked.value : (name === 'term_def' ? 'quizz' : 'newline');
    if (selected === 'tab') return '\t';
    if (selected === 'comma') return ',';
    if (selected === 'newline') return '\n';
    if (selected === 'semicolon') return ';';
    return $(customId).value || (name === 'term_def' ? '\t' : '\n');
  }

  function updateImportModeUI() {
    const isQuizz = getTermDefMode() === 'quizz';
    const cardSepGroup = $('card-sep-group');
    const hint = $('quizz-mode-hint');
    const textarea = $('import-textarea');

    if (cardSepGroup) {
      cardSepGroup.classList.toggle('opacity-40', isQuizz);
      cardSepGroup.classList.toggle('pointer-events-none', isQuizz);
    }
    if (hint) {
      hint.classList.toggle('hidden', !isQuizz);
    }
    if (textarea) {
      textarea.placeholder = isQuizz
        ? 'さきます\n咲きます\t[Tự đt] nở (hoa)\nかわります\n変わります\t[Tự đt] thay đổi, đổi'
        : 'たべる (食べる)\tăn\nのむ (飲む)\tuống';
    }
  }

  function splitParenTerm(termRaw) {
    const match = termRaw.match(/^([^\(（]*?)\s*[\(（]([^\)）]+)[\)）]\s*$/);
    if (match) {
      return { hira: match[1].trim(), kanji: match[2].trim() };
    }
    return { hira: termRaw, kanji: '' };
  }

  function isLikelyMeaningLine(line) {
    const s = (line || '').trim();
    if (!s) return false;
    if (/[:：]/.test(s)) return true;
    if (/^[\[\(\-•*+]/.test(s)) return true;
    if (/[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i.test(s)) return true;
    return false;
  }

  function parseQuizzText(text) {
    const lines = text.split('\n');
    const cards = [];
    let buffer = []; // Các dòng không chứa Tab (từ dòng trên hoặc nghĩa dòng phụ)

    lines.forEach((rawLine) => {
      const trimmed = rawLine.trim();

      // Dòng trống: nếu đã có thẻ trước, đẩy các dòng đệm vào nghĩa thẻ trước rồi tách thẻ mới
      if (!trimmed) {
        if (buffer.length > 0 && cards.length > 0) {
          cards[cards.length - 1].meaning += '\n' + buffer.join('\n');
          buffer = [];
        }
        return;
      }

      const tabIdx = rawLine.indexOf('\t');
      if (tabIdx === -1) {
        buffer.push(trimmed);
        return;
      }

      const left = rawLine.slice(0, tabIdx).trim();
      const right = rawLine.slice(tabIdx + 1).trim();
      const hasParenPair = /^([^\(（]+?)\s*[\(（]([^\)）]+)[\)）]\s*$/.test(left);

      let termLines = [];

      if (buffer.length > 0) {
        if (cards.length > 0 && (left === '' || hasParenPair)) {
          // Trường hợp dòng nghĩa nhiều dòng rồi sang thẻ 1 dòng dạng hira (kanji)
          if (left === '') {
            termLines = buffer.slice();
          } else {
            cards[cards.length - 1].meaning += '\n' + buffer.join('\n');
          }
          buffer = [];
        } else if (cards.length > 0) {
          // Tách các dòng nghĩa phụ ở đầu buffer về thẻ trước; giữ dòng cuối làm Hiragana thẻ mới
          const prevMeaningLines = buffer.slice(0, -1);
          const candidate = buffer[buffer.length - 1];
          if (prevMeaningLines.length > 0) {
            cards[cards.length - 1].meaning += '\n' + prevMeaningLines.join('\n');
          }
          if (isLikelyMeaningLine(candidate)) {
            cards[cards.length - 1].meaning += '\n' + candidate;
          } else {
            termLines.push(candidate);
          }
          buffer = [];
        } else {
          termLines = buffer.slice();
          buffer = [];
        }
      }

      if (left) {
        termLines.push(left);
      }

      if (termLines.length === 0 || !right) return;

      let hira = '';
      let kanji = '';
      if (termLines.length >= 2) {
        hira = termLines[0];
        kanji = termLines.slice(1).join(' ');
      } else {
        const split = splitParenTerm(termLines[0]);
        hira = split.hira;
        kanji = split.kanji;
      }

      cards.push({
        id: cards.length + 1,
        hira_kata: hira,
        kanji,
        meaning: right
      });
    });

    // Nếu còn dòng không Tab ở cuối văn bản thì ghép vào nghĩa của thẻ cuối cùng
    if (buffer.length > 0 && cards.length > 0) {
      cards[cards.length - 1].meaning += '\n' + buffer.join('\n');
    }

    return cards;
  }

  function renderImportPreview() {
    updateImportModeUI();

    const text = $('import-textarea').value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const mode = getTermDefMode();
    const previewBox = $('import-preview-box');
    const previewCount = $('preview-count');

    if (!text.trim()) {
      previewBox.innerHTML = '<p class="text-gray-500 text-sm">Không có nội dung để xem trước</p>';
      previewCount.textContent = '0 thẻ';
      parsedImportData = [];
      return;
    }

    parsedImportData = [];

    if (mode === 'quizz') {
      parsedImportData = parseQuizzText(text);
    } else {
      const termDefSep = getDelimiter('term_def', 'custom-term-def');
      const cardSep = getDelimiter('card_sep', 'custom-card-sep');
      const rawCards = text.split(cardSep).filter((c) => c.trim() !== '');

      rawCards.forEach((raw) => {
        const parts = raw.split(termDefSep);
        if (parts.length < 2) return;

        const termRaw = parts[0].trim();
        const meaning = parts.slice(1).join(termDefSep).trim();
        if (!termRaw || !meaning) return;

        const { hira, kanji } = splitParenTerm(termRaw);
        parsedImportData.push({
          id: parsedImportData.length + 1,
          hira_kata: hira,
          kanji,
          meaning
        });
      });
    }

    let html = '';
    parsedImportData.forEach((card) => {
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

    previewBox.innerHTML = html || '<p class="text-red-400 text-sm">Không thể phân tích dữ liệu. Kiểm tra lại định dạng hoặc dấu Tab.</p>';
    previewCount.textContent = `${parsedImportData.length} thẻ`;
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
      if (err && err.name !== 'AbortError') {
        showToast('Không thể lưu file: ' + err.message);
      }
    }
  }

  // ================= GẮN SỰ KIỆN =================
  function bindEvents() {
    // Điều hướng
    $('btn-exit').addEventListener('click', showLobby);
    $('btn-back-lobby').addEventListener('click', showLobby);
    $('btn-next-round').addEventListener('click', startSession);
    $('btn-manual-next').addEventListener('click', goToNextQuestion);
    $('btn-audio-top').addEventListener('click', playQuestionAudio);

    // Sync button
    $('sync-status-btn').addEventListener('click', () => syncWithCloud({ forceFull: true, showToastMsg: true }));

    // Tìm kiếm & Sắp xếp
    $('search-deck').addEventListener('input', handleSearchAndSort);
    $('sort-deck').addEventListener('change', handleSearchAndSort);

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
      const ok = window.confirm(`Xóa tiến độ cục bộ của bài "${currentDeckMeta.name}"? (Lưu ý: nếu còn dữ liệu trên Google Sheets, lần đồng bộ sau sẽ kéo lại bản cũ.)`);
      if (!ok) return;
      delete srsState.decks[currentDeckMeta.id];
      delete srsState.dirtyDecks[currentDeckMeta.id];
      saveSrsState();
      closeSettings();
      startSession();
      showToast(`Đã đặt lại tiến độ bài "${currentDeckMeta.name}".`);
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
      const settingsOpen = !$('settings-modal').classList.contains('hidden');

      if (e.code === 'Escape') {
        if (importOpen) closeImport();
        else if (settingsOpen) closeSettings();
        else if (!quizScreen.classList.contains('hidden')) showLobby();
        return;
      }

      if (importOpen || settingsOpen || quizScreen.classList.contains('hidden')) return;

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
        if (target && !target.disabled) target.click();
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

    // Tự động đồng bộ khi online lại, chuyển tab về hoặc thoát trang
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
