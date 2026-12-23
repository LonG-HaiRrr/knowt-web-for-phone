import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Dict, List, Optional, Tuple

# Đảm bảo in tiếng Việt / tiếng Nhật không lỗi trên terminal Windows
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
OUTPUT_FILE = BASE_DIR / "decks_index.js"

# Phải khớp với app.js và Code.gs (URL đã sửa bỏ ký tự "ơ" thừa ở cuối)
SYNC_URL = "https://script.google.com/macros/s/AKfycbzpZOWMNyASBKkNQKHRWJOV-sckHMmG75JEFa6IQkxPNP0p5gimG05hHfD8X5w0mXfe/exec"
SYNC_TOKEN = ""

IGNORED_FILES = {"list.json", "desktop.ini"}
DEFAULT_GROUP = "Chung"


def natural_key(text: str):
    """Sắp xếp tự nhiên: bai2 đứng trước bai10."""
    return [
        int(part) if part.isdigit() else part.lower()
        for part in re.split(r"(\d+)", text)
    ]


def normalize_text(val) -> str:
    if val is None:
        return ""
    return str(val).replace("\r\n", "\n").replace("\r", "\n").strip()


def is_inside_dir(target: Path, root: Path) -> bool:
    try:
        target.relative_to(root)
        return True
    except ValueError:
        return False


def build_json_path(deck_id: str) -> Optional[Path]:
    """Chuyển deckId (vd: 'nihongo/riki 26-40') thành Path an toàn trong data/."""
    clean = str(deck_id or "").replace("\\", "/").strip("/")
    if not clean:
        return None
    parts = clean.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    parts[-1] = f"{parts[-1]}.json"  # Giữ nguyên dấu chấm nếu tên file có dấu chấm
    data_root = DATA_DIR.resolve()
    candidate = DATA_DIR.joinpath(*parts).resolve()
    if not is_inside_dir(candidate, data_root):
        return None
    return candidate


# ================= KÉO & ÁP DỤNG BẢN SỬA TỪ GOOGLE SHEETS =================
def fetch_pending_edits() -> List[Dict]:
    params = {"action": "pull_edits", "pending": "1"}
    if SYNC_TOKEN.strip():
        params["token"] = SYNC_TOKEN.strip()
    url = f"{SYNC_URL}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "KnowtSyncPython/1.0"},
        method="GET",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read().decode("utf-8")
    data = json.loads(raw)
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "Phản hồi lỗi từ Apps Script"))
    edits = data.get("edits", [])
    return edits if isinstance(edits, list) else []


def mark_edits_applied(items: List[Dict], clear_rows: bool = False) -> int:
    payload = json.dumps(
        {
            "action": "mark_applied",
            "token": SYNC_TOKEN.strip(),
            "items": items,
            "clear": bool(clear_rows),
        },
        ensure_ascii=False,
    ).encode("utf-8")

    req = urllib.request.Request(
        SYNC_URL,
        data=payload,
        headers={
            "Content-Type": "text/plain;charset=utf-8",
            "User-Agent": "KnowtSyncPython/1.0",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read().decode("utf-8")
    data = json.loads(raw)
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "Lỗi đánh dấu đã áp dụng trên Apps Script"))
    return int(data.get("serverTime") or 0)


def apply_edit_to_card(card: Dict, item: Dict) -> bool:
    new_hira = normalize_text(item.get("hira_kata"))
    new_kanji = normalize_text(item.get("kanji"))
    new_meaning = normalize_text(item.get("meaning"))

    cur_hira = normalize_text(
        card.get("hira_kata", card.get("front", card.get("term", card.get("question", ""))))
    )
    cur_kanji = normalize_text(card.get("kanji", ""))
    cur_meaning = normalize_text(
        card.get("meaning", card.get("back", card.get("definition", card.get("answer", ""))))
    )

    if cur_hira == new_hira and cur_kanji == new_kanji and cur_meaning == new_meaning:
        return False

    card["hira_kata"] = new_hira
    card["kanji"] = new_kanji
    card["meaning"] = new_meaning

    # Cập nhật luôn khóa cũ nếu file JSON gốc dùng định dạng khác
    for key in ("front", "term", "question"):
        if key in card:
            card[key] = new_hira
    for key in ("back", "definition", "answer"):
        if key in card:
            card[key] = new_meaning
    return True


def apply_pending_edits(clear_rows: bool = False) -> int:
    """Kéo từ sửa đang chờ trên WORD_EDITS và ghi vào data/**/*.json. Trả về serverTime (ms)."""
    if not SYNC_URL or "script.google.com" not in SYNC_URL:
        print("[BỎ QUA] Chưa cấu hình SYNC_URL hợp lệ.")
        return 0

    try:
        edits = fetch_pending_edits()
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, RuntimeError) as exc:
        print(f"[CẢNH BÁO] Không kéo được bản sửa từ Google Sheets: {exc}")
        return 0

    if not edits:
        print("[WORD_EDITS] Không có từ sửa nào đang chờ.")
        return 0

    by_deck: Dict[str, List[Dict]] = {}
    for item in edits:
        if not isinstance(item, dict):
            continue
        deck_id = str(item.get("deckId") or "").strip()
        if deck_id:
            by_deck.setdefault(deck_id, []).append(item)

    applied_items: List[Dict] = []
    skipped_count = 0

    for deck_id, items in by_deck.items():
        json_path = build_json_path(deck_id)
        if json_path is None or not json_path.exists():
            print(f"[BỎ QUA] Không tìm thấy file: data/{deck_id}.json ({len(items)} mục)")
            skipped_count += len(items)
            continue

        try:
            with json_path.open("r", encoding="utf-8-sig") as f:
                raw_data = json.load(f)
        except Exception as exc:
            print(f"[LỖI] Không đọc được '{json_path.relative_to(BASE_DIR)}': {exc}")
            skipped_count += len(items)
            continue

        if isinstance(raw_data, list):
            cards = raw_data
        elif isinstance(raw_data, dict) and isinstance(raw_data.get("cards"), list):
            cards = raw_data["cards"]
        else:
            print(f"[BỎ QUA] Định dạng JSON không hỗ trợ: {json_path.relative_to(BASE_DIR)}")
            skipped_count += len(items)
            continue

        file_changed = False
        file_applied_count = 0

        for item in items:
            target_key = str(item.get("cardKey", "")).strip()
            uid = str(item.get("uid") or f"{deck_id}::{target_key}").strip()
            updated_at = int(item.get("updatedAt") or 0)
            matched = False

            for idx, card in enumerate(cards):
                if not isinstance(card, dict):
                    continue
                raw_id = card.get("id")
                card_key = str(idx + 1) if (raw_id is None or str(raw_id) == "") else str(raw_id)
                if card_key == target_key:
                    matched = True
                    if apply_edit_to_card(card, item):
                        file_changed = True
                    applied_items.append({"uid": uid, "updatedAt": updated_at})
                    file_applied_count += 1
                    break

            if not matched:
                print(f"[BỎ QUA] Không tìm thấy thẻ key='{target_key}' trong data/{deck_id}.json")
                skipped_count += 1

        if file_changed:
            with json_path.open("w", encoding="utf-8") as f:
                json.dump(raw_data, f, ensure_ascii=False, indent=2)
                f.write("\n")
            print(f"[ĐÃ GHI] {json_path.relative_to(BASE_DIR)} ({file_applied_count} mục)")
        elif file_applied_count > 0:
            print(f"[ĐÃ KHỚP] {json_path.relative_to(BASE_DIR)} ({file_applied_count} mục đã giống sẵn)")

    server_time_ms = 0
    if applied_items:
        try:
            server_time_ms = mark_edits_applied(applied_items, clear_rows=clear_rows)
            mode_txt = "đã xóa khỏi WORD_EDITS" if clear_rows else "đã đánh dấu applied_at"
            print(f"[WORD_EDITS] Hoàn tất {len(applied_items)} mục ({mode_txt}).")
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, RuntimeError) as exc:
            print(f"[CẢNH BÁO] Đã ghi file JSON nhưng chưa báo lên Sheets được: {exc}")

    if skipped_count > 0:
        print(f"[LƯU Ý] Có {skipped_count} mục chưa khớp file/thẻ (vẫn giữ nguyên trên WORD_EDITS).")

    return server_time_ms


# ================= QUÉT THƯ MỤC & SINH decks_index.js =================
def is_git_repo() -> bool:
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--is-inside-work-tree"],
            cwd=BASE_DIR,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=5,
        )
        return result.returncode == 0 and result.stdout.strip() == "true"
    except Exception:
        return False


def get_git_timestamps(rel_repo_path: str) -> Tuple[Optional[int], Optional[int]]:
    """Lấy (birthtime_ms, mtime_ms) từ git history nếu có."""
    try:
        mtime_proc = subprocess.run(
            ["git", "-c", "core.quotepath=false", "log", "-1", "--format=%ct", "--", rel_repo_path],
            cwd=BASE_DIR,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        mtime_raw = mtime_proc.stdout.strip()
        mtime_ms = int(mtime_raw) * 1000 if mtime_raw.isdigit() else None

        birth_proc = subprocess.run(
            [
                "git",
                "-c",
                "core.quotepath=false",
                "log",
                "--diff-filter=A",
                "--follow",
                "--format=%ct",
                "-1",
                "--",
                rel_repo_path,
            ],
            cwd=BASE_DIR,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        birth_raw = birth_proc.stdout.strip()
        birth_ms = int(birth_raw) * 1000 if birth_raw.isdigit() else None

        return birth_ms, mtime_ms
    except Exception:
        return None, None


def get_card_count(file_path: Path) -> Tuple[int, bool]:
    """Đọc file JSON và trả về (so_the, co_loi)."""
    try:
        with file_path.open("r", encoding="utf-8-sig") as f:
            data = json.load(f)
        if isinstance(data, list):
            return len(data), False
        if isinstance(data, dict) and isinstance(data.get("cards"), list):
            return len(data["cards"]), False
        return 0, False
    except Exception as exc:
        print(f"[CẢNH BÁO] Lỗi đọc JSON '{file_path.relative_to(BASE_DIR)}': {exc}")
        return 0, True


def get_data_snapshot() -> Tuple:
    """Chụp trạng thái (đường dẫn, size, mtime_ns) để --watch chỉ quét lại khi có đổi."""
    entries = []
    if not DATA_DIR.exists():
        return ()
    for root, dirs, files in os.walk(DATA_DIR):
        dirs[:] = sorted(
            [d for d in dirs if not d.startswith((".", "_"))],
            key=natural_key,
        )
        root_path = Path(root)
        for filename in sorted(files, key=natural_key):
            if filename.startswith((".", "_")):
                continue
            if filename.lower() in IGNORED_FILES:
                continue
            if not filename.lower().endswith(".json"):
                continue
            fp = root_path / filename
            try:
                st = fp.stat()
                entries.append((fp.relative_to(DATA_DIR).as_posix(), st.st_size, st.st_mtime_ns))
            except OSError:
                continue
    return tuple(entries)


def scan_decks(min_generated_at: int = 0):
    if not DATA_DIR.exists():
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        print(f"Đã tạo thư mục mới: {DATA_DIR}")

    use_git = is_git_repo()
    decks = []
    groups_map = {}

    for root, dirs, files in os.walk(DATA_DIR):
        dirs[:] = sorted(
            [d for d in dirs if not d.startswith((".", "_"))],
            key=natural_key,
        )
        root_path = Path(root)

        for filename in sorted(files, key=natural_key):
            if filename.startswith((".", "_")):
                continue
            if filename.lower() in IGNORED_FILES:
                continue
            if not filename.lower().endswith(".json"):
                continue

            file_path = root_path / filename
            rel_to_data = file_path.relative_to(DATA_DIR).as_posix()
            rel_to_repo = file_path.relative_to(BASE_DIR).as_posix()

            parent_rel = file_path.parent.relative_to(DATA_DIR)
            if str(parent_rel) == ".":
                group_path = ""
                group_name = DEFAULT_GROUP
            else:
                group_path = parent_rel.as_posix()
                group_name = " / ".join(parent_rel.parts)

            deck_id = rel_to_data[:-5]  # bỏ ".json"
            display_name = file_path.stem
            card_count, has_error = get_card_count(file_path)

            stat = file_path.stat()
            fs_mtime_ms = int(stat.st_mtime * 1000)
            fs_birth_ms = int(getattr(stat, "st_birthtime", stat.st_ctime) * 1000)

            birth_ms, mtime_ms = (None, None)
            if use_git:
                birth_ms, mtime_ms = get_git_timestamps(rel_to_repo)

            final_mtime = mtime_ms if mtime_ms is not None else fs_mtime_ms
            final_birth = birth_ms if birth_ms is not None else (
                mtime_ms if mtime_ms is not None else fs_birth_ms
            )

            deck_obj = {
                "id": deck_id,
                "name": display_name,
                "group": group_name,
                "groupPath": group_path,
                "file": f"data/{rel_to_data}",
                "count": card_count,
                "birthtime": final_birth,
                "mtime": final_mtime,
            }
            if has_error:
                deck_obj["error"] = True

            decks.append(deck_obj)

            if group_path not in groups_map:
                groups_map[group_path] = {
                    "name": group_name,
                    "path": group_path,
                    "deckCount": 0,
                    "cardCount": 0,
                }
            groups_map[group_path]["deckCount"] += 1
            groups_map[group_path]["cardCount"] += card_count

    decks.sort(key=lambda d: (d["mtime"], natural_key(d["name"])), reverse=True)

    groups = sorted(
        groups_map.values(),
        key=lambda g: (0 if g["path"] == "" else 1, natural_key(g["name"])),
    )

    generated_at = max(int(time.time() * 1000), int(min_generated_at or 0))
    payload = {
        "generatedAt": generated_at,
        "totalGroups": len(groups),
        "totalDecks": len(decks),
        "totalCards": sum(d["count"] for d in decks),
        "groups": groups,
        "decks": decks,
    }

    js_content = (
        "// File được tự động sinh bởi code_python_tudongcapnhat_baihoc.py - KHÔNG SỬA TAY\n"
        f"window.DECK_INDEX = {json.dumps(payload, ensure_ascii=False, indent=2)};\n"
    )
    OUTPUT_FILE.write_text(js_content, encoding="utf-8")

    now_str = time.strftime("%H:%M:%S")
    print(
        f"[{now_str}] Đã cập nhật decks_index.js: "
        f"{payload['totalGroups']} nhóm | {payload['totalDecks']} bài | {payload['totalCards']} thẻ"
    )


def main():
    args = set(sys.argv[1:])
    skip_sync = "--no-sync" in args
    clear_applied = "--clear-applied" in args
    watch_mode = "--watch" in args

    server_time_ms = 0
    if not skip_sync:
        server_time_ms = apply_pending_edits(clear_rows=clear_applied)

    scan_decks(min_generated_at=server_time_ms)

    if watch_mode:
        last_snap = get_data_snapshot()
        print("Đang theo dõi thư mục data/ mỗi 5 giây (Ctrl+C để dừng)...")
        try:
            while True:
                time.sleep(5)
                cur_snap = get_data_snapshot()
                if cur_snap != last_snap:
                    last_snap = cur_snap
                    scan_decks()
        except KeyboardInterrupt:
            print("\nĐã dừng theo dõi.")


if __name__ == "__main__":
    main()
