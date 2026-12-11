#!/usr/bin/env python3
"""重新產生 audio-manifest.json（音樂清單與檔案大小）。

在倉庫根目錄執行：python3 tools/build-audio-manifest.py
新增、刪除或改名「音樂」資料夾裡的檔案後跑一次，再一起部署。
小程序用這份清單顯示下載大小，並在找不到手冊內的音樂連結時，改為下載整個資料夾。
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AUDIO_DIR = "音樂"
EXTS = (".mp3", ".m4a", ".wav", ".aac", ".ogg", ".flac")


def main():
    folder = os.path.join(ROOT, AUDIO_DIR)
    files = []
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        if os.path.isfile(path) and name.lower().endswith(EXTS):
            files.append({"path": f"{AUDIO_DIR}/{name}", "bytes": os.path.getsize(path)})
    out = {"total": sum(f["bytes"] for f in files), "files": files}
    with open(os.path.join(ROOT, "audio-manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    print(f"{len(files)} files, {out['total'] / 1e6:.1f} MB -> audio-manifest.json", file=sys.stderr)


if __name__ == "__main__":
    main()
