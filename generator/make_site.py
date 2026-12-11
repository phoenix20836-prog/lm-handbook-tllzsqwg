#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""手冊網站打包：把 split_script.py 產生好的劇本資料夾，打包成像《流氓》一樣的手機 App 網站。

流程（詳見 使用說明.md）：
    1. python3 劇本拆解/split_script.py 新劇本.docx        → 產生 <劇本名>/index.html、設定.json、音樂/
    2.（建議）python3 劇本拆解/prepare_site_audio.py ...    → 站台用的音樂副本
    3. export HANDBOOK_SITE_PASSWORD='密碼'
       python3 make_site.py <劇本名資料夾>                    → 這支：加密碼門＋離線/背景播放/接歌/防誤觸返回/明暗切換
                                                             寫到 <劇本名資料夾>/網站/（每本劇本一個獨立資料夾、一個網站）

這支不改 split_script.py 的任何產出，也不改劇本資料夾裡原有的檔案，只寫網站資料夾。
密碼只從環境變數讀（預設 HANDBOOK_SITE_PASSWORD），不會寫進任何檔案。
加密直接用劇本拆解裡的 encrypt_page.py（和現在流氓網站同一套密碼門）。

可選的 網站.json（放在劇本資料夾）：
{
  "代號": "dayan",            小寫英文，用來區分各本的快取和記住的密碼（流氓是 lm）
  "App名稱": "大眼",          手機桌面圖示下的名字
  "圖示字": "眼",             圖示上的字（預設 App名稱 第一個字）
  "接歌": [ {"播完檔名": "03\\\\.", "接按鈕": "Me And The Devil"} ]   某首播完立刻接下一首（寫法同 PWA說明.md）
}
"""
import argparse
import datetime
import importlib.util
import json
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
AUDIO_RE = re.compile(r'\.(mp3|m4a|wav|aac|ogg|flac)$', re.I)


def find_tools(book, given):
    cands = [given] if given else []
    cands += [os.environ.get('HANDBOOK_TOOLS'), os.path.join(book, '_generator'),
              os.path.join(os.path.dirname(os.path.abspath(book)), '劇本拆解')]
    for c in cands:
        if c and os.path.isfile(os.path.join(c, 'encrypt_page.py')):
            return c
    raise SystemExit('找不到 encrypt_page.py。請用 --tools 指到「劇本拆解」資料夾（放 split_script.py 的那個）。')


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def js_regex(s):
    return '/' + s.replace('/', '\\/') + '/i'


def build_pwa_js(site):
    with open(os.path.join(REPO, 'pwa.js'), encoding='utf-8') as f:
        s = f.read()
    chains = []
    for c in site.get('接歌', []):
        frm = [k + ': ' + js_regex(c[n]) for k, n in (('file', '播完檔名'), ('title', '播完曲名')) if c.get(n)]
        to = [k + ': ' + js_regex(c[n]) for k, n in (('button', '接按鈕'), ('file', '接檔名')) if c.get(n)]
        if not frm or not to:
            raise SystemExit('網站.json 的「接歌」每一條都要有 播完檔名/播完曲名 其中之一，和 接按鈕/接檔名 其中之一')
        chains.append('\n    { from: { %s }, to: { %s } }' % (', '.join(frm), ', '.join(to)))
    new, n = re.subn(r'/\* CHAINS:BEGIN \*/\[.*?\]/\* CHAINS:END \*/',
                     lambda m: '/* CHAINS:BEGIN */[' + ','.join(chains) + ('\n  ' if chains else '') + ']/* CHAINS:END */',
                     s, flags=re.S)
    if n != 1:
        raise SystemExit('pwa.js 裡找不到 CHAINS:BEGIN/END 記號')
    droom = site.get('小黑屋欄', True)
    if not isinstance(droom, bool):
        raise SystemExit('網站.json 的「小黑屋欄」只能寫 true 或 false')
    new, n = re.subn(r'/\* DROOM:BEGIN \*/(true|false)/\* DROOM:END \*/',
                     '/* DROOM:BEGIN */%s/* DROOM:END */' % ('true' if droom else 'false'), new)
    if n != 1:
        raise SystemExit('pwa.js 裡找不到 DROOM:BEGIN/END 記號')
    new = new.replace("var APP_TITLE = '流氓';", 'var APP_TITLE = %s;' % json.dumps(site['App名稱'], ensure_ascii=False))
    if site['代號'] != 'lm':
        new = new.replace("'lm-audio-v1'", "'%s-audio-v1'" % site['代號'])
        new = new.replace("'lm-handbook.theme'", "'%s-handbook.theme'" % site['代號'])
    return new


def build_sw_js(site):
    with open(os.path.join(REPO, 'sw.js'), encoding='utf-8') as f:
        s = f.read()
    if site['代號'] != 'lm':
        s = s.replace("'lm-", "'%s-" % site['代號'])
    return s


PWA_HEAD = ('<link rel="manifest" href="manifest.webmanifest">\n'
            '<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">\n'
            '<meta name="apple-mobile-web-app-capable" content="yes">\n'
            '<meta name="mobile-web-app-capable" content="yes">\n'
            '<meta name="apple-mobile-web-app-title" content="%s">\n'
            '<script src="pwa.js"></script>\n')


def add_pwa_head(page, app_name):
    import html
    head = PWA_HEAD % html.escape(app_name)
    m = re.search(r'</title>\s*', page)
    if not m:
        raise SystemExit('頁面裡找不到 <title>')
    return page[:m.end()] + head + page[m.end():]


def make_icons(site, out):
    icons = os.path.join(out, 'icons')
    os.makedirs(icons, exist_ok=True)
    glyph = site.get('圖示字') or site['App名稱'][:1]
    font = None
    for cand in (site.get('圖示字型'), '/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Medium.ttc',
                 '/Library/Fonts/Arial Unicode.ttf', 'C:/Windows/Fonts/msjh.ttc',
                 '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc'):
        if cand and os.path.exists(cand):
            font = cand
            break
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        Image = None
    if Image is None or font is None or site['代號'] == 'lm':
        for name in os.listdir(os.path.join(REPO, 'icons')):
            shutil.copy(os.path.join(REPO, 'icons', name), os.path.join(icons, name))
        return '圖示沿用流氓的' if site['代號'] != 'lm' else '圖示用流氓的'
    for name, size, pad in (('icon-192.png', 192, .18), ('icon-512.png', 512, .18),
                            ('icon-maskable-512.png', 512, .3), ('apple-touch-icon.png', 180, .16)):
        img = Image.new('RGB', (size, size), '#120f0c')
        d = ImageDraw.Draw(img)
        f = ImageFont.truetype(font, int(size * (1 - 2 * pad)))
        box = d.textbbox((0, 0), glyph, font=f)
        d.text(((size - (box[2] - box[0])) / 2 - box[0], (size - (box[3] - box[1])) / 2 - box[1]), glyph, font=f, fill='#d7b07a')
        img.save(os.path.join(icons, name))
    return '圖示用「%s」字產生' % glyph


def main(argv=None):
    ap = argparse.ArgumentParser(description='把 split_script.py 的成品打包成手機 App 網站（GitHub Pages 用）')
    ap.add_argument('book', help='劇本資料夾（裡面有 split_script.py 產生的 index.html、設定.json）')
    ap.add_argument('out', nargs='?', help='網站資料夾（預設：劇本資料夾裡的 網站/；建議每本一個 GitHub repo，就把這個資料夾當 repo 根目錄）')
    ap.add_argument('--tools', help='劇本拆解資料夾（放 encrypt_page.py 的地方）')
    ap.add_argument('--music-from', help='音樂從這裡複製（預設用劇本資料夾的 音樂/；建議先用 prepare_site_audio.py 轉好站台副本）')
    ap.add_argument('--no-music', action='store_true', help='不複製音樂（音樂另外上傳時用）')
    ap.add_argument('--password-env', default='HANDBOOK_SITE_PASSWORD', help='密碼放在哪個環境變數（預設 HANDBOOK_SITE_PASSWORD）')
    ap.add_argument('--no-password', action='store_true', help='不加密碼門，只給自己電腦預覽，不要上傳')
    args = ap.parse_args(argv)

    book = os.path.abspath(args.book)
    page_path = os.path.join(book, 'index.html')
    if not os.path.isfile(page_path):
        raise SystemExit('劇本資料夾裡沒有 index.html，請先跑 split_script.py')
    with open(page_path, encoding='utf-8') as f:
        inner = f.read()
    cfg = {}
    if os.path.isfile(os.path.join(book, '設定.json')):
        with open(os.path.join(book, '設定.json'), encoding='utf-8') as f:
            cfg = json.load(f)
    site = {}
    if os.path.isfile(os.path.join(book, '網站.json')):
        with open(os.path.join(book, '網站.json'), encoding='utf-8') as f:
            site = json.load(f)
    title = re.sub(r'組織者手冊$|手冊$', '', cfg.get('標題') or os.path.basename(book)) or os.path.basename(book)
    site.setdefault('代號', 'book')
    site.setdefault('App名稱', title)
    if not re.fullmatch(r'[a-z][a-z0-9]{0,15}', site['代號']):
        raise SystemExit('網站.json 的「代號」只能用小寫英文字母和數字，例如 "dayan"')
    out = os.path.abspath(args.out or os.path.join(book, '網站'))
    os.makedirs(out, exist_ok=True)
    if out == book:
        raise SystemExit('網站資料夾不能和劇本資料夾相同')

    # 1. index.html（密碼門＋加密內容），用劇本拆解的 encrypt_page.py
    tz = datetime.timezone(datetime.timedelta(hours=8))
    build = datetime.datetime.now(tz).strftime('%Y%m%d%H%M%S')
    ver = re.search(r'name="handbook-version" content="([^"]+)"', inner)
    if args.no_password:
        page = add_pwa_head(inner, site['App名稱'])
        gate_note = '未加密（只給自己預覽，不要上傳）'
    else:
        pw = os.environ.get(args.password_env)
        if not pw:
            raise SystemExit('請先設定環境變數 %s（手冊密碼）。密碼不會被寫進任何檔案。' % args.password_env)
        tools = find_tools(book, args.tools)
        enc = load_module(os.path.join(tools, 'encrypt_page.py'), 'encrypt_page')
        storage = 'lm-handbook.pass' if site['代號'] == 'lm' else site['代號'] + '-handbook.pass'
        page = enc.build_gate(inner.encode('utf-8'), pw, site['App名稱'], storage, build=build)
        page = add_pwa_head(page, site['App名稱'])
        gate_note = '已加密（%s 的 encrypt_page.py）' % tools
    with open(os.path.join(out, 'index.html'), 'w', encoding='utf-8') as f:
        f.write(page)
    with open(os.path.join(out, 'version.json'), 'w', encoding='utf-8') as f:
        f.write(json.dumps({'build': build, 'ver': ver.group(1) if ver else ''}, ensure_ascii=False) + '\n')

    # 2. App 外殼：pwa.js（離線、背景播放、接歌、防誤觸返回、明暗切換）、sw.js、manifest、圖示
    with open(os.path.join(out, 'pwa.js'), 'w', encoding='utf-8') as f:
        f.write(build_pwa_js(site))
    with open(os.path.join(out, 'sw.js'), 'w', encoding='utf-8') as f:
        f.write(build_sw_js(site))
    manifest = {
        'id': './', 'name': site['App名稱'] + ' 手冊', 'short_name': site['App名稱'], 'lang': 'zh-Hant',
        'start_url': './', 'scope': './', 'display': 'standalone', 'orientation': 'any',
        'background_color': '#120f0c', 'theme_color': '#120f0c',
        'icons': [
            {'src': 'icons/icon-192.png', 'sizes': '192x192', 'type': 'image/png', 'purpose': 'any'},
            {'src': 'icons/icon-512.png', 'sizes': '512x512', 'type': 'image/png', 'purpose': 'any'},
            {'src': 'icons/icon-maskable-512.png', 'sizes': '512x512', 'type': 'image/png', 'purpose': 'maskable'},
        ],
    }
    with open(os.path.join(out, 'manifest.webmanifest'), 'w', encoding='utf-8') as f:
        f.write(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    icon_note = make_icons(site, out)

    # 3. 音樂與離線清單
    music_out = os.path.join(out, '音樂')
    src_music = args.music_from or os.path.join(book, '音樂')
    copied = 0
    if not args.no_music and os.path.isdir(src_music) and os.path.abspath(src_music) != music_out:
        os.makedirs(music_out, exist_ok=True)
        for name in sorted(os.listdir(src_music)):
            p = os.path.join(src_music, name)
            if os.path.isfile(p) and AUDIO_RE.search(name):
                shutil.copy2(p, os.path.join(music_out, name))
                copied += 1
    os.makedirs(os.path.join(out, 'tools'), exist_ok=True)
    shutil.copy(os.path.join(REPO, 'tools', 'build-audio-manifest.py'), os.path.join(out, 'tools', 'build-audio-manifest.py'))
    files = []
    if os.path.isdir(music_out):
        for name in sorted(os.listdir(music_out)):
            p = os.path.join(music_out, name)
            if os.path.isfile(p) and AUDIO_RE.search(name):
                files.append({'path': '音樂/' + name, 'bytes': os.path.getsize(p)})
    with open(os.path.join(out, 'audio-manifest.json'), 'w', encoding='utf-8') as f:
        f.write(json.dumps({'files': files}, ensure_ascii=False, indent=1) + '\n')
    with open(os.path.join(out, 'robots.txt'), 'w', encoding='utf-8') as f:
        f.write('User-agent: *\nDisallow: /\n')
    open(os.path.join(out, '.nojekyll'), 'w').close()
    if os.path.isfile(os.path.join(REPO, 'PWA說明.md')):
        shutil.copy(os.path.join(REPO, 'PWA說明.md'), os.path.join(out, 'PWA說明.md'))

    # 4. 檢查頁面用到的音樂檔都在
    used = set()
    import urllib.parse
    for m in re.finditer(r'data-f="音樂/([^"?]+)', inner):
        used.add(urllib.parse.unquote(m.group(1)))
    have = {os.path.basename(x['path']) for x in files}
    missing = sorted(used - have)
    print('完成：%s' % out)
    print('  %s；App名稱「%s」，代號 %s；%s' % (gate_note, site['App名稱'], site['代號'], icon_note))
    print('  音樂 %d 個檔（複製了 %d 個）；接歌 %d 條' % (len(files), copied, len(site.get('接歌', []))))
    if missing:
        print('  ⚠ 手冊用到但網站的 音樂/ 裡沒有：' + '、'.join(missing))
    return 0


if __name__ == '__main__':
    sys.exit(main())
