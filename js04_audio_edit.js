/*
 * Phần 9: js/04_audio_edit.js
 * Danh sách chức năng chính:
 * - Bộ phát âm tiếng Nhật (App.audio):
 *   + cleanTextForSpeech (lọc ký tự thừa/ngoặc ghi chú, giữ văn bản đọc tự nhiên)
 *   + splitSpeechChunks (cắt câu dài <=160 ký tự cho Google Translate TTS)
 *   + speakViaGoogleTts (mặc định api-ja, phát qua Audio tái sử dụng, chống CORS/lỗi cao độ)
 *   + speakViaWebSpeech (fallback ja-JP, ưu tiên giọng Nhật tốt nhất trên thiết bị)
 *   + speak / speakCard / stop / testVoice / unlockAudio (chống chồng tiếng bằng playToken, bật/tắt .is-playing)
 *   + getJapaneseVoices / populateVoiceSelect (nạp danh sách giọng Nhật vào #setting-tts-voice)
 * - Trình sửa từ vựng (App.editor):
 *   + openEditModal (khởi tạo dữ liệu gốc/đã sửa, trạng thái & xem trước)
 *   + updateEditPreview (xem trước trực tiếp khi gõ, tự hiển thị \n thành xuống dòng thật)
 *   + saveEditFromModal (kiểm tra hợp lệ, lưu ngay localStorage, cập nhật cache, đẩy WORD_EDITS lên Sheets)
 *   + resetEditToOriginal (khôi phục nội dung JSON gốc, ghi nhận reverted để đồng bộ liên thiết bị)
 *   + Phát sự kiện CustomEvent "knowt:word-edited" để trang Tiến độ & Quiz vẽ lại ngay
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const U = App.utils;
  const S = App.storage;
  const UI = App.ui;

  /* ==================== AUDIO ENGINE ==================== */

  const GOOGLE_TTS_MAX_LEN = 160;
  const TEST_PHRASE_JA = "こんにちは。日本語の発音テストです。";
  const PREFERRED_JA_VOICE_PATTERNS = [
    /google.*日本語|google.*japanese/i,
    /nanami|kyoko|otoya|ayumi|haruka|ichiro|sayaka|keita/i,
    /siri|enhanced|natural/i
  ];

  const audioState = {
    el: null,
    playToken: 0,
    activeBtn: null,
    isPlaying: false,
    unlocked: false,
    cachedJaVoices: []
  };

  function getOrCreateAudioEl() {
    if (audioState.el) return audioState.el;
    const el = new Audio();
    el.preload = "none";
    el.crossOrigin = null;
    try {
      el.referrerPolicy = "no-referrer";
    } catch (_err) {
      /* Bỏ qua trên trình duyệt cũ */
    }
    audioState.el = el;
    return el;
  }

  function clearActiveButton() {
    if (audioState.activeBtn) {
      audioState.activeBtn.classList.remove("is-playing");
      audioState.activeBtn = null;
    }
  }

  function setActiveButton(btn) {
    clearActiveButton();
    if (btn && btn.classList) {
      audioState.activeBtn = btn;
      btn.classList.add("is-playing");
    }
  }

  function applyPreservePitch(el) {
    if ("preservesPitch" in el) el.preservesPitch = true;
    else if ("mozPreservesPitch" in el) el.mozPreservesPitch = true;
    else if ("webkitPreservesPitch" in el) el.webkitPreservesPitch = true;
  }

  function cleanTextForSpeech(rawText) {
    const base = U.normalizeText(rawText);
    if (!base) return "";

    let s = base;
    // Bỏ ghi chú trong ngoặc vuông [..], và ngoặc tròn nếu không phải toàn bộ chuỗi nằm trong ngoặc
    s = s.replace(/\[[^\]]*\]/g, " ");
    const strippedParens = s.replace(/（[^）]*）|\([^)]*\)/g, " ").trim();
    if (strippedParens) s = strippedParens;

    // Đổi dấu xuống dòng / gạch chéo thành khoảng ngắt nhẹ để TTS đọc tách bạch
    s = s.replace(/\n+/g, "、");
    s = s.replace(/\s*\/\s*/g, "、");
    s = s.replace(/[～〜]+/g, "");
    s = s.replace(/[•·※★☆◆◇■□►▶]+/g, " ");
    s = s.replace(/\s+/g, " ").replace(/^[、,\s]+|[、,\s]+$/g, "").trim();

    return s || base.replace(/\n+/g, " ").trim();
  }

  function splitSpeechChunks(text, maxLen) {
    const limit = Math.max(40, U.toInt(maxLen, GOOGLE_TTS_MAX_LEN));
    const clean = String(text || "").trim();
    if (!clean) return [];
    if (clean.length <= limit) return [clean];

    const sentences = clean.split(/(?<=[。！？!?；;、,])/);
    const chunks = [];
    let current = "";

    for (let i = 0; i < sentences.length; i++) {
      let part = sentences[i].trim();
      if (!part) continue;

      if (part.length > limit) {
        if (current) {
          chunks.push(current);
          current = "";
        }
        while (part.length > limit) {
          let cut = part.lastIndexOf(" ", limit);
          if (cut < Math.floor(limit * 0.5)) cut = limit;
          chunks.push(part.slice(0, cut).trim());
          part = part.slice(cut).trim();
        }
        if (part) current = part;
        continue;
      }

      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length <= limit) {
        current += part;
      } else {
        chunks.push(current);
        current = part;
      }
    }

    if (current) chunks.push(current);
    return chunks.filter(Boolean);
  }

  function buildGoogleTtsUrl(chunk) {
    return (
      "https://translate.googleapis.com/translate_tts" +
      "?ie=UTF-8&tl=ja&client=tw-ob&q=" +
      encodeURIComponent(chunk)
    );
  }

  function getJapaneseVoices() {
    if (!("speechSynthesis" in window) || typeof window.speechSynthesis.getVoices !== "function") {
      return [];
    }
    const all = window.speechSynthesis.getVoices() || [];
    const ja = all.filter(function (v) {
      const lang = String(v.lang || "").toLowerCase();
      return lang === "ja" || lang.indexOf("ja-") === 0 || lang.indexOf("ja_") === 0;
    });
    ja.sort(function (a, b) {
      const score = function (v) {
        const name = String(v.name || "");
        let pts = 0;
        if (/^ja[-_]jp$/i.test(String(v.lang || ""))) pts += 10;
        for (let i = 0; i < PREFERRED_JA_VOICE_PATTERNS.length; i++) {
          if (PREFERRED_JA_VOICE_PATTERNS[i].test(name)) {
            pts += (PREFERRED_JA_VOICE_PATTERNS.length - i) * 20;
            break;
          }
        }
        if (v.localService) pts += 4;
        if (v.default) pts += 2;
        return pts;
      };
      return score(b) - score(a);
    });
    audioState.cachedJaVoices = ja;
    return ja;
  }

  function pickJapaneseVoice(voiceSetting) {
    const voices = getJapaneseVoices();
    if (voices.length === 0) return null;
    const raw = String(voiceSetting || "").trim();
    if (raw.indexOf("ws:") === 0) {
      const targetUri = raw.slice(3);
      for (let i = 0; i < voices.length; i++) {
        if (voices[i].voiceURI === targetUri || voices[i].name === targetUri) {
          return voices[i];
        }
      }
    }
    return voices[0];
  }

  function populateVoiceSelect(selectEl, selectedValue) {
    if (!selectEl) return;
    const currentVal = selectedValue !== undefined
      ? String(selectedValue)
      : String((App.state && App.state.settings && App.state.settings.ttsVoice) || "api-ja");

    const voices = getJapaneseVoices();
    const frag = document.createDocumentFragment();

    const optApi = document.createElement("option");
    optApi.value = "api-ja";
    optApi.textContent = "Google Mạng Nhật (mặc định)";
    frag.appendChild(optApi);

    const optAuto = document.createElement("option");
    optAuto.value = "auto";
    optAuto.textContent = voices.length > 0
      ? "Tự động giọng thiết bị (" + voices[0].name + ")"
      : "Tự động giọng thiết bị";
    frag.appendChild(optAuto);

    for (let i = 0; i < voices.length; i++) {
      const v = voices[i];
      const opt = document.createElement("option");
      opt.value = "ws:" + (v.voiceURI || v.name);
      opt.textContent = v.name + (v.lang ? " (" + v.lang + ")" : "");
      frag.appendChild(opt);
    }

    selectEl.innerHTML = "";
    selectEl.appendChild(frag);

    const exists = Array.prototype.some.call(selectEl.options, function (o) {
      return o.value === currentVal;
    });
    selectEl.value = exists ? currentVal : "api-ja";
  }

  function stopAudio() {
    audioState.playToken++;
    audioState.isPlaying = false;
    clearActiveButton();

    if (audioState.el) {
      try {
        audioState.el.onended = null;
        audioState.el.onerror = null;
        audioState.el.onplay = null;
        audioState.el.pause();
        audioState.el.removeAttribute("src");
        audioState.el.load();
      } catch (_err) {
        /* Bỏ qua nếu element đang rảnh */
      }
    }

    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (_err) {
        /* Bỏ qua trên trình duyệt chặn speechSynthesis */
      }
    }
  }

  function unlockAudio() {
    if (audioState.unlocked) return;
    audioState.unlocked = true;
    try {
      const el = getOrCreateAudioEl();
      // Tạo ngữ cảnh im lặng nhẹ để giữ quyền phát trên iOS Safari khi user vừa chạm nút
      if (el.paused && !el.src) {
        el.muted = true;
        el.volume = 0;
        const p = el.play();
        if (p && typeof p.then === "function") {
          p.then(function () {
            el.pause();
            el.muted = false;
          }).catch(function () {
            el.muted = false;
          });
        } else {
          el.muted = false;
        }
      }
    } catch (_err) {
      /* Bỏ qua */
    }
  }

  function speakViaGoogleTts(chunks, token, rate, volume) {
    return new Promise(function (resolve, reject) {
      const el = getOrCreateAudioEl();
      let idx = 0;

      function playNext() {
        if (token !== audioState.playToken) {
          resolve({ cancelled: true });
          return;
        }
        if (idx >= chunks.length) {
          resolve({ cancelled: false, engine: "api-ja" });
          return;
        }

        const chunk = chunks[idx++];
        const url = buildGoogleTtsUrl(chunk);
        let settled = false;
        let timeoutId = null;

        const cleanup = function () {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          el.onended = null;
          el.onerror = null;
          el.onplaying = null;
        };

        const fail = function (err) {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err || new Error("Google TTS không phát được âm thanh."));
        };

        el.onplaying = function () {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
        };

        el.onended = function () {
          if (settled) return;
          settled = true;
          cleanup();
          playNext();
        };

        el.onerror = function () {
          fail(new Error("Lỗi tải âm thanh Google TTS."));
        };

        try {
          el.muted = false;
          el.volume = volume;
          el.playbackRate = rate;
          applyPreservePitch(el);
          el.src = url;
          el.currentTime = 0;
        } catch (err) {
          fail(err);
          return;
        }

        timeoutId = setTimeout(function () {
          fail(new Error("Quá thời gian chờ Google TTS."));
        }, 7000);

        const playPromise = el.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(function (err) {
            if (token !== audioState.playToken) {
              settled = true;
              cleanup();
              resolve({ cancelled: true });
              return;
            }
            if (err && err.name === "AbortError") {
              settled = true;
              cleanup();
              resolve({ cancelled: true });
              return;
            }
            fail(err);
          });
        }
      }

      playNext();
    });
  }

  function speakViaWebSpeech(text, token, rate, volume, voiceSetting) {
    return new Promise(function (resolve, reject) {
      if (!("speechSynthesis" in window) || typeof window.SpeechSynthesisUtterance !== "function") {
        reject(new Error("Trình duyệt không hỗ trợ Web Speech."));
        return;
      }

      try {
        window.speechSynthesis.cancel();
      } catch (_err) {
        /* Bỏ qua */
      }

      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "ja-JP";
      utter.rate = rate;
      utter.volume = volume;
      const picked = pickJapaneseVoice(voiceSetting);
      if (picked) {
        utter.voice = picked;
        utter.lang = picked.lang || "ja-JP";
      }

      let settled = false;
      const maxWaitMs = Math.max(8000, Math.min(25000, text.length * 450));
      const guardTimer = setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve({ cancelled: false, engine: "web-speech-timeout" });
      }, maxWaitMs);

      const finish = function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        if (err) reject(err);
        else resolve({ cancelled: token !== audioState.playToken, engine: "web-speech" });
      };

      utter.onend = function () { finish(null); };
      utter.onerror = function (evt) {
        if (token !== audioState.playToken) {
          finish(null);
          return;
        }
        const errCode = evt && evt.error ? String(evt.error) : "";
        if (errCode === "canceled" || errCode === "interrupted") {
          finish(null);
          return;
        }
        finish(new Error("Web Speech lỗi: " + (errCode || "unknown")));
      };

      try {
        if (window.speechSynthesis.paused) window.speechSynthesis.resume();
        window.speechSynthesis.speak(utter);
      } catch (err) {
        finish(err);
      }
    });
  }

  function speak(rawText, options) {
    const opts = options || {};
    const speechText = cleanTextForSpeech(rawText);
    if (!speechText) {
      return Promise.resolve({ ok: false, reason: "empty" });
    }

    stopAudio();
    const token = audioState.playToken;
    audioState.isPlaying = true;
    if (opts.btn) setActiveButton(opts.btn);
    if (typeof opts.onStart === "function") opts.onStart();

    const s = (App.state && App.state.settings) || {};
    const rate = U.clampNumber(opts.rate !== undefined ? opts.rate : s.ttsRate, 0.5, 1.6, 1.0);
    const volume = U.clampNumber(opts.volume !== undefined ? opts.volume : s.ttsVolume, 0.1, 1.0, 1.0);
    const voicePref = String(opts.voice !== undefined ? opts.voice : (s.ttsVoice || "api-ja")).trim();
    const useGoogleFirst = voicePref === "api-ja" || voicePref === "";
    const chunks = splitSpeechChunks(speechText, GOOGLE_TTS_MAX_LEN);

    let chain;
    if (useGoogleFirst) {
      chain = speakViaGoogleTts(chunks, token, rate, volume).catch(function () {
        if (token !== audioState.playToken) return { cancelled: true };
        return speakViaWebSpeech(speechText, token, rate, volume, voicePref);
      });
    } else {
      chain = speakViaWebSpeech(speechText, token, rate, volume, voicePref).catch(function () {
        if (token !== audioState.playToken) return { cancelled: true };
        return speakViaGoogleTts(chunks, token, rate, volume);
      });
    }

    return chain
      .then(function (res) {
        if (token === audioState.playToken) {
          audioState.isPlaying = false;
          clearActiveButton();
          if (typeof opts.onEnd === "function") opts.onEnd(res);
        }
        return Object.assign({ ok: true }, res || {});
      })
      .catch(function (err) {
        if (token === audioState.playToken) {
          audioState.isPlaying = false;
          clearActiveButton();
          if (typeof opts.onError === "function") opts.onError(err);
          if (!opts.silent) {
            UI.showToast("Không phát được âm thanh tiếng Nhật.", "warn", 2200);
          }
        }
        return { ok: false, error: err ? err.message : String(err) };
      });
  }

  function speakCard(card, options) {
    if (!card) return Promise.resolve({ ok: false, reason: "no_card" });
    const text = card.speechText || card.hira || card.kanji || card.front || "";
    return speak(text, options);
  }

  function testVoice(options) {
    const opts = options || {};
    return speak(TEST_PHRASE_JA, opts);
  }

  function isPlaying() {
    return Boolean(audioState.isPlaying);
  }

  if ("speechSynthesis" in window) {
    try {
      getJapaneseVoices();
      const prevHandler = window.speechSynthesis.onvoiceschanged;
      window.speechSynthesis.onvoiceschanged = function () {
        if (typeof prevHandler === "function") prevHandler();
        getJapaneseVoices();
        const voiceSelect = UI.$("setting-tts-voice");
        if (voiceSelect) {
          populateVoiceSelect(voiceSelect);
        }
      };
    } catch (_err) {
      /* Bỏ qua nếu trình duyệt hạn chế */
    }
  }

  /* ==================== WORD EDITOR MODAL ==================== */

  let isSavingEdit = false;
  let editEventsBound = false;

  function emitWordEdited(detail) {
    try {
      document.dispatchEvent(new CustomEvent("knowt:word-edited", { detail: detail || {} }));
    } catch (_err) {
      /* Bỏ qua */
    }
  }

  function setEditStatus(message, kind) {
    const el = UI.$("edit-word-status");
    if (!el) return;
    el.textContent = String(message || "");
    el.className = "edit-word-status" + (kind ? " is-" + kind : "");
  }

  function setEditBusy(busy) {
    isSavingEdit = Boolean(busy);
    const saveBtn = UI.$("btn-save-edit");
    const resetBtn = UI.$("btn-reset-edit-word");
    const cancelBtn = UI.$("btn-cancel-edit");
    if (saveBtn) {
      saveBtn.disabled = isSavingEdit;
      saveBtn.textContent = isSavingEdit ? "Đang lưu..." : "Lưu & Đồng bộ";
    }
    if (resetBtn) {
      if (isSavingEdit) resetBtn.disabled = true;
      else refreshResetButtonState();
    }
    if (cancelBtn) cancelBtn.disabled = isSavingEdit;
  }

  function refreshResetButtonState() {
    const resetBtn = UI.$("btn-reset-edit-word");
    const target = App.runtime.editTarget;
    if (!resetBtn) return;
    if (!target) {
      resetBtn.disabled = true;
      return;
    }
    const existing = App.data ? App.data.getWordEdit(target.deckId, target.cardKey) : null;
    const hasActiveEdit = Boolean(existing && existing.status !== "reverted");
    const frontInput = UI.$("edit-front-input");
    const backInput = UI.$("edit-back-input");
    const curFront = frontInput ? U.normalizeText(frontInput.value) : "";
    const curBack = backInput ? U.normalizeText(backInput.value) : "";
    const differsFromOrig = curFront !== target.origFront || curBack !== target.origBack;
    resetBtn.disabled = !(hasActiveEdit || differsFromOrig);
  }

  function updateEditPreview() {
    const frontInput = UI.$("edit-front-input");
    const backInput = UI.$("edit-back-input");
    const prevMain = UI.$("edit-word-preview-main");
    const prevNote = UI.$("edit-word-preview-note");

    const frontNorm = frontInput ? U.normalizeText(frontInput.value) : "";
    const backNorm = backInput ? U.normalizeText(backInput.value) : "";
    const fParts = U.splitTwoLinesFront(frontNorm);
    const bParts = U.splitBackLines(backNorm);

    if (prevMain) {
      const topHtml = fParts.hira
        ? U.escapeHtml(fParts.hira) +
          (fParts.kanji
            ? ' <span style="color:#93c5fd;font-weight:600">(' + U.escapeHtml(fParts.kanji) + ")</span>"
            : "")
        : '<span style="color:#6f7b8f">(trống mặt trước)</span>';
      const meaningHtml = bParts.meaning
        ? '<div style="font-size:14.5px;font-weight:600;color:#dbe4f0;margin-top:3px">' +
          U.escapeHtml(bParts.meaning) +
          "</div>"
        : '<div style="font-size:13px;color:#6f7b8f;margin-top:3px">(trống nghĩa chính)</div>';
      prevMain.innerHTML = topHtml + meaningHtml;
    }

    if (prevNote) {
      prevNote.textContent = bParts.note || "";
    }

    refreshResetButtonState();
  }

  function resolveEditTarget(targetOrCard, options) {
    const opts = options || {};
    let card = null;
    let deckId = "";
    let cardKey = "";

    if (targetOrCard && targetOrCard.card) {
      card = targetOrCard.card;
      deckId = U.normalizeDeckId(targetOrCard.deckId || card.deckId);
      cardKey = String(targetOrCard.cardKey || card.cardKey || "").trim();
    } else if (targetOrCard) {
      deckId = U.normalizeDeckId(targetOrCard.deckId || opts.deckId || "");
      cardKey = String(targetOrCard.cardKey || opts.cardKey || "").trim();
      if (targetOrCard.origFront !== undefined || targetOrCard.front !== undefined) {
        card = targetOrCard;
      }
    }

    if (!card && deckId && cardKey && App.data) {
      card = App.data.getCachedCard(deckId, cardKey);
    }
    if (!deckId || !cardKey || !card) return null;

    const entry = App.data ? App.data.getDeckEntry(deckId) : null;
    return {
      deckId: deckId,
      cardKey: cardKey,
      deckTitle: entry ? entry.title : deckId,
      isLocal: Boolean(entry && entry.isLocal),
      card: card,
      origFront: U.normalizeText(card.origFront !== undefined ? card.origFront : card.front),
      origBack: U.normalizeText(card.origBack !== undefined ? card.origBack : card.back),
      onSaved: typeof opts.onSaved === "function"
        ? opts.onSaved
        : (targetOrCard && typeof targetOrCard.onSaved === "function" ? targetOrCard.onSaved : null),
      onReverted: typeof opts.onReverted === "function"
        ? opts.onReverted
        : (targetOrCard && typeof targetOrCard.onReverted === "function" ? targetOrCard.onReverted : null)
    };
  }

  function openEditModal(targetOrCard, options) {
    const target = resolveEditTarget(targetOrCard, options);
    if (!target) {
      UI.showToast("Không xác định được thẻ từ cần sửa.", "error");
      return false;
    }

    bindEvents();
    App.runtime.editTarget = target;

    const metaEl = UI.$("edit-word-meta");
    const frontInput = UI.$("edit-front-input");
    const backInput = UI.$("edit-back-input");

    const existing = App.data ? App.data.getWordEdit(target.deckId, target.cardKey) : null;
    const isActiveEdit = Boolean(existing && existing.status !== "reverted");
    const currentFront = isActiveEdit
      ? U.normalizeText(existing.front)
      : U.normalizeText(target.card.front || target.origFront);
    const currentBack = isActiveEdit
      ? U.normalizeText(existing.back)
      : U.normalizeText(target.card.back || target.origBack);

    if (metaEl) {
      let statusDesc = "Bản gốc JSON";
      if (target.isLocal) statusDesc = "Bài tự nhập (chỉ lưu máy)";
      else if (isActiveEdit) {
        statusDesc = existing.status === "applied"
          ? "Đã áp dụng vào JSON"
          : (existing.synced ? "Đã đồng bộ chờ Python" : "Đã sửa cục bộ (chưa đồng bộ)");
      }
      metaEl.textContent = target.deckTitle + " · Khóa: " + target.cardKey + " · " + statusDesc;
    }

    if (frontInput) frontInput.value = currentFront;
    if (backInput) backInput.value = currentBack;

    setEditBusy(false);
    setEditStatus("", "");
    updateEditPreview();
    UI.openModal("edit-word-modal");

    if (frontInput && window.innerWidth >= 768) {
      setTimeout(function () {
        try {
          frontInput.focus();
          frontInput.setSelectionRange(frontInput.value.length, frontInput.value.length);
        } catch (_err) {
          /* Bỏ qua */
        }
      }, 60);
    }
    return true;
  }

  function closeEditModal() {
    if (isSavingEdit) return;
    App.runtime.editTarget = null;
    setEditStatus("", "");
    UI.closeModal("edit-word-modal");
  }

  function applyEditToRuntimeCardObjects(target) {
    const cached = App.data ? App.data.getCachedCard(target.deckId, target.cardKey) : null;
    if (cached && App.data) {
      App.data.applyWordEditToCard(cached, target.deckId);
    }
    if (target.card && target.card !== cached && App.data) {
      App.data.applyWordEditToCard(target.card, target.deckId);
    }
    return cached || target.card;
  }

  function applyRevertCommit(target) {
    const fullKey = U.makeProgressKey(target.deckId, target.cardKey);
    const existing = App.data ? App.data.getWordEdit(target.deckId, target.cardKey) : null;
    if (!existing || existing.status === "reverted") {
      const fIn = UI.$("edit-front-input");
      const bIn = UI.$("edit-back-input");
      if (fIn) fIn.value = target.origFront;
      if (bIn) bIn.value = target.origBack;
      updateEditPreview();
      setEditStatus("Đã điền lại nội dung gốc.", "info");
      return Promise.resolve({ ok: true, localOnly: true });
    }

    const revertedRec = {
      deckId: target.deckId,
      cardKey: target.cardKey,
      front: target.origFront,
      back: target.origBack,
      origFront: target.origFront,
      origBack: target.origBack,
      updatedAt: U.nowSec(),
      status: "reverted",
      synced: Boolean(target.isLocal)
    };

    if (!App.state.wordEdits) App.state.wordEdits = {};
    if (!App.state.dirtyEditKeys) App.state.dirtyEditKeys = {};
    if (U.isSafeKey(fullKey)) {
      App.state.wordEdits[fullKey] = revertedRec;
      if (!target.isLocal) App.state.dirtyEditKeys[fullKey] = true;
      else delete App.state.dirtyEditKeys[fullKey];
    }
    S.saveStateNow();

    const updatedCard = applyEditToRuntimeCardObjects(target);
    emitWordEdited({
      action: "revert",
      deckId: target.deckId,
      cardKey: target.cardKey,
      card: updatedCard,
      edit: revertedRec
    });
    if (target.onReverted) target.onReverted(updatedCard, revertedRec);
    else if (target.onSaved) target.onSaved(updatedCard, revertedRec);

    if (target.isLocal || !App.sync || !App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      if (App.sync) App.sync.refreshCloudIndicatorFromState();
      UI.showToast("Đã khôi phục nội dung gốc trên máy.", "ok");
      UI.closeModal("edit-word-modal");
      App.runtime.editTarget = null;
      return Promise.resolve({ ok: true, localOnly: true });
    }

    setEditBusy(true);
    setEditStatus("Đang gửi yêu cầu khôi phục lên Google Sheets...", "info");
    return App.sync
      .pushSingleWordEdit(revertedRec)
      .then(function () {
        setEditBusy(false);
        UI.showToast("Đã khôi phục gốc & đồng bộ Google Sheets.", "ok");
        if (App.runtime.editTarget === target) {
          App.runtime.editTarget = null;
          UI.closeModal("edit-word-modal");
        }
        return { ok: true };
      })
      .catch(function (err) {
        setEditBusy(false);
        const msg = err ? err.message : String(err);
        if (App.sync) App.sync.refreshCloudIndicatorFromState();
        setEditStatus("Đã khôi phục trên máy, chưa đẩy được lên Sheets: " + msg, "error");
        UI.showToast("Đã khôi phục cục bộ — sẽ đồng bộ sau.", "warn", 3200);
        return { ok: false, error: msg };
      });
  }

  function resetEditToOriginal() {
    if (isSavingEdit) return;
    const target = App.runtime.editTarget;
    if (!target) return;

    const existing = App.data ? App.data.getWordEdit(target.deckId, target.cardKey) : null;
    if (!existing || existing.status === "reverted") {
      applyRevertCommit(target);
      return;
    }

    const ok = window.confirm("Khôi phục từ này về đúng nội dung gốc trong file JSON?");
    if (!ok) return;
    applyRevertCommit(target);
  }

  function saveEditFromModal(event) {
    if (event && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    if (isSavingEdit) return;

    const target = App.runtime.editTarget;
    if (!target) return;

    const frontInput = UI.$("edit-front-input");
    const backInput = UI.$("edit-back-input");
    const newFront = U.normalizeText(frontInput ? frontInput.value : "");
    const newBack = U.normalizeText(backInput ? backInput.value : "");

    if (!newFront) {
      setEditStatus("Mặt trước không được để trống.", "error");
      if (frontInput) frontInput.focus();
      return;
    }
    if (!newBack) {
      setEditStatus("Mặt sau (nghĩa chính) không được để trống.", "error");
      if (backInput) backInput.focus();
      return;
    }

    const existing = App.data ? App.data.getWordEdit(target.deckId, target.cardKey) : null;
    const hasActiveEdit = Boolean(existing && existing.status !== "reverted");

    // Nếu người dùng sửa lại đúng như gốc thì chuyển thành khôi phục gốc cho gọn WORD_EDITS
    if (newFront === target.origFront && newBack === target.origBack) {
      if (hasActiveEdit) {
        applyRevertCommit(target);
      } else {
        setEditStatus("Nội dung không thay đổi so với bản gốc.", "info");
      }
      return;
    }

    if (
      hasActiveEdit &&
      existing.front === newFront &&
      existing.back === newBack &&
      existing.synced
    ) {
      setEditStatus("Bản sửa này đã được lưu và đồng bộ sẵn.", "ok");
      return;
    }

    const fullKey = U.makeProgressKey(target.deckId, target.cardKey);
    const editRecord = {
      deckId: target.deckId,
      cardKey: target.cardKey,
      front: newFront,
      back: newBack,
      origFront: target.origFront,
      origBack: target.origBack,
      updatedAt: U.nowSec(),
      status: "pending",
      synced: Boolean(target.isLocal)
    };

    if (!App.state.wordEdits) App.state.wordEdits = {};
    if (!App.state.dirtyEditKeys) App.state.dirtyEditKeys = {};
    if (U.isSafeKey(fullKey)) {
      App.state.wordEdits[fullKey] = editRecord;
      if (!target.isLocal) App.state.dirtyEditKeys[fullKey] = true;
      else delete App.state.dirtyEditKeys[fullKey];
    }
    S.saveStateNow();

    const updatedCard = applyEditToRuntimeCardObjects(target);
    emitWordEdited({
      action: "save",
      deckId: target.deckId,
      cardKey: target.cardKey,
      card: updatedCard,
      edit: editRecord
    });
    if (target.onSaved) target.onSaved(updatedCard, editRecord);

    if (target.isLocal) {
      if (App.sync) App.sync.refreshCloudIndicatorFromState();
      UI.showToast("Đã lưu bản sửa (bài tự nhập).", "ok");
      App.runtime.editTarget = null;
      UI.closeModal("edit-word-modal");
      return;
    }

    if (!App.sync || !App.sync.isValidSyncUrl(App.sync.getSyncUrl())) {
      if (App.sync) App.sync.refreshCloudIndicatorFromState();
      UI.showToast("Đã lưu trên máy (chưa cấu hình URL Google Sheets).", "warn", 3200);
      App.runtime.editTarget = null;
      UI.closeModal("edit-word-modal");
      return;
    }

    setEditBusy(true);
    setEditStatus("Đã lưu trên máy — đang đồng bộ lên Google Sheets...", "info");

    App.sync
      .pushSingleWordEdit(editRecord)
      .then(function () {
        setEditBusy(false);
        UI.showToast("Đã sửa từ & đồng bộ lên Google Sheets.", "ok");
        if (App.runtime.editTarget === target) {
          App.runtime.editTarget = null;
          UI.closeModal("edit-word-modal");
        }
      })
      .catch(function (err) {
        setEditBusy(false);
        const msg = err ? err.message : String(err);
        if (App.sync) App.sync.refreshCloudIndicatorFromState();
        setEditStatus("Đã lưu trên máy (chưa gửi được Sheets: " + msg + "). Sẽ tự đồng bộ sau.", "error");
        UI.showToast("Đã lưu trên máy — chưa đồng bộ được Sheets.", "warn", 3400);
      });
  }

  function bindEvents() {
    if (editEventsBound) return;
    const form = UI.$("edit-word-form");
    if (!form) return;

    editEventsBound = true;
    form.addEventListener("submit", saveEditFromModal);

    const frontInput = UI.$("edit-front-input");
    const backInput = UI.$("edit-back-input");
    const onCtrlEnter = function (evt) {
      if ((evt.ctrlKey || evt.metaKey) && evt.key === "Enter") {
        evt.preventDefault();
        saveEditFromModal();
      }
    };
    if (frontInput) {
      frontInput.addEventListener("input", updateEditPreview);
      frontInput.addEventListener("keydown", onCtrlEnter);
    }
    if (backInput) {
      backInput.addEventListener("input", updateEditPreview);
      backInput.addEventListener("keydown", onCtrlEnter);
    }

    const closeBtn = UI.$("btn-close-edit");
    const cancelBtn = UI.$("btn-cancel-edit");
    const resetBtn = UI.$("btn-reset-edit-word");
    if (closeBtn) closeBtn.addEventListener("click", closeEditModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeEditModal);
    if (resetBtn) resetBtn.addEventListener("click", resetEditToOriginal);
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.audio = {
    cleanTextForSpeech: cleanTextForSpeech,
    getJapaneseVoices: getJapaneseVoices,
    populateVoiceSelect: populateVoiceSelect,
    unlockAudio: unlockAudio,
    stop: stopAudio,
    isPlaying: isPlaying,
    speak: speak,
    speakCard: speakCard,
    testVoice: testVoice
  };

  App.editor = {
    openEditModal: openEditModal,
    closeEditModal: closeEditModal,
    updateEditPreview: updateEditPreview,
    saveEditFromModal: saveEditFromModal,
    resetEditToOriginal: resetEditToOriginal,
    bindEvents: bindEvents
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEvents);
  } else {
    bindEvents();
  }
})();
