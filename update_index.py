import json
import re
import subprocess
import sys
import time
from pathlib import Path

# Đảm bảo in tiếng Việt / tiếng Nhật không lỗi trên terminal Windows
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
OUTPUT_FILE = BASE_DIR / "decks_index.js"

IGNORED_FILES = {"list.json", "desktop.ini"}
DEFAULT_GROUP = "Chung"


def natural_key(text: str):
    """Sắp xếp tự nhiên: bai2 đứng trước bai10."""
    return [
        int(part) if part.isdigit() else part.lower()
        for part in re.split(r"(\d+)", text)
    ]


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


def get_git_timestamps(rel_repo_path: str):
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


def get_card_count(file_path: Path):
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


def scan_decks():
    if not DATA_DIR.exists():
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        print(f"Đã tạo thư mục mới: {DATA_DIR}")

    use_git = is_git_repo()
    decks = []
    groups_map = {}

    for root, dirs, files in __import__("os").walk(DATA_DIR):
        # Bỏ qua thư mục ẩn hoặc bắt đầu bằng "_"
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

    # Sắp xếp bài mặc định: mới sửa nhất lên đầu
    decks.sort(key=lambda d: (d["mtime"], natural_key(d["name"])), reverse=True)

    # Nhóm "Chung" lên đầu, các thư mục con xếp tự nhiên
    groups = sorted(
        groups_map.values(),
        key=lambda g: (0 if g["path"] == "" else 1, natural_key(g["name"])),
    )

    payload = {
        "generatedAt": int(time.time() * 1000),
        "totalGroups": len(groups),
        "totalDecks": len(decks),
        "totalCards": sum(d["count"] for d in decks),
        "groups": groups,
        "decks": decks,
    }

    js_content = (
        "// File được tự động sinh bởi update_index.py - KHÔNG SỬA TAY\n"
        f"window.DECK_INDEX = {json.dumps(payload, ensure_ascii=False, indent=2)};\n"
    )
    OUTPUT_FILE.write_text(js_content, encoding="utf-8")

    now_str = time.strftime("%H:%M:%S")
    print(
        f"[{now_str}] Đã cập nhật decks_index.js: "
        f"{payload['totalGroups']} nhóm | {payload['totalDecks']} bài | {payload['totalCards']} thẻ"
    )


def main():
    scan_decks()
    if "--watch" in sys.argv:
        print("Đang theo dõi thư mục data/ mỗi 5 giây (Ctrl+C để dừng)...")
        try:
            while True:
                time.sleep(5)
                scan_decks()
        except KeyboardInterrupt:
            print("\nĐã dừng theo dõi.")


if __name__ == "__main__":
    main()
