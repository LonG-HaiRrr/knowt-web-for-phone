/*
 * Phần 6: js/01_config_storage.js
 * Danh sách chức năng chính:
 * - Cấu hình hằng số (STORAGE_KEY, LEGACY_STORAGE_KEYS, DEFAULT_SYNC_URL, SRS_LEVELS 9 bậc, FONT_DEFAULTS, DEFAULT_SETTINGS)
 * - Khởi tạo namespace window.KnowtApp (state bền vững + runtime phiên làm việc)
 * - Chuẩn hóa chuỗi/khóa (normalizeText \\n -> \n, NFC, escapeHtml, makeProgressKey/parseProgressKey, naturalCompare)
 * - Chuẩn hóa bản ghi tiến độ & bản sửa từ (hỗ trợ cả camelCase/snake_case, ms/giây, cấu trúc phẳng/lồng từ v1/v4)
 * - Đọc/ghi localStorage có debounce & xử lý lỗi đầy đủ, gộp an toàn từ knowt_srs_v4 không xóa dữ liệu gốc
 * - Xuất/nhập backup JSON, xóa tiến độ cục bộ có cờ skipLegacyMigration (chống hồi sinh dữ liệu cũ khi F5)
 * - Tiện ích DOM & UI ($, qs, qsa, loading, toast, switchScreen, modal, applyFontSettings, updateCloudIndicator)
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});

  /* ==================== CONSTANTS ==================== */

  const STORAGE_KEY = "knowt_srs_v1";
  const LEGACY_STORAGE_KEYS = [
    "knowt_srs_v4",
    "knowt_srs_v3",
    "knowt_srs_v2",
    "knowt_srs"
  ];
  const STATE_SCHEMA_VERSION = 4;

  const DEFAULT_SYNC_URL = 'https://script.google.com/macros/s/AKfycbzpZOWMNyASBKkNQKHRWJOV-sckHMmG75JEFa6IQkxPNP0p5gimG05hHfD8X5w0mXfe/exec';
  const DEFAULT_SYNC_TOKEN = '';

  const SRS_LEVELS = [0, 1, 2, 3, 5, 6, 8, 9, 10];
  const SRS_LEVEL_SET = new Set(SRS_LEVELS);

  const LEVEL_META = {
    0: { lv: 0, label: "Lv0", desc: "Từ mới", cssClass: "lv-0", segClass: "lv-seg-0", dotClass: "dot-lv-0" },
    1: { lv: 1, label: "Lv1", desc: "20–25 phút", cssClass: "lv-1", segClass: "lv-seg-1", dotClass: "dot-lv-1" },
    2: { lv: 2, label: "Lv2", desc: "30 phút", cssClass: "lv-2", segClass: "lv-seg-2", dotClass: "dot-lv-2" },
    3: { lv: 3, label: "Lv3", desc: "30 phút (2/2 → Lv5)", cssClass: "lv-3", segClass: "lv-seg-3", dotClass: "dot-lv-3" },
    5: { lv: 5, label: "Lv5", desc: "1–1.5 ngày", cssClass: "lv-5", segClass: "lv-seg-5", dotClass: "dot-lv-5" },
    6: { lv: 6, label: "Lv6", desc: "3–3.5 ngày", cssClass: "lv-6", segClass: "lv-seg-6", dotClass: "dot-lv-6" },
    8: { lv: 8, label: "Lv8", desc: "5–5.5 ngày", cssClass: "lv-8", segClass: "lv-seg-8", dotClass: "dot-lv-8" },
    9: { lv: 9, label: "Lv9", desc: "8–8.5 ngày", cssClass: "lv-9", segClass: "lv-seg-9", dotClass: "dot-lv-9" },
    10: { lv: 10, label: "Lv10", desc: "10+ ngày", cssClass: "lv-10", segClass: "lv-seg-10", dotClass: "dot-lv-10" }
  };

  const FONT_LIMITS = {
    qMain: { min: 20, max: 56 },
    qSub: { min: 13, max: 36 },
    optMain: { min: 13, max: 28 },
    meanNote: { min: 10, max: 24 }
  };

  const FONT_DEFAULTS = {
    qMain: 34,
    qSub: 20,
    optMain: 16,
    meanNote: 13
  };

  const DEFAULT_SETTINGS = {
    quizMode: "ja_to_vi",
    sessionSize: "20",
    crossDeckCount: 3,
    shuffleOptions: true,
    autoPlayAudio: true,
    autoNext: true,
    autoNextDelayMs: 750,
    ttsVoice: "api-ja",
    ttsRate: 1.0,
    ttsVolume: 1.0,
    syncUrl: DEFAULT_SYNC_URL,
    syncToken: "",
    autoSync: true,
    fontSize: {
      qMain: FONT_DEFAULTS.qMain,
      qSub: FONT_DEFAULTS.qSub,
      optMain: FONT_DEFAULTS.optMain,
      meanNote: FONT_DEFAULTS.meanNote
    },
    sortDeck: "updated_desc",
    progressSort: "index_asc",
    progressFilter: "all"
  };

  const VALID_QUIZ_MODES = new Set(["ja_to_vi", "vi_to_ja", "mixed"]);
  const VALID_SESSION_SIZES = new Set(["10", "15", "20", "30", "50", "all"]);
  const VALID_SORT_DECKS = new Set([
    "updated_desc",
    "due_desc",
    "name_asc",
    "progress_desc",
    "count_desc"
  ]);
  const VALID_PROGRESS_FILTERS = new Set([
    "all",
    "due",
    "hard",
    "lv0",
    "lv1",
    "lv2",
    "lv3",
    "lv5",
    "lv6",
    "lv8",
    "lv9",
    "lv10",
    "edited"
  ]);
  const VALID_PROGRESS_SORTS = new Set([
    "index_asc",
    "lv_asc",
    "lv_desc",
    "due_asc",
    "wrong_desc"
  ]);

  /* ==================== PRIMITIVE HELPERS ==================== */

  function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(val) {
    return Boolean(val) && typeof val === "object" && !Array.isArray(val);
  }

  function isSafeKey(key) {
    return (
      typeof key === "string" &&
      key.length > 0 &&
      key !== "__proto__" &&
      key !== "constructor" &&
      key !== "prototype"
    );
  }

  function clampNumber(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  function toInt(val, fallback) {
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? n : (fallback || 0);
  }

  function round4(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 10000) / 10000;
  }

  function nowSec() {
    return Math.floor(Date.now() / 1000);
  }

  function toUnixSec(value) {
    if (value === null || value === undefined || value === "") return 0;
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value <= 0) return 0;
      return value >= 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    }
    const str = String(value).trim();
    if (!str) return 0;
    const num = Number(str);
    if (Number.isFinite(num) && num > 0) {
      return num >= 1e12 ? Math.floor(num / 1000) : Math.floor(num);
    }
    const parsed = Date.parse(str);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed / 1000);
    }
    return 0;
  }

  function normalizeText(value) {
    if (value === null || value === undefined) return "";
    let text = String(value);
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    text = text.replace(/\\r\\n|\\r|\\n/g, "\n");
    if (typeof text.normalize === "function") {
      text = text.normalize("NFC");
    }
    const lines = text.split("\n").map(function (line) {
      return line.replace(/\s+$/, "");
    });
    return lines.join("\n").trim();
  }

  function normalizeKeyText(value) {
    return normalizeText(value).toLowerCase().replace(/\s+/g, " ").trim();
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function naturalCompare(a, b) {
    return String(a || "").localeCompare(String(b || ""), "vi", {
      numeric: true,
      sensitivity: "base"
    });
  }

  function normalizeDeckId(deckId) {
    let s = String(deckId || "").trim().replace(/\\/g, "/");
    s = s.replace(/^\.\/+/, "");
    if (/\.json$/i.test(s)) {
      s = s.slice(0, -5);
    }
    if (/^data\//i.test(s)) {
      s = s.slice(5);
    }
    return s.trim();
  }

  function makeProgressKey(deckId, cardKey) {
    return normalizeDeckId(deckId) + "::" + String(cardKey || "").trim();
  }

  function parseProgressKey(fullKey) {
    const s = String(fullKey || "");
    const idx = s.indexOf("::");
    if (idx <= 0) return null;
    const deckId = normalizeDeckId(s.slice(0, idx));
    const cardKey = s.slice(idx + 2).trim();
    if (!deckId || !cardKey) return null;
    return { deckId: deckId, cardKey: cardKey };
  }

  function slugifyId(text) {
    let s = normalizeText(text).toLowerCase();
    if (typeof s.normalize === "function") {
      s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }
    s = s.replace(/đ/g, "d");
    s = s.replace(/[^a-z0-9/_-]+/g, "_").replace(/^_+|_+$/g, "");
    return s || "deck_" + nowSec();
  }

  function generateDeviceId() {
    const rand = Math.random().toString(36).slice(2, 10);
    return "dev_" + nowSec().toString(36) + "_" + rand;
  }

  function normalizeLevel(rawLv) {
    const n = toInt(rawLv, 0);
    if (SRS_LEVEL_SET.has(n)) return n;
    if (n <= 0) return 0;
    if (n === 4) return 3;
    if (n === 7) return 6;
    if (n >= 10) return 10;
    return 1;
  }

  function formatDurationShort(seconds) {
    const sec = Math.max(0, Math.floor(Number(seconds) || 0));
    if (sec < 60) return sec + "s";
    if (sec < 3600) return Math.max(1, Math.round(sec / 60)) + " phút";
    if (sec < 86400) {
      const h = sec / 3600;
      const text = h < 10 ? h.toFixed(1) : Math.round(h).toString();
      return text.replace(/\.0$/, "") + " giờ";
    }
    const d = sec / 86400;
    const text = d < 10 ? d.toFixed(1) : Math.round(d).toString();
    return text.replace(/\.0$/, "") + " ngày";
  }

  function formatIntervalDays(days) {
    const d = Number(days);
    if (!Number.isFinite(d) || d <= 0) return "—";
    if (d < 1) {
      const mins = Math.max(1, Math.round(d * 1440));
      if (mins < 60) return mins + " phút";
      const hrs = mins / 60;
      return (hrs < 10 ? hrs.toFixed(1) : Math.round(hrs).toString()).replace(/\.0$/, "") + " giờ";
    }
    return (d < 10 ? d.toFixed(1) : Math.round(d).toString()).replace(/\.0$/, "") + " ngày";
  }

  function formatDueLabel(dueAtSec, lv) {
    const due = toUnixSec(dueAtSec);
    if (normalizeLevel(lv) <= 0 && due <= 0) return "Từ mới";
    if (due <= 0) return "Chưa hẹn giờ";
    const diff = due - nowSec();
    if (diff <= 0) {
      return Math.abs(diff) < 60 ? "Đến hạn ôn" : "Quá hạn " + formatDurationShort(-diff);
    }
    return "Còn " + formatDurationShort(diff);
  }

  function formatDateTimeShort(tsSec) {
    const ts = toUnixSec(tsSec);
    if (ts <= 0) return "—";
    const dt = new Date(ts * 1000);
    const pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return (
      pad(dt.getDate()) +
      "/" +
      pad(dt.getMonth() + 1) +
      " " +
      pad(dt.getHours()) +
      ":" +
      pad(dt.getMinutes())
    );
  }

  function formatRelativeUpdated(tsSec) {
    const ts = toUnixSec(tsSec);
    if (ts <= 0) return "";
    const diff = nowSec() - ts;
    if (diff < 60) return "vừa xong";
    if (diff < 3600) return Math.floor(diff / 60) + " phút trước";
    if (diff < 86400) return Math.floor(diff / 3600) + " giờ trước";
    if (diff < 86400 * 30) return Math.floor(diff / 86400) + " ngày trước";
    return formatDateTimeShort(ts);
  }

  function splitTwoLinesFront(frontText) {
    const norm = normalizeText(frontText);
    if (!norm) return { hira: "", kanji: "" };
    const idx = norm.indexOf("\n");
    if (idx < 0) return { hira: norm, kanji: "" };
    return {
      hira: norm.slice(0, idx).trim(),
      kanji: norm.slice(idx + 1).trim()
    };
  }

  function splitBackLines(backText) {
    const norm = normalizeText(backText);
    if (!norm) return { meaning: "", note: "" };
    const idx = norm.indexOf("\n");
    if (idx < 0) return { meaning: norm, note: "" };
    return {
      meaning: norm.slice(0, idx).trim(),
      note: norm.slice(idx + 1).trim()
    };
  }

  function shortHash(str) {
    const text = String(str || "");
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  /* ==================== SETTINGS & RECORD NORMALIZERS ==================== */

  function normalizeFontSize(raw) {
    const src = isPlainObject(raw) ? raw : {};
    return {
      qMain: Math.round(clampNumber(src.qMain, FONT_LIMITS.qMain.min, FONT_LIMITS.qMain.max, FONT_DEFAULTS.qMain)),
      qSub: Math.round(clampNumber(src.qSub, FONT_LIMITS.qSub.min, FONT_LIMITS.qSub.max, FONT_DEFAULTS.qSub)),
      optMain: Math.round(clampNumber(src.optMain, FONT_LIMITS.optMain.min, FONT_LIMITS.optMain.max, FONT_DEFAULTS.optMain)),
      meanNote: Math.round(clampNumber(src.meanNote, FONT_LIMITS.meanNote.min, FONT_LIMITS.meanNote.max, FONT_DEFAULTS.meanNote))
    };
  }

  function normalizeSettings(raw) {
    const src = isPlainObject(raw) ? raw : {};
    const quizMode = VALID_QUIZ_MODES.has(src.quizMode) ? src.quizMode : DEFAULT_SETTINGS.quizMode;
    const rawSize = src.sessionSize !== undefined ? String(src.sessionSize) : DEFAULT_SETTINGS.sessionSize;
    const sessionSize = VALID_SESSION_SIZES.has(rawSize) ? rawSize : DEFAULT_SETTINGS.sessionSize;
    const sortDeck = VALID_SORT_DECKS.has(src.sortDeck) ? src.sortDeck : DEFAULT_SETTINGS.sortDeck;
    const progressFilter = VALID_PROGRESS_FILTERS.has(src.progressFilter)
      ? src.progressFilter
      : DEFAULT_SETTINGS.progressFilter;
    const progressSort = VALID_PROGRESS_SORTS.has(src.progressSort)
      ? src.progressSort
      : DEFAULT_SETTINGS.progressSort;

    const rawSyncUrl = typeof src.syncUrl === "string" ? src.syncUrl.trim() : "";
    const syncUrl = rawSyncUrl || DEFAULT_SETTINGS.syncUrl;

    return {
      quizMode: quizMode,
      sessionSize: sessionSize,
      crossDeckCount: Math.round(clampNumber(src.crossDeckCount, 0, 20, DEFAULT_SETTINGS.crossDeckCount)),
      shuffleOptions: src.shuffleOptions !== undefined ? Boolean(src.shuffleOptions) : DEFAULT_SETTINGS.shuffleOptions,
      autoPlayAudio: src.autoPlayAudio !== undefined ? Boolean(src.autoPlayAudio) : DEFAULT_SETTINGS.autoPlayAudio,
      autoNext: src.autoNext !== undefined ? Boolean(src.autoNext) : DEFAULT_SETTINGS.autoNext,
      autoNextDelayMs: Math.round(clampNumber(src.autoNextDelayMs, 200, 3000, DEFAULT_SETTINGS.autoNextDelayMs)),
      ttsVoice: typeof src.ttsVoice === "string" && src.ttsVoice.trim() ? src.ttsVoice.trim() : DEFAULT_SETTINGS.ttsVoice,
      ttsRate: Math.round(clampNumber(src.ttsRate, 0.5, 1.6, DEFAULT_SETTINGS.ttsRate) * 100) / 100,
      ttsVolume: Math.round(clampNumber(src.ttsVolume, 0.1, 1.0, DEFAULT_SETTINGS.ttsVolume) * 100) / 100,
      syncUrl: syncUrl,
      syncToken: typeof src.syncToken === "string" ? src.syncToken.trim() : "",
      autoSync: src.autoSync !== undefined ? Boolean(src.autoSync) : DEFAULT_SETTINGS.autoSync,
      fontSize: normalizeFontSize(src.fontSize),
      sortDeck: sortDeck,
      progressSort: progressSort,
      progressFilter: progressFilter
    };
  }

  function normalizeProgressRecord(raw, fallbackDeckId, fallbackCardKey) {
    if (!isPlainObject(raw)) return null;
    const deckId = normalizeDeckId(raw.deckId || raw.deck_id || fallbackDeckId || "");
    const cardKey = String(
      raw.cardKey !== undefined
        ? raw.cardKey
        : raw.card_key !== undefined
          ? raw.card_key
          : fallbackCardKey || ""
    ).trim();
    if (!deckId || !cardKey) return null;

    const rawLv =
      raw.lv !== undefined
        ? raw.lv
        : raw.level !== undefined
          ? raw.level
          : raw.lvl !== undefined
            ? raw.lvl
            : 0;
    const lv = normalizeLevel(rawLv);

    const rawSub =
      raw.subStep !== undefined
        ? raw.subStep
        : raw.sub_step !== undefined
          ? raw.sub_step
          : raw.step !== undefined
            ? raw.step
            : raw.stage !== undefined
              ? raw.stage
              : 0;
    const subStep = Math.max(0, Math.min(2, toInt(rawSub, 0)));

    const hard = Boolean(
      raw.hard !== undefined
        ? raw.hard
        : raw.isHard !== undefined
          ? raw.isHard
          : raw.is_hard !== undefined
            ? raw.is_hard
            : raw.flagHard
    );

    const rawInterval =
      raw.intervalDays !== undefined
        ? raw.intervalDays
        : raw.interval_days !== undefined
          ? raw.interval_days
          : raw.interval !== undefined
            ? raw.interval
            : 0;
    const intervalDays = Math.max(0, Math.min(365, round4(rawInterval)));

    const dueAt = toUnixSec(
      raw.dueAt !== undefined
        ? raw.dueAt
        : raw.due_at !== undefined
          ? raw.due_at
          : raw.nextReviewAt !== undefined
            ? raw.nextReviewAt
            : raw.nextReview !== undefined
              ? raw.nextReview
              : raw.due
    );

    const lastReviewedAt = toUnixSec(
      raw.lastReviewedAt !== undefined
        ? raw.lastReviewedAt
        : raw.last_review !== undefined
          ? raw.last_review
          : raw.last_reviewed_at !== undefined
            ? raw.last_reviewed_at
            : raw.lastReview
    );

    const correct = Math.max(
      0,
      toInt(
        raw.correct !== undefined
          ? raw.correct
          : raw.correctCount !== undefined
            ? raw.correctCount
            : raw.correct_count !== undefined
              ? raw.correct_count
              : raw.reps,
        0
      )
    );

    const wrong = Math.max(
      0,
      toInt(
        raw.wrong !== undefined
          ? raw.wrong
          : raw.wrongCount !== undefined
            ? raw.wrongCount
            : raw.wrong_count !== undefined
              ? raw.wrong_count
              : raw.lapses,
        0
      )
    );

    let updatedAt = toUnixSec(
      raw.updatedAt !== undefined
        ? raw.updatedAt
        : raw.updated_at !== undefined
          ? raw.updated_at
          : raw.modifiedAt !== undefined
            ? raw.modifiedAt
            : raw.ts
    );
    if (updatedAt <= 0) {
      updatedAt = lastReviewedAt > 0 ? lastReviewedAt : dueAt;
    }

    return {
      deckId: deckId,
      cardKey: cardKey,
      lv: lv,
      subStep: subStep,
      hard: hard,
      intervalDays: intervalDays,
      dueAt: dueAt,
      lastReviewedAt: lastReviewedAt,
      correct: correct,
      wrong: wrong,
      updatedAt: updatedAt
    };
  }

  function normalizeWordEditRecord(raw, fallbackDeckId, fallbackCardKey) {
    if (!isPlainObject(raw)) return null;
    const deckId = normalizeDeckId(raw.deckId || raw.deck_id || fallbackDeckId || "");
    const cardKey = String(
      raw.cardKey !== undefined
        ? raw.cardKey
        : raw.card_key !== undefined
          ? raw.card_key
          : fallbackCardKey || ""
    ).trim();
    if (!deckId || !cardKey) return null;

    const status = String(raw.status || "pending").toLowerCase();
    const validStatus = status === "applied" || status === "reverted" ? status : "pending";

    return {
      deckId: deckId,
      cardKey: cardKey,
      front: normalizeText(raw.front !== undefined ? raw.front : ""),
      back: normalizeText(raw.back !== undefined ? raw.back : ""),
      origFront: normalizeText(raw.origFront !== undefined ? raw.origFront : (raw.orig_front || "")),
      origBack: normalizeText(raw.origBack !== undefined ? raw.origBack : (raw.orig_back || "")),
      updatedAt: toUnixSec(raw.updatedAt !== undefined ? raw.updatedAt : raw.updated_at),
      status: validStatus,
      synced: Boolean(raw.synced)
    };
  }

  function normalizeCustomDeck(raw) {
    if (!isPlainObject(raw)) return null;
    const rawCards = Array.isArray(raw.cards) ? raw.cards : [];
    const name = normalizeText(raw.title || raw.name || "Bài học tự nhập");
    let id = normalizeDeckId(raw.id || "");
    if (!id) id = "local/" + slugifyId(name);
    const folder = String(raw.folder || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const createdAt = toUnixSec(raw.createdAt || raw.created_at) || nowSec();
    const updatedAt = toUnixSec(raw.updatedAt || raw.updated_at) || createdAt;
    return {
      id: id,
      name: name,
      title: name,
      folder: folder,
      cards: rawCards,
      count: rawCards.length,
      isLocal: true,
      createdAt: createdAt,
      updatedAt: updatedAt
    };
  }

  function looksLikeProgressRecord(obj) {
    if (!isPlainObject(obj)) return false;
    return (
      hasOwn(obj, "lv") ||
      hasOwn(obj, "level") ||
      hasOwn(obj, "dueAt") ||
      hasOwn(obj, "due_at") ||
      hasOwn(obj, "intervalDays") ||
      hasOwn(obj, "interval_days")
    );
  }

  function looksLikeEditRecord(obj) {
    if (!isPlainObject(obj)) return false;
    return hasOwn(obj, "front") || hasOwn(obj, "back") || hasOwn(obj, "origFront") || hasOwn(obj, "orig_front");
  }

  function extractProgressMap(rawContainer) {
    const out = {};
    if (!rawContainer) return out;

    const addOne = function (rawRec, fbDeck, fbKey) {
      const rec = normalizeProgressRecord(rawRec, fbDeck, fbKey);
      if (!rec) return;
      const fullKey = makeProgressKey(rec.deckId, rec.cardKey);
      if (!isSafeKey(fullKey)) return;
      const prev = out[fullKey];
      if (!prev || shouldReplaceProgress(prev, rec)) {
        out[fullKey] = rec;
      }
    };

    if (Array.isArray(rawContainer)) {
      for (let i = 0; i < rawContainer.length; i++) {
        addOne(rawContainer[i], "", "");
      }
      return out;
    }

    if (!isPlainObject(rawContainer)) return out;

    const keys = Object.keys(rawContainer);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!isSafeKey(k)) continue;
      const val = rawContainer[k];
      if (!isPlainObject(val)) continue;

      if (looksLikeProgressRecord(val)) {
        const parsed = parseProgressKey(k);
        addOne(val, parsed ? parsed.deckId : "", parsed ? parsed.cardKey : k);
      } else {
        // Dạng lồng cũ: progress[deckId][cardKey]
        const subKeys = Object.keys(val);
        for (let j = 0; j < subKeys.length; j++) {
          const sk = subKeys[j];
          if (!isSafeKey(sk)) continue;
          addOne(val[sk], k, sk);
        }
      }
    }
    return out;
  }

  function extractWordEditsMap(rawContainer) {
    const out = {};
    if (!rawContainer) return out;

    const addOne = function (rawRec, fbDeck, fbKey) {
      const rec = normalizeWordEditRecord(rawRec, fbDeck, fbKey);
      if (!rec) return;
      const fullKey = makeProgressKey(rec.deckId, rec.cardKey);
      if (!isSafeKey(fullKey)) return;
      const prev = out[fullKey];
      if (!prev || shouldReplaceEdit(prev, rec)) {
        out[fullKey] = rec;
      }
    };

    if (Array.isArray(rawContainer)) {
      for (let i = 0; i < rawContainer.length; i++) {
        addOne(rawContainer[i], "", "");
      }
      return out;
    }

    if (!isPlainObject(rawContainer)) return out;

    const keys = Object.keys(rawContainer);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!isSafeKey(k)) continue;
      const val = rawContainer[k];
      if (!isPlainObject(val)) continue;

      if (looksLikeEditRecord(val)) {
        const parsed = parseProgressKey(k);
        addOne(val, parsed ? parsed.deckId : "", parsed ? parsed.cardKey : k);
      } else {
        const subKeys = Object.keys(val);
        for (let j = 0; j < subKeys.length; j++) {
          const sk = subKeys[j];
          if (!isSafeKey(sk)) continue;
          addOne(val[sk], k, sk);
        }
      }
    }
    return out;
  }

  function shouldReplaceProgress(existing, candidate) {
    if (!existing) return true;
    if (!candidate) return false;
    if (candidate.updatedAt !== existing.updatedAt) {
      return candidate.updatedAt > existing.updatedAt;
    }
    if (candidate.lastReviewedAt !== existing.lastReviewedAt) {
      return candidate.lastReviewedAt > existing.lastReviewedAt;
    }
    const candTotal = candidate.correct + candidate.wrong;
    const prevTotal = existing.correct + existing.wrong;
    if (candTotal !== prevTotal) {
      return candTotal > prevTotal;
    }
    return candidate.lv > existing.lv;
  }

  function shouldReplaceEdit(existing, candidate) {
    if (!existing) return true;
    if (!candidate) return false;
    if (candidate.updatedAt !== existing.updatedAt) {
      return candidate.updatedAt > existing.updatedAt;
    }
    return Boolean(candidate.synced) && !existing.synced;
  }

  /* ==================== DEFAULT STATE & RUNTIME ==================== */

  function createEmptyState() {
    return {
      schemaVersion: STATE_SCHEMA_VERSION,
      deviceId: generateDeviceId(),
      skipLegacyMigration: false,
      settings: normalizeSettings(DEFAULT_SETTINGS),
      progress: {},
      wordEdits: {},
      customDecks: [],
      deckMetaCache: {},
      dirtyProgressKeys: {},
      dirtyEditKeys: {},
      syncMeta: {
        lastPullAt: 0,
        lastPushAt: 0,
        lastSyncAt: 0,
        lastError: "",
        lastStatus: "idle"
      },
      migratedFrom: []
    };
  }

  function normalizeStateObject(raw) {
    const base = createEmptyState();
    if (!isPlainObject(raw)) return base;

    base.schemaVersion = STATE_SCHEMA_VERSION;
    base.deviceId = typeof raw.deviceId === "string" && raw.deviceId.trim()
      ? raw.deviceId.trim()
      : base.deviceId;
    base.skipLegacyMigration = Boolean(raw.skipLegacyMigration);
    base.settings = normalizeSettings(raw.settings);
    base.progress = extractProgressMap(raw.progress || raw.records || raw.srs);
    base.wordEdits = extractWordEditsMap(raw.wordEdits || raw.word_edits || raw.edits);

    const rawDecks = Array.isArray(raw.customDecks)
      ? raw.customDecks
      : Array.isArray(raw.localDecks)
        ? raw.localDecks
        : [];
    const seenDeckIds = new Set();
    for (let i = 0; i < rawDecks.length; i++) {
      const deck = normalizeCustomDeck(rawDecks[i]);
      if (deck && !seenDeckIds.has(deck.id)) {
        seenDeckIds.add(deck.id);
        base.customDecks.push(deck);
      }
    }

    if (isPlainObject(raw.deckMetaCache)) {
      const mKeys = Object.keys(raw.deckMetaCache);
      for (let i = 0; i < mKeys.length; i++) {
        const dk = normalizeDeckId(mKeys[i]);
        const mv = raw.deckMetaCache[mKeys[i]];
        if (!dk || !isSafeKey(dk) || !isPlainObject(mv)) continue;
        base.deckMetaCache[dk] = {
          count: Math.max(0, toInt(mv.count, 0)),
          updatedAt: toUnixSec(mv.updatedAt),
          hash: String(mv.hash || ""),
          name: String(mv.name || ""),
          folder: String(mv.folder || "")
        };
      }
    }

    if (isPlainObject(raw.dirtyProgressKeys)) {
      Object.keys(raw.dirtyProgressKeys).forEach(function (k) {
        if (isSafeKey(k) && raw.dirtyProgressKeys[k]) base.dirtyProgressKeys[k] = true;
      });
    }
    if (isPlainObject(raw.dirtyEditKeys)) {
      Object.keys(raw.dirtyEditKeys).forEach(function (k) {
        if (isSafeKey(k) && raw.dirtyEditKeys[k]) base.dirtyEditKeys[k] = true;
      });
    }

    if (isPlainObject(raw.syncMeta)) {
      base.syncMeta = {
        lastPullAt: toUnixSec(raw.syncMeta.lastPullAt),
        lastPushAt: toUnixSec(raw.syncMeta.lastPushAt),
        lastSyncAt: toUnixSec(raw.syncMeta.lastSyncAt),
        lastError: String(raw.syncMeta.lastError || ""),
        lastStatus: String(raw.syncMeta.lastStatus || "idle")
      };
    }

    if (Array.isArray(raw.migratedFrom)) {
      base.migratedFrom = raw.migratedFrom.filter(function (v) {
        return typeof v === "string" && v.length > 0;
      });
    }

    return base;
  }

  function mergeStateInto(target, incoming, options) {
    const opts = options || {};
    const stats = { progressAdded: 0, progressUpdated: 0, editsMerged: 0, decksMerged: 0 };
    if (!isPlainObject(incoming)) return stats;

    // 1. Gộp tiến độ SRS theo LWW (mới hơn thắng)
    const pKeys = Object.keys(incoming.progress || {});
    for (let i = 0; i < pKeys.length; i++) {
      const k = pKeys[i];
      if (!isSafeKey(k)) continue;
      const cand = incoming.progress[k];
      const prev = target.progress[k];
      if (!prev) {
        target.progress[k] = cand;
        stats.progressAdded++;
        if (opts.markDirty) target.dirtyProgressKeys[k] = true;
      } else if (shouldReplaceProgress(prev, cand)) {
        target.progress[k] = cand;
        stats.progressUpdated++;
        if (opts.markDirty) target.dirtyProgressKeys[k] = true;
      }
    }

    // 2. Gộp WORD_EDITS theo LWW
    const eKeys = Object.keys(incoming.wordEdits || {});
    for (let i = 0; i < eKeys.length; i++) {
      const k = eKeys[i];
      if (!isSafeKey(k)) continue;
      const cand = incoming.wordEdits[k];
      const prev = target.wordEdits[k];
      if (!prev || shouldReplaceEdit(prev, cand)) {
        target.wordEdits[k] = cand;
        stats.editsMerged++;
        if (opts.markDirty) target.dirtyEditKeys[k] = true;
      }
    }

    // 3. Gộp bài học tự nhập (customDecks)
    const byId = {};
    for (let i = 0; i < target.customDecks.length; i++) {
      byId[target.customDecks[i].id] = i;
    }
    const incDecks = incoming.customDecks || [];
    for (let i = 0; i < incDecks.length; i++) {
      const d = incDecks[i];
      if (!hasOwn(byId, d.id)) {
        byId[d.id] = target.customDecks.length;
        target.customDecks.push(d);
        stats.decksMerged++;
      } else {
        const idx = byId[d.id];
        const prev = target.customDecks[idx];
        if (d.updatedAt > prev.updatedAt || (d.updatedAt === prev.updatedAt && d.count > prev.count)) {
          target.customDecks[idx] = d;
          stats.decksMerged++;
        }
      }
    }

    // 4. Gộp cache thông tin bài
    const mKeys = Object.keys(incoming.deckMetaCache || {});
    for (let i = 0; i < mKeys.length; i++) {
      const dk = mKeys[i];
      if (!isSafeKey(dk)) continue;
      const cand = incoming.deckMetaCache[dk];
      const prev = target.deckMetaCache[dk];
      if (!prev || cand.updatedAt >= prev.updatedAt) {
        target.deckMetaCache[dk] = cand;
      }
    }

    // 5. Cài đặt
    if (opts.settingsMode === "preferIncoming") {
      target.settings = normalizeSettings(incoming.settings);
    }

    return stats;
  }

  /* ==================== LOCALSTORAGE I/O ==================== */

  function readJsonStorage(key) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch (err) {
      console.warn("[Storage] Không đọc được khóa:", key, err);
      return null;
    }
  }

  function loadState() {
    const primaryRaw = readJsonStorage(STORAGE_KEY);
    const state = primaryRaw ? normalizeStateObject(primaryRaw) : createEmptyState();
    let changedByMigration = false;

    if (!state.skipLegacyMigration) {
      for (let i = 0; i < LEGACY_STORAGE_KEYS.length; i++) {
        const legacyKey = LEGACY_STORAGE_KEYS[i];
        const legacyRaw = readJsonStorage(legacyKey);
        if (!legacyRaw) continue;

        const normalizedLegacy = normalizeStateObject(legacyRaw);
        const stats = mergeStateInto(state, normalizedLegacy, {
          settingsMode: primaryRaw ? "preferTarget" : "preferIncoming",
          markDirty: false
        });

        if (state.migratedFrom.indexOf(legacyKey) < 0) {
          state.migratedFrom.push(legacyKey);
          changedByMigration = true;
        }
        if (stats.progressAdded > 0 || stats.progressUpdated > 0 || stats.editsMerged > 0 || stats.decksMerged > 0) {
          changedByMigration = true;
        }
      }
    }

    // Nếu primary chưa từng có URL hợp lệ, dùng syncUrl từ decks_index.js (nếu có)
    const indexObj = window.DECK_INDEX || window.DECKS_INDEX;
    if ((!state.settings.syncUrl || state.settings.syncUrl === DEFAULT_SYNC_URL) && indexObj && typeof indexObj.syncUrl === "string" && indexObj.syncUrl.trim()) {
      state.settings.syncUrl = indexObj.syncUrl.trim();
    }

    App.state = state;
    if (changedByMigration || !primaryRaw) {
      saveStateNow();
    }
    return state;
  }

  function saveStateNow() {
    if (App.runtime && App.runtime.saveTimer) {
      clearTimeout(App.runtime.saveTimer);
      App.runtime.saveTimer = null;
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(App.state));
      return true;
    } catch (err) {
      console.error("[Storage] Lỗi lưu localStorage:", err);
      showToast("Bộ nhớ trình duyệt đã đầy hoặc bị khóa — hãy xuất backup JSON!", "error", 5000);
      return false;
    }
  }

  function saveState(immediate) {
    if (immediate) return saveStateNow();
    if (App.runtime.saveTimer) {
      clearTimeout(App.runtime.saveTimer);
    }
    App.runtime.saveTimer = setTimeout(function () {
      App.runtime.saveTimer = null;
      saveStateNow();
    }, 120);
    return true;
  }

  function getEffectiveSyncUrl() {
    const sUrl = App.state && App.state.settings ? String(App.state.settings.syncUrl || "").trim() : "";
    if (sUrl) return sUrl;
    const indexObj = window.DECK_INDEX || window.DECKS_INDEX;
    if (indexObj && typeof indexObj.syncUrl === "string" && indexObj.syncUrl.trim()) {
      return indexObj.syncUrl.trim();
    }
    return DEFAULT_SYNC_URL;
  }

  function countDirtyItems() {
    const pCount = Object.keys(App.state.dirtyProgressKeys || {}).length;
    const eCount = Object.keys(App.state.dirtyEditKeys || {}).length;
    return pCount + eCount;
  }

  /* ==================== BACKUP EXPORT / IMPORT / RESET ==================== */

  function buildBackupPayload() {
    const ts = nowSec();
    return {
      app: "knowt-srs",
      formatVersion: 2,
      schemaVersion: STATE_SCHEMA_VERSION,
      exportedAt: ts,
      exportedAtIso: new Date(ts * 1000).toISOString(),
      deviceId: App.state.deviceId,
      settings: App.state.settings,
      progress: App.state.progress,
      wordEdits: App.state.wordEdits,
      customDecks: App.state.customDecks,
      deckMetaCache: App.state.deckMetaCache,
      syncMeta: App.state.syncMeta
    };
  }

  function exportBackupJson() {
    const payload = buildBackupPayload();
    const dt = new Date();
    const pad = function (n) { return n < 10 ? "0" + n : String(n); };
    const filename =
      "knowt_srs_backup_" +
      dt.getFullYear() +
      pad(dt.getMonth() + 1) +
      pad(dt.getDate()) +
      "_" +
      pad(dt.getHours()) +
      pad(dt.getMinutes()) +
      pad(dt.getSeconds()) +
      ".json";
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1500);
    return { filename: filename, bytes: jsonStr.length };
  }

  function importBackupJsonFile(file) {
    return new Promise(function (resolve, reject) {
      if (!file) {
        reject(new Error("Chưa chọn file backup JSON."));
        return;
      }
      const reader = new FileReader();
      reader.onerror = function () {
        reject(new Error("Không thể đọc file backup."));
      };
      reader.onload = function () {
        try {
          const text = String(reader.result || "").replace(/^\uFEFF/, "");
          const parsed = JSON.parse(text);
          if (!isPlainObject(parsed)) {
            throw new Error("Cấu trúc file backup không hợp lệ.");
          }
          const incoming = normalizeStateObject(parsed);
          const stats = mergeStateInto(App.state, incoming, {
            settingsMode: isPlainObject(parsed.settings) ? "preferIncoming" : "preferTarget",
            markDirty: true
          });
          App.state.skipLegacyMigration = false;
          applyFontSettings(App.state.settings.fontSize);
          saveStateNow();
          resolve({
            progressAdded: stats.progressAdded,
            progressUpdated: stats.progressUpdated,
            editsMerged: stats.editsMerged,
            decksMerged: stats.decksMerged,
            totalProgress: Object.keys(App.state.progress).length
          });
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      reader.readAsText(file, "utf-8");
    });
  }

  function resetLocalProgress(options) {
    const opts = options || {};
    App.state.progress = {};
    App.state.dirtyProgressKeys = {};
    if (opts.clearEdits !== false) {
      App.state.wordEdits = {};
      App.state.dirtyEditKeys = {};
    }
    if (opts.clearCustomDecks) {
      App.state.customDecks = [];
    }
    App.state.skipLegacyMigration = true;
    App.state.syncMeta = {
      lastPullAt: 0,
      lastPushAt: 0,
      lastSyncAt: 0,
      lastError: "",
      lastStatus: "idle"
    };
    saveStateNow();
  }

  /* ==================== RUNTIME STATE ==================== */

  App.runtime = App.runtime || {
    currentScreen: "lobby",
    currentFolder: "",
    deckEntries: [],
    deckCache: Object.create(null),
    deckLoadPromises: Object.create(null),
    progressDeckId: "",
    progressSearch: "",
    activeQuiz: null,
    editTarget: null,
    syncInFlight: false,
    syncTimer: null,
    saveTimer: null,
    openModalId: ""
  };

  /* ==================== DOM & UI UTILITIES ==================== */

  function $(id) {
    return document.getElementById(id);
  }

  function qs(selector, root) {
    return (root || document).querySelector(selector);
  }

  function qsa(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  function showLoading(text) {
    const el = $("global-loading");
    const label = $("loading-text");
    if (label && text) label.textContent = text;
    if (el) el.classList.remove("hidden");
  }

  function hideLoading() {
    const el = $("global-loading");
    if (el) el.classList.add("hidden");
  }

  function showToast(message, type, durationMs) {
    const container = $("toast-container");
    if (!container) return;
    const toast = document.createElement("div");
    const kind = type || "info";
    toast.className = "toast is-" + kind;
    toast.textContent = String(message || "");
    container.appendChild(toast);

    while (container.children.length > 3) {
      container.removeChild(container.firstChild);
    }

    const life = Math.max(1400, toInt(durationMs, 2600));
    setTimeout(function () {
      toast.classList.add("is-leaving");
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 220);
    }, life);
  }

  function applyFontSettings(fontSize) {
    const fs = normalizeFontSize(fontSize || (App.state && App.state.settings && App.state.settings.fontSize));
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--fs-q-main", fs.qMain + "px");
    rootStyle.setProperty("--fs-q-sub", fs.qSub + "px");
    rootStyle.setProperty("--fs-opt-main", fs.optMain + "px");
    rootStyle.setProperty("--fs-mean-note", fs.meanNote + "px");
    return fs;
  }

  function switchScreen(screenName) {
    const map = {
      lobby: "screen-lobby",
      progress: "screen-progress",
      quiz: "screen-quiz"
    };
    const targetName = hasOwn(map, screenName) ? screenName : "lobby";
    Object.keys(map).forEach(function (name) {
      const el = $(map[name]);
      if (el) {
        if (name === targetName) el.classList.remove("hidden");
        else el.classList.add("hidden");
      }
    });
    App.runtime.currentScreen = targetName;
    window.scrollTo(0, 0);
  }

  function openModal(modalId) {
    const el = $(modalId);
    if (!el) return false;
    el.classList.remove("hidden");
    App.runtime.openModalId = modalId;
    document.body.style.overflow = "hidden";
    return true;
  }

  function closeModal(modalId) {
    const el = $(modalId);
    if (el) el.classList.add("hidden");
    const stillOpen = qsa(".modal").filter(function (m) {
      return !m.classList.contains("hidden");
    });
    if (stillOpen.length === 0) {
      App.runtime.openModalId = "";
      document.body.style.overflow = "";
    } else {
      App.runtime.openModalId = stillOpen[stillOpen.length - 1].id;
    }
  }

  function closeAllModals() {
    qsa(".modal").forEach(function (m) {
      m.classList.add("hidden");
    });
    App.runtime.openModalId = "";
    document.body.style.overflow = "";
  }

  function updateCloudIndicator(status, text) {
    const dot = $("cloud-dot");
    const label = $("cloud-status-text");
    const valid = new Set(["idle", "ok", "dirty", "syncing", "error"]);
    const finalStatus = valid.has(status) ? status : "idle";
    if (dot) {
      dot.className = "cloud-dot is-" + finalStatus;
    }
    if (label && text !== undefined) {
      label.textContent = text;
    }
    if (App.state && App.state.syncMeta) {
      App.state.syncMeta.lastStatus = finalStatus;
    }
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.constants = {
    STORAGE_KEY: STORAGE_KEY,
    LEGACY_STORAGE_KEYS: LEGACY_STORAGE_KEYS,
    STATE_SCHEMA_VERSION: STATE_SCHEMA_VERSION,
    DEFAULT_SYNC_URL: DEFAULT_SYNC_URL,
    SRS_LEVELS: SRS_LEVELS,
    LEVEL_META: LEVEL_META,
    FONT_LIMITS: FONT_LIMITS,
    FONT_DEFAULTS: FONT_DEFAULTS,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS
  };

  App.utils = {
    hasOwn: hasOwn,
    isPlainObject: isPlainObject,
    isSafeKey: isSafeKey,
    clampNumber: clampNumber,
    toInt: toInt,
    round4: round4,
    nowSec: nowSec,
    toUnixSec: toUnixSec,
    normalizeText: normalizeText,
    normalizeKeyText: normalizeKeyText,
    escapeHtml: escapeHtml,
    naturalCompare: naturalCompare,
    normalizeDeckId: normalizeDeckId,
    makeProgressKey: makeProgressKey,
    parseProgressKey: parseProgressKey,
    slugifyId: slugifyId,
    normalizeLevel: normalizeLevel,
    formatDurationShort: formatDurationShort,
    formatIntervalDays: formatIntervalDays,
    formatDueLabel: formatDueLabel,
    formatDateTimeShort: formatDateTimeShort,
    formatRelativeUpdated: formatRelativeUpdated,
    splitTwoLinesFront: splitTwoLinesFront,
    splitBackLines: splitBackLines,
    shortHash: shortHash,
    normalizeFontSize: normalizeFontSize,
    normalizeSettings: normalizeSettings,
    normalizeProgressRecord: normalizeProgressRecord,
    normalizeWordEditRecord: normalizeWordEditRecord,
    normalizeCustomDeck: normalizeCustomDeck,
    shouldReplaceProgress: shouldReplaceProgress,
    shouldReplaceEdit: shouldReplaceEdit
  };

  App.storage = {
    loadState: loadState,
    saveState: saveState,
    saveStateNow: saveStateNow,
    mergeStateInto: mergeStateInto,
    getEffectiveSyncUrl: getEffectiveSyncUrl,
    countDirtyItems: countDirtyItems,
    buildBackupPayload: buildBackupPayload,
    exportBackupJson: exportBackupJson,
    importBackupJsonFile: importBackupJsonFile,
    resetLocalProgress: resetLocalProgress
  };

  App.ui = {
    $: $,
    qs: qs,
    qsa: qsa,
    showLoading: showLoading,
    hideLoading: hideLoading,
    showToast: showToast,
    applyFontSettings: applyFontSettings,
    switchScreen: switchScreen,
    openModal: openModal,
    closeModal: closeModal,
    closeAllModals: closeAllModals,
    updateCloudIndicator: updateCloudIndicator
  };

  // Nạp trạng thái ngay khi file chạy để các module sau luôn có sẵn App.state
  loadState();
  applyFontSettings(App.state.settings.fontSize);

  // Ghi bù trước khi đóng tab hoặc chuyển nền trên điện thoại
  window.addEventListener("pagehide", function () {
    if (App.runtime.saveTimer) saveStateNow();
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden" && App.runtime.saveTimer) {
      saveStateNow();
    }
  });
})();
