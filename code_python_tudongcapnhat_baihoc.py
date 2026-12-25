#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Phần 2: code_python_tudongcapnhat_baihoc.py
Danh sách chức năng chính:
- normalize_text / normalize_key_text (chuẩn hóa xuống dòng \\n -> \n, Unicode NFC và khóa tìm kiếm)
- http_get_json / http_post_json (gọi HTTP GET/POST tới Google Apps Script qua thư viện chuẩn)
- fetch_pending_edits (kéo danh sách WORD_EDITS trạng thái pending từ Google Sheets)
- apply_word_edits (khớp deck_id/card_key, ghi cập nhật vào data/**/*.json giữ nguyên cấu trúc thẻ gốc)
- mark_edits_applied (báo applied kèm chốt thời gian updated_at về Code.gs)
- get_git_timestamps (lấy thời điểm sửa mới nhất từ Git + tệp vừa sửa chưa commit)
- build_decks_index (quét data/**/*.json, sắp xếp tự nhiên và xuất nguyên tử decks_index.js)
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

DEFAULT_SYNC_URL = (
    "https://script.google.com/macros/s/"
    "AKfycby2SQ_gT1H2tQe7Li2wqxlNyZemzbrb0TczzHDJTs7w2tFi8aY3e3pPQaXRDBkJmJE/exec"
)
SYNC_URL = os.environ.get("KNOWT_SYNC_URL", DEFAULT_SYNC_URL).strip()
SYNC_TOKEN = os.environ.get("KNOWT_SYNC_TOKEN", "").strip()

REPO_ROOT = Path(__file__).resolve().parent
DATA_DIR = REPO_ROOT / "data"
OUTPUT_INDEX_FILE = REPO_ROOT / "decks_index.js"
SKIP_FILENAMES = {"list.json", "decks_index.json", "index.json"}
LIST_CONTAINER_KEYS = ("cards", "items", "words", "data", "flashcards")
ESCAPED_NEWLINE_RE = re.compile(r"\\r\\n|\\r|\\n")
INDEX_KEY_RE = re.compile(r"^(?:idx|i|row|c)[_:#](\d+)$|^#(\d+)$", re.IGNORECASE)
NATURAL_SPLIT_RE = re.compile(r"(\d+)")


def normalize_text(value: Any) -> str:
    if value is None:
        return ""
    text = str(value)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = ESCAPED_NEWLINE_RE.sub("\n", text)
    text = unicodedata.normalize("NFC", text)
    lines = [line.rstrip() for line in text.split("\n")]
    return "\n".join(lines).strip()


def normalize_key_text(value: Any) -> str:
    text = normalize_text(value).lower()
    return re.sub(r"\s+", " ", text).strip()


def natural_sort_key(value: str) -> List[Any]:
    parts = NATURAL_SPLIT_RE.split(unicodedata.normalize("NFC", value).lower())
    return [int(p) if p.isdigit() else p for p in parts]


def to_unix_sec(value: Any) -> int:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return 0
    if num <= 0:
        return 0
    if num >= 1e12:
        return int(num // 1000)
    return int(num)


def http_get_json(url: str, params: Dict[str, str], timeout: int = 30) -> Dict[str, Any]:
    clean_params = {k: v for k, v in params.items() if v != ""}
    full_url = f"{url}?{urllib.parse.urlencode(clean_params)}"
    req = urllib.request.Request(
        full_url,
        method="GET",
        headers={
            "Accept": "application/json",
            "User-Agent": "KnowtSyncPython/2.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Phản hồi GET từ Apps Script không phải JSON object")
    return data


def http_post_json(url: str, payload: Dict[str, Any], timeout: int = 35) -> Dict[str, Any]:
    body_dict = dict(payload)
    if SYNC_TOKEN:
        body_dict["token"] = SYNC_TOKEN
    raw_bytes = json.dumps(body_dict, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=raw_bytes,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
            "User-Agent": "KnowtSyncPython/2.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Phản hồi POST từ Apps Script không phải JSON object")
    return data


def fetch_pending_edits(sync_url: str) -> List[Dict[str, Any]]:
    if not sync_url:
        return []
    params = {"action": "get_edits", "status": "pending"}
    if SYNC_TOKEN:
        params["token"] = SYNC_TOKEN
    res = http_get_json(sync_url, params)
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or "get_edits trả về ok=false")
    edits = res.get("edits")
    if not isinstance(edits, list):
        return []
    return [item for item in edits if isinstance(item, dict)]


def mark_edits_applied(sync_url: str, applied_items: List[Dict[str, Any]]) -> int:
    if not sync_url or not applied_items:
        return 0
    payload = {"action": "mark_applied", "items": applied_items}
    res = http_post_json(sync_url, payload)
    if not res.get("ok"):
        raise RuntimeError(res.get("error") or "mark_applied trả về ok=false")
    return int(res.get("appliedCount", 0))


def collect_deck_files(data_dir: Path) -> List[Path]:
    if not data_dir.exists():
        return []
    files: List[Path] = []
    for path in data_dir.rglob("*.json"):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(data_dir).parts
        if any(part.startswith(".") or part.startswith("_") for part in rel_parts):
            continue
        if path.name.lower() in SKIP_FILENAMES:
            continue
        files.append(path)
    files.sort(key=lambda p: natural_sort_key(p.relative_to(data_dir).as_posix()))
    return files


def build_deck_lookup(deck_files: List[Path], data_dir: Path) -> Dict[str, Path]:
    lookup: Dict[str, Path] = {}
    stem_counts: Dict[str, int] = {}

    for path in deck_files:
        stem_lower = path.stem.lower()
        stem_counts[stem_lower] = stem_counts.get(stem_lower, 0) + 1

    for path in deck_files:
        rel_posix = path.relative_to(data_dir).as_posix()
        rel_no_ext = rel_posix[:-5] if rel_posix.lower().endswith(".json") else rel_posix
        data_posix = f"data/{rel_posix}"
        data_no_ext = f"data/{rel_no_ext}"

        for variant in (rel_posix, rel_no_ext, data_posix, data_no_ext):
            lookup[variant] = path
            lookup[variant.lower()] = path

        stem_lower = path.stem.lower()
        if stem_counts.get(stem_lower, 0) == 1:
            lookup[path.stem] = path
            lookup[stem_lower] = path

    return lookup


def read_deck_json(file_path: Path) -> Tuple[Any, Optional[List[Any]], str, Optional[str]]:
    raw_text = file_path.read_text(encoding="utf-8-sig")
    raw_data = json.loads(raw_text)
    if isinstance(raw_data, list):
        return raw_data, raw_data, "list", None
    if isinstance(raw_data, dict):
        for key in LIST_CONTAINER_KEYS:
            if isinstance(raw_data.get(key), list):
                return raw_data, raw_data[key], "dict", key
    return raw_data, None, "unknown", None


def write_text_atomic(target_path: Path, content: str) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target_path.name}.",
        suffix=".tmp",
        dir=str(target_path.parent),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        os.replace(tmp_name, target_path)
    except Exception:
        if os.path.exists(tmp_name):
            os.remove(tmp_name)
        raise


def detect_card_schema(card: Any) -> str:
    if isinstance(card, list):
        return "pair_list"
    if not isinstance(card, dict):
        return "unknown"
    if "hira_kata" in card:
        return "hira_kata_kanji"
    if "front" in card or "back" in card:
        return "front_back"
    if "term" in card or "definition" in card:
        return "term_def"
    if "word" in card or "meaning" in card:
        return "word_meaning"
    if "question" in card or "answer" in card:
        return "question_answer"
    if "q" in card or "a" in card:
        return "q_a"
    return "unknown"


def extract_card_raw_front_back(card: Any, schema: str) -> Tuple[str, str]:
    if schema == "pair_list":
        front = "" if len(card) < 1 or card[0] is None else str(card[0])
        back = "" if len(card) < 2 or card[1] is None else str(card[1])
        return front, back
    if not isinstance(card, dict):
        return "", ""
    if schema == "hira_kata_kanji":
        hira = "" if card.get("hira_kata") is None else str(card.get("hira_kata"))
        kanji = "" if card.get("kanji") is None else str(card.get("kanji"))
        front = f"{hira}\n{kanji}" if kanji.strip() else hira
        back_val = card.get("meaning")
        if back_val is None:
            back_val = card.get("definition", card.get("back", ""))
        return front, "" if back_val is None else str(back_val)
    if schema == "front_back":
        return str(card.get("front") or ""), str(card.get("back") or "")
    if schema == "term_def":
        return str(card.get("term") or ""), str(card.get("definition") or "")
    if schema == "word_meaning":
        return str(card.get("word") or ""), str(card.get("meaning") or "")
    if schema == "question_answer":
        return str(card.get("question") or ""), str(card.get("answer") or "")
    if schema == "q_a":
        return str(card.get("q") or ""), str(card.get("a") or "")
    return "", ""


def apply_front_back_to_card(
    card: Any,
    new_front: str,
    new_back: str,
    schema: str,
) -> bool:
    raw_front, raw_back = extract_card_raw_front_back(card, schema)
    norm_cur_front = normalize_text(raw_front)
    norm_cur_back = normalize_text(raw_back)
    raw_needs_write = (raw_front != new_front) or (raw_back != new_back)
    value_changed = (norm_cur_front != new_front) or (norm_cur_back != new_back)

    if not raw_needs_write and not value_changed:
        return False

    if schema == "pair_list":
        while len(card) < 2:
            card.append("")
        card[0] = new_front
        card[1] = new_back
        return True

    if not isinstance(card, dict):
        return False

    if schema == "hira_kata_kanji":
        if "\n" in new_front:
            hira_part, kanji_part = new_front.split("\n", 1)
            card["hira_kata"] = hira_part.strip()
            card["kanji"] = kanji_part.strip()
        else:
            card["hira_kata"] = new_front
            if "kanji" in card:
                card["kanji"] = ""
        if "meaning" in card:
            card["meaning"] = new_back
        elif "definition" in card:
            card["definition"] = new_back
        elif "back" in card:
            card["back"] = new_back
        else:
            card["meaning"] = new_back
        return True

    field_map = {
        "front_back": ("front", "back"),
        "term_def": ("term", "definition"),
        "word_meaning": ("word", "meaning"),
        "question_answer": ("question", "answer"),
        "q_a": ("q", "a"),
    }
    if schema in field_map:
        f_key, b_key = field_map[schema]
        card[f_key] = new_front
        card[b_key] = new_back
        return True

    return False


def find_card_index(cards: List[Any], card_key: str) -> Optional[int]:
    key_str = str(card_key or "").strip()
    if not key_str:
        return None
    norm_target = normalize_key_text(key_str)

    # 1. Khớp theo id / key / card_key tường minh
    for idx, card in enumerate(cards):
        if isinstance(card, dict):
            for id_field in ("id", "key", "card_key"):
                val = card.get(id_field)
                if val is not None and str(val).strip() == key_str:
                    return idx

    # 2. Khớp theo tiền tố chỉ số (idx:0, i:0, row:0, c_0, #0)
    m = INDEX_KEY_RE.match(key_str)
    if m:
        parsed_idx = int(m.group(1) or m.group(2))
        if 0 <= parsed_idx < len(cards):
            return parsed_idx

    # 3. Khớp theo nội dung mặt trước (full front hoặc riêng hira_kata)
    for idx, card in enumerate(cards):
        schema = detect_card_schema(card)
        raw_front, _ = extract_card_raw_front_back(card, schema)
        if normalize_key_text(raw_front) == norm_target:
            return idx
        if schema == "hira_kata_kanji" and isinstance(card, dict):
            hira = normalize_key_text(card.get("hira_kata"))
            kanji = normalize_key_text(card.get("kanji"))
            if hira and hira == norm_target:
                return idx
            if hira and kanji and f"{hira} {kanji}" == norm_target:
                return idx
            if hira and kanji and f"{hira} ({kanji})" == norm_target:
                return idx

    # 4. Khớp theo cặp ghép front||back hoặc front::back
    if "||" in key_str or "::" in key_str:
        sep = "||" if "||" in key_str else "::"
        f_part, b_part = key_str.split(sep, 1)
        f_norm = normalize_key_text(f_part)
        b_norm = normalize_key_text(b_part)
        for idx, card in enumerate(cards):
            schema = detect_card_schema(card)
            raw_front, raw_back = extract_card_raw_front_back(card, schema)
            if normalize_key_text(raw_front) == f_norm and normalize_key_text(raw_back) == b_norm:
                return idx

    # 5. Khớp chỉ số thuần số (chỉ dùng khi không khớp id/từ vựng ở trên)
    if key_str.isdigit():
        parsed_idx = int(key_str)
        if 0 <= parsed_idx < len(cards):
            return parsed_idx

    return None


def resolve_deck_path(deck_id: str, lookup: Dict[str, Path]) -> Optional[Path]:
    cleaned = str(deck_id or "").strip().replace("\\", "/")
    if not cleaned:
        return None
    if cleaned in lookup:
        return lookup[cleaned]
    cleaned_lower = cleaned.lower()
    if cleaned_lower in lookup:
        return lookup[cleaned_lower]
    no_leading = cleaned_lower.lstrip("./")
    if no_leading in lookup:
        return lookup[no_leading]
    return None


def apply_word_edits(
    edits: List[Dict[str, Any]],
    deck_files: List[Path],
    data_dir: Path,
    dry_run: bool = False,
) -> Tuple[List[Dict[str, Any]], Set[Path], int, int]:
    if not edits:
        return [], set(), 0, 0

    lookup = build_deck_lookup(deck_files, data_dir)
    edits_by_file: Dict[Path, List[Dict[str, Any]]] = {}
    skipped = 0

    for edit in edits:
        deck_id = str(edit.get("deck_id") or "").strip()
        card_key = str(edit.get("card_key") or "").strip()
        if not deck_id or not card_key:
            skipped += 1
            continue
        target = resolve_deck_path(deck_id, lookup)
        if target is None:
            print(f"[Cảnh báo] Không tìm thấy deck_id='{deck_id}' cho card_key='{card_key}'")
            skipped += 1
            continue
        edits_by_file.setdefault(target, []).append(edit)

    applied_items: List[Dict[str, Any]] = []
    touched_files: Set[Path] = set()
    updated_cards = 0

    for file_path, file_edits in edits_by_file.items():
        try:
            raw_data, cards, container_type, _ = read_deck_json(file_path)
        except Exception as exc:
            print(f"[Lỗi đọc JSON] {file_path}: {exc}")
            skipped += len(file_edits)
            continue

        if cards is None or container_type == "unknown":
            print(f"[Cảnh báo] Cấu trúc JSON không hỗ trợ sửa tự động: {file_path}")
            skipped += len(file_edits)
            continue

        file_changed = False
        file_edits.sort(key=lambda e: to_unix_sec(e.get("updated_at")))

        for edit in file_edits:
            deck_id = str(edit.get("deck_id") or "").strip()
            card_key = str(edit.get("card_key") or "").strip()
            updated_at = to_unix_sec(edit.get("updated_at"))
            new_front = normalize_text(edit.get("front", ""))
            new_back = normalize_text(edit.get("back", ""))

            idx = find_card_index(cards, card_key)
            if idx is None:
                print(
                    f"[Cảnh báo] Không tìm thấy thẻ '{card_key}' trong {file_path.name}"
                )
                skipped += 1
                continue

            card = cards[idx]
            schema = detect_card_schema(card)
            if schema == "unknown":
                print(f"[Cảnh báo] Không nhận diện được cấu trúc thẻ '{card_key}'")
                skipped += 1
                continue

            changed = apply_front_back_to_card(card, new_front, new_back, schema)
            if changed:
                file_changed = True
                updated_cards += 1
                print(
                    f"[Sửa] {file_path.relative_to(data_dir).as_posix()} | {card_key}"
                )
            else:
                print(
                    f"[Đã khớp sẵn] {file_path.relative_to(data_dir).as_posix()} | {card_key}"
                )

            applied_items.append(
                {
                    "deck_id": deck_id,
                    "card_key": card_key,
                    "updated_at": updated_at,
                }
            )

        if file_changed:
            touched_files.add(file_path)
            if not dry_run:
                serialized = json.dumps(raw_data, ensure_ascii=False, indent=2) + "\n"
                write_text_atomic(file_path, serialized)

    return applied_items, touched_files, updated_cards, skipped


def get_git_timestamps(
    repo_root: Path,
    data_dir: Path,
    touched_files: Set[Path],
) -> Dict[str, int]:
    timestamps: Dict[str, int] = {}
    dirty_paths: Set[str] = set()
    rel_data = data_dir.relative_to(repo_root).as_posix()

    try:
        log_proc = subprocess.run(
            [
                "git",
                "-c",
                "core.quotepath=false",
                "log",
                "--format=__TS__%ct",
                "--name-only",
                "--",
                rel_data,
            ],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if log_proc.returncode == 0:
            current_ts = 0
            for raw_line in log_proc.stdout.splitlines():
                line = raw_line.strip()
                if not line:
                    continue
                if line.startswith("__TS__"):
                    try:
                        current_ts = int(line[6:])
                    except ValueError:
                        current_ts = 0
                elif current_ts > 0 and line.endswith(".json"):
                    posix = line.replace("\\", "/")
                    if posix not in timestamps:
                        timestamps[posix] = current_ts

        status_proc = subprocess.run(
            [
                "git",
                "-c",
                "core.quotepath=false",
                "status",
                "--porcelain",
                "--",
                rel_data,
            ],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if status_proc.returncode == 0:
            for raw_line in status_proc.stdout.splitlines():
                if len(raw_line) < 4:
                    continue
                path_part = raw_line[3:].strip()
                if " -> " in path_part:
                    path_part = path_part.split(" -> ", 1)[1].strip()
                path_part = path_part.strip('"').replace("\\", "/")
                if path_part.endswith(".json"):
                    dirty_paths.add(path_part)
    except FileNotFoundError:
        pass

    touched_rel = {p.relative_to(repo_root).as_posix() for p in touched_files}
    dirty_paths.update(touched_rel)

    now_sec = int(time.time())
    for json_file in collect_deck_files(data_dir):
        repo_rel = json_file.relative_to(repo_root).as_posix()
        git_ts = timestamps.get(repo_rel, 0)
        file_mtime = int(json_file.stat().st_mtime)
        if repo_rel in dirty_paths:
            timestamps[repo_rel] = max(git_ts, file_mtime, now_sec if repo_rel in touched_rel else 0)
        elif git_ts <= 0:
            timestamps[repo_rel] = file_mtime

    return timestamps


def clean_deck_title(file_path: Path, raw_data: Any) -> str:
    if isinstance(raw_data, dict):
        for field in ("title", "name", "deckName", "label"):
            val = raw_data.get(field)
            if isinstance(val, str) and val.strip():
                return normalize_text(val)
    return normalize_text(file_path.stem.replace("_", " "))


def build_decks_index(
    repo_root: Path,
    data_dir: Path,
    output_file: Path,
    touched_files: Set[Path],
    dry_run: bool = False,
) -> Dict[str, Any]:
    deck_files = collect_deck_files(data_dir)
    ts_map = get_git_timestamps(repo_root, data_dir, touched_files)
    decks_meta: List[Dict[str, Any]] = []

    for json_file in deck_files:
        try:
            raw_bytes = json_file.read_bytes()
            raw_data, cards, _, _ = read_deck_json(json_file)
        except Exception as exc:
            print(f"[Bỏ qua file lỗi JSON] {json_file}: {exc}")
            continue

        rel_in_data = json_file.relative_to(data_dir).as_posix()
        rel_in_repo = json_file.relative_to(repo_root).as_posix()
        deck_id = rel_in_data[:-5] if rel_in_data.lower().endswith(".json") else rel_in_data
        folder = json_file.parent.relative_to(data_dir).as_posix()
        if folder == ".":
            folder = ""

        updated_at = ts_map.get(rel_in_repo, int(json_file.stat().st_mtime))
        short_hash = hashlib.sha1(raw_bytes).hexdigest()[:8]
        title = clean_deck_title(json_file, raw_data)
        card_count = len(cards) if isinstance(cards, list) else 0

        decks_meta.append(
            {
                "id": deck_id,
                "name": title,
                "title": title,
                "folder": folder,
                "path": rel_in_repo,
                "relPath": rel_in_data,
                "file": rel_in_data,
                "count": card_count,
                "updatedAt": updated_at,
                "hash": short_hash,
                "version": f"{updated_at}-{short_hash}",
            }
        )

    decks_meta.sort(
        key=lambda d: (
            natural_sort_key(d["folder"]),
            natural_sort_key(d["name"]),
            natural_sort_key(d["id"]),
        )
    )

    generated_at = int(time.time())
    iso_time = datetime.fromtimestamp(generated_at, tz=timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )
    payload: Dict[str, Any] = {
        "generatedAt": generated_at,
        "generatedAtIso": iso_time,
        "syncUrl": SYNC_URL,
        "totalDecks": len(decks_meta),
        "decks": decks_meta,
    }

    js_content = (
        "// File tự động sinh bởi code_python_tudongcapnhat_baihoc.py\n"
        f"window.DECK_INDEX = {json.dumps(payload, ensure_ascii=False, indent=2)};\n"
        "window.DECKS_INDEX = window.DECK_INDEX;\n"
    )
    if not dry_run:
        write_text_atomic(output_file, js_content)
    return payload


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Kéo WORD_EDITS từ Google Sheets và tạo lại decks_index.js"
    )
    parser.add_argument(
        "--no-sync",
        action="store_true",
        help="Bỏ qua bước kéo WORD_EDITS, chỉ tạo lại decks_index.js",
    )
    parser.add_argument(
        "--no-mark",
        action="store_true",
        help="Áp dụng sửa vào JSON cục bộ nhưng không gọi mark_applied",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Chạy thử, không ghi file JSON/JS và không gọi mark_applied",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not DATA_DIR.exists():
        print(f"[Lỗi] Không tìm thấy thư mục dữ liệu: {DATA_DIR}")
        return 1

    deck_files = collect_deck_files(DATA_DIR)
    touched_files: Set[Path] = set()

    if not args.no_sync and SYNC_URL:
        try:
            print("1) Đang kéo WORD_EDITS chờ xử lý từ Google Sheets...")
            pending = fetch_pending_edits(SYNC_URL)
            print(f"   Tìm thấy {len(pending)} bản sửa pending.")
            if pending:
                applied_items, touched_files, updated_cards, skipped = apply_word_edits(
                    pending,
                    deck_files,
                    DATA_DIR,
                    dry_run=args.dry_run,
                )
                print(
                    f"   Kết quả: cập nhật {updated_cards} thẻ, "
                    f"chốt applied {len(applied_items)}, bỏ qua {skipped}."
                )
                if applied_items and not args.no_mark and not args.dry_run:
                    marked = mark_edits_applied(SYNC_URL, applied_items)
                    print(f"   Đã đánh dấu applied trên Google Sheets: {marked} dòng.")
        except (urllib.error.URLError, TimeoutError, RuntimeError, ValueError) as exc:
            print(f"[Cảnh báo đồng bộ] Bỏ qua bước WORD_EDITS và vẫn tạo chỉ mục: {exc}")
    else:
        print("1) Bỏ qua bước đồng bộ WORD_EDITS (--no-sync hoặc thiếu SYNC_URL).")

    print("2) Đang tạo lại decks_index.js...")
    payload = build_decks_index(
        REPO_ROOT,
        DATA_DIR,
        OUTPUT_INDEX_FILE,
        touched_files,
        dry_run=args.dry_run,
    )
    tag = " (dry-run, chưa ghi file)" if args.dry_run else ""
    print(
        f"   Hoàn tất{tag}: {payload['totalDecks']} bài học, "
        f"generatedAt={payload['generatedAt']}."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
