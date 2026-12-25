/*
 * Phần 7: js/02_srs.js
 * Danh sách chức năng chính:
 * - Hằng số thời gian SRS 9 bậc (20/25/30 phút lưu 4 chữ số thập phân ngày; Lv5 1–1.5d, Lv6 3–3.5d, Lv8 5–5.5d, Lv9 8–8.5d, Lv10 10d +2d/lần tối đa 365d)
 * - Đọc trạng thái thẻ (getRecord, getCardState, isCardDue, formatStepLabel)
 * - Thuật toán tính bước kế tiếp (computeNextState) & áp dụng kết quả học (applyReview) hỗ trợ cờ sửa sai cuối vòng (isRetry)
 * - Đặt nhanh cấp độ từ trang Tiến độ (setCardLevel, applyQuickLevel: new / lv1 / master)
 * - Thống kê & nhóm tiến độ (buildProgressIndexByDeck, computeDeckStats, computeDeckStatsFromMeta, aggregateStatsList)
 * - Sinh HTML thanh phân bố & chú thích 9 mức (buildDistBarHtml chỉ render phân đoạn có count > 0, buildDistLegendHtml)
 * - Lấy danh sách thẻ đến hạn ôn xen kẽ từ các bài khác (getCrossDeckCandidates)
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const C = App.constants;
  const U = App.utils;
  const S = App.storage;

  /* ==================== SRS CONSTANTS ==================== */

  const MINUTE_SEC = 60;
  const DAY_SEC = 86400;
  const MAX_INTERVAL_DAYS = 365;

  const SRS_LEVELS = (C && Array.isArray(C.SRS_LEVELS))
    ? C.SRS_LEVELS.slice()
    : [0, 1, 2, 3, 5, 6, 8, 9, 10];

  // Lưu 4 chữ số thập phân (đơn vị: ngày) để khớp chính xác cột interval trên Google Sheets
  const MIN_20_DAYS = U.round4(20 / 1440); // 0.0139 ngày
  const MIN_25_DAYS = U.round4(25 / 1440); // 0.0174 ngày
  const MIN_30_DAYS = U.round4(30 / 1440); // 0.0208 ngày

  const RANGE_LV5 = { min: 1.0, max: 1.5 };
  const RANGE_LV6 = { min: 3.0, max: 3.5 };
  const RANGE_LV8 = { min: 5.0, max: 5.5 };
  const RANGE_LV9 = { min: 8.0, max: 8.5 };
  const LV10_START_DAYS = 10;
  const LV10_STEP_DAYS = 2;

  /* ==================== INTERNAL HELPERS ==================== */

  function createEmptyDist() {
    return {
      0: 0,
      1: 0,
      2: 0,
      3: 0,
      5: 0,
      6: 0,
      8: 0,
      9: 0,
      10: 0
    };
  }

  function createDefaultCardRecord(deckId, cardKey) {
    return {
      deckId: U.normalizeDeckId(deckId),
      cardKey: String(cardKey || "").trim(),
      lv: 0,
      subStep: 0,
      hard: false,
      intervalDays: 0,
      dueAt: 0,
      lastReviewedAt: 0,
      correct: 0,
      wrong: 0,
      updatedAt: 0
    };
  }

  function cloneRecord(rec) {
    return {
      deckId: rec.deckId,
      cardKey: rec.cardKey,
      lv: rec.lv,
      subStep: rec.subStep,
      hard: Boolean(rec.hard),
      intervalDays: rec.intervalDays,
      dueAt: rec.dueAt,
      lastReviewedAt: rec.lastReviewedAt,
      correct: rec.correct,
      wrong: rec.wrong,
      updatedAt: rec.updatedAt
    };
  }

  function pickRangeDays(minDays, maxDays) {
    const raw = minDays + Math.random() * (maxDays - minDays);
    // Làm tròn theo bước 0.1 ngày để hiển thị gọn (1, 1.1, ..., 1.5)
    return U.round4(Math.round(raw * 10) / 10);
  }

  function calcDueFromDays(nowTs, days) {
    if (!Number.isFinite(days) || days <= 0) return nowTs;
    return nowTs + Math.max(MINUTE_SEC, Math.round(days * DAY_SEC));
  }

  function markRecordDirty(fullKey) {
    if (!App.state || !U.isSafeKey(fullKey)) return;
    if (!App.state.dirtyProgressKeys) App.state.dirtyProgressKeys = {};
    App.state.dirtyProgressKeys[fullKey] = true;
  }

  function getLevelMeta(lv) {
    const norm = U.normalizeLevel(lv);
    if (C && C.LEVEL_META && C.LEVEL_META[norm]) {
      return C.LEVEL_META[norm];
    }
    return {
      lv: norm,
      label: "Lv" + norm,
      desc: "",
      cssClass: "lv-" + norm,
      segClass: "lv-seg-" + norm,
      dotClass: "dot-lv-" + norm
    };
  }

  function formatStepLabel(rec) {
    if (!rec) return "Lv0";
    const lv = U.normalizeLevel(rec.lv);
    const sub = Math.max(0, U.toInt(rec.subStep, 0));
    const hard = Boolean(rec.hard);

    if (lv === 1) {
      return hard ? "Lv1 (Khó " + (sub + 1) + "/2)" : "Lv1 (" + (sub + 1) + "/2)";
    }
    if (lv === 2 && hard) {
      return "Lv2 (Khó " + (sub + 1) + "/2)";
    }
    if (lv === 3) {
      return "Lv3 (" + (sub + 1) + "/2)";
    }
    return "Lv" + lv;
  }

  function getNextStepHint(rec) {
    const lv = rec ? U.normalizeLevel(rec.lv) : 0;
    const sub = rec ? Math.max(0, U.toInt(rec.subStep, 0)) : 0;
    const hard = Boolean(rec && rec.hard);

    switch (lv) {
      case 0: return "Đúng → Lv2 (30 phút)";
      case 1: return sub < 1 ? "Đúng 1/2 → 20 phút" : "Đúng 2/2 → Lv2 (25 phút)";
      case 2:
        if (hard && sub < 1) return "Đúng 1/2 → 30 phút";
        return "Đúng → Lv3 (30 phút)";
      case 3: return sub < 1 ? "Đúng 1/2 → 30 phút" : "Đúng 2/2 → Lv5 (1–1.5 ngày)";
      case 5: return "Đúng → Lv6 (3–3.5 ngày)";
      case 6: return "Đúng → Lv8 (5–5.5 ngày)";
      case 8: return "Đúng → Lv9 (8–8.5 ngày)";
      case 9: return "Đúng → Lv10 (10 ngày)";
      case 10: {
        const curDays = rec && rec.intervalDays >= LV10_START_DAYS ? rec.intervalDays : LV10_START_DAYS;
        const nextDays = Math.min(MAX_INTERVAL_DAYS, U.round4(curDays + LV10_STEP_DAYS));
        return "Đúng → Giữ Lv10 (" + U.formatIntervalDays(nextDays) + ")";
      }
      default: return "";
    }
  }

  /* ==================== READ / CHECK ==================== */

  function getRecord(deckId, cardKey) {
    if (!App.state || !App.state.progress) return null;
    const normDeck = U.normalizeDeckId(deckId);
    const normKey = String(cardKey || "").trim();
    if (!normDeck || !normKey) return null;
    const fullKey = U.makeProgressKey(normDeck, normKey);
    if (!U.isSafeKey(fullKey)) return null;
    const raw = App.state.progress[fullKey];
    if (!raw) return null;
    return cloneRecord(raw);
  }

  function getCardState(deckId, cardKey) {
    const existing = getRecord(deckId, cardKey);
    if (existing) return existing;
    return createDefaultCardRecord(deckId, cardKey);
  }

  function isCardDue(rec, nowTs) {
    if (!rec) return false;
    const lv = U.normalizeLevel(rec.lv);
    if (lv <= 0) return false;
    const now = Number.isFinite(nowTs) ? nowTs : U.nowSec();
    const dueAt = U.toUnixSec(rec.dueAt);
    return dueAt <= now;
  }

  function getCardCategory(rec, nowTs) {
    if (!rec || U.normalizeLevel(rec.lv) <= 0) return "new";
    return isCardDue(rec, nowTs) ? "due" : "scheduled";
  }

  /* ==================== CORE 9-LEVEL TRANSITION ==================== */

  function computeNextState(currentRec, isCorrect, options) {
    const opts = options || {};
    const now = Number.isFinite(opts.nowTs) ? opts.nowTs : U.nowSec();
    const isRetry = Boolean(opts.isRetry);

    const prev = currentRec
      ? cloneRecord(currentRec)
      : createDefaultCardRecord(opts.deckId || "", opts.cardKey || "");
    prev.lv = U.normalizeLevel(prev.lv);

    const next = cloneRecord(prev);

    // Sửa sai cuối vòng: đúng chỉ hoàn thành lượt, không nhảy cấp ngay
    if (isRetry) {
      if (isCorrect) {
        return {
          prev: prev,
          next: next,
          changed: false,
          isRetry: true,
          retryCompleted: true,
          promoted: false,
          demoted: false,
          intervalLabel: prev.intervalDays > 0 ? U.formatIntervalDays(prev.intervalDays) : "—",
          transitionText: "Hoàn thành sửa sai — giữ nguyên " + formatStepLabel(prev),
          detailText: prev.dueAt > now
            ? "Hẹn ôn tiếp: " + U.formatDueLabel(prev.dueAt, prev.lv)
            : "Giữ lịch ôn hiện tại để kiểm tra lại sau."
        };
      }

      // Sai lại ngay trong lúc sửa cuối vòng: không tụt thêm bậc nữa, đặt hẹn ngắn nếu đang Lv1
      next.wrong = Math.max(0, next.wrong + 1);
      next.subStep = 0;
      next.hard = true;
      next.lastReviewedAt = now;
      next.updatedAt = now;
      if (next.lv <= 1) {
        next.lv = 1;
        next.intervalDays = MIN_20_DAYS;
        next.dueAt = now + 20 * MINUTE_SEC;
      }
      return {
        prev: prev,
        next: next,
        changed: true,
        isRetry: true,
        retryCompleted: false,
        promoted: false,
        demoted: false,
        intervalLabel: U.formatIntervalDays(next.intervalDays),
        transitionText: "Vẫn chưa nhớ — giữ " + formatStepLabel(next),
        detailText: "Thẻ sẽ tiếp tục ở cuối vòng · Hẹn " + U.formatIntervalDays(next.intervalDays)
      };
    }

    let transitionText = "";
    let intervalLabel = "";
    let dueSec = now;

    if (isCorrect) {
      next.correct = Math.max(0, next.correct + 1);
      next.lastReviewedAt = now;
      next.updatedAt = now;

      switch (prev.lv) {
        case 0:
          // Từ mới trả lời đúng lần đầu → lên Lv2 nhánh thường (30 phút)
          next.lv = 2;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = MIN_30_DAYS;
          dueSec = now + 30 * MINUTE_SEC;
          intervalLabel = "30 phút";
          transitionText = "Lv0 → Lv2";
          break;

        case 1:
          if (prev.subStep < 1) {
            next.lv = 1;
            next.subStep = 1;
            next.hard = true;
            next.intervalDays = MIN_20_DAYS;
            dueSec = now + 20 * MINUTE_SEC;
            intervalLabel = "20 phút";
            transitionText = "Lv1 (Khó 1/2)";
          } else {
            next.lv = 2;
            next.subStep = 0;
            next.hard = true;
            next.intervalDays = MIN_25_DAYS;
            dueSec = now + 25 * MINUTE_SEC;
            intervalLabel = "25 phút";
            transitionText = "Lv1 → Lv2 (Khó)";
          }
          break;

        case 2:
          if (prev.hard && prev.subStep < 1) {
            next.lv = 2;
            next.subStep = 1;
            next.hard = true;
            next.intervalDays = MIN_30_DAYS;
            dueSec = now + 30 * MINUTE_SEC;
            intervalLabel = "30 phút";
            transitionText = "Lv2 (Khó 1/2)";
          } else {
            next.lv = 3;
            next.subStep = 0;
            next.hard = false;
            next.intervalDays = MIN_30_DAYS;
            dueSec = now + 30 * MINUTE_SEC;
            intervalLabel = "30 phút";
            transitionText = prev.hard ? "Lv2 (Khó 2/2) → Lv3" : "Lv2 → Lv3";
          }
          break;

        case 3:
          if (prev.subStep < 1) {
            next.lv = 3;
            next.subStep = 1;
            next.hard = false;
            next.intervalDays = MIN_30_DAYS;
            dueSec = now + 30 * MINUTE_SEC;
            intervalLabel = "30 phút";
            transitionText = "Lv3 (1/2)";
          } else {
            const d5 = pickRangeDays(RANGE_LV5.min, RANGE_LV5.max);
            next.lv = 5;
            next.subStep = 0;
            next.hard = false;
            next.intervalDays = d5;
            dueSec = calcDueFromDays(now, d5);
            intervalLabel = U.formatIntervalDays(d5);
            transitionText = "Lv3 (2/2) → Lv5";
          }
          break;

        case 5: {
          const d6 = pickRangeDays(RANGE_LV6.min, RANGE_LV6.max);
          next.lv = 6;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = d6;
          dueSec = calcDueFromDays(now, d6);
          intervalLabel = U.formatIntervalDays(d6);
          transitionText = "Lv5 → Lv6";
          break;
        }

        case 6: {
          const d8 = pickRangeDays(RANGE_LV8.min, RANGE_LV8.max);
          next.lv = 8;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = d8;
          dueSec = calcDueFromDays(now, d8);
          intervalLabel = U.formatIntervalDays(d8);
          transitionText = "Lv6 → Lv8";
          break;
        }

        case 8: {
          const d9 = pickRangeDays(RANGE_LV9.min, RANGE_LV9.max);
          next.lv = 9;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = d9;
          dueSec = calcDueFromDays(now, d9);
          intervalLabel = U.formatIntervalDays(d9);
          transitionText = "Lv8 → Lv9";
          break;
        }

        case 9:
          next.lv = 10;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = LV10_START_DAYS;
          dueSec = calcDueFromDays(now, LV10_START_DAYS);
          intervalLabel = LV10_START_DAYS + " ngày";
          transitionText = "Lv9 → Lv10";
          break;

        case 10: {
          const base = prev.intervalDays >= LV10_START_DAYS ? prev.intervalDays : LV10_START_DAYS;
          const nextDays = Math.min(MAX_INTERVAL_DAYS, U.round4(base + LV10_STEP_DAYS));
          next.lv = 10;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = nextDays;
          dueSec = calcDueFromDays(now, nextDays);
          intervalLabel = U.formatIntervalDays(nextDays);
          transitionText = nextDays >= MAX_INTERVAL_DAYS
            ? "Lv10 (đã đạt tối đa 365 ngày)"
            : "Giữ Lv10 (+" + LV10_STEP_DAYS + " ngày)";
          break;
        }

        default:
          next.lv = 2;
          next.subStep = 0;
          next.hard = false;
          next.intervalDays = MIN_30_DAYS;
          dueSec = now + 30 * MINUTE_SEC;
          intervalLabel = "30 phút";
          transitionText = "Lv" + prev.lv + " → Lv2";
          break;
      }

      next.dueAt = dueSec;
    } else {
      // Xử lý chọn sai theo bảng chuẩn 9 bậc
      next.wrong = Math.max(0, next.wrong + 1);
      next.subStep = 0;
      next.lastReviewedAt = now;
      next.updatedAt = now;

      switch (prev.lv) {
        case 0:
          next.lv = 1;
          next.hard = true;
          next.intervalDays = MIN_20_DAYS;
          dueSec = now + 20 * MINUTE_SEC;
          intervalLabel = "20 phút";
          transitionText = "Lv0 → Lv1 (Khó)";
          break;

        case 1:
          next.lv = 1;
          next.hard = true;
          next.intervalDays = MIN_20_DAYS;
          dueSec = now + 20 * MINUTE_SEC;
          intervalLabel = "20 phút";
          transitionText = "Ở lại Lv1 (Khó)";
          break;

        case 2:
          next.lv = 1;
          next.hard = true;
          next.intervalDays = MIN_20_DAYS;
          dueSec = now + 20 * MINUTE_SEC;
          intervalLabel = "20 phút";
          transitionText = "Lv2 → Lv1 (Khó)";
          break;

        case 3:
          next.lv = 2;
          next.hard = true;
          next.intervalDays = MIN_30_DAYS;
          dueSec = now + 30 * MINUTE_SEC;
          intervalLabel = "30 phút";
          transitionText = "Lv3 → Lv2 (Khó)";
          break;

        case 5:
          next.lv = 3;
          next.hard = true;
          next.intervalDays = MIN_30_DAYS;
          dueSec = now + 30 * MINUTE_SEC;
          intervalLabel = "30 phút";
          transitionText = "Lv5 → Lv3";
          break;

        case 6:
          next.lv = 5;
          next.hard = false;
          next.intervalDays = RANGE_LV5.min;
          dueSec = calcDueFromDays(now, RANGE_LV5.min);
          intervalLabel = U.formatIntervalDays(RANGE_LV5.min);
          transitionText = "Lv6 → Lv5";
          break;

        case 8:
          next.lv = 6;
          next.hard = false;
          next.intervalDays = RANGE_LV6.min;
          dueSec = calcDueFromDays(now, RANGE_LV6.min);
          intervalLabel = U.formatIntervalDays(RANGE_LV6.min);
          transitionText = "Lv8 → Lv6";
          break;

        case 9:
          next.lv = 8;
          next.hard = false;
          next.intervalDays = RANGE_LV8.min;
          dueSec = calcDueFromDays(now, RANGE_LV8.min);
          intervalLabel = U.formatIntervalDays(RANGE_LV8.min);
          transitionText = "Lv9 → Lv8";
          break;

        case 10:
          next.lv = 9;
          next.hard = false;
          next.intervalDays = RANGE_LV9.min;
          dueSec = calcDueFromDays(now, RANGE_LV9.min);
          intervalLabel = U.formatIntervalDays(RANGE_LV9.min);
          transitionText = "Lv10 → Lv9";
          break;

        default:
          next.lv = 1;
          next.hard = true;
          next.intervalDays = MIN_20_DAYS;
          dueSec = now + 20 * MINUTE_SEC;
          intervalLabel = "20 phút";
          transitionText = "Lv" + prev.lv + " → Lv1 (Khó)";
          break;
      }

      next.dueAt = dueSec;
    }

    return {
      prev: prev,
      next: next,
      changed: true,
      isRetry: false,
      retryCompleted: false,
      promoted: next.lv > prev.lv,
      demoted: next.lv < prev.lv,
      intervalLabel: intervalLabel,
      transitionText: transitionText,
      detailText: transitionText + " · Hẹn lại sau " + intervalLabel
    };
  }

  function applyReview(deckId, cardKey, isCorrect, options) {
    const opts = options || {};
    const normDeck = U.normalizeDeckId(deckId);
    const normKey = String(cardKey || "").trim();
    if (!normDeck || !normKey) return null;

    const fullKey = U.makeProgressKey(normDeck, normKey);
    const current = getCardState(normDeck, normKey);
    const result = computeNextState(current, Boolean(isCorrect), {
      deckId: normDeck,
      cardKey: normKey,
      isRetry: Boolean(opts.isRetry),
      nowTs: opts.nowTs
    });

    if (result.changed && U.isSafeKey(fullKey)) {
      App.state.progress[fullKey] = result.next;
      markRecordDirty(fullKey);
      if (opts.persist !== false && S) {
        S.saveState(Boolean(opts.immediate));
      }
    }

    return result;
  }

  /* ==================== QUICK LEVEL SET (PROGRESS SCREEN) ==================== */

  function setCardLevel(deckId, cardKey, targetLv, options) {
    const opts = options || {};
    const normDeck = U.normalizeDeckId(deckId);
    const normKey = String(cardKey || "").trim();
    if (!normDeck || !normKey) return null;

    const now = Number.isFinite(opts.nowTs) ? opts.nowTs : U.nowSec();
    const lv = U.normalizeLevel(targetLv);
    const fullKey = U.makeProgressKey(normDeck, normKey);
    const prev = getCardState(normDeck, normKey);
    const next = cloneRecord(prev);

    next.deckId = normDeck;
    next.cardKey = normKey;
    next.lv = lv;
    next.subStep = 0;
    next.updatedAt = now;

    if (opts.resetCounts) {
      next.correct = 0;
      next.wrong = 0;
    }

    switch (lv) {
      case 0:
        next.hard = false;
        next.intervalDays = 0;
        next.dueAt = 0;
        if (opts.resetCounts) next.lastReviewedAt = 0;
        break;
      case 1:
        next.hard = opts.hard !== undefined ? Boolean(opts.hard) : true;
        next.intervalDays = MIN_20_DAYS;
        next.dueAt = opts.dueNow !== false ? now : now + 20 * MINUTE_SEC;
        next.lastReviewedAt = now;
        break;
      case 2:
        next.hard = Boolean(opts.hard);
        next.intervalDays = MIN_30_DAYS;
        next.dueAt = opts.dueNow ? now : now + 30 * MINUTE_SEC;
        next.lastReviewedAt = now;
        break;
      case 3:
        next.hard = false;
        next.intervalDays = MIN_30_DAYS;
        next.dueAt = opts.dueNow ? now : now + 30 * MINUTE_SEC;
        next.lastReviewedAt = now;
        break;
      case 5:
        next.hard = false;
        next.intervalDays = RANGE_LV5.min;
        next.dueAt = opts.dueNow ? now : calcDueFromDays(now, RANGE_LV5.min);
        next.lastReviewedAt = now;
        break;
      case 6:
        next.hard = false;
        next.intervalDays = RANGE_LV6.min;
        next.dueAt = opts.dueNow ? now : calcDueFromDays(now, RANGE_LV6.min);
        next.lastReviewedAt = now;
        break;
      case 8:
        next.hard = false;
        next.intervalDays = RANGE_LV8.min;
        next.dueAt = opts.dueNow ? now : calcDueFromDays(now, RANGE_LV8.min);
        next.lastReviewedAt = now;
        break;
      case 9:
        next.hard = false;
        next.intervalDays = RANGE_LV9.min;
        next.dueAt = opts.dueNow ? now : calcDueFromDays(now, RANGE_LV9.min);
        next.lastReviewedAt = now;
        break;
      case 10: {
        const d10 = Number.isFinite(opts.intervalDays) && opts.intervalDays >= LV10_START_DAYS
          ? Math.min(MAX_INTERVAL_DAYS, U.round4(opts.intervalDays))
          : LV10_START_DAYS;
        next.hard = false;
        next.intervalDays = d10;
        next.dueAt = opts.dueNow ? now : calcDueFromDays(now, d10);
        next.lastReviewedAt = now;
        break;
      }
      default:
        break;
    }

    if (U.isSafeKey(fullKey)) {
      App.state.progress[fullKey] = next;
      markRecordDirty(fullKey);
      if (opts.persist !== false && S) {
        S.saveState(Boolean(opts.immediate));
      }
    }

    return { prev: prev, next: next };
  }

  function applyQuickLevel(deckId, cardKey, preset, options) {
    const mode = String(preset || "").toLowerCase();
    const opts = options || {};
    if (mode === "new" || mode === "lv0" || mode === "reset") {
      return setCardLevel(deckId, cardKey, 0, {
        resetCounts: Boolean(opts.resetCounts),
        immediate: opts.immediate,
        persist: opts.persist
      });
    }
    if (mode === "lv1" || mode === "hard") {
      return setCardLevel(deckId, cardKey, 1, {
        hard: true,
        dueNow: true,
        immediate: opts.immediate,
        persist: opts.persist
      });
    }
    if (mode === "master" || mode === "lv10" || mode === "known") {
      return setCardLevel(deckId, cardKey, 10, {
        intervalDays: LV10_START_DAYS,
        dueNow: false,
        immediate: opts.immediate,
        persist: opts.persist
      });
    }
    return null;
  }

  /* ==================== STATS & DISTRIBUTION ==================== */

  function buildProgressIndexByDeck() {
    const index = Object.create(null);
    const map = (App.state && App.state.progress) || {};
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!U.isSafeKey(k)) continue;
      const rec = map[k];
      if (!rec) continue;
      const dId = U.normalizeDeckId(rec.deckId);
      if (!dId || !U.isSafeKey(dId)) continue;
      if (!index[dId]) index[dId] = [];
      index[dId].push(rec);
    }
    return index;
  }

  function finalizeStats(dist, total, due, learning, reviewing, mastered, hard, lv10) {
    const safeTotal = Math.max(0, U.toInt(total, 0));
    let weightedSum = 0;
    for (let i = 0; i < SRS_LEVELS.length; i++) {
      const lv = SRS_LEVELS[i];
      const cnt = dist[lv] || 0;
      weightedSum += cnt * lv;
    }
    const newCount = Math.max(0, dist[0] || 0);
    const started = Math.max(0, safeTotal - newCount);
    const progressPct = safeTotal > 0
      ? Math.min(100, Math.round((weightedSum / (safeTotal * 10)) * 100))
      : 0;

    return {
      total: safeTotal,
      due: due,
      newCount: newCount,
      learning: learning,
      reviewing: reviewing,
      mastered: mastered,
      hard: hard,
      lv10: lv10,
      started: started,
      progressPct: progressPct,
      dist: dist
    };
  }

  function computeDeckStats(cards, deckId, nowTs) {
    const list = Array.isArray(cards) ? cards : [];
    const now = Number.isFinite(nowTs) ? nowTs : U.nowSec();
    const normDeck = U.normalizeDeckId(deckId);
    const dist = createEmptyDist();

    let due = 0;
    let learning = 0;
    let reviewing = 0;
    let mastered = 0;
    let hard = 0;
    let lv10 = 0;

    for (let i = 0; i < list.length; i++) {
      const card = list[i];
      const cardKey = card && (card.cardKey || card.key || card.id || ("idx:" + i));
      const rec = getCardState(card && card.deckId ? card.deckId : normDeck, cardKey);
      const lv = U.normalizeLevel(rec.lv);
      dist[lv] = (dist[lv] || 0) + 1;

      if (lv > 0 && isCardDue(rec, now)) due++;
      if (lv >= 1 && lv <= 3) learning++;
      if (lv === 5 || lv === 6) reviewing++;
      if (lv >= 8) mastered++;
      if (rec.hard) hard++;
      if (lv === 10) lv10++;
    }

    return finalizeStats(dist, list.length, due, learning, reviewing, mastered, hard, lv10);
  }

  function computeDeckStatsFromMeta(deckMeta, progressIndex, nowTs) {
    const meta = deckMeta || {};
    const normDeck = U.normalizeDeckId(meta.id || "");
    const now = Number.isFinite(nowTs) ? nowTs : U.nowSec();
    const recs = (progressIndex && progressIndex[normDeck]) || [];
    const dist = createEmptyDist();

    let tracked = 0;
    let due = 0;
    let learning = 0;
    let reviewing = 0;
    let mastered = 0;
    let hard = 0;
    let lv10 = 0;

    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      const lv = U.normalizeLevel(rec.lv);
      if (lv <= 0) continue;
      tracked++;
      dist[lv] = (dist[lv] || 0) + 1;
      if (isCardDue(rec, now)) due++;
      if (lv >= 1 && lv <= 3) learning++;
      if (lv === 5 || lv === 6) reviewing++;
      if (lv >= 8) mastered++;
      if (rec.hard) hard++;
      if (lv === 10) lv10++;
    }

    const metaCount = Math.max(0, U.toInt(meta.count, 0));
    const total = Math.max(metaCount, tracked);
    dist[0] = Math.max(0, total - tracked);

    return finalizeStats(dist, total, due, learning, reviewing, mastered, hard, lv10);
  }

  function aggregateStatsList(statsList) {
    const list = Array.isArray(statsList) ? statsList : [];
    const dist = createEmptyDist();
    let total = 0;
    let due = 0;
    let learning = 0;
    let reviewing = 0;
    let mastered = 0;
    let hard = 0;
    let lv10 = 0;

    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s) continue;
      total += s.total || 0;
      due += s.due || 0;
      learning += s.learning || 0;
      reviewing += s.reviewing || 0;
      mastered += s.mastered || 0;
      hard += s.hard || 0;
      lv10 += s.lv10 || 0;
      if (s.dist) {
        for (let j = 0; j < SRS_LEVELS.length; j++) {
          const lv = SRS_LEVELS[j];
          dist[lv] += s.dist[lv] || 0;
        }
      }
    }

    return finalizeStats(dist, total, due, learning, reviewing, mastered, hard, lv10);
  }

  /* ==================== DIST BAR & LEGEND HTML ==================== */

  function buildDistBarHtml(dist, total) {
    const safeDist = dist || {};
    const safeTotal = Math.max(0, U.toInt(total, 0));
    if (safeTotal <= 0) return "";

    // Chỉ render phân đoạn có count > 0 để không sinh vạch màu giả tại mức 0%
    const parts = [];
    for (let i = 0; i < SRS_LEVELS.length; i++) {
      const lv = SRS_LEVELS[i];
      const count = Math.max(0, U.toInt(safeDist[lv], 0));
      if (count <= 0) continue;
      const pct = ((count / safeTotal) * 100).toFixed(2);
      const meta = getLevelMeta(lv);
      const title = U.escapeHtml(meta.label + ": " + count + " từ (" + pct.replace(/\.00$/, "") + "%)");
      parts.push(
        '<span class="lv-seg ' + meta.segClass + '" style="width:' + pct + '%" title="' + title + '"></span>'
      );
    }
    return parts.join("");
  }

  function buildDistLegendHtml(dist, options) {
    const opts = options || {};
    const safeDist = dist || {};
    const parts = [];
    for (let i = 0; i < SRS_LEVELS.length; i++) {
      const lv = SRS_LEVELS[i];
      const count = Math.max(0, U.toInt(safeDist[lv], 0));
      if (!opts.showZero && count <= 0) continue;
      const meta = getLevelMeta(lv);
      parts.push(
        '<span class="legend-item">' +
          '<span class="legend-dot ' + meta.dotClass + '"></span>' +
          '<span>' + U.escapeHtml(meta.label) + ": " + count + "</span>" +
        "</span>"
      );
    }
    return parts.join("");
  }

  /* ==================== CROSS-DECK DUE CANDIDATES ==================== */

  function getCrossDeckCandidates(excludeDeckIds, limit, options) {
    const opts = options || {};
    const maxItems = Math.max(0, U.toInt(limit, 0));
    if (maxItems <= 0 || !App.state || !App.state.progress) return [];

    const now = Number.isFinite(opts.nowTs) ? opts.nowTs : U.nowSec();
    const excludedDecks = new Set();
    if (Array.isArray(excludeDeckIds)) {
      excludeDeckIds.forEach(function (id) {
        const nd = U.normalizeDeckId(id);
        if (nd) excludedDecks.add(nd);
      });
    } else if (excludeDeckIds instanceof Set) {
      excludeDeckIds.forEach(function (id) {
        const nd = U.normalizeDeckId(id);
        if (nd) excludedDecks.add(nd);
      });
    }

    const allowedDecks = opts.allowedDeckIds instanceof Set ? opts.allowedDeckIds : null;
    const excludedCards = opts.excludeFullKeys instanceof Set ? opts.excludeFullKeys : null;

    const candidates = [];
    const map = App.state.progress;
    const keys = Object.keys(map);
    for (let i = 0; i < keys.length; i++) {
      const fullKey = keys[i];
      if (!U.isSafeKey(fullKey)) continue;
      if (excludedCards && excludedCards.has(fullKey)) continue;
      const rec = map[fullKey];
      if (!rec) continue;
      const dId = U.normalizeDeckId(rec.deckId);
      if (!dId || excludedDecks.has(dId)) continue;
      if (allowedDecks && !allowedDecks.has(dId)) continue;
      if (!isCardDue(rec, now)) continue;
      candidates.push(cloneRecord(rec));
    }

    // Ưu tiên từ quá hạn lâu hơn, sau đó đến mức thấp hơn (dễ quên hơn)
    candidates.sort(function (a, b) {
      if (a.dueAt !== b.dueAt) return a.dueAt - b.dueAt;
      if (a.lv !== b.lv) return a.lv - b.lv;
      return b.wrong - a.wrong;
    });

    return candidates.slice(0, maxItems);
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.srs = {
    SRS_LEVELS: SRS_LEVELS,
    MIN_20_DAYS: MIN_20_DAYS,
    MIN_25_DAYS: MIN_25_DAYS,
    MIN_30_DAYS: MIN_30_DAYS,
    MAX_INTERVAL_DAYS: MAX_INTERVAL_DAYS,
    LV10_START_DAYS: LV10_START_DAYS,
    LV10_STEP_DAYS: LV10_STEP_DAYS,
    createEmptyDist: createEmptyDist,
    createDefaultCardRecord: createDefaultCardRecord,
    getLevelMeta: getLevelMeta,
    formatStepLabel: formatStepLabel,
    getNextStepHint: getNextStepHint,
    getRecord: getRecord,
    getCardState: getCardState,
    isCardDue: isCardDue,
    getCardCategory: getCardCategory,
    computeNextState: computeNextState,
    applyReview: applyReview,
    setCardLevel: setCardLevel,
    applyQuickLevel: applyQuickLevel,
    buildProgressIndexByDeck: buildProgressIndexByDeck,
    computeDeckStats: computeDeckStats,
    computeDeckStatsFromMeta: computeDeckStatsFromMeta,
    aggregateStatsList: aggregateStatsList,
    buildDistBarHtml: buildDistBarHtml,
    buildDistLegendHtml: buildDistLegendHtml,
    getCrossDeckCandidates: getCrossDeckCandidates
  };
})();
