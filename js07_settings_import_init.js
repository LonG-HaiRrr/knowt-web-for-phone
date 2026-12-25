/*
 * Phần 12: js/07_settings_import_init.js
 * Danh sách chức năng chính:
 * - Gắn nút header dùng chung: #btn-open-guide, #btn-progress-guide, #btn-open-import, #btn-open-settings, #btn-sync-now, #btn-force-reload-decks
 * - Quản lý đóng modal an toàn (bấm nền tối, nút [data-close-modal], phím Escape — tôn trọng trạng thái đang lưu của #edit-word-modal)
 * - Modal Hướng dẫn SRS (#lv-guide-modal)
 * - Modal Cài đặt (App.settings):
 *   + Đồng bộ Google Sheets: URL Apps Script, token, tự động đồng bộ, Kiểm tra kết nối / Kéo / Đẩy toàn bộ / Đồng bộ 2 chiều ngay
 *   + Âm thanh TTS: chọn giọng Nhật, thanh trượt tốc độ & âm lượng xem trước trực tiếp, tự phát âm, nút Nghe thử
 *   + Quiz: số từ xen kẽ (crossDeckCount), giới hạn từ/phiên (sessionSize), chiều hỏi (ja-vi / vi-ja), hiện Kanji, trộn từ mới
 *   + Dữ liệu: xuất JSON sao lưu, nhập JSON gộp LWW (không ghi đè tiến độ mới hơn bằng bản cũ), xóa cache bài, đặt lại tiến độ máy
 * - Modal Nhập từ vựng mới (App.importer):
 *   + Nhận dữ liệu dán tay hoặc file .json/.txt/.csv (tự nhận diện JSON chuẩn hoặc TSV / | / :: / ; / " - ")
 *   + Xem trước trực tiếp số thẻ hợp lệ + 5 thẻ mẫu, kiểm tra lỗi dòng, lưu vào customDecks
 * - Khởi động ứng dụng (App.app.init): bind đủ module, tự nạp giọng đọc, vẽ Sảnh, lưu an toàn khi ẩn tab/đóng trang & đồng bộ nền khi có mạng
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const U = App.utils;
  const S = App.storage;
  const UI = App.ui;

  /* ==================== CONSTANTS & LOCAL STATE ==================== */

  const LIST_KEYS = ["cards", "items", "words", "data", "flashcards"];
  const INIT_SYNC_DELAY_MS = 650;
  const PREVIEW_MAX_ROWS = 5;

  const state = {
    initialized: false,
    eventsBound: false,
    syncBusy: false,
    reloadBusy: false,
    parsedImport: null,
    importTimer: null
  };

  /* ==================== DOM HELPERS ==================== */

  function pickEl() {
    for (let i = 0; i < arguments.length; i++) {
      const el = UI.$(arguments[i]);
      if (el) return el;
    }
    return null;
  }

  function safeOpenModal(modalId) {
    if (!modalId) return;
    if (UI && typeof UI.openModal === "function") {
      UI.openModal(modalId);
      return;
    }
    const el = UI.$(modalId);
    if (el) el.classList.remove("hidden");
  }

  function safeCloseModal(modalId) {
    if (!modalId) return;
    if (modalId === "edit-word-modal" && App.editor && typeof App.editor.closeEditModal === "function") {
      App.editor.closeEditModal();
      return;
    }
    if (UI && typeof UI.closeModal === "function") {
      UI.closeModal(modalId);
      return;
    }
    const el = UI.$(modalId);
    if (el) el.classList.add("hidden");
  }

  function getTopOpenModal() {
    const list = document.querySelectorAll(".modal-backdrop:not(.hidden), .modal-overlay:not(.hidden)");
    for (let i = list.length - 1; i >= 0; i--) {
      if (window.getComputedStyle(list[i]).display !== "none") {
        return list[i];
      }
    }
    return null;
  }

  function setStatusText(el, msg, kind) {
    if (!el) return;
    el.textContent = String(msg || "");
    el.className = "modal-status-text" + (kind ? " is-" + kind : "");
  }

  function slugify(value) {
    let s = U.normalizeText(value).toLowerCase();
    if (typeof s.normalize === "function") {
      s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
    }
    s = s
      .replace(/đ/g, "d")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return s || "bai-tu-nhap";
  }

  function normalizeTextWithEscapedBreaks(value) {
    return U.normalizeText(String(value === undefined || value === null ? "" : value).replace(/\\n/g, "\n"));
  }

  function setButtonBusy(btn, busy, busyLabel, normalLabel) {
    if (!btn) return;
    btn.disabled = Boolean(busy);
    btn.classList.toggle("is-loading", Boolean(busy));
    if (busy && busyLabel !== undefined) {
      if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
      btn.textContent = busyLabel;
    } else if (!busy) {
      const target = normalLabel !== undefined ? normalLabel : btn.dataset.origLabel;
      if (target !== undefined) btn.textContent = target;
    }
  }

  function downloadJsonFile(filename, dataObj) {
    const jsonText = JSON.stringify(dataObj, null, 2);
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 200);
  }

  function formatSyncSummaryMessage(res) {
    if (!res) return "Đồng bộ hoàn tất.";
    const p = res.pull || {};
    const u = res.push || {};
    const parts = [];
    const pulled = (p.progressAdded || 0) + (p.progressUpdated || 0);
    if (pulled > 0) parts.push("kéo " + pulled + " thẻ");
    if (p.editsMerged > 0) parts.push("kéo " + p.editsMerged + " bản sửa");
    if (u.pushedProgress > 0) parts.push("đẩy " + u.pushedProgress + " thẻ");
    if (u.pushedEdits > 0) parts.push("đẩy " + u.pushedEdits + " bản sửa");
    if (parts.length === 0) return "Đã đồng bộ — mọi dữ liệu đã khớp sẵn.";
    return "Đồng bộ xong: " + parts.join(", ") + ".";
  }

  /* ==================== HEADER SHARED ACTIONS ==================== */

  function handleSyncNowClick(btn) {
    if (state.syncBusy || !App.sync) return;
    if (!App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      UI.showToast("Chưa có URL Google Apps Script. Hãy mở Cài đặt để dán link.", "warn", 3000);
      openSettingsModal();
      return;
    }

    state.syncBusy = true;
    setButtonBusy(btn, true);

    App.sync
      .syncNow({ silent: false })
      .then(function (res) {
        if (res && res.ok) {
          UI.showToast(formatSyncSummaryMessage(res), "ok", 2600);
        } else if (res && res.skipped && res.reason === "missing_url") {
          UI.showToast("Chưa cấu hình URL Google Sheets.", "warn", 2600);
        }
      })
      .finally(function () {
        state.syncBusy = false;
        setButtonBusy(btn, false);
        refreshSettingsMetaBox();
      });
  }

  function handleForceReloadDecks(btn) {
    if (state.reloadBusy || !App.data) return;
    state.reloadBusy = true;
    setButtonBusy(btn, true);
    UI.showLoading("Đang tải lại danh sách bài học mới nhất...");

    App.data
      .reloadDeckIndexScript()
      .then(function (entries) {
        const count = Array.isArray(entries) ? entries.length : 0;
        if (App.runtime.currentScreen === "progress" && App.runtime.progressDeckId) {
          const exists = App.data.getDeckEntry(App.runtime.progressDeckId);
          if (exists) {
            return App.data.loadDeck(exists.id, { force: true }).then(function () {
              if (App.progress) App.progress.renderProgress({ preserveScroll: true });
              UI.showToast("Đã tải lại " + count + " bài học & dữ liệu bài đang mở.", "ok", 2600);
            });
          }
          if (App.lobby) App.lobby.openLobby();
        } else if (App.runtime.currentScreen === "lobby" && App.lobby) {
          App.lobby.renderLobby();
        }
        UI.showToast("Đã tải lại chỉ mục mới nhất (" + count + " bài học).", "ok", 2400);
      })
      .catch(function (err) {
        UI.showToast(err ? err.message : "Không tải lại được danh sách bài học.", "error", 3200);
      })
      .finally(function () {
        state.reloadBusy = false;
        setButtonBusy(btn, false);
        UI.hideLoading();
      });
  }

  /* ==================== GUIDE MODAL ==================== */

  function openGuideModal() {
    safeOpenModal("lv-guide-modal");
  }

  function closeGuideModal() {
    safeCloseModal("lv-guide-modal");
  }

  /* ==================== SETTINGS MODAL ==================== */

  function getSettingsEls() {
    return {
      modal: UI.$("settings-modal"),
      form: UI.$("settings-form"),
      syncUrl: pickEl("setting-sync-url"),
      syncToken: pickEl("setting-sync-token"),
      autoSync: pickEl("setting-auto-sync"),
      syncStatus: pickEl("settings-sync-status"),
      syncEffectiveHint: pickEl("settings-sync-url-hint"),
      deviceId: pickEl("settings-device-id"),
      dirtyCount: pickEl("settings-dirty-count"),
      lastSync: pickEl("settings-last-sync"),
      btnTestSync: pickEl("btn-test-sync"),
      btnPullSync: pickEl("btn-pull-sync"),
      btnPushSync: pickEl("btn-push-sync"),
      btnModalSyncNow: pickEl("btn-settings-sync-now", "btn-sync-modal-now"),
      ttsVoice: pickEl("setting-tts-voice"),
      ttsRate: pickEl("setting-tts-rate"),
      ttsRateVal: pickEl("setting-tts-rate-val", "setting-tts-rate-label"),
      ttsVolume: pickEl("setting-tts-volume"),
      ttsVolumeVal: pickEl("setting-tts-volume-val", "setting-tts-volume-label"),
      autoSpeak: pickEl("setting-auto-speak", "setting-auto-play-audio"),
      btnTestVoice: pickEl("btn-test-voice"),
      crossDeckCount: pickEl("setting-cross-deck-count"),
      sessionSize: pickEl("setting-session-size", "setting-quiz-limit"),
      quizDirection: pickEl("setting-quiz-direction"),
      showKanji: pickEl("setting-show-kanji"),
      shuffleNew: pickEl("setting-shuffle-new"),
      btnExportBackup: pickEl("btn-export-backup"),
      btnImportBackup: pickEl("btn-import-backup"),
      inputImportBackup: pickEl("input-import-backup", "backup-file-input"),
      btnClearCache: pickEl("btn-clear-deck-cache"),
      btnResetAll: pickEl("btn-reset-all-progress"),
      btnSave: pickEl("btn-save-settings"),
      btnClose: pickEl("btn-close-settings"),
      btnCancel: pickEl("btn-cancel-settings")
    };
  }

  function updateRangeLabels(els) {
    if (els.ttsRate && els.ttsRateVal) {
      const rate = U.clampNumber(els.ttsRate.value, 0.5, 1.6, 1.0);
      els.ttsRateVal.textContent = rate.toFixed(2).replace(/\.00$/, "") + "x";
    }
    if (els.ttsVolume && els.ttsVolumeVal) {
      const vol = U.clampNumber(els.ttsVolume.value, 0.1, 1.0, 1.0);
      els.ttsVolumeVal.textContent = Math.round(vol * 100) + "%";
    }
  }

  function refreshSettingsMetaBox() {
    const els = getSettingsEls();
    if (!App.state) return;

    const meta = App.state.syncMeta || {};
    const dirty = S ? S.countDirtyItems() : 0;
    const effective = S ? S.getEffectiveSyncUrl() : "";

    if (els.deviceId) {
      els.deviceId.textContent = App.state.deviceId || "—";
    }
    if (els.dirtyCount) {
      els.dirtyCount.textContent = String(dirty);
    }
    if (els.lastSync) {
      els.lastSync.textContent = meta.lastSyncAt > 0
        ? U.formatDateTimeShort(meta.lastSyncAt)
        : "Chưa đồng bộ";
    }
    if (els.syncEffectiveHint) {
      if (!App.state.settings.syncUrl && effective) {
        els.syncEffectiveHint.textContent = "Đang dùng URL mặc định từ decks_index.js.";
      } else if (effective) {
        els.syncEffectiveHint.textContent = "URL đang hiệu lực: " + effective;
      } else {
        els.syncEffectiveHint.textContent = "Chưa có URL đồng bộ Google Apps Script.";
      }
    }
  }

  function populateSettingsForm() {
    const els = getSettingsEls();
    const s = (App.state && App.state.settings) || {};

    if (els.syncUrl) els.syncUrl.value = s.syncUrl || "";
    if (els.syncToken) els.syncToken.value = s.syncToken || "";
    if (els.autoSync) els.autoSync.checked = s.autoSync !== undefined ? Boolean(s.autoSync) : true;

    if (els.ttsVoice && App.audio) {
      App.audio.populateVoiceSelect(els.ttsVoice, s.ttsVoice || "api-ja");
    }
    if (els.ttsRate) {
      els.ttsRate.value = String(U.clampNumber(s.ttsRate, 0.5, 1.6, 1.0));
    }
    if (els.ttsVolume) {
      els.ttsVolume.value = String(U.clampNumber(s.ttsVolume, 0.1, 1.0, 1.0));
    }
    if (els.autoSpeak) {
      const autoVal = s.autoSpeak !== undefined ? s.autoSpeak : (s.autoPlayAudio !== undefined ? s.autoPlayAudio : true);
      els.autoSpeak.checked = Boolean(autoVal);
    }

    if (els.crossDeckCount) {
      els.crossDeckCount.value = String(Math.max(0, U.toInt(s.crossDeckCount !== undefined ? s.crossDeckCount : 5, 5)));
    }
    if (els.sessionSize) {
      const rawLimit = s.sessionSize !== undefined ? s.sessionSize : (s.quizLimit !== undefined ? s.quizLimit : 0);
      els.sessionSize.value = String(Math.max(0, U.toInt(rawLimit, 0)));
    }
    if (els.quizDirection) {
      els.quizDirection.value = s.quizDirection === "vi-ja" ? "vi-ja" : "ja-vi";
    }
    if (els.showKanji) {
      els.showKanji.checked = s.showKanji !== undefined ? Boolean(s.showKanji) : true;
    }
    if (els.shuffleNew) {
      els.shuffleNew.checked = Boolean(s.shuffleNew);
    }

    updateRangeLabels(els);
    refreshSettingsMetaBox();
    setStatusText(els.syncStatus, "", "");
  }

  function applySettingsDraftToState() {
    const els = getSettingsEls();
    const s = App.state.settings;
    const prevUrl = String(s.syncUrl || "");

    if (els.syncUrl) {
      const rawUrl = String(els.syncUrl.value || "").trim();
      if (rawUrl && !/^https?:\/\/.+/i.test(rawUrl)) {
        return { ok: false, error: "URL Google Apps Script phải bắt đầu bằng http:// hoặc https://." };
      }
      s.syncUrl = rawUrl;
    }
    if (els.syncToken) s.syncToken = String(els.syncToken.value || "").trim();
    if (els.autoSync) s.autoSync = Boolean(els.autoSync.checked);

    if (els.ttsVoice) s.ttsVoice = String(els.ttsVoice.value || "api-ja");
    if (els.ttsRate) s.ttsRate = U.clampNumber(els.ttsRate.value, 0.5, 1.6, 1.0);
    if (els.ttsVolume) s.ttsVolume = U.clampNumber(els.ttsVolume.value, 0.1, 1.0, 1.0);
    if (els.autoSpeak) {
      s.autoSpeak = Boolean(els.autoSpeak.checked);
      s.autoPlayAudio = s.autoSpeak;
    }

    if (els.crossDeckCount) {
      s.crossDeckCount = U.clampNumber(els.crossDeckCount.value, 0, 50, 5);
    }
    if (els.sessionSize) {
      const limitVal = Math.max(0, Math.min(500, U.toInt(els.sessionSize.value, 0)));
      s.sessionSize = limitVal;
      s.quizLimit = limitVal;
    }
    if (els.quizDirection) {
      s.quizDirection = els.quizDirection.value === "vi-ja" ? "vi-ja" : "ja-vi";
    }
    if (els.showKanji) s.showKanji = Boolean(els.showKanji.checked);
    if (els.shuffleNew) s.shuffleNew = Boolean(els.shuffleNew.checked);

    if (s.syncUrl !== prevUrl && App.state.syncMeta) {
      App.state.syncMeta.lastError = "";
    }

    S.saveStateNow();
    if (App.sync) App.sync.refreshCloudIndicatorFromState();
    refreshSettingsMetaBox();
    return { ok: true, urlChanged: s.syncUrl !== prevUrl };
  }

  function openSettingsModal() {
    populateSettingsForm();
    safeOpenModal("settings-modal");
  }

  function closeSettingsModal() {
    safeCloseModal("settings-modal");
  }

  function handleSaveSettings(evt) {
    if (evt && typeof evt.preventDefault === "function") evt.preventDefault();
    const els = getSettingsEls();
    const res = applySettingsDraftToState();
    if (!res.ok) {
      setStatusText(els.syncStatus, res.error, "error");
      if (els.syncUrl) els.syncUrl.focus();
      return;
    }
    UI.showToast("Đã lưu cài đặt.", "ok", 1800);
    closeSettingsModal();
    if (res.urlChanged && App.state.settings.autoSync && App.sync && App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      App.sync.scheduleBackgroundSync(700);
    }
  }

  function handleTestConnection() {
    const els = getSettingsEls();
    const saved = applySettingsDraftToState();
    if (!saved.ok) {
      setStatusText(els.syncStatus, saved.error, "error");
      return;
    }
    if (!App.sync || !App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      setStatusText(els.syncStatus, "Chưa có URL Google Apps Script hợp lệ.", "error");
      return;
    }

    setButtonBusy(els.btnTestSync, true, "Đang kiểm tra...");
    setStatusText(els.syncStatus, "Đang gửi ping tới Google Sheets...", "info");

    App.sync
      .testConnection()
      .then(function (res) {
        setStatusText(els.syncStatus, res.message || "Kết nối thành công.", "ok");
        refreshSettingsMetaBox();
      })
      .catch(function (err) {
        setStatusText(els.syncStatus, "Lỗi kết nối: " + (err ? err.message : String(err)), "error");
      })
      .finally(function () {
        setButtonBusy(els.btnTestSync, false);
      });
  }

  function handlePullFromSheets() {
    const els = getSettingsEls();
    const saved = applySettingsDraftToState();
    if (!saved.ok) {
      setStatusText(els.syncStatus, saved.error, "error");
      return;
    }
    if (!App.sync || !App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      setStatusText(els.syncStatus, "Chưa có URL Google Apps Script hợp lệ.", "error");
      return;
    }

    setButtonBusy(els.btnPullSync, true, "Đang kéo...");
    setStatusText(els.syncStatus, "Đang tải tiến độ & bản sửa từ Google Sheets...", "info");

    App.sync
      .pullFromCloud({ silent: false })
      .then(function (res) {
        const msg =
          "Đã kéo xong: +" + (res.progressAdded || 0) + " thẻ mới, cập nhật " +
          (res.progressUpdated || 0) + " thẻ, " + (res.editsMerged || 0) + " bản sửa.";
        setStatusText(els.syncStatus, msg, "ok");
        refreshSettingsMetaBox();
        if (App.runtime.currentScreen === "lobby" && App.lobby) App.lobby.renderLobby();
      })
      .catch(function (err) {
        setStatusText(els.syncStatus, "Lỗi kéo dữ liệu: " + (err ? err.message : String(err)), "error");
      })
      .finally(function () {
        setButtonBusy(els.btnPullSync, false);
      });
  }

  function handlePushAllToSheets() {
    const els = getSettingsEls();
    const saved = applySettingsDraftToState();
    if (!saved.ok) {
      setStatusText(els.syncStatus, saved.error, "error");
      return;
    }
    if (!App.sync || !App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      setStatusText(els.syncStatus, "Chưa có URL Google Apps Script hợp lệ.", "error");
      return;
    }

    const ok = window.confirm("Đẩy toàn bộ tiến độ SRS và bản sửa từ trên máy lên Google Sheets?");
    if (!ok) return;

    setButtonBusy(els.btnPushSync, true, "Đang đẩy...");
    setStatusText(els.syncStatus, "Đang gửi toàn bộ dữ liệu theo từng lô lên Sheets...", "info");

    App.sync
      .pushToCloud({ full: true, silent: false })
      .then(function (res) {
        const msg = res.skipped
          ? "Chưa có tiến độ hay bản sửa nào để đẩy."
          : "Đã đẩy " + (res.pushedProgress || 0) + " thẻ và " + (res.pushedEdits || 0) + " bản sửa.";
        setStatusText(els.syncStatus, msg, "ok");
        refreshSettingsMetaBox();
      })
      .catch(function (err) {
        setStatusText(els.syncStatus, "Lỗi đẩy dữ liệu: " + (err ? err.message : String(err)), "error");
      })
      .finally(function () {
        setButtonBusy(els.btnPushSync, false);
      });
  }

  function handleTestVoice() {
    const els = getSettingsEls();
    if (!App.audio) return;
    App.audio.unlockAudio();
    const voice = els.ttsVoice ? els.ttsVoice.value : App.state.settings.ttsVoice;
    const rate = els.ttsRate ? U.clampNumber(els.ttsRate.value, 0.5, 1.6, 1.0) : App.state.settings.ttsRate;
    const volume = els.ttsVolume ? U.clampNumber(els.ttsVolume.value, 0.1, 1.0, 1.0) : App.state.settings.ttsVolume;
    App.audio.testVoice({ btn: els.btnTestVoice, voice: voice, rate: rate, volume: volume });
  }

  function handleExportBackup() {
    const now = new Date();
    const pad = function (n) { return String(n).padStart(2, "0"); };
    const stamp =
      now.getFullYear() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      "_" +
      pad(now.getHours()) +
      pad(now.getMinutes());

    const payload = {
      app: "knowt-web-for-phone",
      schemaVersion: 2,
      exportedAt: U.nowSec(),
      deviceId: App.state.deviceId || "",
      settings: App.state.settings || {},
      syncMeta: App.state.syncMeta || {},
      progress: App.state.progress || {},
      wordEdits: App.state.wordEdits || {},
      customDecks: App.state.customDecks || []
    };

    downloadJsonFile("knowt_backup_" + stamp + ".json", payload);
    UI.showToast("Đã tải file sao lưu JSON.", "ok", 2200);
  }

  function mergeBackupObject(rawObj) {
    if (!U.isPlainObject(rawObj)) {
      throw new Error("Nội dung file sao lưu không phải JSON object hợp lệ.");
    }

    let addedP = 0;
    let updatedP = 0;
    let mergedE = 0;
    let addedDecks = 0;

    // 1. Progress (hỗ trợ cả file backup đầy đủ lẫn map progress thuần)
    const rawProgress = U.isPlainObject(rawObj.progress)
      ? rawObj.progress
      : (!rawObj.wordEdits && !rawObj.customDecks && !rawObj.settings ? rawObj : null);

    if (rawProgress) {
      Object.keys(rawProgress).forEach(function (k) {
        if (!U.isSafeKey(k)) return;
        const val = rawProgress[k];
        if (!U.isPlainObject(val)) return;
        const parsedKey = U.parseProgressKey(k);
        const rec = U.normalizeProgressRecord(
          val,
          parsedKey ? parsedKey.deckId : "",
          parsedKey ? parsedKey.cardKey : ""
        );
        if (!rec) return;
        const fullKey = U.makeProgressKey(rec.deckId, rec.cardKey);
        if (!U.isSafeKey(fullKey)) return;

        const prev = App.state.progress[fullKey];
        if (!prev) {
          App.state.progress[fullKey] = rec;
          App.state.dirtyProgressKeys[fullKey] = true;
          addedP++;
        } else if (U.shouldReplaceProgress(prev, rec)) {
          App.state.progress[fullKey] = rec;
          App.state.dirtyProgressKeys[fullKey] = true;
          updatedP++;
        }
      });
    }

    // 2. Word edits
    if (U.isPlainObject(rawObj.wordEdits)) {
      Object.keys(rawObj.wordEdits).forEach(function (k) {
        if (!U.isSafeKey(k)) return;
        const val = rawObj.wordEdits[k];
        if (!U.isPlainObject(val)) return;
        const parsedKey = U.parseProgressKey(k);
        const edit = U.normalizeWordEditRecord(
          val,
          parsedKey ? parsedKey.deckId : "",
          parsedKey ? parsedKey.cardKey : ""
        );
        if (!edit) return;
        const fullKey = U.makeProgressKey(edit.deckId, edit.cardKey);
        if (!U.isSafeKey(fullKey)) return;

        const prev = App.state.wordEdits[fullKey];
        if (!prev || U.shouldReplaceEdit(prev, edit)) {
          edit.synced = false;
          App.state.wordEdits[fullKey] = edit;
          App.state.dirtyEditKeys[fullKey] = true;
          mergedE++;
        }
      });
    }

    // 3. Custom decks
    if (Array.isArray(rawObj.customDecks)) {
      if (!Array.isArray(App.state.customDecks)) App.state.customDecks = [];
      const existingIds = new Set(App.state.customDecks.map(function (d) { return U.normalizeDeckId(d.id); }));
      for (let i = 0; i < rawObj.customDecks.length; i++) {
        const normDeck = U.normalizeCustomDeck(rawObj.customDecks[i]);
        if (!normDeck || existingIds.has(U.normalizeDeckId(normDeck.id))) continue;
        App.state.customDecks.push(normDeck);
        existingIds.add(U.normalizeDeckId(normDeck.id));
        addedDecks++;
      }
      if (addedDecks > 0 && App.data) {
        App.data.buildDeckEntries();
      }
    }

    if (mergedE > 0 && App.data) {
      App.data.reapplyEditsToDeckCache();
    }

    S.saveStateNow();
    if (App.sync) App.sync.refreshCloudIndicatorFromState();
    refreshSettingsMetaBox();

    return { addedP: addedP, updatedP: updatedP, mergedE: mergedE, addedDecks: addedDecks };
  }

  function handleImportBackupFile(file) {
    if (!file) return;
    const els = getSettingsEls();
    const reader = new FileReader();

    reader.onload = function () {
      try {
        const cleaned = String(reader.result || "").replace(/^\uFEFF/, "");
        const obj = JSON.parse(cleaned);
        const res = mergeBackupObject(obj);
        const msg =
          "Đã gộp bản sao lưu: +" + res.addedP + " thẻ mới, cập nhật " +
          res.updatedP + " thẻ, " + res.mergedE + " bản sửa, +" + res.addedDecks + " bài tự nhập.";
        setStatusText(els.syncStatus, msg, "ok");
        UI.showToast(msg, "ok", 3400);
        if (App.runtime.currentScreen === "lobby" && App.lobby) App.lobby.renderLobby();
        if (App.runtime.currentScreen === "progress" && App.progress) App.progress.renderProgress({ preserveScroll: true });
      } catch (err) {
        const msg = err ? err.message : String(err);
        setStatusText(els.syncStatus, "Lỗi nhập bản sao lưu: " + msg, "error");
        UI.showToast("Không đọc được file sao lưu JSON.", "error", 3200);
      } finally {
        if (els.inputImportBackup) els.inputImportBackup.value = "";
      }
    };

    reader.onerror = function () {
      setStatusText(els.syncStatus, "Không thể đọc file từ thiết bị.", "error");
      if (els.inputImportBackup) els.inputImportBackup.value = "";
    };

    reader.readAsText(file, "utf-8");
  }

  function handleClearDeckCache() {
    if (!App.data) return;
    App.data.invalidateDeckCache();
    App.state.deckMetaCache = {};
    S.saveStateNow();
    if (App.runtime.currentScreen === "lobby" && App.lobby) App.lobby.renderLobby();
    UI.showToast("Đã xóa bộ nhớ đệm JSON bài học.", "ok", 2200);
  }

  function handleResetAllProgress() {
    const ok = window.confirm(
      "Xóa toàn bộ tiến độ học SRS và hàng chờ đồng bộ trên MÁY NÀY?\n" +
      "(Lưu ý: nếu bật tự đồng bộ, lần kéo tiếp theo từ Google Sheets có thể tải lại dữ liệu cũ trên cloud.)"
    );
    if (!ok) return;

    App.state.progress = {};
    App.state.dirtyProgressKeys = {};
    App.state.syncMeta.lastSyncAt = 0;
    App.state.syncMeta.lastPullAt = 0;
    App.state.syncMeta.lastPushAt = 0;
    App.state.syncMeta.lastError = "";
    S.saveStateNow();

    if (App.sync) App.sync.refreshCloudIndicatorFromState();
    refreshSettingsMetaBox();
    if (App.runtime.currentScreen === "lobby" && App.lobby) App.lobby.renderLobby();
    else if (App.runtime.currentScreen === "progress" && App.progress) App.progress.renderProgress({ preserveScroll: true });

    UI.showToast("Đã đặt lại toàn bộ tiến độ trên máy.", "ok", 2600);
  }

  /* ==================== IMPORT DECK MODAL ==================== */

  function getImportEls() {
    return {
      modal: UI.$("import-modal"),
      form: UI.$("import-form"),
      title: pickEl("import-deck-title", "import-title"),
      folder: pickEl("import-deck-folder", "import-folder"),
      text: pickEl("import-text", "import-raw-text", "import-textarea"),
      file: pickEl("import-file-input", "import-file"),
      preview: pickEl("import-preview"),
      status: pickEl("import-status"),
      btnConfirm: pickEl("btn-confirm-import", "btn-save-import"),
      btnClose: pickEl("btn-close-import"),
      btnCancel: pickEl("btn-cancel-import")
    };
  }

  function extractRawJsonCardPair(raw) {
    if (Array.isArray(raw)) {
      return {
        front: normalizeTextWithEscapedBreaks(raw[0]),
        back: normalizeTextWithEscapedBreaks(raw[1]),
        id: ""
      };
    }
    if (!U.isPlainObject(raw)) return null;

    let id = "";
    if (raw.card_key !== undefined && String(raw.card_key).trim()) id = String(raw.card_key).trim();
    else if (raw.key !== undefined && String(raw.key).trim()) id = String(raw.key).trim();
    else if (raw.id !== undefined && String(raw.id).trim()) id = String(raw.id).trim();

    if (U.hasOwn(raw, "hira_kata")) {
      const hira = normalizeTextWithEscapedBreaks(raw.hira_kata);
      const kanji = normalizeTextWithEscapedBreaks(raw.kanji);
      const front = hira && kanji ? hira + "\n" + kanji : (hira || kanji);
      const back = normalizeTextWithEscapedBreaks(
        raw.meaning !== undefined ? raw.meaning : (raw.definition !== undefined ? raw.definition : raw.back)
      );
      return { front: front, back: back, id: id, hira_kata: hira, kanji: kanji };
    }

    const pairs = [
      ["front", "back"],
      ["term", "definition"],
      ["word", "meaning"],
      ["question", "answer"],
      ["q", "a"]
    ];
    for (let i = 0; i < pairs.length; i++) {
      const fk = pairs[i][0];
      const bk = pairs[i][1];
      if (U.hasOwn(raw, fk) || U.hasOwn(raw, bk)) {
        return {
          front: normalizeTextWithEscapedBreaks(raw[fk]),
          back: normalizeTextWithEscapedBreaks(raw[bk]),
          id: id
        };
      }
    }
    return null;
  }

  function detectDominantDelimiter(lines) {
    const candidates = ["\t", "|", "::", ";", " - "];
    let bestDelim = "\t";
    let bestScore = 0;

    for (let d = 0; d < candidates.length; d++) {
      const delim = candidates[d];
      let hits = 0;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].indexOf(delim) > 0) hits++;
      }
      if (hits > bestScore) {
        bestScore = hits;
        bestDelim = delim;
      }
    }

    return bestScore > 0 ? bestDelim : "";
  }

  function parseImportText(rawText) {
    const cleaned = String(rawText || "").replace(/^\uFEFF/, "").trim();
    if (!cleaned) {
      return { cards: [], formatLabel: "", skippedLines: 0, error: "" };
    }

    // 1. Thử parse JSON trước nếu bắt đầu bằng [ hoặc {
    const firstChar = cleaned.charAt(0);
    if (firstChar === "[" || firstChar === "{") {
      try {
        const parsed = JSON.parse(cleaned);
        let arr = null;
        if (Array.isArray(parsed)) arr = parsed;
        else if (U.isPlainObject(parsed)) {
          for (let i = 0; i < LIST_KEYS.length; i++) {
            if (Array.isArray(parsed[LIST_KEYS[i]])) {
              arr = parsed[LIST_KEYS[i]];
              break;
            }
          }
        }
        if (!arr) {
          return {
            cards: [],
            formatLabel: "JSON",
            skippedLines: 0,
            error: "JSON object cần chứa mảng 'cards', 'items', 'words' hoặc 'data'."
          };
        }

        const cards = [];
        let skipped = 0;
        for (let i = 0; i < arr.length; i++) {
          const pair = extractRawJsonCardPair(arr[i]);
          if (!pair || !pair.front || !pair.back) {
            skipped++;
            continue;
          }
          const cardObj = {
            id: pair.id || ("c" + (i + 1)),
            front: pair.front,
            back: pair.back
          };
          if (pair.hira_kata || pair.kanji) {
            cardObj.hira_kata = pair.hira_kata;
            cardObj.kanji = pair.kanji;
            cardObj.meaning = pair.back;
          }
          cards.push(cardObj);
        }

        return { cards: cards, formatLabel: "JSON", skippedLines: skipped, error: "" };
      } catch (_err) {
        return {
          cards: [],
          formatLabel: "JSON",
          skippedLines: 0,
          error: "Cú pháp JSON chưa hợp lệ — hãy kiểm tra dấu ngoặc hoặc dấu phẩy."
        };
      }
    }

    // 2. Parse văn bản theo dòng (TSV Quizlet/Knowt, |, ::, ;, " - ")
    const lines = cleaned
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .split("\n")
      .map(function (ln) { return ln.trim(); })
      .filter(function (ln) { return ln.length > 0 && ln.charAt(0) !== "#"; });

    const delim = detectDominantDelimiter(lines);
    if (!delim) {
      return {
        cards: [],
        formatLabel: "Văn bản",
        skippedLines: lines.length,
        error: "Không nhận diện được dấu ngăn cách (dùng Tab, |, ::, ; hoặc ' - ' giữa từ và nghĩa)."
      };
    }

    const cards = [];
    let skipped = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const pos = line.indexOf(delim);
      if (pos <= 0) {
        skipped++;
        continue;
      }
      const front = normalizeTextWithEscapedBreaks(line.slice(0, pos));
      const back = normalizeTextWithEscapedBreaks(line.slice(pos + delim.length));
      if (!front || !back) {
        skipped++;
        continue;
      }
      cards.push({
        id: "c" + (cards.length + 1),
        front: front,
        back: back
      });
    }

    const delimLabel = delim === "\t" ? "Tab (TSV)" : ('"' + delim + '"');
    return { cards: cards, formatLabel: "Văn bản " + delimLabel, skippedLines: skipped, error: "" };
  }

  function updateImportPreview() {
    const els = getImportEls();
    const raw = els.text ? els.text.value : "";
    const parsed = parseImportText(raw);
    state.parsedImport = parsed;

    if (els.btnConfirm) {
      els.btnConfirm.disabled = parsed.cards.length === 0;
    }

    if (!raw.trim()) {
      setStatusText(els.status, "", "");
      if (els.preview) els.preview.innerHTML = "";
      return;
    }

    if (parsed.error) {
      setStatusText(els.status, parsed.error, "error");
      if (els.preview) els.preview.innerHTML = "";
      return;
    }

    const skippedNote = parsed.skippedLines > 0
      ? " (bỏ qua " + parsed.skippedLines + " dòng thiếu nghĩa)"
      : "";
    setStatusText(
      els.status,
      "Nhận diện " + parsed.formatLabel + " · " + parsed.cards.length + " thẻ hợp lệ" + skippedNote + ".",
      parsed.cards.length > 0 ? "ok" : "warn"
    );

    if (!els.preview) return;
    const sampleCount = Math.min(PREVIEW_MAX_ROWS, parsed.cards.length);
    if (sampleCount === 0) {
      els.preview.innerHTML = "";
      return;
    }

    const rowsHtml = [];
    for (let i = 0; i < sampleCount; i++) {
      const c = parsed.cards[i];
      const fp = U.splitTwoLinesFront(c.front);
      const bp = U.splitBackLines(c.back);
      const top = U.escapeHtml(fp.hira || c.front) +
        (fp.kanji ? ' <span class="word-kanji">' + U.escapeHtml(fp.kanji) + "</span>" : "");
      rowsHtml.push(
        '<div class="import-preview-row">' +
          '<span class="import-preview-front">' + top + "</span>" +
          '<span class="import-preview-back">' + U.escapeHtml(bp.meaning || c.back) + "</span>" +
        "</div>"
      );
    }
    if (parsed.cards.length > sampleCount) {
      rowsHtml.push(
        '<div class="import-preview-more">... và ' + (parsed.cards.length - sampleCount) + " thẻ khác</div>"
      );
    }
    els.preview.innerHTML = rowsHtml.join("");
  }

  function openImportModal() {
    const els = getImportEls();
    if (els.file) els.file.value = "";
    updateImportPreview();
    safeOpenModal("import-modal");
    if (els.title && window.innerWidth >= 768) {
      setTimeout(function () {
        try { els.title.focus(); } catch (_err) { /* Bỏ qua */ }
      }, 60);
    }
  }

  function closeImportModal() {
    safeCloseModal("import-modal");
  }

  function handleImportFileSelected(file) {
    if (!file) return;
    const els = getImportEls();
    const reader = new FileReader();

    reader.onload = function () {
      const content = String(reader.result || "").replace(/^\uFEFF/, "");
      if (els.text) els.text.value = content;
      if (els.title && !els.title.value.trim()) {
        els.title.value = String(file.name || "")
          .replace(/\.[^.]+$/, "")
          .replace(/[_]+/g, " ")
          .trim();
      }
      updateImportPreview();
    };

    reader.onerror = function () {
      setStatusText(els.status, "Không đọc được file đã chọn.", "error");
    };

    reader.readAsText(file, "utf-8");
  }

  function handleConfirmImport(evt) {
    if (evt && typeof evt.preventDefault === "function") evt.preventDefault();
    const els = getImportEls();
    const parsed = state.parsedImport || parseImportText(els.text ? els.text.value : "");

    if (!parsed.cards || parsed.cards.length === 0) {
      setStatusText(els.status, parsed.error || "Chưa có thẻ từ hợp lệ để tạo bài.", "error");
      return;
    }

    const title = U.normalizeText(els.title ? els.title.value : "") || "Bài tự nhập";
    const folder = U.normalizeText(els.folder ? els.folder.value : "")
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/+/g, "/");

    const nowTs = U.nowSec();
    const deckId = "local/" + slugify(title) + "-" + Date.now().toString(36);
    const newDeck = U.normalizeCustomDeck({
      id: deckId,
      title: title,
      name: title,
      folder: folder,
      count: parsed.cards.length,
      updatedAt: nowTs,
      cards: parsed.cards
    });

    if (!newDeck) {
      setStatusText(els.status, "Không khởi tạo được bài học tự nhập.", "error");
      return;
    }

    if (!Array.isArray(App.state.customDecks)) App.state.customDecks = [];
    App.state.customDecks.push(newDeck);
    S.saveStateNow();

    if (App.data) App.data.buildDeckEntries();

    // Reset form sau khi lưu thành công
    if (els.title) els.title.value = "";
    if (els.text) els.text.value = "";
    if (els.file) els.file.value = "";
    state.parsedImport = null;

    closeImportModal();
    UI.showToast('Đã thêm bài "' + title + '" (' + parsed.cards.length + " thẻ).", "ok", 2600);

    if (App.lobby) {
      if (folder) App.runtime.currentFolder = folder;
      App.lobby.openLobby();
    }
  }

  /* ==================== GLOBAL BINDINGS & LIFECYCLE ==================== */

  function bindGlobalModalClose() {
    document.addEventListener("click", function (evt) {
      const closeTrigger = evt.target.closest("[data-close-modal]");
      if (closeTrigger) {
        const targetId = closeTrigger.getAttribute("data-close-modal");
        safeCloseModal(targetId);
        return;
      }

      if (
        evt.target &&
        evt.target.classList &&
        (evt.target.classList.contains("modal-backdrop") || evt.target.classList.contains("modal-overlay")) &&
        evt.target.id
      ) {
        safeCloseModal(evt.target.id);
      }
    });

    document.addEventListener("keydown", function (evt) {
      if (evt.key !== "Escape") return;
      const topModal = getTopOpenModal();
      if (!topModal || !topModal.id) return;
      evt.preventDefault();
      safeCloseModal(topModal.id);
    });
  }

  function bindHeaderButtons() {
    const btnOpenGuide = UI.$("btn-open-guide");
    const btnProgGuide = UI.$("btn-progress-guide");
    const btnCloseGuide = UI.$("btn-close-guide");
    const btnOpenImport = UI.$("btn-open-import");
    const btnOpenSettings = UI.$("btn-open-settings");
    const btnSyncNow = UI.$("btn-sync-now");
    const btnReloadDecks = UI.$("btn-force-reload-decks");

    if (btnOpenGuide) btnOpenGuide.addEventListener("click", openGuideModal);
    if (btnProgGuide) btnProgGuide.addEventListener("click", openGuideModal);
    if (btnCloseGuide) btnCloseGuide.addEventListener("click", closeGuideModal);
    if (btnOpenImport) btnOpenImport.addEventListener("click", openImportModal);
    if (btnOpenSettings) btnOpenSettings.addEventListener("click", openSettingsModal);
    if (btnSyncNow) {
      btnSyncNow.addEventListener("click", function () {
        handleSyncNowClick(btnSyncNow);
      });
    }
    if (btnReloadDecks) {
      btnReloadDecks.addEventListener("click", function () {
        handleForceReloadDecks(btnReloadDecks);
      });
    }
  }

  function bindSettingsEvents() {
    const els = getSettingsEls();
    if (els.form) els.form.addEventListener("submit", handleSaveSettings);
    else if (els.btnSave) els.btnSave.addEventListener("click", handleSaveSettings);

    if (els.btnClose) els.btnClose.addEventListener("click", closeSettingsModal);
    if (els.btnCancel) els.btnCancel.addEventListener("click", closeSettingsModal);

    if (els.btnTestSync) els.btnTestSync.addEventListener("click", handleTestConnection);
    if (els.btnPullSync) els.btnPullSync.addEventListener("click", handlePullFromSheets);
    if (els.btnPushSync) els.btnPushSync.addEventListener("click", handlePushAllToSheets);
    if (els.btnModalSyncNow) {
      els.btnModalSyncNow.addEventListener("click", function () {
        const saved = applySettingsDraftToState();
        if (!saved.ok) {
          setStatusText(els.syncStatus, saved.error, "error");
          return;
        }
        handleSyncNowClick(els.btnModalSyncNow);
      });
    }

    if (els.ttsRate) els.ttsRate.addEventListener("input", function () { updateRangeLabels(els); });
    if (els.ttsVolume) els.ttsVolume.addEventListener("input", function () { updateRangeLabels(els); });
    if (els.btnTestVoice) els.btnTestVoice.addEventListener("click", handleTestVoice);

    if (els.btnExportBackup) els.btnExportBackup.addEventListener("click", handleExportBackup);
    if (els.btnImportBackup && els.inputImportBackup) {
      els.btnImportBackup.addEventListener("click", function () {
        els.inputImportBackup.click();
      });
    }
    if (els.inputImportBackup) {
      els.inputImportBackup.addEventListener("change", function () {
        const f = els.inputImportBackup.files && els.inputImportBackup.files[0];
        if (f) handleImportBackupFile(f);
      });
    }

    if (els.btnClearCache) els.btnClearCache.addEventListener("click", handleClearDeckCache);
    if (els.btnResetAll) els.btnResetAll.addEventListener("click", handleResetAllProgress);
  }

  function bindImportEvents() {
    const els = getImportEls();
    if (els.form) els.form.addEventListener("submit", handleConfirmImport);
    else if (els.btnConfirm) els.btnConfirm.addEventListener("click", handleConfirmImport);

    if (els.btnClose) els.btnClose.addEventListener("click", closeImportModal);
    if (els.btnCancel) els.btnCancel.addEventListener("click", closeImportModal);

    if (els.text) {
      els.text.addEventListener("input", function () {
        if (state.importTimer) clearTimeout(state.importTimer);
        state.importTimer = setTimeout(function () {
          state.importTimer = null;
          updateImportPreview();
        }, 120);
      });
    }

    if (els.file) {
      els.file.addEventListener("change", function () {
        const f = els.file.files && els.file.files[0];
        if (f) handleImportFileSelected(f);
      });
    }
  }

  function bindLifecyclePersistence() {
    const flushNow = function () {
      if (S && typeof S.saveStateNow === "function") {
        S.saveStateNow();
      }
    };

    window.addEventListener("beforeunload", flushNow);
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        flushNow();
        if (App.audio) App.audio.stop();
      }
    });

    window.addEventListener("online", function () {
      if (
        App.sync &&
        App.state &&
        App.state.settings &&
        App.state.settings.autoSync &&
        App.sync.isValidSyncUrl(App.sync.getSyncUrl()) &&
        S.countDirtyItems() > 0
      ) {
        App.sync.scheduleBackgroundSync(900);
      }
    });
  }

  function bindAllEvents() {
    if (state.eventsBound) return;
    state.eventsBound = true;
    bindGlobalModalClose();
    bindHeaderButtons();
    bindSettingsEvents();
    bindImportEvents();
    bindLifecyclePersistence();
  }

  function init() {
    if (state.initialized) return;
    state.initialized = true;

    bindAllEvents();

    if (App.editor && typeof App.editor.bindEvents === "function") App.editor.bindEvents();
    if (App.lobby && typeof App.lobby.bindEvents === "function") App.lobby.bindEvents();
    if (App.quiz && typeof App.quiz.bindEvents === "function") App.quiz.bindEvents();

    const voiceSelect = pickEl("setting-tts-voice");
    if (voiceSelect && App.audio) {
      App.audio.populateVoiceSelect(voiceSelect);
    }

    if (App.sync && typeof App.sync.refreshCloudIndicatorFromState === "function") {
      App.sync.refreshCloudIndicatorFromState();
    }

    if (App.lobby && typeof App.lobby.openLobby === "function") {
      App.lobby.openLobby();
    } else if (UI && typeof UI.switchScreen === "function") {
      UI.switchScreen("lobby");
    }

    // Tự đồng bộ nền sau khi Sảnh đã vẽ xong để không làm khựng thao tác mở app trên điện thoại
    if (
      App.state &&
      App.state.settings &&
      App.state.settings.autoSync &&
      App.sync &&
      App.sync.isValidSyncUrl(App.sync.getSyncUrl()) &&
      navigator.onLine !== false
    ) {
      setTimeout(function () {
        if (!state.syncBusy && !App.runtime.syncInFlight) {
          App.sync.syncNow({ silent: true });
        }
      }, INIT_SYNC_DELAY_MS);
    }
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.settings = {
    openSettingsModal: openSettingsModal,
    closeSettingsModal: closeSettingsModal,
    populateSettingsForm: populateSettingsForm,
    refreshSettingsMetaBox: refreshSettingsMetaBox,
    openGuideModal: openGuideModal,
    closeGuideModal: closeGuideModal
  };

  App.importer = {
    openImportModal: openImportModal,
    closeImportModal: closeImportModal,
    parseImportText: parseImportText,
    updateImportPreview: updateImportPreview
  };

  App.app = {
    init: init,
    bindAllEvents: bindAllEvents
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
