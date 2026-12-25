/*
 * Phần 10: js/05_lobby_progress.js
 * Danh sách chức năng chính:
 * - Tiện ích tìm kiếm & SVG phẳng (foldSearchText giữ nguyên dakuten/handakuten Nhật, icon thư mục/loa/bút chì)
 * - Màn hình Sảnh (App.lobby):
 *   + Tính thống kê chính xác (ưu tiên deckCache nếu đã tải, fallback computeDeckStatsFromMeta)
 *   + Vẽ tổng quan toàn bộ (4 ô số + #lobby-dist-bar + #lobby-dist-legend)
 *   + Điều hướng thư mục đa cấp (#folder-nav, #folder-breadcrumb, nút Lên, Ôn cả thư mục)
 *   + Tìm kiếm toàn cục không dấu tiếng Việt, 5 chế độ sắp xếp (#sort-deck)
 *   + Xử lý xóa bài tự nhập (customDecks) cùng tiến độ liên quan
 * - Màn hình Tiến độ từ vựng (App.progress):
 *   + Mở bài học nạp JSON tươi (openProgress) & giữ nguyên vị trí cuộn khi sửa/đổi cấp
 *   + Thanh phân bố + chip lọc nhanh động theo số lượng (Tất cả, Đến hạn, Khó, Đã sửa, Lv0..Lv10)
 *   + 5 chế độ sắp xếp (Thứ tự bài, Level tăng/giảm, Sắp đến hạn trước, Hay sai nhất)
 *   + Thẻ từ có loa SVG phẳng, nút bút chì sửa từ và 3 nút đặt nhanh (Lv0 / Lv1 / Lv10)
 *   + Giới hạn render theo đợt 150 từ ("Xem thêm") để cuộn mượt trên điện thoại
 * - Tự động cập nhật theo sự kiện "knowt:data-updated" và "knowt:word-edited"
 */

(function () {
  "use strict";

  const App = (window.KnowtApp = window.KnowtApp || {});
  const U = App.utils;
  const S = App.storage;
  const UI = App.ui;

  /* ==================== CONSTANTS & LOCAL STATE ==================== */

  const PROGRESS_PAGE_SIZE = 150;
  const SEARCH_DEBOUNCE_MS = 90;

  const SVG_FOLDER =
    '<svg viewBox="0 0 24 24" class="svg-icon" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>' +
    "</svg>";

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

  const localState = {
    bound: false,
    lobbySearch: "",
    lobbySearchTimer: null,
    progressSearchTimer: null,
    progressRenderLimit: PROGRESS_PAGE_SIZE,
    progressToken: 0,
    lastFilteredTotal: 0
  };

  /* ==================== HELPERS ==================== */

  function foldSearchText(value) {
    let s = U.normalizeText(value).toLowerCase();
    if (!s) return "";
    if (typeof s.normalize === "function") {
      // Chỉ bỏ dấu tổ hợp Latin/tiếng Việt (U+0300–U+036F), giữ nguyên dakuten/handakuten Nhật (U+3099/U+309A)
      s = s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC");
    }
    return s.replace(/đ/g, "d").replace(/\s+/g, " ").trim();
  }

  function normalizeFolder(folderPath) {
    return String(folderPath || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/+/g, "/");
  }

  function getParentFolder(folderPath) {
    const clean = normalizeFolder(folderPath);
    if (!clean) return "";
    const idx = clean.lastIndexOf("/");
    return idx > 0 ? clean.slice(0, idx) : "";
  }

  function computeEntryStats(entry, progressIndex, nowTs) {
    const cached = App.runtime.deckCache && App.runtime.deckCache[entry.id];
    if (cached && Array.isArray(cached.cards) && App.srs) {
      return App.srs.computeDeckStats(cached.cards, entry.id, nowTs);
    }
    if (App.srs) {
      return App.srs.computeDeckStatsFromMeta(entry, progressIndex, nowTs);
    }
    return {
      total: entry.count || 0,
      due: 0,
      newCount: entry.count || 0,
      learning: 0,
      reviewing: 0,
      mastered: 0,
      hard: 0,
      lv10: 0,
      started: 0,
      progressPct: 0,
      dist: { 0: entry.count || 0 }
    };
  }

  function sortDecks(list, statsMap, sortKey) {
    const items = list.slice();
    items.sort(function (a, b) {
      const sa = statsMap[a.id] || {};
      const sb = statsMap[b.id] || {};
      if (sortKey === "due_desc") {
        if ((sb.due || 0) !== (sa.due || 0)) return (sb.due || 0) - (sa.due || 0);
        if ((sb.newCount || 0) !== (sa.newCount || 0)) return (sb.newCount || 0) - (sa.newCount || 0);
        if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
      } else if (sortKey === "name_asc") {
        return U.naturalCompare(a.title || a.name, b.title || b.name);
      } else if (sortKey === "progress_desc") {
        if ((sb.progressPct || 0) !== (sa.progressPct || 0)) return (sb.progressPct || 0) - (sa.progressPct || 0);
        if ((sb.mastered || 0) !== (sa.mastered || 0)) return (sb.mastered || 0) - (sa.mastered || 0);
      } else if (sortKey === "count_desc") {
        if ((sb.total || 0) !== (sa.total || 0)) return (sb.total || 0) - (sa.total || 0);
      } else {
        // updated_desc (mặc định)
        if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
        if ((sb.due || 0) !== (sa.due || 0)) return (sb.due || 0) - (sa.due || 0);
      }
      return U.naturalCompare(a.title || a.name, b.title || b.name);
    });
    return items;
  }

  function sortFolders(folders, folderMetaMap, sortKey) {
    const items = folders.slice();
    items.sort(function (a, b) {
      const ma = folderMetaMap[a.path] || { stats: {}, updatedAt: 0 };
      const mb = folderMetaMap[b.path] || { stats: {}, updatedAt: 0 };
      if (sortKey === "due_desc") {
        if ((mb.stats.due || 0) !== (ma.stats.due || 0)) return (mb.stats.due || 0) - (ma.stats.due || 0);
      } else if (sortKey === "progress_desc") {
        if ((mb.stats.progressPct || 0) !== (ma.stats.progressPct || 0)) {
          return (mb.stats.progressPct || 0) - (ma.stats.progressPct || 0);
        }
      } else if (sortKey === "count_desc") {
        if ((mb.stats.total || 0) !== (ma.stats.total || 0)) return (mb.stats.total || 0) - (ma.stats.total || 0);
      } else if (sortKey === "updated_desc") {
        if ((mb.updatedAt || 0) !== (ma.updatedAt || 0)) return (mb.updatedAt || 0) - (ma.updatedAt || 0);
      }
      return U.naturalCompare(a.name, b.name);
    });
    return items;
  }

  function folderExists(entries, folderPath) {
    const target = normalizeFolder(folderPath);
    if (!target) return true;
    for (let i = 0; i < entries.length; i++) {
      const df = normalizeFolder(entries[i].folder);
      if (df === target || df.indexOf(target + "/") === 0) return true;
    }
    return false;
  }

  function triggerStartDeck(deckId) {
    if (App.audio) App.audio.unlockAudio();
    if (App.quiz && typeof App.quiz.startDeck === "function") {
      App.quiz.startDeck(deckId, { returnScreen: App.runtime.currentScreen });
    } else {
      UI.showToast("Module làm bài Quiz chưa sẵn sàng.", "warn");
    }
  }

  function triggerStartFolder(folderPath) {
    if (App.audio) App.audio.unlockAudio();
    if (App.quiz && typeof App.quiz.startFolder === "function") {
      App.quiz.startFolder(folderPath, { returnScreen: "lobby" });
    } else {
      UI.showToast("Module ôn thư mục chưa sẵn sàng.", "warn");
    }
  }

  /* ==================== LOBBY RENDERING ==================== */

  function renderLobbyStats(overallStats) {
    const elDue = UI.$("lobby-total-due");
    const elNew = UI.$("lobby-total-new");
    const elMastered = UI.$("lobby-total-mastered");
    const elTotal = UI.$("lobby-total-cards");
    const elBar = UI.$("lobby-dist-bar");
    const elLegend = UI.$("lobby-dist-legend");

    if (elDue) elDue.textContent = String(overallStats.due || 0);
    if (elNew) elNew.textContent = String(overallStats.newCount || 0);
    if (elMastered) elMastered.textContent = String(overallStats.mastered || 0);
    if (elTotal) elTotal.textContent = String(overallStats.total || 0);

    if (elBar && App.srs) {
      elBar.innerHTML = App.srs.buildDistBarHtml(overallStats.dist, overallStats.total);
    }
    if (elLegend && App.srs) {
      elLegend.innerHTML = App.srs.buildDistLegendHtml(overallStats.dist, { showZero: false });
    }
  }

  function renderFolderNav(currentFolder, deckCount) {
    const navEl = UI.$("folder-nav");
    const crumbEl = UI.$("folder-breadcrumb");
    const studyBtn = UI.$("btn-study-folder");
    if (!navEl || !crumbEl) return;

    const clean = normalizeFolder(currentFolder);
    if (!clean) {
      navEl.classList.add("hidden");
      crumbEl.innerHTML = "";
      return;
    }

    navEl.classList.remove("hidden");
    if (studyBtn) {
      studyBtn.disabled = deckCount <= 0;
    }

    const parts = clean.split("/");
    const htmlParts = [
      '<button type="button" class="crumb-item" data-folder-path="">Trang chủ</button>'
    ];
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      acc = acc ? acc + "/" + seg : seg;
      htmlParts.push('<span class="crumb-sep">/</span>');
      if (i === parts.length - 1) {
        htmlParts.push('<span class="crumb-current">' + U.escapeHtml(seg) + "</span>");
      } else {
        htmlParts.push(
          '<button type="button" class="crumb-item" data-folder-path="' +
            U.escapeHtml(acc) +
            '">' +
            U.escapeHtml(seg) +
            "</button>"
        );
      }
    }
    crumbEl.innerHTML = htmlParts.join("");
  }

  function buildFolderCardHtml(folder, meta) {
    const stats = meta.stats;
    const escapedPath = U.escapeHtml(folder.path);
    const updatedRel = meta.updatedAt > 0 ? U.formatRelativeUpdated(meta.updatedAt) : "";
    const barHtml = App.srs ? App.srs.buildDistBarHtml(stats.dist, stats.total) : "";

    const badges = [];
    if (stats.due > 0) {
      badges.push('<span class="deck-due-pill">Cần ôn ' + stats.due + "</span>");
    }
    if (stats.newCount > 0) {
      badges.push('<span class="deck-new-pill">Mới ' + stats.newCount + "</span>");
    }
    if (stats.mastered > 0) {
      badges.push('<span class="deck-mastered-pill">Thuộc ' + stats.mastered + "</span>");
    }

    const metaParts = [folder.decks.length + " bài", stats.total + " từ"];
    if (updatedRel) metaParts.push("Cập nhật " + updatedRel);

    return (
      '<article class="folder-card" data-folder-path="' + escapedPath + '">' +
        '<div class="folder-card-top" data-action="open-folder" data-folder-path="' + escapedPath + '">' +
          '<div class="folder-card-left">' +
            '<div class="folder-icon-box">' + SVG_FOLDER + "</div>" +
            '<div class="folder-info">' +
              '<div class="folder-title">' + U.escapeHtml(folder.name) + "</div>" +
              '<div class="folder-meta">' + U.escapeHtml(metaParts.join(" · ")) + "</div>" +
            "</div>" +
          "</div>" +
          '<div class="folder-card-badges">' + badges.join("") + "</div>" +
        "</div>" +
        '<div class="deck-progress-row">' +
          '<div class="lv-dist-bar">' + barHtml + "</div>" +
          '<span class="deck-pct">' + stats.progressPct + "%</span>" +
        "</div>" +
        '<div class="folder-card-actions">' +
          '<button type="button" class="deck-action-btn is-primary" data-action="study-folder" data-folder-path="' + escapedPath + '">' +
            (stats.due > 0 ? "Ôn thư mục (" + stats.due + ")" : "Học cả thư mục") +
          "</button>" +
          '<button type="button" class="deck-action-btn" data-action="open-folder" data-folder-path="' + escapedPath + '">' +
            "Mở thư mục" +
          "</button>" +
        "</div>" +
      "</article>"
    );
  }

  function buildDeckCardHtml(entry, stats, showFolderMeta) {
    const escapedId = U.escapeHtml(entry.id);
    const barHtml = App.srs ? App.srs.buildDistBarHtml(stats.dist, stats.total) : "";
    const cardClasses = ["deck-card"];
    if (stats.due > 0) cardClasses.push("is-due-card");
    if (entry.isLocal) cardClasses.push("is-local-deck");

    const badges = [];
    if (stats.due > 0) {
      badges.push('<span class="deck-due-pill">Cần ôn ' + stats.due + "</span>");
    }
    if (stats.newCount > 0) {
      badges.push('<span class="deck-new-pill">Mới ' + stats.newCount + "</span>");
    }
    if (stats.mastered > 0) {
      badges.push('<span class="deck-mastered-pill">Thuộc ' + stats.mastered + "</span>");
    }

    const metaItems = ['<span class="deck-meta-item">' + stats.total + " từ</span>"];
    if (stats.hard > 0) {
      metaItems.push('<span class="deck-meta-item">Khó ' + stats.hard + "</span>");
    }
    if (showFolderMeta && entry.folder) {
      metaItems.push('<span class="deck-meta-item">' + U.escapeHtml(entry.folder) + "</span>");
    }
    const relUpdated = entry.updatedAt > 0 ? U.formatRelativeUpdated(entry.updatedAt) : "";
    if (relUpdated) {
      metaItems.push('<span class="deck-meta-item">' + U.escapeHtml(relUpdated) + "</span>");
    }

    const localBadge = entry.isLocal
      ? '<span class="tag-badge tag-local">Tự nhập</span>'
      : "";
    const deleteBtn = entry.isLocal
      ? '<button type="button" class="deck-action-btn is-danger" data-action="delete-deck" data-deck-id="' + escapedId + '">Xóa</button>'
      : "";

    const primaryLabel = stats.due > 0
      ? "Ôn " + stats.due + " từ"
      : (stats.newCount > 0 ? "Học từ mới" : "Học ôn lại");

    return (
      '<article class="' + cardClasses.join(" ") + '" data-deck-id="' + escapedId + '">' +
        '<div class="deck-card-top">' +
          '<div class="deck-title-wrap">' +
            '<div class="deck-title-row">' +
              '<span class="deck-title">' + U.escapeHtml(entry.title || entry.name) + "</span>" +
              localBadge +
            "</div>" +
            '<div class="deck-meta-row">' + metaItems.join("") + "</div>" +
          "</div>" +
          '<div class="deck-badges">' + badges.join("") + "</div>" +
        "</div>" +
        '<div class="deck-progress-row">' +
          '<div class="lv-dist-bar">' + barHtml + "</div>" +
          '<span class="deck-pct">' + stats.progressPct + "%</span>" +
        "</div>" +
        '<div class="deck-card-actions">' +
          '<button type="button" class="deck-action-btn is-primary" data-action="study-deck" data-deck-id="' + escapedId + '">' +
            U.escapeHtml(primaryLabel) +
          "</button>" +
          '<button type="button" class="deck-action-btn" data-action="open-progress" data-deck-id="' + escapedId + '">' +
            "Tiến độ" +
          "</button>" +
          deleteBtn +
        "</div>" +
      "</article>"
    );
  }

  function renderLobby() {
    if (!App.data || !App.state) return;
    const listEl = UI.$("lobby-list");
    const emptyEl = UI.$("lobby-empty");
    const sortSelect = UI.$("sort-deck");
    const clearSearchBtn = UI.$("btn-clear-lobby-search");
    const searchInput = UI.$("lobby-search");

    const entries = App.data.getDeckEntries(false);
    const nowTs = U.nowSec();
    const progressIndex = App.srs ? App.srs.buildProgressIndexByDeck() : Object.create(null);

    const statsMap = Object.create(null);
    const allStatsList = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const st = computeEntryStats(e, progressIndex, nowTs);
      statsMap[e.id] = st;
      allStatsList.push(st);
    }

    const overall = App.srs
      ? App.srs.aggregateStatsList(allStatsList)
      : { total: 0, due: 0, newCount: 0, mastered: 0, dist: {} };
    renderLobbyStats(overall);

    const sortKey = App.state.settings.sortDeck || "updated_desc";
    if (sortSelect && sortSelect.value !== sortKey) {
      sortSelect.value = sortKey;
    }

    const rawSearch = searchInput ? searchInput.value : localState.lobbySearch;
    localState.lobbySearch = rawSearch;
    const foldedQuery = foldSearchText(rawSearch);
    if (clearSearchBtn) {
      if (rawSearch.trim()) clearSearchBtn.classList.remove("hidden");
      else clearSearchBtn.classList.add("hidden");
    }

    let currentFolder = normalizeFolder(App.runtime.currentFolder);
    while (currentFolder && !folderExists(entries, currentFolder)) {
      currentFolder = getParentFolder(currentFolder);
    }
    App.runtime.currentFolder = currentFolder;

    if (!listEl || !emptyEl) return;

    if (foldedQuery) {
      renderFolderNav("", 0);
      const matched = entries.filter(function (e) {
        const haystack = foldSearchText(
          (e.title || e.name) + " " + (e.folder || "") + " " + (e.id || "")
        );
        return haystack.indexOf(foldedQuery) >= 0;
      });
      const sorted = sortDecks(matched, statsMap, sortKey);

      if (sorted.length === 0) {
        listEl.innerHTML = "";
        emptyEl.textContent = 'Không tìm thấy bài học khớp "' + rawSearch.trim() + '".';
        emptyEl.classList.remove("hidden");
        return;
      }

      emptyEl.classList.add("hidden");
      const html = ['<div class="lobby-section-label">Kết quả tìm kiếm (' + sorted.length + ")</div>"];
      for (let i = 0; i < sorted.length; i++) {
        html.push(buildDeckCardHtml(sorted[i], statsMap[sorted[i].id], true));
      }
      listEl.innerHTML = html.join("");
      return;
    }

    const children = App.data.getFolderChildren(currentFolder);
    const totalDecksInCurrent = currentFolder
      ? App.data.getDeckIdsInFolder(currentFolder, true).length
      : entries.length;
    renderFolderNav(currentFolder, totalDecksInCurrent);

    const folderMetaMap = Object.create(null);
    for (let i = 0; i < children.folders.length; i++) {
      const f = children.folders[i];
      let maxUpdated = 0;
      const fStatsList = [];
      for (let j = 0; j < f.decks.length; j++) {
        const d = f.decks[j];
        if ((d.updatedAt || 0) > maxUpdated) maxUpdated = d.updatedAt || 0;
        fStatsList.push(statsMap[d.id]);
      }
      folderMetaMap[f.path] = {
        stats: App.srs ? App.srs.aggregateStatsList(fStatsList) : { total: 0, due: 0, newCount: 0, mastered: 0, progressPct: 0, dist: {} },
        updatedAt: maxUpdated
      };
    }

    const sortedFolders = sortFolders(children.folders, folderMetaMap, sortKey);
    const sortedDecks = sortDecks(children.decks, statsMap, sortKey);

    if (sortedFolders.length === 0 && sortedDecks.length === 0) {
      listEl.innerHTML = "";
      emptyEl.textContent = entries.length === 0
        ? "Chưa có bài học nào. Hãy chạy script cập nhật decks_index.js hoặc bấm nút Nhập từ vựng."
        : "Thư mục này chưa có bài học.";
      emptyEl.classList.remove("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    const htmlParts = [];

    if (sortedFolders.length > 0) {
      htmlParts.push('<div class="lobby-section-label">Thư mục (' + sortedFolders.length + ")</div>");
      for (let i = 0; i < sortedFolders.length; i++) {
        const f = sortedFolders[i];
        htmlParts.push(buildFolderCardHtml(f, folderMetaMap[f.path]));
      }
    }

    if (sortedDecks.length > 0) {
      if (sortedFolders.length > 0) {
        htmlParts.push('<div class="lobby-section-label">Bài học (' + sortedDecks.length + ")</div>");
      }
      for (let i = 0; i < sortedDecks.length; i++) {
        const d = sortedDecks[i];
        htmlParts.push(buildDeckCardHtml(d, statsMap[d.id], false));
      }
    }

    listEl.innerHTML = htmlParts.join("");
  }

  function openFolder(folderPath) {
    App.runtime.currentFolder = normalizeFolder(folderPath);
    const searchInput = UI.$("lobby-search");
    if (searchInput && searchInput.value) {
      searchInput.value = "";
      localState.lobbySearch = "";
    }
    renderLobby();
    window.scrollTo(0, 0);
  }

  function openLobby() {
    if (App.audio) App.audio.stop();
    UI.switchScreen("lobby");
    renderLobby();
  }

  function deleteLocalDeck(deckId) {
    const entry = App.data.getDeckEntry(deckId);
    if (!entry || !entry.isLocal) return;

    const ok = window.confirm(
      'Xóa bài học tự nhập "' + (entry.title || entry.name) + '" cùng toàn bộ tiến độ của bài này trên máy?'
    );
    if (!ok) return;

    const targetId = U.normalizeDeckId(entry.id);
    App.state.customDecks = (App.state.customDecks || []).filter(function (d) {
      return U.normalizeDeckId(d.id) !== targetId;
    });

    const prefix = targetId + "::";
    [
      App.state.progress,
      App.state.wordEdits,
      App.state.dirtyProgressKeys,
      App.state.dirtyEditKeys
    ].forEach(function (map) {
      if (!map) return;
      Object.keys(map).forEach(function (k) {
        if (k.indexOf(prefix) === 0) delete map[k];
      });
    });

    if (App.state.deckMetaCache && U.hasOwn(App.state.deckMetaCache, targetId)) {
      delete App.state.deckMetaCache[targetId];
    }

    App.data.invalidateDeckCache(targetId);
    App.data.buildDeckEntries();
    S.saveStateNow();
    if (App.sync) App.sync.refreshCloudIndicatorFromState();
    renderLobby();
    UI.showToast('Đã xóa bài "' + (entry.title || entry.name) + '".', "ok");
  }

  /* ==================== PROGRESS SCREEN ==================== */

  function countEditMatches(cards) {
    let count = 0;
    for (let i = 0; i < cards.length; i++) {
      if (cards[i].isEdited) count++;
    }
    return count;
  }

  function renderProgressChips(stats, editedCount, activeFilter) {
    const wrap = UI.$("progress-chips");
    if (!wrap || !App.srs) return;

    const chips = [
      { key: "all", label: "Tất cả", count: stats.total, force: true },
      { key: "due", label: "Đến hạn", count: stats.due, force: true },
      { key: "hard", label: "Khó", count: stats.hard, force: false },
      { key: "edited", label: "Đã sửa", count: editedCount, force: false }
    ];

    for (let i = 0; i < App.srs.SRS_LEVELS.length; i++) {
      const lv = App.srs.SRS_LEVELS[i];
      chips.push({
        key: "lv" + lv,
        label: "Lv" + lv,
        count: (stats.dist && stats.dist[lv]) || 0,
        force: false
      });
    }

    const html = [];
    for (let i = 0; i < chips.length; i++) {
      const ch = chips[i];
      if (!ch.force && ch.count <= 0 && activeFilter !== ch.key) continue;
      const cls = "progress-chip" + (activeFilter === ch.key ? " is-active" : "");
      html.push(
        '<button type="button" class="' + cls + '" data-filter-key="' + U.escapeHtml(ch.key) + '">' +
          U.escapeHtml(ch.label) + " (" + ch.count + ")" +
        "</button>"
      );
    }
    wrap.innerHTML = html.join("");
  }

  function matchesProgressFilter(row, filterKey) {
    const lv = U.normalizeLevel(row.rec.lv);
    if (filterKey === "all") return true;
    if (filterKey === "due") return row.isDue;
    if (filterKey === "hard") return Boolean(row.rec.hard);
    if (filterKey === "edited") return Boolean(row.card.isEdited);
    if (filterKey.indexOf("lv") === 0) {
      const targetLv = parseInt(filterKey.slice(2), 10);
      if (Number.isFinite(targetLv)) return lv === targetLv;
    }
    return true;
  }

  function matchesProgressSearch(card, foldedQuery) {
    if (!foldedQuery) return true;
    const haystack = foldSearchText(
      [
        card.hira,
        card.kanji,
        card.front,
        card.meaning,
        card.note,
        card.back,
        card.origFront,
        card.origBack,
        card.cardKey
      ].join(" ")
    );
    return haystack.indexOf(foldedQuery) >= 0;
  }

  function sortProgressRows(rows, sortKey) {
    const sorted = rows.slice();
    sorted.sort(function (a, b) {
      if (sortKey === "lv_asc") {
        if (a.rec.lv !== b.rec.lv) return a.rec.lv - b.rec.lv;
        if (a.rec.dueAt !== b.rec.dueAt) return a.rec.dueAt - b.rec.dueAt;
      } else if (sortKey === "lv_desc") {
        if (a.rec.lv !== b.rec.lv) return b.rec.lv - a.rec.lv;
        if (a.rec.dueAt !== b.rec.dueAt) return a.rec.dueAt - b.rec.dueAt;
      } else if (sortKey === "due_asc") {
        // Từ đã học xếp trước theo hạn ôn tăng dần, từ mới (Lv0) xếp cuối theo thứ tự bài
        const aStarted = a.rec.lv > 0 ? 0 : 1;
        const bStarted = b.rec.lv > 0 ? 0 : 1;
        if (aStarted !== bStarted) return aStarted - bStarted;
        if (aStarted === 0 && a.rec.dueAt !== b.rec.dueAt) return a.rec.dueAt - b.rec.dueAt;
      } else if (sortKey === "wrong_desc") {
        if (a.rec.wrong !== b.rec.wrong) return b.rec.wrong - a.rec.wrong;
        if (Boolean(a.rec.hard) !== Boolean(b.rec.hard)) return b.rec.hard ? 1 : -1;
        if (a.rec.lv !== b.rec.lv) return a.rec.lv - b.rec.lv;
      }
      return a.card.rawIndex - b.card.rawIndex;
    });
    return sorted;
  }

  function buildWordCardHtml(row) {
    const card = row.card;
    const rec = row.rec;
    const lv = U.normalizeLevel(rec.lv);
    const meta = App.srs ? App.srs.getLevelMeta(lv) : { cssClass: "lv-" + lv };
    const stepText = App.srs ? App.srs.formatStepLabel(rec) : "Lv" + lv;
    const escapedKey = U.escapeHtml(card.cardKey);

    const cardCls = "word-card" + (row.isDue ? " is-due" : "");
    const frontMain = U.escapeHtml(card.hira || card.front || "(trống)");
    const kanjiHtml = card.kanji && card.kanji !== card.hira
      ? '<span class="word-kanji">' + U.escapeHtml(card.kanji) + "</span>"
      : "";
    const meaningHtml = U.escapeHtml(card.meaning || card.back || "(chưa có nghĩa)");
    const noteHtml = card.note
      ? '<div class="word-note">' + U.escapeHtml(card.note) + "</div>"
      : "";

    const badges = [
      '<span class="lv-badge ' + meta.cssClass + '">' + U.escapeHtml(stepText) + "</span>"
    ];
    if (row.isDue) badges.push('<span class="tag-badge tag-due">Đến hạn</span>');
    if (rec.hard) badges.push('<span class="tag-badge tag-hard">Khó</span>');
    if (card.isEdited) badges.push('<span class="tag-badge tag-edited">Đã sửa</span>');

    const statParts = [U.formatDueLabel(rec.dueAt, lv)];
    if (rec.intervalDays > 0) statParts.push("Nhịp " + U.formatIntervalDays(rec.intervalDays));
    if (rec.correct > 0 || rec.wrong > 0) {
      statParts.push("Đ:" + rec.correct + " S:" + rec.wrong);
    }

    const isStrictlyNew = lv === 0 && !rec.hard && rec.dueAt === 0 && rec.correct === 0 && rec.wrong === 0;

    return (
      '<article class="' + cardCls + '" data-card-key="' + escapedKey + '">' +
        '<div class="word-card-top">' +
          '<div class="word-text-col">' +
            '<div class="word-front-row">' +
              '<span class="word-front">' + frontMain + "</span>" +
              kanjiHtml +
            "</div>" +
            '<div class="word-meaning">' + meaningHtml + "</div>" +
            noteHtml +
          "</div>" +
          '<div class="word-side-actions">' +
            '<button type="button" class="word-icon-btn audio-btn-circle audio-btn-sm" data-action="speak" data-card-key="' + escapedKey + '" aria-label="Nghe phát âm" title="Nghe phát âm">' +
              SVG_SPEAKER +
            "</button>" +
            '<button type="button" class="word-icon-btn" data-action="edit" data-card-key="' + escapedKey + '" aria-label="Sửa từ" title="Sửa từ">' +
              SVG_EDIT +
            "</button>" +
          "</div>" +
        "</div>" +
        '<div class="word-meta-row">' +
          '<div class="word-badges">' + badges.join("") + "</div>" +
          '<span class="word-stats-text">' + U.escapeHtml(statParts.join(" · ")) + "</span>" +
        "</div>" +
        '<div class="word-quick-btns">' +
          '<button type="button" class="quick-lv-btn is-new" data-action="quick-lv" data-preset="new" data-card-key="' + escapedKey + '"' + (isStrictlyNew ? " disabled" : "") + ">Đặt mới (Lv0)</button>" +
          '<button type="button" class="quick-lv-btn is-lv1" data-action="quick-lv" data-preset="lv1" data-card-key="' + escapedKey + '">Ôn lại (Lv1)</button>' +
          '<button type="button" class="quick-lv-btn is-master" data-action="quick-lv" data-preset="master" data-card-key="' + escapedKey + '">Thuộc (Lv10)</button>' +
        "</div>" +
      "</article>"
    );
  }

  function renderProgress(options) {
    const opts = options || {};
    const deckId = U.normalizeDeckId(App.runtime.progressDeckId);
    if (!deckId) return;

    const deckObj = App.runtime.deckCache && App.runtime.deckCache[deckId];
    if (!deckObj || !Array.isArray(deckObj.cards)) {
      openProgress(deckId);
      return;
    }

    const prevScroll = opts.preserveScroll ? window.scrollY : -1;
    const entry = App.data.getDeckEntry(deckId) || deckObj.entry;
    const cards = deckObj.cards;
    const nowTs = U.nowSec();
    const stats = App.srs
      ? App.srs.computeDeckStats(cards, deckId, nowTs)
      : { total: cards.length, due: 0, progressPct: 0, dist: {}, hard: 0 };

    const titleEl = UI.$("progress-deck-title");
    const metaEl = UI.$("progress-deck-meta");
    const barEl = UI.$("progress-dist-bar");
    const filterSelect = UI.$("progress-filter");
    const sortSelect = UI.$("progress-sort");
    const searchInput = UI.$("progress-search");
    const clearSearchBtn = UI.$("btn-clear-progress-search");
    const countEl = UI.$("progress-result-count");
    const emptyEl = UI.$("progress-empty");
    const listEl = UI.$("progress-list");

    if (titleEl) titleEl.textContent = (entry && (entry.title || entry.name)) || deckId;
    if (metaEl) {
      metaEl.textContent =
        stats.total + " từ · " + stats.due + " đến hạn · " + stats.progressPct + "% tiến độ";
    }
    if (barEl && App.srs) {
      barEl.innerHTML = App.srs.buildDistBarHtml(stats.dist, stats.total);
    }

    const filterKey = App.state.settings.progressFilter || "all";
    const sortKey = App.state.settings.progressSort || "index_asc";
    if (filterSelect && filterSelect.value !== filterKey) filterSelect.value = filterKey;
    if (sortSelect && sortSelect.value !== sortKey) sortSelect.value = sortKey;

    const rawSearch = searchInput ? searchInput.value : (App.runtime.progressSearch || "");
    App.runtime.progressSearch = rawSearch;
    const foldedQuery = foldSearchText(rawSearch);
    if (clearSearchBtn) {
      if (rawSearch.trim()) clearSearchBtn.classList.remove("hidden");
      else clearSearchBtn.classList.add("hidden");
    }

    const editedCount = countEditMatches(cards);
    renderProgressChips(stats, editedCount, filterKey);

    const rows = [];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const rec = App.srs ? App.srs.getCardState(deckId, c.cardKey) : { lv: 0, dueAt: 0, hard: false, correct: 0, wrong: 0, intervalDays: 0 };
      const row = {
        card: c,
        rec: rec,
        isDue: App.srs ? App.srs.isCardDue(rec, nowTs) : false
      };
      if (!matchesProgressFilter(row, filterKey)) continue;
      if (!matchesProgressSearch(c, foldedQuery)) continue;
      rows.push(row);
    }

    const sorted = sortProgressRows(rows, sortKey);
    localState.lastFilteredTotal = sorted.length;

    if (countEl) {
      countEl.textContent = sorted.length === cards.length
        ? "Tổng cộng " + cards.length + " từ"
        : "Hiển thị " + sorted.length + " / " + cards.length + " từ";
    }

    if (!listEl || !emptyEl) return;
    if (sorted.length === 0) {
      listEl.innerHTML = "";
      emptyEl.classList.remove("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    const visibleCount = Math.min(sorted.length, localState.progressRenderLimit);
    const htmlParts = [];
    for (let i = 0; i < visibleCount; i++) {
      htmlParts.push(buildWordCardHtml(sorted[i]));
    }
    if (sorted.length > visibleCount) {
      const remain = sorted.length - visibleCount;
      htmlParts.push(
        '<div style="grid-column:1/-1;display:flex;justify-content:center;padding:6px 0">' +
          '<button type="button" class="mini-btn mini-btn-accent" data-action="load-more">Xem thêm (' +
            remain + " từ còn lại)</button>" +
        "</div>"
      );
    }
    listEl.innerHTML = htmlParts.join("");

    if (prevScroll >= 0) {
      window.scrollTo(0, prevScroll);
    }
  }

  function openProgress(deckId) {
    if (App.audio) App.audio.stop();
    const entry = App.data ? App.data.getDeckEntry(deckId) : null;
    if (!entry) {
      UI.showToast("Không tìm thấy bài học này.", "error");
      return Promise.resolve(false);
    }

    const token = ++localState.progressToken;
    UI.showLoading("Đang tải danh sách từ...");

    return App.data
      .loadDeck(entry.id)
      .then(function () {
        if (token !== localState.progressToken) return false;
        App.runtime.progressDeckId = entry.id;
        App.runtime.progressSearch = "";
        localState.progressRenderLimit = PROGRESS_PAGE_SIZE;

        const searchInput = UI.$("progress-search");
        if (searchInput) searchInput.value = "";

        UI.switchScreen("progress");
        renderProgress();
        return true;
      })
      .catch(function (err) {
        if (token !== localState.progressToken) return false;
        UI.showToast(err ? err.message : "Không tải được bài học.", "error", 3200);
        return false;
      })
      .finally(function () {
        if (token === localState.progressToken) {
          UI.hideLoading();
        }
      });
  }

  function findCardInActiveProgressDeck(cardKey) {
    const deckId = U.normalizeDeckId(App.runtime.progressDeckId);
    const deckObj = App.runtime.deckCache && App.runtime.deckCache[deckId];
    if (!deckObj || !Array.isArray(deckObj.cards)) return null;
    const key = String(cardKey || "").trim();
    for (let i = 0; i < deckObj.cards.length; i++) {
      if (deckObj.cards[i].cardKey === key) return deckObj.cards[i];
    }
    return null;
  }

  function handleQuickLevel(cardKey, preset) {
    const deckId = U.normalizeDeckId(App.runtime.progressDeckId);
    if (!deckId || !cardKey || !App.srs) return;

    const res = App.srs.applyQuickLevel(deckId, cardKey, preset, {
      resetCounts: preset === "new",
      persist: true,
      immediate: false
    });
    if (!res) return;

    const labelMap = {
      new: "Đã đặt về Lv0 (từ mới).",
      lv1: "Đã đưa về Lv1 (Khó) để ôn ngay.",
      master: "Đã đánh dấu thuộc Lv10 (10 ngày)."
    };
    UI.showToast(labelMap[preset] || "Đã cập nhật cấp độ.", "ok", 1800);

    if (App.sync) App.sync.scheduleBackgroundSync();
    renderProgress({ preserveScroll: true });
  }

  /* ==================== EVENT BINDINGS ==================== */

  function bindEvents() {
    if (localState.bound) return;
    localState.bound = true;

    // Lobby search
    const lobbySearch = UI.$("lobby-search");
    const clearLobbySearch = UI.$("btn-clear-lobby-search");
    if (lobbySearch) {
      lobbySearch.addEventListener("input", function () {
        if (localState.lobbySearchTimer) clearTimeout(localState.lobbySearchTimer);
        localState.lobbySearchTimer = setTimeout(function () {
          localState.lobbySearchTimer = null;
          renderLobby();
        }, SEARCH_DEBOUNCE_MS);
      });
    }
    if (clearLobbySearch) {
      clearLobbySearch.addEventListener("click", function () {
        if (lobbySearch) {
          lobbySearch.value = "";
          lobbySearch.focus();
        }
        localState.lobbySearch = "";
        renderLobby();
      });
    }

    // Lobby sort
    const sortSelect = UI.$("sort-deck");
    if (sortSelect) {
      sortSelect.addEventListener("change", function () {
        App.state.settings.sortDeck = sortSelect.value || "updated_desc";
        S.saveState(false);
        renderLobby();
      });
    }

    // Folder navigation bar
    const btnFolderBack = UI.$("btn-folder-back");
    const btnStudyFolder = UI.$("btn-study-folder");
    const breadcrumb = UI.$("folder-breadcrumb");
    if (btnFolderBack) {
      btnFolderBack.addEventListener("click", function () {
        openFolder(getParentFolder(App.runtime.currentFolder));
      });
    }
    if (btnStudyFolder) {
      btnStudyFolder.addEventListener("click", function () {
        triggerStartFolder(App.runtime.currentFolder);
      });
    }
    if (breadcrumb) {
      breadcrumb.addEventListener("click", function (evt) {
        const btn = evt.target.closest("[data-folder-path]");
        if (!btn) return;
        openFolder(btn.getAttribute("data-folder-path") || "");
      });
    }

    // Lobby list delegation
    const lobbyList = UI.$("lobby-list");
    if (lobbyList) {
      lobbyList.addEventListener("click", function (evt) {
        const actionEl = evt.target.closest("[data-action]");
        if (!actionEl) return;
        const action = actionEl.getAttribute("data-action");
        if (action === "open-folder") {
          openFolder(actionEl.getAttribute("data-folder-path") || "");
        } else if (action === "study-folder") {
          triggerStartFolder(actionEl.getAttribute("data-folder-path") || "");
        } else if (action === "study-deck") {
          triggerStartDeck(actionEl.getAttribute("data-deck-id") || "");
        } else if (action === "open-progress") {
          openProgress(actionEl.getAttribute("data-deck-id") || "");
        } else if (action === "delete-deck") {
          deleteLocalDeck(actionEl.getAttribute("data-deck-id") || "");
        }
      });
    }

    // Progress header buttons
    const btnProgBack = UI.$("btn-progress-back");
    const btnProgStudy = UI.$("btn-progress-study");
    if (btnProgBack) {
      btnProgBack.addEventListener("click", openLobby);
    }
    if (btnProgStudy) {
      btnProgStudy.addEventListener("click", function () {
        if (App.runtime.progressDeckId) {
          triggerStartDeck(App.runtime.progressDeckId);
        }
      });
    }

    // Progress search / filter / sort / chips
    const progSearch = UI.$("progress-search");
    const clearProgSearch = UI.$("btn-clear-progress-search");
    const progFilter = UI.$("progress-filter");
    const progSort = UI.$("progress-sort");
    const progChips = UI.$("progress-chips");

    if (progSearch) {
      progSearch.addEventListener("input", function () {
        if (localState.progressSearchTimer) clearTimeout(localState.progressSearchTimer);
        localState.progressSearchTimer = setTimeout(function () {
          localState.progressSearchTimer = null;
          localState.progressRenderLimit = PROGRESS_PAGE_SIZE;
          renderProgress();
        }, SEARCH_DEBOUNCE_MS);
      });
    }
    if (clearProgSearch) {
      clearProgSearch.addEventListener("click", function () {
        if (progSearch) {
          progSearch.value = "";
          progSearch.focus();
        }
        App.runtime.progressSearch = "";
        localState.progressRenderLimit = PROGRESS_PAGE_SIZE;
        renderProgress();
      });
    }
    if (progFilter) {
      progFilter.addEventListener("change", function () {
        App.state.settings.progressFilter = progFilter.value || "all";
        localState.progressRenderLimit = PROGRESS_PAGE_SIZE;
        S.saveState(false);
        renderProgress();
      });
    }
    if (progSort) {
      progSort.addEventListener("change", function () {
        App.state.settings.progressSort = progSort.value || "index_asc";
        localState.progressRenderLimit = PROGRESS_PAGE_SIZE;
        S.saveState(false);
        renderProgress();
      });
    }
    if (progChips) {
      progChips.addEventListener("click", function (evt) {
        const chip = evt.target.closest("[data-filter-key]");
        if (!chip) return;
        const key = chip.getAttribute("data-filter-key") || "all";
        App.state.settings.progressFilter = key;
        localState.progressRenderLimit = PROGRESS_PAGE_SIZE;
        S.saveState(false);
        renderProgress();
      });
    }

    // Progress list delegation
    const progList = UI.$("progress-list");
    if (progList) {
      progList.addEventListener("click", function (evt) {
        const btn = evt.target.closest("[data-action]");
        if (!btn) return;
        const action = btn.getAttribute("data-action");

        if (action === "load-more") {
          localState.progressRenderLimit += PROGRESS_PAGE_SIZE;
          renderProgress({ preserveScroll: true });
          return;
        }

        const cardKey = btn.getAttribute("data-card-key") || "";
        if (!cardKey) return;

        if (action === "speak") {
          const card = findCardInActiveProgressDeck(cardKey);
          if (card && App.audio) {
            App.audio.unlockAudio();
            App.audio.speakCard(card, { btn: btn });
          }
        } else if (action === "edit") {
          const card = findCardInActiveProgressDeck(cardKey);
          if (card && App.editor) {
            App.editor.openEditModal(card);
          }
        } else if (action === "quick-lv") {
          const preset = btn.getAttribute("data-preset") || "";
          handleQuickLevel(cardKey, preset);
        }
      });
    }

    // Global data update events
    document.addEventListener("knowt:data-updated", function () {
      if (App.runtime.currentScreen === "lobby") {
        renderLobby();
      } else if (App.runtime.currentScreen === "progress" && App.runtime.progressDeckId) {
        renderProgress({ preserveScroll: true });
      }
    });

    document.addEventListener("knowt:word-edited", function (evt) {
      const detail = (evt && evt.detail) || {};
      if (
        App.runtime.currentScreen === "progress" &&
        (!detail.deckId || U.normalizeDeckId(detail.deckId) === U.normalizeDeckId(App.runtime.progressDeckId))
      ) {
        renderProgress({ preserveScroll: true });
      }
    });
  }

  /* ==================== EXPORT TO NAMESPACE ==================== */

  App.lobby = {
    openLobby: openLobby,
    openFolder: openFolder,
    renderLobby: renderLobby,
    deleteLocalDeck: deleteLocalDeck,
    bindEvents: bindEvents
  };

  App.progress = {
    openProgress: openProgress,
    renderProgress: renderProgress,
    handleQuickLevel: handleQuickLevel
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindEvents);
  } else {
    bindEvents();
  }
})();
