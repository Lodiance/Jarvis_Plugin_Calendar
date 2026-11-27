# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：v0.5.4 已 tag，等 Jarvis 加進目錄後做 nas 驗收
- 0.5.4（`decisions/0004`）：同步一次之後都讀暫存。
  - 每 5 分鐘或按「更新」才連線；連按的話，5 秒內只查一次。
  - 編輯表單從暫存打開。
- 已交給 `dashboard-2f` 核對。0.5.3 已在目錄（Jarvis_Plugin_Market `6b7d53e`）。
- nas 的 Jarvis 是 `5805d9a`（StartedAt `2026-11-27T16:38:45Z`）：
  - plugin 規格 0.6，月曆格子畫色點；
  - 會記錄每次工具呼叫的耗時（plugin 和主程式各一個數字）。

## 下次第一件事
- 0.5.4 進目錄後，請使用者照 `spec/nas-acceptance.md` 第 0 段的順序驗收。0.5.2 以後新加的是 E3.16–18。
- 做完 E3.18 後，請 `dashboard-2f` 從 nas 讀 `calendar.month`、`calendar.event`、`calendar.form` 的耗時，對照 0.5.4 的改法。
  - plugin 那段還慢的話，先看是不是第一次讀取。
  - 主程式那段慢的話，交給 Jarvis。
- 結果整理進手冊的「紀錄」表，之後跑 `/wiki-sync-check`。
- Jarvis 之後可能會請 plugin 給每個工具一句短說明（更新畫面用）。現在不用做。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」：plugin-spec §1 規定，PC 上其實在 `#/dev/plugins`。
- `rrule.js` 只支援常見規則，其他只顯示第一次；Windows 時區名稱當成顯示用的時區（`decisions/0003`「代價」）。
- 沒有背景計時器：同步由請求帶動（卡片每 300 秒一次），因為 nas 不常駐，帳號密碼也只在請求裡。
- iPhone 改的東西最慢約 5 分鐘才出現在 Jarvis，按「更新」馬上看到。
  暫存只在記憶體，容器重開後第一次要等（使用者 2026-11-28 同意，`decisions/0004`）。
- 5 秒內連按「更新」只查一次，畫面照常顯示「已重新讀取」（使用者要求不讓人知道被擋）。
- 規格 0.6 以前的主程式照樣裝得起來，但月曆旁邊沒有當天的清單。
- 修了程式就要升版號、打新 tag（已上架的版本不能改）。

## 當前假設（未驗證）
- 真的 iCloud：`caldav.icloud.com` 照 `current-user-principal` → `calendar-home-set` 找得到行事曆，`fetch` 跟得過它的轉址（E3.5）。
- iCloud 對 `<C:expand>` 是忽略（送回 RRULE）還是拒絕，兩條路都寫了，但只對假伺服器測過（E3.5）。
- Google 的私人網址回 `ETag` 或 `Last-Modified`；沒有的話每 15 分鐘整份重抓（E3.10）。
- Radicale 的 `getctag` 在 iPhone 改行程後會變（E2.6）。週期同步靠它決定重讀哪本；不變的話只有按「更新」讀得到。
- 彈窗慢主要是 plugin 加 Radicale 那段：Jarvis 在 PC 上量的主程式只有 6 ms，加上重畫 30–60 ms。nas 的數字還沒拿到（E3.18）。

## 地雷
- `ics_urls` 的值本身就是密碼：不要寫進錯誤訊息、檔名、`settings.json` 或任何回應。`feeds/` 只用網址的 sha256 當檔名。
