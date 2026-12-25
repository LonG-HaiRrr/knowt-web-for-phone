/*
 * Phần 11: js/06_quiz.js
 * Danh sách chức năng chính:
 * - Khởi tạo phiên học: startDeck (1 bài), startFolder (cả thư mục), startCards (tập từ tùy chọn, ví dụ ôn lại từ sai)
 * - Xây dựng hàng đợi ưu tiên (đến hạn → từ mới → ôn trước nếu đã hết hạn) + trộn đều từ xen kẽ (crossDeckCount)
 * - Sinh 4 đáp án thông minh (loại nghĩa trùng, ưu tiên thẻ cùng bài/cùng dạng & độ dài gần nhau, bù từ cache bài khác nếu bài quá ít từ)
 * - Cơ chế lặp sửa sai cuối vòng (isRetry: đúng hoàn thành lượt giữ nguyên lịch, sai giữ mức và lặp tiếp cuối vòng)
 * - Giao diện tương tác mượt:
 *   + Banner nổi Đúng/Sai không khóa cuộn trang (non-blocking)
 *   + Chạm lại đáp án đúng (.is-next-trigger) để sang câu tiếp bằng 1 tay
 *   + Ấn giữ phóng dòng phụ (.holding) hỗ trợ touch + chuột, tự hủy khi người dùng kéo cuộn (>10px)
 *   + Loa SVG phẳng đồng bộ .is-playing + tự phát âm câu hỏi (không lộ đáp án ở chế độ nghĩa → tiếng Nhật)
 *   + Phím tắt PC: 1–4 (chọn / qua câu), Space / Enter (câu tiếp), R (nghe lại), E (sửa từ), Esc (thoát có xác nhận)
 * - Cập nhật trực tiếp tại chỗ khi nhận sự kiện "knowt:word-edited"
 * - Màn tổng kết 4 ô (#session-summary): Tổng từ, Đúng lần đầu, Cần sửa sai, % Chính xác + danh sách từ sai kèm loa/sửa/ôn lại
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const U = App.utils;
  const S = App.storage;
  const UI = App.ui;

  /* ==================== CONSTANTS & SVGS ==================== */

  const HOLD_DELAY_MS = 240;
  const HOLD_MOVE_CANCEL_PX = 10;
  const SUPPRESS_CLICK_MS = 400;

  const SVG_SPEAKER =
    '<svg viewBox="0 0 24 24" class="audio-svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/>' +
    '<path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>' +
    '<path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>' +
    "</svg>";

  const SVG_EDIT =
    '<svg viewBox="0 0 24 24" class="svg-icon-xs" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 20h9"/>' +
    '<path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>' +
    "</svg>";

  /* ==================== LOCAL STATE ==================== */

  const state = {
    bound: false,
    startToken: 0,
    session: null,
    suppressClickUntil: 0,
    hold: {
      timer: null,
      target: null,
      pointerId: null,
      startX: 0,
      startY: 0,
      active: false
    }
  };

  /* ==================== DOM HELPERS ==================== */

  function pickEl() {
    for (let i = 0; i < arguments.length; i++) {
      const el = UI.$(arguments[i]);
      if (el) return el;
    }
    return null;
  }

  function getEls() {
    return {
      screen: pickEl("screen-quiz"),
      btnBack: pickEl("btn-quiz-back"),
      title: pickEl("quiz-deck-title", "quiz-title"),
      counter: pickEl("quiz-counter", "quiz-deck-meta", "quiz-meta"),
      progressFill: pickEl("quiz-progress-fill"),
      btnAudio: pickEl("btn-quiz-audio"),
      btnEdit: pickEl("btn-quiz-edit"),
      mainArea: pickEl("quiz-body", "quiz-main", "quiz-card-wrap", "quiz-stage"),
      cardBox: pickEl("quiz-card"),
      badges: pickEl("quiz-badges"),
      front: pickEl("quiz-front", "quiz-prompt-front", "quiz-word"),
      kanji: pickEl("quiz-kanji", "quiz-prompt-kanji"),
      sub: pickEl("quiz-sub", "quiz-prompt-sub", "quiz-source"),
      note: pickEl("quiz-note", "quiz-reveal-note"),
      options: pickEl("quiz-options"),
      feedback: pickEl("quiz-feedback"),
      summary: pickEl("session-summary")
    };
  }

  function ensureFeedbackBanner() {
    let el = pickEl("quiz-feedback");
    if (el) return el;

    const screen = pickEl("screen-quiz");
    if (!screen) return null;

    el = document.createElement("div");
    el.id = "quiz-feedback";
    el.className = "quiz-feedback-banner hidden";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    // Chèn trong luồng cuối màn hình (position: sticky bottom) để không khóa thao tác cuộn trang
    screen.appendChild(el);
    return el;
  }

  function isAnyModalOpen() {
    if (App.runtime && App.runtime.editTarget) return true;
    const modals = document.querySelectorAll(
      '.modal-backdrop:not(.hidden), .modal-overlay:not(.hidden), .modal:not(.hidden), [role="dialog"]:not(.hidden)'
    );
    for (let i = 0; i < modals.length; i++) {
      const m = modals[i];
      if (m.id === "quiz-feedback") continue;
      if (window.getComputedStyle(m).display !== "none") return true;
    }
    return false;
  }

  function isTextInputFocused() {
    const el = document.activeElement;
    if (!el) return false;
    const tag = String(el.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  }

  /* ==================== SETTINGS & NORMALIZATION HELPERS ==================== */

  function getQuizSettings() {
    const s = (App.state && App.state.settings) || {};
    const crossRaw = s.crossDeckCount !== undefined ? s.crossDeckCount : 5;
    const limitRaw = s.sessionSize !== undefined
      ? s.sessionSize
      : (s.quizLimit !== undefined ? s.quizLimit : 0);
    const autoSpeakRaw = s.autoSpeak !== undefined
      ? s.autoSpeak
      : (s.autoPlayAudio !== undefined ? s.autoPlayAudio : true);
    const showKanjiRaw = s.showKanji !== undefined ? s.showKanji : true;
    const direction = s.quizDirection === "vi-ja" ? "vi-ja" : "ja-vi";

    return {
      crossDeckCount: Math.max(0, U.toInt(crossRaw, 5)),
      sessionSize: Math.max(0, U.toInt(limitRaw, 0)),
      autoSpeak: Boolean(autoSpeakRaw),
      showKanji: Boolean(showKanjiRaw),
      shuffleNew: s.shuffleNew !== undefined ? Boolean(s.shuffleNew) : false,
      direction: direction
    };
  }

  function foldKeyText(value) {
    let s = U.normalizeText(value).toLowerCase();
    if (!s) return "";
    if (typeof s.normalize === "function") {
      s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
    }
    return s.replace(/đ/g, "d").replace(/[.,;:!?。、！？()（）[\]{}「」『』/\\~～〜\s]+/g, "");
  }

  function shuffleArray(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  function getDeckTitle(deckId) {
    const entry = App.data ? App.data.getDeckEntry(deckId) : null;
    if (entry) return entry.title || entry.name || deckId;
    return String(deckId || "");
  }

  /* ==================== QUEUE & CROSS-DECK BUILDER ==================== */

  function buildMainQueueItems(cards, options) {
    const opts = options || {};
    const nowTs = U.nowSec();
    const list = Array.isArray(cards) ? cards : [];

    const dueItems = [];
    const newItems = [];
    const scheduledItems = [];

    for (let i = 0; i < list.length; i++) {
      const card = list[i];
      if (!card) continue;
      const rec = App.srs
        ? App.srs.getCardState(card.deckId, card.cardKey)
        : { lv: 0, dueAt: 0, wrong: 0, hard: false };
      const item = {
        card: card,
        deckId: card.deckId,
        cardKey: card.cardKey,
        fullKey: card.fullKey || U.makeProgressKey(card.deckId, card.cardKey),
        sourceTitle: getDeckTitle(card.deckId),
        isCrossDeck: false,
        isPracticeAhead: false,
        isRetry: false,
        retryAttempt: 0,
        _rec: rec
      };

      if (opts.forceAll) {
        dueItems.push(item);
      } else if (rec.lv > 0 && App.srs && App.srs.isCardDue(rec, nowTs)) {
        dueItems.push(item);
      } else if (rec.lv <= 0) {
        newItems.push(item);
      } else {
        scheduledItems.push(item);
      }
    }

    let ordered;
    if (opts.forceAll) {
      ordered = opts.shuffle ? shuffleArray(dueItems) : dueItems;
    } else {
      dueItems.sort(function (a, b) {
        if (a._rec.dueAt !== b._rec.dueAt) return a._rec.dueAt - b._rec.dueAt;
        if (a._rec.lv !== b._rec.lv) return a._rec.lv - b._rec.lv;
        if (a._rec.wrong !== b._rec.wrong) return b._rec.wrong - a._rec.wrong;
        return a.card.rawIndex - b.card.rawIndex;
      });
      const orderedNew = opts.shuffleNew ? shuffleArray(newItems) : newItems;
      ordered = dueItems.concat(orderedNew);

      // Nếu không còn từ đến hạn lẫn từ mới → cho ôn trước theo hạn gần nhất để nút học luôn dùng được
      if (ordered.length === 0 && scheduledItems.length > 0) {
        scheduledItems.sort(function (a, b) {
          if (a._rec.dueAt !== b._rec.dueAt) return a._rec.dueAt - b._rec.dueAt;
          return a._rec.lv - b._rec.lv;
        });
        ordered = scheduledItems.map(function (it) {
          it.isPracticeAhead = true;
          return it;
        });
      }
    }

    if (opts.sessionSize > 0 && ordered.length > opts.sessionSize) {
      ordered = ordered.slice(0, opts.sessionSize);
    }

    for (let i = 0; i < ordered.length; i++) {
      delete ordered[i]._rec;
    }
    return ordered;
  }

  function interleaveCrossDeck(mainItems, crossItems) {
    if (!Array.isArray(crossItems) || crossItems.length === 0) return mainItems.slice();
    if (!Array.isArray(mainItems) || mainItems.length === 0) return crossItems.slice();

    const result = mainItems.slice();
    const totalSlots = result.length + 1;
    const step = totalSlots / (crossItems.length + 1);
    const positions = [];

    for (let i = 0; i < crossItems.length; i++) {
      const idx = Math.max(1, Math.min(result.length, Math.round(step * (i + 1))));
      positions.push(idx);
    }

    // Chèn từ cuối về đầu để giữ nguyên chỉ số trước đó
    for (let i = crossItems.length - 1; i >= 0; i--) {
      const pos = Math.min(result.length, positions[i]);
      result.splice(pos, 0, crossItems[i]);
    }
    return result;
  }

  function loadCrossDeckItems(excludeDeckIds, excludeFullKeys, count) {
    if (!App.srs || !App.data || count <= 0) {
      return Promise.resolve([]);
    }

    const candidates = App.srs.getCrossDeckCandidates(excludeDeckIds, count * 2, {
      excludeFullKeys: excludeFullKeys
    });
    if (!candidates || candidates.length === 0) {
      return Promise.resolve([]);
    }

    const deckIds = Array.from(new Set(candidates.map(function (c) { return c.deckId; })));
    return App.data
      .preloadDecks(deckIds)
      .then(function () {
        const items = [];
        for (let i = 0; i < candidates.length && items.length < count; i++) {
          const rec = candidates[i];
          const card = App.data.getCachedCard(rec.deckId, rec.cardKey);
          if (!card) continue;
          const fk = card.fullKey || U.makeProgressKey(card.deckId, card.cardKey);
          if (excludeFullKeys && excludeFullKeys.has(fk)) continue;
          items.push({
            card: card,
            deckId: card.deckId,
            cardKey: card.cardKey,
            fullKey: fk,
            sourceTitle: getDeckTitle(card.deckId),
            isCrossDeck: true,
            isPracticeAhead: false,
            isRetry: false,
            retryAttempt: 0
          });
        }
        return items;
      })
      .catch(function () {
        return [];
      });
  }

  /* ==================== SMART 4-OPTION GENERATOR ==================== */

  function getOptionDisplay(card, direction) {
    if (direction === "vi-ja") {
      const main = card.hira || card.front || card.kanji || "(trống)";
      const sub = card.kanji && card.kanji !== main ? card.kanji : "";
      return { main: main, sub: sub };
    }
    return {
      main: card.meaning || card.back || "(chưa có nghĩa)",
      sub: card.note || ""
    };
  }

  function scoreDistractorCandidate(targetCard, candCard, direction) {
    const tDisp = getOptionDisplay(targetCard, direction);
    const cDisp = getOptionDisplay(candCard, direction);
    const tLen = tDisp.main.length || 1;
    const cLen = cDisp.main.length || 1;
    let score = 0;

    // Ưu tiên cùng bài học
    if (candCard.deckId === targetCard.deckId) score += 40;

    // Độ dài gần tương đương giúp câu nhiễu tự nhiên hơn
    const lenRatio = Math.min(tLen, cLen) / Math.max(tLen, cLen);
    score += lenRatio * 25;

    // Cùng kiểu có/không có dấu xuống dòng / kanji / ngoặc chú thích
    const tHasKanji = Boolean(targetCard.kanji);
    const cHasKanji = Boolean(candCard.kanji);
    if (tHasKanji === cHasKanji) score += 8;

    if (direction === "ja-vi") {
      const tFirst = tDisp.main.trim().split(/\s+/)[0].toLowerCase();
      const cFirst = cDisp.main.trim().split(/\s+/)[0].toLowerCase();
      if (tFirst && cFirst && tFirst === cFirst) score += 10;
    } else {
      const tEnd = tDisp.main.slice(-1);
      const cEnd = cDisp.main.slice(-1);
      if (tEnd && cEnd && tEnd === cEnd) score += 12;
    }

    // Yếu tố ngẫu nhiên vừa phải để các lần ôn sau không bị học vẹt vị trí nhiễu
    score += Math.random() * 28;
    return score;
  }

  function collectDistractorPool(targetCard, primaryCards) {
    const sameDeckPool = [];
    const extraPool = [];
    const seenFull = new Set([targetCard.fullKey]);

    if (Array.isArray(primaryCards)) {
      for (let i = 0; i < primaryCards.length; i++) {
        const c = primaryCards[i];
        if (!c || seenFull.has(c.fullKey)) continue;
        seenFull.add(c.fullKey);
        if (c.deckId === targetCard.deckId) sameDeckPool.push(c);
        else extraPool.push(c);
      }
    }

    // Bổ sung từ deckCache nếu bài hiện tại ít hơn 4 từ khác nghĩa
    if (App.runtime && App.runtime.deckCache) {
      const deckIds = Object.keys(App.runtime.deckCache);
      for (let i = 0; i < deckIds.length; i++) {
        const deckObj = App.runtime.deckCache[deckIds[i]];
        if (!deckObj || !Array.isArray(deckObj.cards)) continue;
        for (let j = 0; j < deckObj.cards.length; j++) {
          const c = deckObj.cards[j];
          if (!c || seenFull.has(c.fullKey)) continue;
          seenFull.add(c.fullKey);
          if (c.deckId === targetCard.deckId) sameDeckPool.push(c);
          else extraPool.push(c);
        }
      }
    }

    return { sameDeckPool: sameDeckPool, extraPool: extraPool };
  }

  function buildOptions(targetCard, primaryCards, direction) {
    const correctDisp = getOptionDisplay(targetCard, direction);
    const usedFolded = new Set([foldKeyText(correctDisp.main)]);
    const chosen = [
      {
        card: targetCard,
        fullKey: targetCard.fullKey,
        main: correctDisp.main,
        sub: correctDisp.sub,
        isCorrect: true
      }
    ];

    const pools = collectDistractorPool(targetCard, primaryCards);

    function pickFromPool(pool) {
      if (chosen.length >= 4 || pool.length === 0) return;
      const scored = pool.map(function (c) {
        return {
          card: c,
          score: scoreDistractorCandidate(targetCard, c, direction)
        };
      });
      scored.sort(function (a, b) { return b.score - a.score; });

      for (let i = 0; i < scored.length && chosen.length < 4; i++) {
        const c = scored[i].card;
        const disp = getOptionDisplay(c, direction);
        const fKey = foldKeyText(disp.main);
        if (!fKey || usedFolded.has(fKey)) continue;
        usedFolded.add(fKey);
        chosen.push({
          card: c,
          fullKey: c.fullKey,
          main: disp.main,
          sub: disp.sub,
          isCorrect: false
        });
      }
    }

    pickFromPool(pools.sameDeckPool);
    if (chosen.length < 4) pickFromPool(pools.extraPool);

    return shuffleArray(chosen);
  }

  /* ==================== HOLD-TO-ZOOM (.holding) ==================== */

  function clearHoldState() {
    if (state.hold.timer) {
      clearTimeout(state.hold.timer);
      state.hold.timer = null;
    }
    if (state.hold.target) {
      state.hold.target.classList.remove("holding");
      state.hold.target = null;
    }
    state.hold.pointerId = null;
    state.hold.active = false;
  }

  function findHoldTarget(rawTarget) {
    if (!rawTarget || typeof rawTarget.closest !== "function") return null;
    return rawTarget.closest(".hold-zoom, .option-sub, .opt-note, .quiz-note, .quiz-kanji");
  }

  function onPointerDownHold(evt) {
    if (App.runtime.currentScreen !== "quiz") return;
    if (evt.pointerType === "mouse" && evt.button !== 0) return;
    const zoomTarget = findHoldTarget(evt.target);
    if (!zoomTarget || !zoomTarget.textContent || !zoomTarget.textContent.trim()) return;

    clearHoldState();
    state.hold.target = zoomTarget;
    state.hold.pointerId = evt.pointerId;
    state.hold.startX = evt.clientX;
    state.hold.startY = evt.clientY;
    state.hold.timer = setTimeout(function () {
      state.hold.timer = null;
      if (state.hold.target) {
        state.hold.target.classList.add("holding");
        state.hold.active = true;
      }
    }, HOLD_DELAY_MS);
  }

  function onPointerMoveHold(evt) {
    if (!state.hold.target || state.hold.pointerId !== evt.pointerId) return;
    if (state.hold.active) return;
    const dx = evt.clientX - state.hold.startX;
    const dy = evt.clientY - state.hold.startY;
    if (Math.hypot(dx, dy) > HOLD_MOVE_CANCEL_PX) {
      clearHoldState();
    }
  }

  function onPointerEndHold(evt) {
    if (!state.hold.target) return;
    if (evt && state.hold.pointerId !== null && evt.pointerId !== state.hold.pointerId) return;
    if (state.hold.active) {
      state.suppressClickUntil = Date.now() + SUPPRESS_CLICK_MS;
    }
    clearHoldState();
  }

  /* ==================== RENDERING ==================== */

  function getCurrentItem() {
    const sess = state.session;
    if (!sess || sess.finished) return null;
    return sess.queue[sess.index] || null;
  }

  function renderHeader() {
    const sess = state.session;
    const els = getEls();
    if (!sess) return;

    if (els.title) {
      els.title.textContent = sess.title;
    }

    const done = Math.min(sess.totalUnique, sess.resolvedCount);
    const total = Math.max(1, sess.totalUnique);
    const pct = sess.finished ? 100 : Math.min(100, Math.round((done / total) * 100));

    if (els.counter) {
      const curItem = getCurrentItem();
      if (sess.finished) {
        els.counter.textContent = "Hoàn thành " + sess.totalUnique + " từ";
      } else if (curItem && curItem.isRetry) {
        els.counter.textContent =
          "Sửa sai · Còn " + (sess.queue.length - sess.index) + " lượt (" + done + "/" + sess.totalUnique + ")";
      } else {
        els.counter.textContent =
          "Câu " + (done + 1) + "/" + sess.totalUnique +
          (sess.queue.length - sess.index > sess.totalUnique - done ? " · Có sửa sai" : "");
      }
    }

    if (els.progressFill) {
      els.progressFill.style.width = pct + "%";
    }
  }

  function renderCardBadges(item) {
    const els = getEls();
    if (!els.badges || !item) return;

    const card = item.card;
    const rec = App.srs
      ? App.srs.getCardState(card.deckId, card.cardKey)
      : { lv: 0, hard: false };
    const meta = App.srs ? App.srs.getLevelMeta(rec.lv) : { cssClass: "lv-" + rec.lv };
    const stepText = App.srs ? App.srs.formatStepLabel(rec) : "Lv" + rec.lv;

    const parts = [
      '<span class="lv-badge ' + meta.cssClass + '">' + U.escapeHtml(stepText) + "</span>"
    ];
    if (item.isRetry) {
      parts.push('<span class="tag-badge tag-due">Sửa sai</span>');
    } else if (item.isCrossDeck) {
      parts.push('<span class="tag-badge tag-cross">Xen kẽ</span>');
    } else if (item.isPracticeAhead) {
      parts.push('<span class="tag-badge tag-practice">Ôn trước</span>');
    }
    if (rec.hard) {
      parts.push('<span class="tag-badge tag-hard">Khó</span>');
    }
    if (card.isEdited) {
      parts.push('<span class="tag-badge tag-edited">Đã sửa</span>');
    }
    els.badges.innerHTML = parts.join("");
  }

  function renderFeedbackBanner() {
    const sess = state.session;
    const banner = ensureFeedbackBanner();
    if (!banner) return;

    if (!sess || sess.finished || !sess.answered || !sess.lastOutcome) {
      banner.classList.add("hidden");
      banner.classList.remove("is-correct", "is-wrong", "is-show");
      banner.innerHTML = "";
      return;
    }

    const out = sess.lastOutcome;
    const statusClass = out.isCorrect ? "is-correct" : "is-wrong";
    const headline = out.isCorrect
      ? (out.isRetry ? "Đã nhớ lại rồi!" : "Chính xác!")
      : "Chưa đúng — xem lại nhé";
    const detail = out.detailText || "";
    const extraNote = !out.isCorrect && out.correctMain
      ? '<div class="feedback-answer">Đáp án đúng: <strong>' + U.escapeHtml(out.correctMain) + "</strong></div>"
      : "";

    banner.className = "quiz-feedback-banner is-show " + statusClass;
    banner.innerHTML =
      '<div class="feedback-main">' +
        '<div class="feedback-title">' + U.escapeHtml(headline) + "</div>" +
        (detail ? '<div class="feedback-detail">' + U.escapeHtml(detail) + "</div>" : "") +
        extraNote +
      "</div>" +
      '<div class="feedback-actions">' +
        '<button type="button" class="mini-btn" data-quiz-action="edit-current" title="Sửa từ (E)">' +
          SVG_EDIT + " Sửa" +
        "</button>" +
        '<button type="button" class="deck-action-btn is-primary feedback-next-btn" data-quiz-action="next">' +
          "Câu tiếp ▶" +
        "</button>" +
      "</div>";
  }

  function renderOptions() {
    const sess = state.session;
    const els = getEls();
    if (!els.options || !sess) return;

    const opts = sess.currentOptions || [];
    const html = [];

    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const classes = ["option-btn"];
      let badgeHtml = "";

      if (sess.answered) {
        if (opt.isCorrect) {
          classes.push("is-correct", "is-next-trigger");
          badgeHtml = '<span class="opt-next-hint">Chạm để tiếp ▶</span>';
        } else if (i === sess.selectedOptionIndex) {
          classes.push("is-wrong");
        } else {
          classes.push("is-dimmed");
        }
      }

      const subText = sess.answered && opt.sub
        ? '<span class="option-sub hold-zoom">' + U.escapeHtml(opt.sub) + "</span>"
        : "";

      html.push(
        '<button type="button" class="' + classes.join(" ") + '" data-option-index="' + i + '">' +
          '<span class="opt-key">' + (i + 1) + "</span>" +
          '<span class="opt-content">' +
            '<span class="opt-main">' + U.escapeHtml(opt.main) + "</span>" +
            subText +
          "</span>" +
          badgeHtml +
        "</button>"
      );
    }

    els.options.innerHTML = html.join("");
  }

  function renderPrompt() {
    const sess = state.session;
    const item = getCurrentItem();
    const els = getEls();
    if (!sess || !item) return;

    const card = item.card;
    const dir = sess.direction;

    renderCardBadges(item);

    if (els.front) {
      if (dir === "vi-ja") {
        els.front.textContent = card.meaning || card.back || "(chưa có nghĩa)";
      } else {
        els.front.textContent = card.hira || card.front || "(trống)";
      }
    }

    if (els.kanji) {
      let kanjiText = "";
      if (dir === "ja-vi") {
        const showNow = sess.settings.showKanji || sess.answered;
        if (showNow && card.kanji && card.kanji !== card.hira) {
          kanjiText = card.kanji;
        }
      } else if (sess.answered) {
        kanjiText = card.hira + (card.kanji && card.kanji !== card.hira ? " (" + card.kanji + ")" : "");
      }
      els.kanji.textContent = kanjiText;
      els.kanji.classList.add("quiz-kanji", "hold-zoom");
      if (kanjiText) els.kanji.classList.remove("hidden");
      else els.kanji.classList.add("hidden");
    }

    if (els.sub) {
      const subParts = [];
      if (item.isCrossDeck || sess.isMultiDeck) {
        subParts.push("Bài: " + item.sourceTitle);
      }
      if (item.isRetry && item.retryAttempt > 0) {
        subParts.push("Ôn lại lần " + item.retryAttempt);
      }
      els.sub.textContent = subParts.join(" · ");
      if (subParts.length > 0) els.sub.classList.remove("hidden");
      else els.sub.classList.add("hidden");
    }

    if (els.note) {
      const noteText = sess.answered && card.note ? card.note : "";
      els.note.textContent = noteText;
      els.note.classList.add("quiz-note", "hold-zoom");
      if (noteText) els.note.classList.remove("hidden");
      else els.note.classList.add("hidden");
    }

    if (els.btnAudio) {
      if (!els.btnAudio.querySelector(".audio-svg")) {
        els.btnAudio.innerHTML = SVG_SPEAKER;
      }
      els.btnAudio.classList.toggle("hidden", dir === "vi-ja" && !sess.answered);
    }
  }

  function renderCurrentQuestion(options) {
    const opts = options || {};
    const sess = state.session;
    const item = getCurrentItem();
    const els = getEls();
    if (!sess || !item) return;

    if (els.mainArea) els.mainArea.classList.remove("hidden");
    if (els.cardBox) els.cardBox.classList.remove("hidden");
    if (els.options) els.options.classList.remove("hidden");
    if (els.summary) els.summary.classList.add("hidden");

    renderHeader();
    renderPrompt();
    renderOptions();
    renderFeedbackBanner();

    if (opts.autoSpeak && sess.settings.autoSpeak && sess.direction === "ja-vi" && App.audio) {
      App.audio.speakCard(item.card, { btn: els.btnAudio, silent: true });
    }
  }

  function renderSummary() {
    const sess = state.session;
    const els = getEls();
    if (!sess || !els.summary) return;

    clearHoldState();
    if (App.audio) App.audio.stop();

    sess.finished = true;
    renderHeader();

    if (els.mainArea) els.mainArea.classList.add("hidden");
    if (els.cardBox) els.cardBox.classList.add("hidden");
    if (els.options) els.options.classList.add("hidden");
    if (els.feedback) {
      els.feedback.classList.add("hidden");
      els.feedback.classList.remove("is-correct", "is-wrong", "is-show");
    }
    els.summary.classList.remove("hidden");

    const total = sess.totalUnique;
    const right = sess.firstTryCorrect;
    const wrong = sess.firstTryWrong;
    const acc = total > 0 ? Math.round((right / total) * 100) : 0;
    const wrongList = Array.from(sess.wrongCardsMap.values());

    // Nếu HTML Part 3 đã khai báo sẵn 4 ô ID chuẩn thì cập nhật trực tiếp
    const sumTotalEl = pickEl("sum-total", "summary-total");
    const sumRightEl = pickEl("sum-correct", "summary-correct");
    const sumWrongEl = pickEl("sum-wrong", "summary-wrong");
    const sumAccEl = pickEl("sum-accuracy", "summary-accuracy");
    const sumListEl = pickEl("sum-wrong-list", "summary-wrong-list");

    if (sumTotalEl && sumRightEl && sumWrongEl && sumAccEl) {
      sumTotalEl.textContent = String(total);
      sumRightEl.textContent = String(right);
      sumWrongEl.textContent = String(wrong);
      sumAccEl.textContent = acc + "%";
      if (sumListEl) {
        sumListEl.innerHTML = buildSummaryWrongListHtml(wrongList);
      }
      const retryBtn = pickEl("btn-summary-retry");
      if (retryBtn) {
        retryBtn.classList.toggle("hidden", wrongList.length === 0);
        retryBtn.textContent = "Ôn lại " + wrongList.length + " từ sai";
      }
    } else {
      const wrongSection = wrongList.length > 0
        ? (
          '<div class="summary-wrong-box">' +
            '<div class="summary-wrong-title">Từ cần nhớ thêm (' + wrongList.length + ")</div>" +
            '<div class="summary-wrong-list">' + buildSummaryWrongListHtml(wrongList) + "</div>" +
          "</div>"
        )
        : '<div class="summary-perfect">Tuyệt vời — bạn trả lời đúng hết ngay lần đầu!</div>';

      const retryBtnHtml = wrongList.length > 0
        ? '<button type="button" class="deck-action-btn is-primary" data-quiz-action="retry-wrong">Ôn lại ' +
          wrongList.length + " từ sai</button>"
        : "";

      els.summary.innerHTML =
        '<div class="summary-card">' +
          '<div class="summary-head">' +
            '<h2 class="summary-title">Hoàn thành phiên học</h2>' +
            '<div class="summary-subtitle">' + U.escapeHtml(sess.title) + "</div>" +
          "</div>" +
          '<div class="summary-grid">' +
            '<div class="summary-stat"><div class="summary-val">' + total + '</div><div class="summary-lbl">Tổng từ</div></div>' +
            '<div class="summary-stat is-ok"><div class="summary-val">' + right + '</div><div class="summary-lbl">Đúng lần đầu</div></div>' +
            '<div class="summary-stat is-wrong"><div class="summary-val">' + wrong + '</div><div class="summary-lbl">Cần sửa sai</div></div>' +
            '<div class="summary-stat is-acc"><div class="summary-val">' + acc + '%</div><div class="summary-lbl">Chính xác</div></div>' +
          "</div>" +
          wrongSection +
          '<div class="summary-actions">' +
            retryBtnHtml +
            '<button type="button" class="deck-action-btn' + (wrongList.length === 0 ? " is-primary" : "") + '" data-quiz-action="restart">Học vòng mới</button>' +
            '<button type="button" class="deck-action-btn" data-quiz-action="exit-summary">' +
              (sess.returnScreen === "progress" ? "Về trang Tiến độ" : "Về Sảnh") +
            "</button>" +
          "</div>" +
        "</div>";
    }

    // Đồng bộ ngay khi kết thúc phiên nếu bật autoSync và còn bản ghi chờ đẩy
    if (
      App.sync &&
      App.state.settings.autoSync &&
      App.sync.isValidSyncUrl(App.sync.getSyncUrl()) &&
      S.countDirtyItems() > 0
    ) {
      App.sync.syncNow({ silent: true });
    }

    window.scrollTo(0, 0);
  }

  function buildSummaryWrongListHtml(wrongList) {
    if (!wrongList || wrongList.length === 0) return "";
    const parts = [];
    for (let i = 0; i < wrongList.length; i++) {
      const card = wrongList[i];
      const front = U.escapeHtml(card.hira || card.front || "(trống)");
      const kanji = card.kanji && card.kanji !== card.hira
        ? ' <span class="word-kanji">' + U.escapeHtml(card.kanji) + "</span>"
        : "";
      const meaning = U.escapeHtml(card.meaning || card.back || "");
      parts.push(
        '<div class="summary-wrong-row">' +
          '<div class="summary-wrong-text">' +
            '<div class="summary-wrong-front">' + front + kanji + "</div>" +
            '<div class="summary-wrong-meaning">' + meaning + "</div>" +
          "</div>" +
          '<div class="summary-wrong-btns">' +
            '<button type="button" class="word-icon-btn audio-btn-circle audio-btn-sm" data-quiz-action="speak-summary" data-full-key="' + U.escapeHtml(card.fullKey) + '" aria-label="Nghe">' +
              SVG_SPEAKER +
            "</button>" +
            '<button type="button" class="word-icon-btn" data-quiz-action="edit-summary" data-full-key="' + U.escapeHtml(card.fullKey) + '" aria-label="Sửa">' +
              SVG_EDIT +
            "</button>" +
          "</div>" +
        "</div>"
      );
    }
    return parts.join("");
  }

  /* ==================== QUIZ FLOW ACTIONS ==================== */

  function beginSession(config) {
    const settings = getQuizSettings();
    const queue = config.queue || [];
    if (queue.length === 0) {
      UI.showToast("Không có từ nào để bắt đầu phiên học.", "warn");
      return false;
    }

    state.session = {
      mode: config.mode || "deck",
      title: config.title || "Luyện tập",
      sourceDeckId: config.sourceDeckId || "",
      sourceFolder: config.sourceFolder || "",
      isMultiDeck: Boolean(config.isMultiDeck),
      returnScreen: config.returnScreen || "lobby",
      primaryCards: config.primaryCards || [],
      queue: queue,
      index: 0,
      totalUnique: queue.length,
      resolvedCount: 0,
      firstTryCorrect: 0,
      firstTryWrong: 0,
      wrongCardsMap: new Map(),
      answered: false,
      selectedOptionIndex: -1,
      lastOutcome: null,
      currentOptions: [],
      direction: settings.direction,
      settings: settings,
      finished: false
    };

    prepareCurrentQuestion();
    UI.switchScreen("quiz");
    renderCurrentQuestion({ autoSpeak: true });
    window.scrollTo(0, 0);
    return true;
  }

  function prepareCurrentQuestion() {
    const sess = state.session;
    const item = getCurrentItem();
    if (!sess || !item) return;

    sess.answered = false;
    sess.selectedOptionIndex = -1;
    sess.lastOutcome = null;
    sess.currentOptions = buildOptions(item.card, sess.primaryCards, sess.direction);
  }

  function selectOption(optionIndex) {
    const sess = state.session;
    if (!sess || sess.finished) return;
    if (Date.now() < state.suppressClickUntil) return;

    const opts = sess.currentOptions || [];
    if (optionIndex < 0 || optionIndex >= opts.length) return;

    // Sau khi đã trả lời: chạm lại đúng đáp án đúng → chuyển câu kế tiếp
    if (sess.answered) {
      if (opts[optionIndex].isCorrect) {
        nextQuestion();
      }
      return;
    }

    const item = getCurrentItem();
    if (!item) return;

    const chosen = opts[optionIndex];
    const isCorrect = Boolean(chosen.isCorrect);
    const correctOpt = opts.find(function (o) { return o.isCorrect; });

    sess.answered = true;
    sess.selectedOptionIndex = optionIndex;

    let srsResult = null;
    if (App.srs) {
      srsResult = App.srs.applyReview(item.card.deckId, item.card.cardKey, isCorrect, {
        isRetry: item.isRetry,
        persist: true,
        immediate: false
      });
    }

    if (srsResult && srsResult.changed && App.sync) {
      App.sync.scheduleBackgroundSync();
    }

    if (!item.isRetry) {
      if (isCorrect) {
        sess.firstTryCorrect++;
        sess.resolvedCount++;
      } else {
        sess.firstTryWrong++;
        if (!sess.wrongCardsMap.has(item.fullKey)) {
          sess.wrongCardsMap.set(item.fullKey, item.card);
        }
        sess.queue.push({
          card: item.card,
          deckId: item.deckId,
          cardKey: item.cardKey,
          fullKey: item.fullKey,
          sourceTitle: item.sourceTitle,
          isCrossDeck: item.isCrossDeck,
          isPracticeAhead: item.isPracticeAhead,
          isRetry: true,
          retryAttempt: 1
        });
      }
    } else if (isCorrect) {
      sess.resolvedCount++;
    } else {
      sess.queue.push({
        card: item.card,
        deckId: item.deckId,
        cardKey: item.cardKey,
        fullKey: item.fullKey,
        sourceTitle: item.sourceTitle,
        isCrossDeck: item.isCrossDeck,
        isPracticeAhead: item.isPracticeAhead,
        isRetry: true,
        retryAttempt: (item.retryAttempt || 1) + 1
      });
    }

    sess.lastOutcome = {
      isCorrect: isCorrect,
      isRetry: item.isRetry,
      detailText: srsResult ? srsResult.detailText : "",
      correctMain: correctOpt ? correctOpt.main : ""
    };

    renderCurrentQuestion({ autoSpeak: false });

    // Nếu ở chế độ nghĩa → tiếng Nhật, phát âm sau khi lộ đáp án
    if (sess.direction === "vi-ja" && sess.settings.autoSpeak && App.audio) {
      const els = getEls();
      App.audio.speakCard(item.card, { btn: els.btnAudio, silent: true });
    }
  }

  function nextQuestion() {
    const sess = state.session;
    if (!sess || sess.finished || !sess.answered) return;

    clearHoldState();
    if (App.audio) App.audio.stop();

    sess.index++;
    if (sess.index >= sess.queue.length) {
      renderSummary();
      return;
    }

    prepareCurrentQuestion();
    renderCurrentQuestion({ autoSpeak: true });
    window.scrollTo(0, 0);
  }

  function replayAudio() {
    const item = getCurrentItem();
    if (!item || !App.audio) return;
    if (state.session && state.session.direction === "vi-ja" && !state.session.answered) return;
    App.audio.unlockAudio();
    const els = getEls();
    App.audio.speakCard(item.card, { btn: els.btnAudio });
  }

  function editCurrentCard() {
    const item = getCurrentItem();
    if (!item || !App.editor) return;
    App.editor.openEditModal(item.card);
  }

  function restartCurrentSession() {
    const sess = state.session;
    if (!sess) return;
    if (sess.mode === "folder") {
      startFolder(sess.sourceFolder, { returnScreen: sess.returnScreen });
    } else if (sess.mode === "deck" && sess.sourceDeckId) {
      startDeck(sess.sourceDeckId, { returnScreen: sess.returnScreen });
    } else if (sess.primaryCards.length > 0) {
      startCards(sess.primaryCards, {
        title: sess.title,
        returnScreen: sess.returnScreen
      });
    }
  }

  function retryWrongCards() {
    const sess = state.session;
    if (!sess || sess.wrongCardsMap.size === 0) return;
    const list = Array.from(sess.wrongCardsMap.values());
    startCards(list, {
      title: "Ôn lại từ sai · " + sess.title,
      returnScreen: sess.returnScreen,
      shuffle: true
    });
  }

  function exitQuiz(skipConfirm) {
    const sess = state.session;
    if (!skipConfirm && sess && !sess.finished && (sess.firstTryCorrect > 0 || sess.firstTryWrong > 0)) {
      const ok = window.confirm(
        "Thoát phiên học hiện tại? Tiến độ các từ đã trả lời đã được lưu tự động."
      );
      if (!ok) return;
    }

    clearHoldState();
    if (App.audio) App.audio.stop();

    const target = sess ? sess.returnScreen : "lobby";
    state.session = null;

    if (target === "progress" && App.runtime.progressDeckId && App.progress) {
      UI.switchScreen("progress");
      App.progress.renderProgress({ preserveScroll: true });
    } else if (App.lobby) {
      App.lobby.openLobby();
    } else {
      UI.switchScreen("lobby");
    }
  }

  function isActive() {
    return Boolean(state.session && !state.session.finished && App.runtime.currentScreen === "quiz");
  }

  /* ==================== PUBLIC ENTRY POINTS ==================== */

  function startDeck(deckId, options) {
    const opts = options || {};
    const entry = App.data ? App.data.getDeckEntry(deckId) : null;
    if (!entry) {
      UI.showToast("Không tìm thấy bài học này.", "error");
      return Promise.resolve(false);
    }

    bindEvents();
    const token = ++state.startToken;
    const settings = getQuizSettings();
    UI.showLoading("Đang chuẩn bị câu hỏi...");

    return App.data
      .loadDeck(entry.id)
      .then(function (deckObj) {
        if (token !== state.startToken) return null;
        const cards = deckObj.cards || [];
        if (cards.length === 0) {
          throw new Error("Bài học này chưa có từ vựng nào.");
        }

        const mainItems = buildMainQueueItems(cards, {
          sessionSize: settings.sessionSize,
          shuffleNew: settings.shuffleNew
        });

        const excludeKeys = new Set(mainItems.map(function (it) { return it.fullKey; }));
        return loadCrossDeckItems([entry.id], excludeKeys, settings.crossDeckCount).then(function (crossItems) {
          if (token !== state.startToken) return null;
          const queue = interleaveCrossDeck(mainItems, crossItems);
          return beginSession({
            mode: "deck",
            title: entry.title || entry.name,
            sourceDeckId: entry.id,
            isMultiDeck: false,
            returnScreen: opts.returnScreen || "lobby",
            primaryCards: cards,
            queue: queue
          });
        });
      })
      .catch(function (err) {
        if (token !== state.startToken) return false;
        UI.showToast(err ? err.message : "Không bắt đầu được phiên học.", "error", 3200);
        return false;
      })
      .finally(function () {
        if (token === state.startToken) UI.hideLoading();
      });
  }

  function startFolder(folderPath, options) {
    const opts = options || {};
    const deckIds = App.data ? App.data.getDeckIdsInFolder(folderPath, true) : [];
    if (deckIds.length === 0) {
      UI.showToast("Thư mục này chưa có bài học nào.", "warn");
      return Promise.resolve(false);
    }

    bindEvents();
    const token = ++state.startToken;
    const settings = getQuizSettings();
    const folderTitle = folderPath ? folderPath.split("/").pop() : "Tất cả bài học";
    UI.showLoading("Đang nạp các bài trong thư mục...");

    return App.data
      .preloadDecks(deckIds)
      .then(function (res) {
        if (token !== state.startToken) return null;
        const allCards = [];
        const loadedIds = Object.keys(res.loaded || {});
        for (let i = 0; i < loadedIds.length; i++) {
          const deckObj = res.loaded[loadedIds[i]];
          if (deckObj && Array.isArray(deckObj.cards)) {
            for (let j = 0; j < deckObj.cards.length; j++) {
              allCards.push(deckObj.cards[j]);
            }
          }
        }
        if (allCards.length === 0) {
          throw new Error("Không tải được từ vựng nào trong thư mục này.");
        }

        const mainItems = buildMainQueueItems(allCards, {
          sessionSize: settings.sessionSize,
          shuffleNew: settings.shuffleNew
        });
        const excludeKeys = new Set(mainItems.map(function (it) { return it.fullKey; }));

        return loadCrossDeckItems(deckIds, excludeKeys, settings.crossDeckCount).then(function (crossItems) {
          if (token !== state.startToken) return null;
          const queue = interleaveCrossDeck(mainItems, crossItems);
          return beginSession({
            mode: "folder",
            title: folderTitle,
            sourceFolder: folderPath || "",
            isMultiDeck: true,
            returnScreen: opts.returnScreen || "lobby",
            primaryCards: allCards,
            queue: queue
          });
        });
      })
      .catch(function (err) {
        if (token !== state.startToken) return false;
        UI.showToast(err ? err.message : "Không tải được thư mục.", "error", 3200);
        return false;
      })
      .finally(function () {
        if (token === state.startToken) UI.hideLoading();
      });
  }

  function startCards(cards, options) {
    const opts = options || {};
    const list = Array.isArray(cards) ? cards.filter(Boolean) : [];
    if (list.length === 0) {
      UI.showToast("Không có từ nào để ôn lại.", "warn");
      return false;
    }

    bindEvents();
    const queue = buildMainQueueItems(list, {
      forceAll: true,
      shuffle: opts.shuffle !== false
    });
    return beginSession({
      mode: "custom",
      title: opts.title || "Ôn tập nhanh",
      isMultiDeck: true,
      returnScreen: opts.returnScreen || "lobby",
      primaryCards: list,
      queue: queue
    });
  }

  /* ==================== EVENT BINDINGS ==================== */

  function handleWordEdited(evt) {
    const sess = state.session;
    const detail = (evt && evt.detail) || {};
    if (!sess || !detail.card) return;
    const editedFullKey = detail.card.fullKey || U.makeProgressKey(detail.deckId, detail.cardKey);

    // Đồng bộ lại các nhãn option đang hiển thị nếu trùng thẻ vừa sửa
    let touchedOption = false;
    if (Array.isArray(sess.currentOptions)) {
      for (let i = 0; i < sess.currentOptions.length; i++) {
        const opt = sess.currentOptions[i];
        if (opt.fullKey === editedFullKey) {
          const disp = getOptionDisplay(detail.card, sess.direction);
          opt.main = disp.main;
          opt.sub = disp.sub;
          touchedOption = true;
          if (opt.isCorrect && sess.lastOutcome) {
            sess.lastOutcome.correctMain = disp.main;
          }
        }
      }
    }

    if (sess.finished) {
      if (sess.wrongCardsMap.has(editedFullKey)) {
        sess.wrongCardsMap.set(editedFullKey, detail.card);
        renderSummary();
      }
      return;
    }

    const curItem = getCurrentItem();
    const isCurrent = curItem && curItem.fullKey === editedFullKey;
    if (isCurrent || touchedOption) {
      renderCurrentQuestion({ autoSpeak: false });
    }
  }

  function handleKeyDown(evt) {
    if (App.runtime.currentScreen !== "quiz") return;
    if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
    if (isAnyModalOpen() || isTextInputFocused()) return;

    const sess = state.session;
    if (!sess || sess.finished) return;

    const key = String(evt.key || "");
    if (key >= "1" && key <= "4") {
      const idx = parseInt(key, 10) - 1;
      if (idx < (sess.currentOptions ? sess.currentOptions.length : 0)) {
        evt.preventDefault();
        selectOption(idx);
      }
      return;
    }

    if (key === " " || key === "Enter") {
      if (sess.answered) {
        evt.preventDefault();
        nextQuestion();
      }
      return;
    }

    const lower = key.toLowerCase();
    if (lower === "r") {
      evt.preventDefault();
      replayAudio();
    } else if (lower === "e") {
      evt.preventDefault();
      editCurrentCard();
    } else if (key === "Escape") {
      evt.preventDefault();
      exitQuiz(false);
    }
  }

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    const screen = pickEl("screen-quiz");
    const els = getEls();

    if (els.btnBack) {
      els.btnBack.addEventListener("click", function () {
        exitQuiz(false);
      });
    }
    if (els.btnAudio) {
      els.btnAudio.addEventListener("click", function () {
        replayAudio();
      });
    }
    if (els.btnEdit) {
      els.btnEdit.addEventListener("click", function () {
        editCurrentCard();
      });
    }

    if (els.options) {
      els.options.addEventListener("click", function (evt) {
        const btn = evt.target.closest("[data-option-index]");
        if (!btn) return;
        const idx = parseInt(btn.getAttribute("data-option-index"), 10);
        if (Number.isFinite(idx)) selectOption(idx);
      });
    }

    // Ủy quyền sự kiện cho banner nổi & màn tổng kết (bắt được cả nút tạo động lẫn nút có sẵn trong HTML)
    if (screen) {
      screen.addEventListener("click", function (evt) {
        const actionEl = evt.target.closest("[data-quiz-action]");
        if (!actionEl) return;
        const action = actionEl.getAttribute("data-quiz-action");

        if (action === "next") {
          nextQuestion();
        } else if (action === "edit-current") {
          editCurrentCard();
        } else if (action === "retry-wrong") {
          retryWrongCards();
        } else if (action === "restart") {
          restartCurrentSession();
        } else if (action === "exit-summary") {
          exitQuiz(true);
        } else if (action === "speak-summary") {
          const fk = actionEl.getAttribute("data-full-key") || "";
          const card = state.session && state.session.wrongCardsMap.get(fk);
          if (card && App.audio) {
            App.audio.unlockAudio();
            App.audio.speakCard(card, { btn: actionEl });
          }
        } else if (action === "edit-summary") {
          const fk = actionEl.getAttribute("data-full-key") || "";
          const card = state.session && state.session.wrongCardsMap.get(fk);
          if (card && App.editor) {
            App.editor.openEditModal(card);
          }
        }
      });

      // Hold-to-zoom cho dòng phụ (.holding) — tương thích cả touch & mouse
      screen.addEventListener("pointerdown", onPointerDownHold);
      screen.addEventListener("pointermove", onPointerMoveHold);
      screen.addEventListener("pointerup", onPointerEndHold);
      screen.addEventListener("pointercancel", onPointerEndHold);
      screen.addEventListener("pointerleave", onPointerEndHold);
    }

    // Nếu HTML Part 3 dùng ID tĩnh trên #session-summary
    const btnSumRetry = pickEl("btn-summary-retry");
    const btnSumRestart = pickEl("btn-summary-restart");
    const btnSumHome = pickEl("btn-summary-home", "btn-summary-back");
    if (btnSumRetry) btnSumRetry.addEventListener("click", retryWrongCards);
    if (btnSumRestart) btnSumRestart.addEventListener("click", restartCurrentSession);
    if (btnSumHome) btnSumHome.addEventListener("click", function () { exitQuiz(true); });

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("knowt:word-edited", handleWordEdited);
    window.addEventListener("blur", clearHoldState);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) clearHoldState();
    });
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.quiz = {
    startDeck: startDeck,
    startFolder: startFolder,
    startCards: startCards,
    exitQuiz: exitQuiz,
    selectOption: selectOption,
    nextQuestion: nextQuestion,
    replayAudio: replayAudio,
    editCurrentCard: editCurrentCard,
    restartCurrentSession: restartCurrentSession,
    retryWrongCards: retryWrongCards,
    isActive: isActive,
    bindEvents: bindEvents
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEvents);
  } else {
    bindEvents();
  }
})();
