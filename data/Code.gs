/**
 * Google Apps Script backend - Đồng bộ tiến độ flashcard (SM-2) cho GitHub Pages
 * Lưu dạng 1 bài = 1 dòng (hoặc tự chia chunk nếu vượt 45.000 ký tự/ô).
 */

const SHEET_NAME = 'SRS_Progress';
const MAX_CHUNK_CHARS = 45000;

// Khóa bảo mật tùy chọn (khuyến nghị đặt 1 chuỗi bí mật, ví dụ: 'longhairrr-2026').
// Để '' nếu muốn bỏ qua kiểm tra token.
const SYNC_TOKEN = '';

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!isAuthorized(params.token)) {
      return jsonResponse({ ok: false, error: 'Unauthorized: Sai mã đồng bộ (token).' });
    }

    const action = params.action || 'pull';
    if (action === 'ping') {
      const sheet = getOrCreateSheet();
      const count = Math.max(0, sheet.getLastRow() - 1);
      return jsonResponse({
        ok: true,
        serverTime: Date.now(),
        rows: count,
        message: 'Kết nối Google Sheets thành công!'
      });
    }

    const since = Number(params.since || 0);
    const requestedDeck = params.deck ? String(params.deck) : '';
    const sheet = getOrCreateSheet();
    const state = readAllDecks(sheet);
    const resultDecks = {};

    Object.keys(state).forEach(deckId => {
      if (requestedDeck && deckId !== requestedDeck) return;
      if (since > 0 && state[deckId].updatedAt <= since) return;
      resultDecks[deckId] = state[deckId];
    });

    return jsonResponse({
      ok: true,
      serverTime: Date.now(),
      decks: resultDecks
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return jsonResponse({ ok: false, error: 'Server đang bận, thử lại sau vài giây.' });
  }

  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(raw);

    if (!isAuthorized(body.token)) {
      return jsonResponse({ ok: false, error: 'Unauthorized: Sai mã đồng bộ (token).' });
    }

    const nowMs = Date.now();
    const since = Number(body.since || 0);
    const incomingDecks = body.decks || {};
    const incomingKeys = Object.keys(incomingDecks);

    const sheet = getOrCreateSheet();
    const state = readAllDecks(sheet);
    let hasSheetChanges = false;
    const touchedSet = {};

    incomingKeys.forEach(deckId => {
      const incomingRaw = incomingDecks[deckId];
      if (!incomingRaw || typeof incomingRaw !== 'object') return;

      const incomingCards = incomingRaw.cards && typeof incomingRaw.cards === 'object'
        ? incomingRaw.cards
        : incomingRaw;

      if (!state[deckId]) {
        state[deckId] = { updatedAt: nowMs, cards: {} };
      }

      const mergedResult = mergeCardsMap(state[deckId].cards, incomingCards);
      state[deckId].cards = mergedResult.merged;

      if (mergedResult.changed) {
        state[deckId].updatedAt = nowMs;
        hasSheetChanges = true;
      }
      touchedSet[deckId] = true;
    });

    if (hasSheetChanges) {
      writeAllDecks(sheet, state);
    }

    // Trả về các bài vừa đồng bộ + mọi bài khác có cập nhật mới hơn mốc `since`
    const responseDecks = {};
    Object.keys(state).forEach(deckId => {
      if (touchedSet[deckId] || (since > 0 && state[deckId].updatedAt > since) || since === 0) {
        responseDecks[deckId] = state[deckId];
      }
    });

    return jsonResponse({
      ok: true,
      serverTime: nowMs,
      changed: hasSheetChanges,
      decks: responseDecks
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}

function isAuthorized(token) {
  if (!SYNC_TOKEN) return true;
  return String(token || '') === String(SYNC_TOKEN);
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(['deck_id', 'chunk', 'updated_at', 'card_count', 'payload']);
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('@');
    sheet.getRange('E:E').setNumberFormat('@');
  }
  return sheet;
}

function readAllDecks(sheet) {
  const lastRow = sheet.getLastRow();
  const state = {};
  if (lastRow <= 1) return state;

  const rows = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
  const tempChunks = {};

  rows.forEach(row => {
    const deckId = String(row[0] || '').trim();
    if (!deckId) return;

    const chunkIdx = Number(row[1] || 0);
    const updatedAt = Number(row[2] || 0);
    const payloadStr = String(row[4] || '{}');

    if (!tempChunks[deckId]) {
      tempChunks[deckId] = { updatedAt: 0, chunks: [] };
    }
    if (updatedAt > tempChunks[deckId].updatedAt) {
      tempChunks[deckId].updatedAt = updatedAt;
    }
    tempChunks[deckId].chunks.push({ idx: chunkIdx, str: payloadStr });
  });

  Object.keys(tempChunks).forEach(deckId => {
    const entry = tempChunks[deckId];
    entry.chunks.sort((a, b) => a.idx - b.idx);

    const cards = {};
    entry.chunks.forEach(ch => {
      try {
        const parsed = JSON.parse(ch.str);
        if (parsed && typeof parsed === 'object') {
          Object.keys(parsed).forEach(cardId => {
            const val = sanitizeCardEntry(parsed[cardId]);
            if (val) cards[cardId] = val;
          });
        }
      } catch (e) {
        // Bỏ qua chunk lỗi JSON để không sập toàn bộ
      }
    });

    state[deckId] = {
      updatedAt: entry.updatedAt,
      cards: cards
    };
  });

  return state;
}

function writeAllDecks(sheet, state) {
  const deckIds = Object.keys(state).sort();
  const newRows = [];

  deckIds.forEach(deckId => {
    const entry = state[deckId];
    const cards = entry.cards || {};
    const totalCards = Object.keys(cards).length;
    const chunks = chunkCardsObject(cards, MAX_CHUNK_CHARS);

    chunks.forEach((chunkStr, idx) => {
      newRows.push([deckId, idx, entry.updatedAt || Date.now(), totalCards, chunkStr]);
    });
  });

  const existingDataRows = Math.max(0, sheet.getLastRow() - 1);
  if (newRows.length > 0) {
    const range = sheet.getRange(2, 1, newRows.length, 5);
    sheet.getRange(2, 1, newRows.length, 1).setNumberFormat('@');
    sheet.getRange(2, 5, newRows.length, 1).setNumberFormat('@');
    range.setValues(newRows);
  }

  // Xóa các dòng thừa nếu số bài/chunk giảm xuống
  if (existingDataRows > newRows.length) {
    sheet.getRange(2 + newRows.length, 1, existingDataRows - newRows.length, 5).clearContent();
  }
}

function sanitizeCardEntry(val) {
  if (!Array.isArray(val) || val.length < 5) return null;
  const lastRev = Math.max(0, Math.floor(Number(val[0]) || 0));
  const total = Math.max(0, Math.floor(Number(val[1]) || 0));
  const streak = Math.max(0, Math.floor(Number(val[2]) || 0));
  const interval = Math.max(0, Math.round((Number(val[3]) || 0) * 100) / 100);
  const ease = Math.min(3.5, Math.max(1.3, Math.round((Number(val[4]) || 2.5) * 100) / 100));
  return [lastRev, total, streak, interval, ease];
}

function mergeCardsMap(existingCards, incomingCards) {
  const merged = Object.assign({}, existingCards);
  let changed = false;

  Object.keys(incomingCards).forEach(cardId => {
    const inc = sanitizeCardEntry(incomingCards[cardId]);
    if (!inc) return;

    const cur = merged[cardId];
    if (!cur) {
      merged[cardId] = inc;
      changed = true;
      return;
    }

    // Thẻ có thời gian học mới hơn sẽ thắng; cùng giây thì ưu tiên số lần học lớn hơn
    if (inc[0] > cur[0] || (inc[0] === cur[0] && inc[1] > cur[1])) {
      if (JSON.stringify(inc) !== JSON.stringify(cur)) {
        merged[cardId] = inc;
        changed = true;
      }
    }
  });

  return { merged: merged, changed: changed };
}

function chunkCardsObject(cardsObj, maxChars) {
  const keys = Object.keys(cardsObj);
  if (keys.length === 0) return ['{}'];

  const chunks = [];
  let currentParts = [];
  let currentLen = 2; // dấu { và }

  keys.forEach(key => {
    const part = JSON.stringify(key) + ':' + JSON.stringify(cardsObj[key]);
    const extraLen = currentParts.length > 0 ? part.length + 1 : part.length;

    if (currentParts.length > 0 && currentLen + extraLen > maxChars) {
      chunks.push('{' + currentParts.join(',') + '}');
      currentParts = [part];
      currentLen = 2 + part.length;
    } else {
      currentParts.push(part);
      currentLen += extraLen;
    }
  });

  if (currentParts.length > 0) {
    chunks.push('{' + currentParts.join(',') + '}');
  }
  return chunks;
}
