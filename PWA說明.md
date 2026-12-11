# 小程序（PWA）說明

這個分支把手冊做成可以「加到主畫面」的小程序：離線可用、音樂存到裝置、背景播放、鎖屏控制、有新版本時跳出「更新」提示。密碼門的運作方式沒有改。

## 新增的檔案

| 檔案 | 用途 |
| --- | --- |
| `pwa.js` | 頁面端：註冊 service worker、解鎖後重新掛上功能、預載音樂、鎖屏控制、左下角 ♪ 離線面板、更新提示 |
| `sw.js` | service worker：手冊先用快取秒開並在背景檢查新版；音樂有存就從裝置播放（可拖進度），沒存就直接串流 |
| `manifest.webmanifest`、`icons/` | 加到主畫面用的名稱與圖示 |
| `audio-manifest.json` | 音樂清單與大小（由 `tools/build-audio-manifest.py` 產生） |

## 重新產生 index.html 時（重要）

`index.html` 是你的加密工具產生的。工具的範本 `<head>` 裡一定要有這一行，不然重新產生後小程序功能會消失：

```html
<script src="pwa.js"></script>
```

下面幾行建議一起放（`pwa.js` 解鎖後也會自動補上）：

```html
<link rel="manifest" href="manifest.webmanifest">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="流氓">
```

## 更新流程

1. 重新產生 `index.html`，推上去。不需要再改 `?v=`。
2. 已經打開過的手機下次開啟時會先顯示舊版，背景發現新版後跳出「手冊有新版本 · 更新」，按下就換新版。
3. 有新增、刪除或改名音樂時，先跑 `python3 tools/build-audio-manifest.py` 再部署。

## 音樂怎麼存

- 播放過的音樂會在背景整首存到裝置；切到某一幕時，會預先存這一幕和下一幕用到的音樂（依 `#act10` → `#act11` 這種編號）。
- 左下角 ♪ 打開面板，可以「下載全部音樂」（只下載手冊裡真的有用到的檔案），也可以清除。
- `sw.js` 裡的 `AUDIO_CACHE` 名稱不要改，改了會清掉使用者已下載的音樂。

## 拖拉進度條

播放音樂時，`pwa.js` 會找到底部播放面板（有「淡出停止」「單曲循環」等按鈕的那塊），在音量滑桿那一列上方加一條進度條，顯示目前時間和總長度，可以拖曳跳到任何位置。短音效不會搶走進度條。找不到面板時，會在畫面底部顯示一條浮動進度條。如果之後改了面板按鈕的文字，這條進度條可能找不到面板，請一起調整 `pwa.js` 裡 `findPlayerPanel` 的關鍵字。

## 明亮 / 暗色切換

上方「設定」按鈕左邊會多一個「☾ 暗色 / ☀ 明亮」按鈕（♪ 面板裡也有），一鍵切換整頁色系，選擇記在這台裝置上；第一次依照手機系統的深色模式。因為配色寫在加密內容裡，暗色版是用「反轉亮度、保留色相」的濾鏡做的，圖片和影片會保持原色，按鈕上的彩色符號（例如 ⏸ 🔁）顏色會略有變化。暗色版時，各角色的淡底色（淡綠、淡橘、淡藍、淡黃）會自動調成看得出顏色的深色底，灰色小字也會調亮；頁面本身的底色和明亮版都不變。想要逐一設計的暗色配色，需要在手冊原始碼的 CSS 裡加一組 `html[data-lm-theme="dark"]` 的顏色，並把 `pwa.js` 裡的濾鏡規則拿掉。

## iPhone / iPad 注意

- 請用 Safari 打開，「分享 → 加入主畫面」，之後從主畫面圖示開啟。背景播放、鎖屏控制、長期保存都比較穩定；只在 Safari 分頁裡用，iOS 可能在一段時間沒開後清掉已存的音樂。
- 第一次一定要連網打開一次，之後才能離線用。
- 密碼存在 sessionStorage（原本就這樣），App 被完全關掉後要重新輸入密碼。
- 如果手冊的播放器是用 Web Audio（AudioContext）而不是 `<audio>`，iOS 鎖屏後可能會停，這部分要看手冊內部寫法。
