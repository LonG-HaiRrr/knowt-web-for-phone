/*
 * Phần 8: js/03_data_sync.js
 * Danh sách chức năng chính:
 * - Quản lý chỉ mục bài học (getDeckEntries, getDeckEntry, getFolderTree, getDeckIdsInFolder, reloadDeckIndexScript)
 * - Nạp JSON bài học kèm cache-busting ?v=<version> & mã hóa UTF-8 đường dẫn (loadDeck, loadDeckCards, preloadDecks, invalidateDeckCache)
 * - Chuẩn hóa thẻ đa cấu trúc (normalizeCard, khớp đủ 7 định dạng với Python) + phủ WORD_EDITS (getWordEdit, applyWordEditToCard, reapplyEditsToDeckCache)
 * - Gọi API Google Apps Script an toàn (apiGet/apiPost có timeout, POST text/plain tránh lỗi CORS preflight)
 * - Đồng bộ 2 chiều Google Sheets (testConnection, pullFromCloud, pushToCloud có chia lô 200 dòng, pushSingleWordEdit, syncNow)
 * - Tự động đồng bộ nền có debounce (scheduleBackgroundSync) + cập nhật thanh trạng thái Cloud (refreshCloudIndicatorFromState)
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const U = App.utils;
  const S = App.storage;
  const UI = App.ui;

  /* ==================== CONSTANTS ==================== */

  const LIST_CONTAINER_KEYS = ["cards", "items", "words", "data", "flashcards"];
  const PUSH_CHUNK_SIZE = 200;
  const DEFAULT_GET_TIMEOUT_MS = 25000;
  const DEFAULT_POST_TIMEOUT_MS = 35000;
  const DEFAULT_BG_SYNC_DELAY_MS = 2200;

  let activeSyncPromise = null;

  /* ==================== INTERNAL HELPERS ==================== */

  function emitDataUpdated(detail) {
    try {
      document.dispatchEvent(
        new CustomEvent("knowt:data-updated", { detail: detail || {} })
      );
    } catch (_err) {
      /* Bỏ qua nếu môi trường cũ không hỗ trợ CustomEvent */
    }
  }

  function encodeRelativePath(relPath) {
    return String(relPath || "")
      .replace(/\\/g, "/")
      .split("/")
      .filter(function (seg) { return seg.length > 0; })
      .map(function (seg) { return encodeURIComponent(seg); })
      .join("/");
  }

  function buildDeckFetchUrl(entry, bustToken) {
    let path = String(entry.path || "").trim().replace(/\\/g, "/");
    if (!path) {
      const rel = String(entry.relPath || entry.file || "").trim().replace(/\\/g, "/");
      if (rel) {
        path = /^data\//i.test(rel) ? rel : "data/" + rel;
      } else if (entry.id) {
        const cleanId = U.normalizeDeckId(entry.id);
        path = "data/" + cleanId + ".json";
      }
    }
    path = path.replace(/^\.\/+/, "");
    const encoded = encodeRelativePath(path);
    const v = bustToken !== undefined && bustToken !== null && String(bustToken) !== ""
      ? String(bustToken)
      : String(entry.version || entry.updatedAt || U.nowSec());
    return encoded + "?v=" + encodeURIComponent(v);
  }

  function normalizeFolderPath(folder) {
    const clean = String(folder || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/+/g, "/");
    return clean === "." ? "" : clean;
  }

  function readRawIndexObject() {
    const idx = window.DECK_INDEX || window.DECKS_INDEX;
    if (U.isPlainObject(idx) && Array.isArray(idx.decks)) {
      return idx;
    }
    if (Array.isArray(idx)) {
      return { decks: idx, generatedAt: 0, syncUrl: "" };
    }
    return { decks: [], generatedAt: 0, syncUrl: "" };
  }

  function normalizeIndexEntry(raw) {
    if (!U.isPlainObject(raw)) return null;
    const rawRel = String(raw.relPath || raw.file || raw.path || "").trim().replace(/\\/g, "/");
    let rawId = raw.id !== undefined ? String(raw.id) : rawRel;
    const id = U.normalizeDeckId(rawId);
    if (!id) return null;

    let relPath = rawRel;
    if (/^data\//i.test(relPath)) relPath = relPath.slice(5);
    if (!relPath) relPath = id + ".json";
    if (!/\.json$/i.test(relPath)) relPath += ".json";

    let fullPath = String(raw.path || "").trim().replace(/\\/g, "/");
    if (!fullPath) {
      fullPath = "data/" + relPath;
    } else if (!/^data\//i.test(fullPath) && !/^https?:\/\//i.test(fullPath)) {
      fullPath = "data/" + fullPath.replace(/^\.\/+/, "");
    }

    let folder = raw.folder !== undefined ? normalizeFolderPath(raw.folder) : "";
    if (!raw.folder && id.indexOf("/") > 0) {
      folder = normalizeFolderPath(id.slice(0, id.lastIndexOf("/")));
    }

    const rawName = raw.title || raw.name || id.split("/").pop() || id;
    const name = U.normalizeText(String(rawName).replace(/_/g, " "));
    const count = Math.max(0, U.toInt(raw.count, 0));
    const updatedAt = U.toUnixSec(raw.updatedAt || raw.updated_at);
    const hash = String(raw.hash || "");
    const version = String(raw.version || (updatedAt ? updatedAt + (hash ? "-" + hash : "") : hash));

    const cachedMeta = (App.state.deckMetaCache && App.state.deckMetaCache[id]) || null;
    const finalCount = count > 0 ? count : (cachedMeta ? Math.max(0, U.toInt(cachedMeta.count, 0)) : 0);

    return {
      id: id,
      name: name,
      title: name,
      folder: folder,
      path: fullPath,
      relPath: relPath,
      file: relPath,
      count: finalCount,
      updatedAt: updatedAt,
      hash: hash,
      version: version,
      isLocal: false
    };
  }

  function normalizeCustomDeckEntry(deck) {
    const d = U.normalizeCustomDeck(deck);
    if (!d) return null;
    return {
      id: d.id,
      name: d.title,
      title: d.title,
      folder: normalizeFolderPath(d.folder),
      path: "",
      relPath: "",
      file: "",
      count: Array.isArray(d.cards) ? d.cards.length : d.count,
      updatedAt: d.updatedAt,
      hash: "local",
      version: "local-" + d.updatedAt,
      isLocal: true,
      rawLocalDeck: d
    };
  }

  /* ==================== DECK INDEX & FOLDER HELPERS ==================== */

  function buildDeckEntries() {
    const rawIdx = readRawIndexObject();
    const entries = [];
    const seen = new Set();

    for (let i = 0; i < rawIdx.decks.length; i++) {
      const entry = normalizeIndexEntry(rawIdx.decks[i]);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
    }

    const customList = (App.state && Array.isArray(App.state.customDecks))
      ? App.state.customDecks
      : [];
    for (let i = 0; i < customList.length; i++) {
      const localEntry = normalizeCustomDeckEntry(customList[i]);
      if (!localEntry || seen.has(localEntry.id)) continue;
      seen.add(localEntry.id);
      entries.push(localEntry);
    }

    entries.sort(function (a, b) {
      const fCmp = U.naturalCompare(a.folder, b.folder);
      if (fCmp !== 0) return fCmp;
      return U.naturalCompare(a.name, b.name);
    });

    App.runtime.deckEntries = entries;
    return entries;
  }

  function getDeckEntries(forceRebuild) {
    if (forceRebuild || !Array.isArray(App.runtime.deckEntries) || App.runtime.deckEntries.length === 0) {
      return buildDeckEntries();
    }
    return App.runtime.deckEntries;
  }

  function getDeckEntry(deckId) {
    const target = U.normalizeDeckId(deckId);
    if (!target) return null;
    const entries = getDeckEntries(false);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.id === target) return e;
      if (e.relPath && U.normalizeDeckId(e.relPath) === target) return e;
      if (e.file && U.normalizeDeckId(e.file) === target) return e;
    }
    const lowerTarget = target.toLowerCase();
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].id.toLowerCase() === lowerTarget) return entries[i];
    }
    return null;
  }

  function getDeckIdsInFolder(folderPath, recursive) {
    const target = normalizeFolderPath(folderPath);
    const isRec = recursive !== false;
    const entries = getDeckEntries(false);
    const ids = [];

    for (let i = 0; i < entries.length; i++) {
      const df = normalizeFolderPath(entries[i].folder);
      if (!target) {
        if (isRec || df === "") ids.push(entries[i].id);
      } else if (df === target || (isRec && df.indexOf(target + "/") === 0)) {
        ids.push(entries[i].id);
      }
    }
    return ids;
  }

  function getFolderChildren(currentFolder) {
    const base = normalizeFolderPath(currentFolder);
    const prefix = base ? base + "/" : "";
    const entries = getDeckEntries(false);
    const folderMap = Object.create(null);
    const directDecks = [];

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const df = normalizeFolderPath(entry.folder);

      if (df === base) {
        directDecks.push(entry);
        continue;
      }

      if (!prefix || df.indexOf(prefix) === 0) {
        const rest = prefix ? df.slice(prefix.length) : df;
        const nextSlash = rest.indexOf("/");
        const childName = nextSlash >= 0 ? rest.slice(0, nextSlash) : rest;
        if (!childName || !U.isSafeKey(childName)) continue;
        const childPath = prefix ? prefix + childName : childName;

        if (!folderMap[childName]) {
          folderMap[childName] = {
            name: childName,
            path: childPath,
            decks: []
          };
        }
        folderMap[childName].decks.push(entry);
      }
    }

    const folders = Object.keys(folderMap)
      .map(function (k) { return folderMap[k]; })
      .sort(function (a, b) { return U.naturalCompare(a.name, b.name); });

    return {
      folders: folders,
      decks: directDecks
    };
  }

  function reloadDeckIndexScript() {
    return new Promise(function (resolve, reject) {
      const existing = document.querySelectorAll('script[data-dynamic-index="1"]');
      for (let i = 0; i < existing.length; i++) {
        if (existing[i].parentNode) existing[i].parentNode.removeChild(existing[i]);
      }

      const script = document.createElement("script");
      script.src = "decks_index.js?v=" + Date.now();
      script.async = true;
      script.setAttribute("data-dynamic-index", "1");

      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error("Quá thời gian tải lại decks_index.js."));
      }, 15000);

      script.onload = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        invalidateDeckCache();
        const entries = buildDeckEntries();
        emitDataUpdated({ source: "index_reload", totalDecks: entries.length });
        resolve(entries);
      };

      script.onerror = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("Không tải được decks_index.js mới nhất."));
      };

      document.head.appendChild(script);
    });
  }

  /* ==================== CARD NORMALIZATION & WORD_EDITS OVERLAY ==================== */

  function detectCardSchema(raw) {
    if (Array.isArray(raw)) return "pair_list";
    if (!U.isPlainObject(raw)) return "unknown";
    if (U.hasOwn(raw, "hira_kata")) return "hira_kata_kanji";
    if (U.hasOwn(raw, "front") || U.hasOwn(raw, "back")) return "front_back";
    if (U.hasOwn(raw, "term") || U.hasOwn(raw, "definition")) return "term_def";
    if (U.hasOwn(raw, "word") || U.hasOwn(raw, "meaning")) return "word_meaning";
    if (U.hasOwn(raw, "question") || U.hasOwn(raw, "answer")) return "question_answer";
    if (U.hasOwn(raw, "q") || U.hasOwn(raw, "a")) return "q_a";
    return "unknown";
  }

  function extractRawFrontBack(raw, schema) {
    if (schema === "pair_list") {
      return {
        rawFront: U.normalizeText(raw.length > 0 ? raw[0] : ""),
        rawBack: U.normalizeText(raw.length > 1 ? raw[1] : ""),
        rawHira: "",
        rawKanji: ""
      };
    }
    if (!U.isPlainObject(raw)) {
      return { rawFront: "", rawBack: "", rawHira: "", rawKanji: "" };
    }
    if (schema === "hira_kata_kanji") {
      const hira = U.normalizeText(raw.hira_kata);
      const kanji = U.normalizeText(raw.kanji);
      const backVal = raw.meaning !== undefined
        ? raw.meaning
        : raw.definition !== undefined
          ? raw.definition
          : raw.back;
      const front = hira && kanji
        ? hira + "\n" + kanji
        : (hira || kanji);
      return {
        rawFront: front,
        rawBack: U.normalizeText(backVal),
        rawHira: hira,
        rawKanji: kanji
      };
    }
    if (schema === "front_back") {
      return { rawFront: U.normalizeText(raw.front), rawBack: U.normalizeText(raw.back), rawHira: "", rawKanji: "" };
    }
    if (schema === "term_def") {
      return { rawFront: U.normalizeText(raw.term), rawBack: U.normalizeText(raw.definition), rawHira: "", rawKanji: "" };
    }
    if (schema === "word_meaning") {
      return { rawFront: U.normalizeText(raw.word), rawBack: U.normalizeText(raw.meaning), rawHira: "", rawKanji: "" };
    }
    if (schema === "question_answer") {
      return { rawFront: U.normalizeText(raw.question), rawBack: U.normalizeText(raw.answer), rawHira: "", rawKanji: "" };
    }
    if (schema === "q_a") {
      return { rawFront: U.normalizeText(raw.q), rawBack: U.normalizeText(raw.a), rawHira: "", rawKanji: "" };
    }
    return { rawFront: "", rawBack: "", rawHira: "", rawKanji: "" };
  }

  function refreshCardDisplayFields(card, frontText, backText) {
    const normFront = U.normalizeText(frontText);
    const normBack = U.normalizeText(backText);
    const fParts = U.splitTwoLinesFront(normFront);
    const bParts = U.splitBackLines(normBack);

    card.front = normFront;
    card.back = normBack;
    card.hira = fParts.hira;
    card.kanji = fParts.kanji;
    card.meaning = bParts.meaning || normBack;
    card.note = bParts.note;
    card.speechText = fParts.hira || fParts.kanji || normFront;
    return card;
  }

  function getWordEdit(deckId, cardKey) {
    if (!App.state || !App.state.wordEdits) return null;
    const fullKey = U.makeProgressKey(deckId, cardKey);
    if (!U.isSafeKey(fullKey)) return null;
    return App.state.wordEdits[fullKey] || null;
  }

  function applyWordEditToCard(card, deckId) {
    if (!card) return card;
    const normDeck = U.normalizeDeckId(deckId || card.deckId);
    let edit = getWordEdit(normDeck, card.cardKey);

    // Khớp dự phòng nếu edit cũ lưu theo mặt trước hoặc hira_kata gốc
    if (!edit && App.state && App.state.wordEdits) {
      const fallbacks = [card.origHira, card.origFront, String(card.rawIndex)];
      for (let i = 0; i < fallbacks.length; i++) {
        const fb = String(fallbacks[i] || "").trim();
        if (!fb || fb === card.cardKey) continue;
        const found = getWordEdit(normDeck, fb);
        if (found) {
          edit = found;
          break;
        }
      }
    }

    if (!edit || edit.status === "reverted") {
      refreshCardDisplayFields(card, card.origFront, card.origBack);
      card.isEdited = false;
      card.editStatus = "";
      card.editUpdatedAt = 0;
      return card;
    }

    // Nếu bản edit đã applied trên Python nhưng JSON hiện tại đã bị sửa tay sang nội dung khác -> ưu tiên JSON
    if (
      edit.status === "applied" &&
      edit.origFront &&
      card.origFront !== edit.origFront &&
      card.origFront !== edit.front
    ) {
      refreshCardDisplayFields(card, card.origFront, card.origBack);
      card.isEdited = false;
      card.editStatus = "";
      card.editUpdatedAt = 0;
      return card;
    }

    const effectiveFront = edit.front !== undefined ? edit.front : card.origFront;
    const effectiveBack = edit.back !== undefined ? edit.back : card.origBack;
    refreshCardDisplayFields(card, effectiveFront, effectiveBack);
    card.isEdited = true;
    card.editStatus = edit.status || "pending";
    card.editUpdatedAt = U.toUnixSec(edit.updatedAt);
    return card;
  }

  function normalizeCard(raw, deckId, index) {
    const schema = detectCardSchema(raw);
    const normDeck = U.normalizeDeckId(deckId);
    const extracted = extractRawFrontBack(raw, schema);

    let explicitKey = "";
    if (U.isPlainObject(raw)) {
      const candidates = [raw.card_key, raw.key, raw.id];
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i] !== undefined && candidates[i] !== null && String(candidates[i]).trim() !== "") {
          explicitKey = String(candidates[i]).trim();
          break;
        }
      }
    }

    const cardKey = explicitKey || ("idx:" + index);
    const fOrigParts = extracted.rawHira || extracted.rawKanji
      ? { hira: extracted.rawHira, kanji: extracted.rawKanji }
      : U.splitTwoLinesFront(extracted.rawFront);

    const card = {
      deckId: normDeck,
      cardKey: cardKey,
      fullKey: U.makeProgressKey(normDeck, cardKey),
      rawIndex: index,
      rawSchema: schema,
      origFront: extracted.rawFront,
      origBack: extracted.rawBack,
      origHira: fOrigParts.hira,
      origKanji: fOrigParts.kanji,
      front: "",
      back: "",
      hira: "",
      kanji: "",
      meaning: "",
      note: "",
      speechText: "",
      isEdited: false,
      editStatus: "",
      editUpdatedAt: 0
    };

    applyWordEditToCard(card, normDeck);
    return card;
  }

  function extractCardsArray(rawJson) {
    if (Array.isArray(rawJson)) return rawJson;
    if (U.isPlainObject(rawJson)) {
      for (let i = 0; i < LIST_CONTAINER_KEYS.length; i++) {
        const key = LIST_CONTAINER_KEYS[i];
        if (Array.isArray(rawJson[key])) return rawJson[key];
      }
    }
    throw new Error("Cấu trúc file JSON bài học không hợp lệ.");
  }

  function reapplyEditsToDeckCache(deckId) {
    const cache = App.runtime.deckCache;
    if (!cache) return 0;
    const ids = deckId
      ? [U.normalizeDeckId(deckId)]
      : Object.keys(cache);
    let touched = 0;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const deckObj = cache[id];
      if (!deckObj || !Array.isArray(deckObj.cards)) continue;
      for (let j = 0; j < deckObj.cards.length; j++) {
        applyWordEditToCard(deckObj.cards[j], id);
        touched++;
      }
    }
    return touched;
  }

  /* ==================== DECK LOADING & CACHE ==================== */

  function invalidateDeckCache(deckId) {
    if (!deckId) {
      App.runtime.deckCache = Object.create(null);
      App.runtime.deckLoadPromises = Object.create(null);
      return;
    }
    const id = U.normalizeDeckId(deckId);
    delete App.runtime.deckCache[id];
    delete App.runtime.deckLoadPromises[id];
  }

  function updateDeckMetaCache(entry, actualCount) {
    if (!entry || !U.isSafeKey(entry.id)) return;
    if (!App.state.deckMetaCache) App.state.deckMetaCache = {};
    const prev = App.state.deckMetaCache[entry.id];
    const next = {
      count: Math.max(0, U.toInt(actualCount, entry.count)),
      updatedAt: entry.updatedAt || 0,
      hash: entry.hash || "",
      name: entry.name || "",
      folder: entry.folder || ""
    };
    entry.count = next.count;
    if (
      !prev ||
      prev.count !== next.count ||
      prev.updatedAt !== next.updatedAt ||
      prev.hash !== next.hash ||
      prev.name !== next.name ||
      prev.folder !== next.folder
    ) {
      App.state.deckMetaCache[entry.id] = next;
      S.saveState(false);
    }
  }

  function loadDeck(deckId, options) {
    const opts = options || {};
    const normId = U.normalizeDeckId(deckId);
    if (!normId) {
      return Promise.reject(new Error("Thiếu mã bài học (deckId)."));
    }

    const force = Boolean(opts.force);
    if (!force && App.runtime.deckCache[normId]) {
      return Promise.resolve(App.runtime.deckCache[normId]);
    }
    if (!force && App.runtime.deckLoadPromises[normId]) {
      return App.runtime.deckLoadPromises[normId];
    }

    const entry = getDeckEntry(normId);
    if (!entry) {
      return Promise.reject(new Error("Không tìm thấy bài học: " + normId));
    }

    if (entry.isLocal) {
      const localDeck = (App.state.customDecks || []).find(function (d) {
        return U.normalizeDeckId(d.id) === entry.id;
      });
      if (!localDeck) {
        return Promise.reject(new Error("Bài học tự nhập không còn tồn tại."));
      }
      const rawCards = Array.isArray(localDeck.cards) ? localDeck.cards : [];
      const cards = rawCards.map(function (raw, idx) {
        return normalizeCard(raw, entry.id, idx);
      });
      const deckObj = { entry: entry, cards: cards, loadedAt: U.nowSec() };
      App.runtime.deckCache[entry.id] = deckObj;
      entry.count = cards.length;
      return Promise.resolve(deckObj);
    }

    const bustToken = force ? Date.now() : (entry.version || entry.updatedAt || U.nowSec());
    const url = buildDeckFetchUrl(entry, bustToken);

    const promise = fetch(url, {
      method: "GET",
      cache: force ? "no-store" : "default",
      credentials: "same-origin"
    })
      .then(function (resp) {
        if (!resp.ok) {
          throw new Error("Không tải được dữ liệu bài (HTTP " + resp.status + ").");
        }
        return resp.text();
      })
      .then(function (text) {
        const cleaned = String(text || "").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(cleaned);
        const rawCards = extractCardsArray(parsed);
        const cards = rawCards.map(function (raw, idx) {
          return normalizeCard(raw, entry.id, idx);
        });
        const deckObj = { entry: entry, cards: cards, loadedAt: U.nowSec() };
        App.runtime.deckCache[entry.id] = deckObj;
        updateDeckMetaCache(entry, cards.length);
        return deckObj;
      })
      .finally(function () {
        delete App.runtime.deckLoadPromises[entry.id];
      });

    App.runtime.deckLoadPromises[entry.id] = promise;
    return promise;
  }

  function loadDeckCards(deckId, options) {
    return loadDeck(deckId, options).then(function (deckObj) {
      return deckObj.cards;
    });
  }

  function preloadDecks(deckIds, options) {
    const list = Array.isArray(deckIds)
      ? Array.from(new Set(deckIds.map(U.normalizeDeckId).filter(Boolean)))
      : [];
    const results = Object.create(null);
    const errors = [];
    if (list.length === 0) return Promise.resolve({ loaded: results, errors: errors });

    const maxConc = 4;
    let cursor = 0;

    function worker() {
      if (cursor >= list.length) return Promise.resolve();
      const id = list[cursor++];
      return loadDeck(id, options)
        .then(function (deckObj) {
          results[id] = deckObj;
        })
        .catch(function (err) {
          errors.push({ deckId: id, error: err ? err.message : String(err) });
        })
        .then(worker);
    }

    const workers = [];
    const count = Math.min(maxConc, list.length);
    for (let i = 0; i < count; i++) workers.push(worker());

    return Promise.all(workers).then(function () {
      return { loaded: results, errors: errors };
    });
  }

  function getCachedCard(deckId, cardKey) {
    const normId = U.normalizeDeckId(deckId);
    const deckObj = App.runtime.deckCache && App.runtime.deckCache[normId];
    if (!deckObj || !Array.isArray(deckObj.cards)) return null;
    const key = String(cardKey || "").trim();
    for (let i = 0; i < deckObj.cards.length; i++) {
      if (deckObj.cards[i].cardKey === key) return deckObj.cards[i];
    }
    return null;
  }

  /* ==================== GOOGLE APPS SCRIPT TRANSPORT ==================== */

  function getSyncUrl() {
    return S.getEffectiveSyncUrl();
  }

  function isValidSyncUrl(url) {
    const s = String(url || "").trim();
    return /^https?:\/\/.+/i.test(s);
  }

  function parseAppsScriptResponse(text) {
    const raw = String(text || "").trim();
    if (!raw) {
      throw new Error("Google Apps Script trả về nội dung rỗng.");
    }
    if (raw.charAt(0) === "<" || /<!doctype html/i.test(raw)) {
      throw new Error("Nhận về trang HTML thay vì JSON — kiểm tra quyền triển khai Web App là 'Bất kỳ ai'.");
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (_err) {
      throw new Error("Phản hồi từ Google Sheets không đúng định dạng JSON.");
    }
    if (!U.isPlainObject(data)) {
      throw new Error("Dữ liệu trả về từ Apps Script không hợp lệ.");
    }
    return data;
  }

  function fetchWithTimeout(url, fetchOpts, timeoutMs) {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const ms = Math.max(4000, U.toInt(timeoutMs, DEFAULT_GET_TIMEOUT_MS));
    const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, ms) : null;

    const opts = Object.assign({ redirect: "follow", cache: "no-store" }, fetchOpts || {});
    if (ctrl) opts.signal = ctrl.signal;

    return fetch(url, opts)
      .then(function (resp) {
        if (!resp.ok) {
          throw new Error("Máy chủ đồng bộ lỗi HTTP " + resp.status + ".");
        }
        return resp.text();
      })
      .then(parseAppsScriptResponse)
      .catch(function (err) {
        if (err && err.name === "AbortError") {
          throw new Error("Quá thời gian kết nối tới Google Sheets.");
        }
        throw err instanceof Error ? err : new Error(String(err));
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  function apiGet(params, timeoutMs) {
    const url = getSyncUrl();
    if (!isValidSyncUrl(url)) {
      return Promise.reject(new Error("URL Google Apps Script chưa hợp lệ."));
    }
    const qs = new URLSearchParams();
    const p = params || {};
    Object.keys(p).forEach(function (k) {
      if (p[k] !== undefined && p[k] !== null && String(p[k]) !== "") {
        qs.set(k, String(p[k]));
      }
    });
    if (App.state.settings.syncToken) {
      qs.set("token", App.state.settings.syncToken);
    }
    qs.set("_t", String(Date.now()));
    const sep = url.indexOf("?") >= 0 ? "&" : "?";
    return fetchWithTimeout(url + sep + qs.toString(), { method: "GET" }, timeoutMs || DEFAULT_GET_TIMEOUT_MS);
  }

  function apiPost(payload, timeoutMs) {
    const url = getSyncUrl();
    if (!isValidSyncUrl(url)) {
      return Promise.reject(new Error("URL Google Apps Script chưa hợp lệ."));
    }
    const body = Object.assign({}, payload || {}, {
      device_id: App.state.deviceId
    });
    if (App.state.settings.syncToken) {
      body.token = App.state.settings.syncToken;
    }
    // Gửi text/plain để là CORS simple request, tránh lỗi preflight OPTIONS trên Apps Script
    return fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(body)
      },
      timeoutMs || DEFAULT_POST_TIMEOUT_MS
    );
  }

  /* ==================== PAYLOAD SERIALIZERS ==================== */

  function serializeProgressRecord(rec) {
    return {
      deck_id: rec.deckId,
      card_key: rec.cardKey,
      lv: U.normalizeLevel(rec.lv),
      sub_step: Math.max(0, U.toInt(rec.subStep, 0)),
      hard: Boolean(rec.hard),
      interval_days: U.round4(rec.intervalDays),
      due_at: U.toUnixSec(rec.dueAt),
      last_reviewed_at: U.toUnixSec(rec.lastReviewedAt),
      correct: Math.max(0, U.toInt(rec.correct, 0)),
      wrong: Math.max(0, U.toInt(rec.wrong, 0)),
      updated_at: U.toUnixSec(rec.updatedAt)
    };
  }

  function serializeWordEditRecord(edit) {
    return {
      deck_id: edit.deckId,
      card_key: edit.cardKey,
      front: U.normalizeText(edit.front),
      back: U.normalizeText(edit.back),
      orig_front: U.normalizeText(edit.origFront),
      orig_back: U.normalizeText(edit.origBack),
      updated_at: U.toUnixSec(edit.updatedAt),
      status: edit.status || "pending"
    };
  }

  function extractProgressArray(res) {
    const candidates = [res.records, res.progress, res.srs, res.items, res.rows, res.data];
    for (let i = 0; i < candidates.length; i++) {
      if (Array.isArray(candidates[i])) return candidates[i];
      if (U.isPlainObject(candidates[i])) {
        const obj = candidates[i];
        if (Array.isArray(obj.records)) return obj.records;
        if (Array.isArray(obj.progress)) return obj.progress;
        return Object.keys(obj).map(function (k) {
          const val = obj[k];
          if (!U.isPlainObject(val)) return null;
          const parsed = U.parseProgressKey(k);
          return parsed ? Object.assign({ deck_id: parsed.deckId, card_key: parsed.cardKey }, val) : val;
        }).filter(Boolean);
      }
    }
    return [];
  }

  function hasEditsField(res) {
    return (
      U.hasOwn(res, "edits") ||
      U.hasOwn(res, "wordEdits") ||
      U.hasOwn(res, "word_edits")
    );
  }

  function extractEditsArray(res) {
    const raw = res.edits !== undefined
      ? res.edits
      : res.wordEdits !== undefined
        ? res.wordEdits
        : res.word_edits;
    if (Array.isArray(raw)) return raw;
    if (U.isPlainObject(raw)) {
      return Object.keys(raw).map(function (k) {
        const val = raw[k];
        if (!U.isPlainObject(val)) return null;
        const parsed = U.parseProgressKey(k);
        return parsed ? Object.assign({ deck_id: parsed.deckId, card_key: parsed.cardKey }, val) : val;
      }).filter(Boolean);
    }
    return [];
  }

  /* ==================== CLOUD SYNC OPERATIONS ==================== */

  function refreshCloudIndicatorFromState() {
    if (App.runtime.syncInFlight) {
      UI.updateCloudIndicator("syncing", "Đang đồng bộ Google Sheets...");
      return;
    }
    const url = getSyncUrl();
    if (!isValidSyncUrl(url)) {
      UI.updateCloudIndicator("idle", "Chưa cấu hình URL Google Sheets");
      return;
    }
    const dirtyCount = S.countDirtyItems();
    const meta = App.state.syncMeta || {};
    if (dirtyCount > 0) {
      const msg = meta.lastError
        ? "Chưa đồng bộ " + dirtyCount + " mục (lỗi gần nhất)"
        : "Chờ đồng bộ " + dirtyCount + " mục";
      UI.updateCloudIndicator("dirty", msg);
      return;
    }
    if (meta.lastError) {
      UI.updateCloudIndicator("error", "Lỗi đồng bộ: " + meta.lastError);
      return;
    }
    if (meta.lastSyncAt > 0) {
      UI.updateCloudIndicator("ok", "Đã đồng bộ · " + U.formatDateTimeShort(meta.lastSyncAt));
      return;
    }
    UI.updateCloudIndicator("idle", "Sẵn sàng đồng bộ Google Sheets");
  }

  function testConnection() {
    UI.updateCloudIndicator("syncing", "Đang kiểm tra kết nối...");
    return apiGet({ action: "ping" }, 15000)
      .then(function (res) {
        if (res.ok === false) {
          throw new Error(res.error || "Apps Script trả về ok=false.");
        }
        App.state.syncMeta.lastError = "";
        S.saveState(false);
        refreshCloudIndicatorFromState();
        return {
          ok: true,
          message: res.message || "Kết nối Google Sheets thành công.",
          serverTime: res.serverTime || res.now || 0,
          stats: res.stats || null
        };
      })
      .catch(function (err) {
        const msg = err ? err.message : String(err);
        App.state.syncMeta.lastError = msg;
        S.saveState(false);
        refreshCloudIndicatorFromState();
        throw err;
      });
  }

  function mergeIncomingPull(rawProgressList, rawEditsList) {
    let progressAdded = 0;
    let progressUpdated = 0;
    let editsMerged = 0;

    for (let i = 0; i < rawProgressList.length; i++) {
      const rec = U.normalizeProgressRecord(rawProgressList[i], "", "");
      if (!rec) continue;
      const fullKey = U.makeProgressKey(rec.deckId, rec.cardKey);
      if (!U.isSafeKey(fullKey)) continue;
      const prev = App.state.progress[fullKey];
      if (!prev) {
        App.state.progress[fullKey] = rec;
        delete App.state.dirtyProgressKeys[fullKey];
        progressAdded++;
      } else if (U.shouldReplaceProgress(prev, rec)) {
        App.state.progress[fullKey] = rec;
        delete App.state.dirtyProgressKeys[fullKey];
        progressUpdated++;
      }
    }

    for (let i = 0; i < rawEditsList.length; i++) {
      const edit = U.normalizeWordEditRecord(rawEditsList[i], "", "");
      if (!edit) continue;
      edit.synced = true;
      const fullKey = U.makeProgressKey(edit.deckId, edit.cardKey);
      if (!U.isSafeKey(fullKey)) continue;
      const prev = App.state.wordEdits[fullKey];
      if (!prev || U.shouldReplaceEdit(prev, edit)) {
        App.state.wordEdits[fullKey] = edit;
        delete App.state.dirtyEditKeys[fullKey];
        editsMerged++;
      }
    }

    return {
      progressAdded: progressAdded,
      progressUpdated: progressUpdated,
      editsMerged: editsMerged
    };
  }

  function pullFromCloud(options) {
    const opts = options || {};
    const silent = Boolean(opts.silent);
    if (!silent) UI.updateCloudIndicator("syncing", "Đang kéo dữ liệu từ Sheets...");

    return apiGet({
      action: "pull",
      include_edits: "1",
      device_id: App.state.deviceId
    })
      .then(function (res) {
        if (res.ok === false) {
          throw new Error(res.error || "Lệnh pull thất bại.");
        }
        const progressRows = extractProgressArray(res);
        if (hasEditsField(res)) {
          return { progressRows: progressRows, editRows: extractEditsArray(res) };
        }
        // Tương thích ngược nếu bản Code.gs cũ chưa kèm edits trong action=pull
        return apiGet({ action: "get_edits", status: "all" })
          .then(function (eRes) {
            return {
              progressRows: progressRows,
              editRows: eRes && eRes.ok !== false ? extractEditsArray(eRes) : []
            };
          })
          .catch(function () {
            return { progressRows: progressRows, editRows: [] };
          });
      })
      .then(function (bundle) {
        const merged = mergeIncomingPull(bundle.progressRows, bundle.editRows);
        if (merged.editsMerged > 0) {
          reapplyEditsToDeckCache();
        }
        const ts = U.nowSec();
        App.state.syncMeta.lastPullAt = ts;
        App.state.syncMeta.lastSyncAt = ts;
        App.state.syncMeta.lastError = "";
        S.saveStateNow();
        refreshCloudIndicatorFromState();
        emitDataUpdated({ source: "pull", merged: merged });
        return Object.assign({ ok: true }, merged);
      });
  }

  function pushToCloud(options) {
    const opts = options || {};
    const full = Boolean(opts.full);
    const silent = Boolean(opts.silent);

    const progressMap = App.state.progress || {};
    const editMap = App.state.wordEdits || {};

    const progressKeys = full
      ? Object.keys(progressMap)
      : Object.keys(App.state.dirtyProgressKeys || {});
    const editKeys = full
      ? Object.keys(editMap)
      : Object.keys(App.state.dirtyEditKeys || {});

    const progressSnapshot = [];
    for (let i = 0; i < progressKeys.length; i++) {
      const k = progressKeys[i];
      if (!U.isSafeKey(k)) continue;
      const rec = progressMap[k];
      if (!rec) {
        delete App.state.dirtyProgressKeys[k];
        continue;
      }
      progressSnapshot.push({
        fullKey: k,
        updatedAt: U.toUnixSec(rec.updatedAt),
        payload: serializeProgressRecord(rec)
      });
    }

    const editSnapshot = [];
    for (let i = 0; i < editKeys.length; i++) {
      const k = editKeys[i];
      if (!U.isSafeKey(k)) continue;
      const edit = editMap[k];
      if (!edit) {
        delete App.state.dirtyEditKeys[k];
        continue;
      }
      editSnapshot.push({
        fullKey: k,
        updatedAt: U.toUnixSec(edit.updatedAt),
        payload: serializeWordEditRecord(edit)
      });
    }

    if (progressSnapshot.length === 0 && editSnapshot.length === 0) {
      return Promise.resolve({ ok: true, skipped: true, pushedProgress: 0, pushedEdits: 0 });
    }

    if (!silent) UI.updateCloudIndicator("syncing", "Đang đẩy dữ liệu lên Sheets...");

    const batches = [];
    if (progressSnapshot.length === 0) {
      batches.push({ pItems: [], eItems: editSnapshot });
    } else {
      for (let i = 0; i < progressSnapshot.length; i += PUSH_CHUNK_SIZE) {
        batches.push({
          pItems: progressSnapshot.slice(i, i + PUSH_CHUNK_SIZE),
          eItems: i === 0 ? editSnapshot : []
        });
      }
    }

    let pushedProgress = 0;
    let pushedEdits = 0;

    let chain = Promise.resolve();
    for (let b = 0; b < batches.length; b++) {
      (function (batch) {
        chain = chain.then(function () {
          const reqBody = {
            action: "push",
            records: batch.pItems.map(function (it) { return it.payload; }),
            progress: batch.pItems.map(function (it) { return it.payload; }),
            edits: batch.eItems.map(function (it) { return it.payload; })
          };
          return apiPost(reqBody).then(function (res) {
            if (res.ok === false) {
              throw new Error(res.error || "Lệnh push thất bại.");
            }
            // Chỉ xóa dirty nếu bản cục bộ chưa bị sửa mới hơn trong lúc đang gửi mạng
            for (let j = 0; j < batch.pItems.length; j++) {
              const item = batch.pItems[j];
              const cur = App.state.progress[item.fullKey];
              if (!cur || U.toUnixSec(cur.updatedAt) <= item.updatedAt) {
                delete App.state.dirtyProgressKeys[item.fullKey];
              }
            }
            for (let j = 0; j < batch.eItems.length; j++) {
              const item = batch.eItems[j];
              const cur = App.state.wordEdits[item.fullKey];
              if (cur && U.toUnixSec(cur.updatedAt) <= item.updatedAt) {
                cur.synced = true;
                delete App.state.dirtyEditKeys[item.fullKey];
              }
            }
            pushedProgress += batch.pItems.length;
            pushedEdits += batch.eItems.length;
          });
        });
      })(batches[b]);
    }

    return chain.then(function () {
      const ts = U.nowSec();
      App.state.syncMeta.lastPushAt = ts;
      App.state.syncMeta.lastSyncAt = ts;
      App.state.syncMeta.lastError = "";
      S.saveStateNow();
      refreshCloudIndicatorFromState();
      return { ok: true, skipped: false, pushedProgress: pushedProgress, pushedEdits: pushedEdits };
    });
  }

  function pushSingleWordEdit(editRecord) {
    const norm = U.normalizeWordEditRecord(editRecord, "", "");
    if (!norm) {
      return Promise.reject(new Error("Bản sửa từ không hợp lệ."));
    }
    const serialized = serializeWordEditRecord(norm);
    const fullKey = U.makeProgressKey(norm.deckId, norm.cardKey);

    const reqBody = Object.assign({ action: "save_edit", edit: serialized }, serialized);
    return apiPost(reqBody, 20000)
      .catch(function () {
        // Fallback nếu Code.gs chỉ mở action=push
        return apiPost({ action: "push", records: [], edits: [serialized] }, 25000);
      })
      .then(function (res) {
        if (res && res.ok === false) {
          throw new Error(res.error || "Lưu bản sửa từ lên Google Sheets thất bại.");
        }
        const cur = App.state.wordEdits[fullKey];
        if (cur && U.toUnixSec(cur.updatedAt) <= norm.updatedAt) {
          cur.synced = true;
          delete App.state.dirtyEditKeys[fullKey];
        }
        const ts = U.nowSec();
        App.state.syncMeta.lastPushAt = ts;
        App.state.syncMeta.lastSyncAt = ts;
        App.state.syncMeta.lastError = "";
        S.saveState(false);
        refreshCloudIndicatorFromState();
        return { ok: true, edit: norm };
      });
  }

  function syncNow(options) {
    const opts = options || {};
    const silent = Boolean(opts.silent);

    if (App.runtime.syncTimer) {
      clearTimeout(App.runtime.syncTimer);
      App.runtime.syncTimer = null;
    }

    if (activeSyncPromise) {
      return activeSyncPromise;
    }

    if (!isValidSyncUrl(getSyncUrl())) {
      refreshCloudIndicatorFromState();
      return Promise.resolve({ ok: false, skipped: true, reason: "missing_url" });
    }

    App.runtime.syncInFlight = true;
    UI.updateCloudIndicator("syncing", "Đang đồng bộ Google Sheets...");

    // Luồng an toàn nhất: Kéo & gộp LWW trước → đẩy phần cục bộ mới hơn còn nằm trong dirty
    activeSyncPromise = pullFromCloud({ silent: true })
      .then(function (pullRes) {
        return pushToCloud({ silent: true, full: Boolean(opts.full) }).then(function (pushRes) {
          return { ok: true, pull: pullRes, push: pushRes };
        });
      })
      .catch(function (err) {
        const msg = err ? err.message : String(err);
        App.state.syncMeta.lastError = msg;
        S.saveState(false);
        if (!silent) {
          UI.showToast("Đồng bộ thất bại: " + msg, "error", 3600);
        }
        return { ok: false, error: msg };
      })
      .finally(function () {
        App.runtime.syncInFlight = false;
        activeSyncPromise = null;
        refreshCloudIndicatorFromState();
      });

    return activeSyncPromise;
  }

  function scheduleBackgroundSync(delayMs) {
    if (!App.state || !App.state.settings || !App.state.settings.autoSync) {
      refreshCloudIndicatorFromState();
      return;
    }
    if (!isValidSyncUrl(getSyncUrl())) {
      refreshCloudIndicatorFromState();
      return;
    }

    refreshCloudIndicatorFromState();

    if (App.runtime.syncTimer) {
      clearTimeout(App.runtime.syncTimer);
    }
    const wait = Math.max(500, U.toInt(delayMs, DEFAULT_BG_SYNC_DELAY_MS));
    App.runtime.syncTimer = setTimeout(function () {
      App.runtime.syncTimer = null;
      syncNow({ silent: true });
    }, wait);
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.data = {
    buildDeckEntries: buildDeckEntries,
    getDeckEntries: getDeckEntries,
    getDeckEntry: getDeckEntry,
    getDeckIdsInFolder: getDeckIdsInFolder,
    getFolderChildren: getFolderChildren,
    reloadDeckIndexScript: reloadDeckIndexScript,
    normalizeCard: normalizeCard,
    refreshCardDisplayFields: refreshCardDisplayFields,
    getWordEdit: getWordEdit,
    applyWordEditToCard: applyWordEditToCard,
    reapplyEditsToDeckCache: reapplyEditsToDeckCache,
    invalidateDeckCache: invalidateDeckCache,
    loadDeck: loadDeck,
    loadDeckCards: loadDeckCards,
    preloadDecks: preloadDecks,
    getCachedCard: getCachedCard
  };

  App.sync = {
    getSyncUrl: getSyncUrl,
    isValidSyncUrl: isValidSyncUrl,
    apiGet: apiGet,
    apiPost: apiPost,
    testConnection: testConnection,
    pullFromCloud: pullFromCloud,
    pushToCloud: pushToCloud,
    pushSingleWordEdit: pushSingleWordEdit,
    syncNow: syncNow,
    scheduleBackgroundSync: scheduleBackgroundSync,
    refreshCloudIndicatorFromState: refreshCloudIndicatorFromState
  };

  // Xây sẵn danh sách bài ngay khi nạp module
  buildDeckEntries();
  refreshCloudIndicatorFromState();
})();
