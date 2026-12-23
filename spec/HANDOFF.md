# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：v0.6.0 已在官方目錄，等使用者做 nas 驗收
- 內容：配合 plugin 規格 0.9，加上連線的限制（`decisions/0005`，`decisions/0004` 最後一段）。
- 驗證過：74 項測試全過；SDK 的 `check --secrets`（假伺服器）沒有 ✗；用 SDK 的預覽做過新增、修改、刪除。
- nas 的 Jarvis 已經支援規格 0.9（Jarvis 的 session 2026-12-23 在 nas 上確認）。

## 下次第一件事
- 驗收時有網域被擋的話，把「已安裝」列出的網域和畫面上的訊息一起轉給 Jarvis 的 session。
- 請使用者照 `spec/nas-acceptance.md` 第 0 段的順序驗收。0.6.0 新加的是 E4。手冊寫成 0.5.4 和 0.6.0 一起驗收，這一點使用者還沒確認。
- 做完 E3.18 後，請 Jarvis 的 session 從 nas 讀 `calendar.month`、`calendar.event`、`calendar.form` 的耗時。
- 結果整理進手冊的「紀錄」表，之後跑 `/wiki-sync-check`。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑是舊的：等使用者給新位置。
- CLAUDE.md 還寫著規格讀 Jarvis repo 的 `spec/plugin-spec.md`；現在 `.jarvis-sdk/docs/` 有同一份。要不要改由使用者決定。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」：plugin-spec §1 規定，PC 上其實在 `#/dev/plugins`。
- `rrule.js` 只支援常見規則，其他只顯示第一次；Windows 時區名稱當成顯示用的時區（`decisions/0003`「代價」）。
- 沒有背景計時器：同步由請求帶動（卡片每 300 秒一次），因為 nas 不常駐，帳號密碼也只在請求裡。
- iPhone 改的東西最慢約 5 分鐘才出現在 Jarvis，按「更新」馬上看到。
  暫存只在記憶體，容器重開後第一次要等（使用者 2026-11-28 同意，`decisions/0004`）。
- 5 秒內連按「更新」只查一次，畫面照常顯示「已重新讀取」（使用者要求不讓人知道被擋）。
- `calendar.timeline` 只給首頁用，和 `calendar.list` 分開是決定好的（`decisions/0005`）。
- `.jarvis-sdk/` 不進版控：SDK 還沒公開。
- 修了程式就要升版號、打新 tag（已上架的版本不能改）。

## 當前假設（未驗證）
- 真的 iCloud：`caldav.icloud.com` 照 `current-user-principal` → `calendar-home-set` 找得到行事曆，用到的主機都在 `*.icloud.com`（E3.5、E4.2）。不帶帳號問只回 `401`，沒有轉址。中國大陸的帳號可能用 `icloud.com.cn`，不在清單內。
- iCloud 對 `<C:expand>` 是忽略（送回 RRULE）還是拒絕，兩條路都寫了，但只對假伺服器測過（E3.5）。
- Google 的私人網址沒有轉到別的網域，並回 `ETag` 或 `Last-Modified`；沒有的話每 15 分鐘整份重抓（E3.10、E4.3）。
- Radicale 的 `getctag` 在 iPhone 改行程後會變（E2.6）。週期同步靠它決定重讀哪本；不變的話只有按「更新」讀得到。
- 記憶體用真的資料、經過代理時也夠用：nas 上只用假訂閱量過，尖峰 158 MB，上限 256 MB（E4.8）。

## 地雷
- `plugin.js` 的 `LIMIT_MS`（7 秒）不要放寬：啟動檢查會等 `setup`，超過 8 秒 plugin 啟動失敗。
- `ics_urls` 的值本身就是密碼：不要寫進錯誤訊息、檔名、`settings.json` 或任何回應。`feeds/` 只用網址的 sha256 當檔名。
- 行事曆的路徑含 Radicale 帳號：錯誤訊息只能寫最後一段（代號）。
