# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：v0.5.1 已完成，等 Jarvis 加進目錄後做 nas 驗收
0.5.1（`ics_urls` 改成一格一個的清單類型）已 tag，交給 `dashboard-2f` 核對後加進目錄（0.5.0 已在目錄）。nas 的 Jarvis 已升級到 `87ade7e`（StartedAt `2026-11-27T09:42:57Z`），calendar 目前是 0.4.2。

## 下次第一件事
請使用者照 `spec/nas-acceptance.md` 第 0 段的順序做：E2（直接更新到 0.5.1）→ E3.4 起 → F–H。市集頁沒看到 0.5.0 就等幾分鐘再重新整理（raw 網址有快取）。
結果整理進手冊的「紀錄」表，Jarvis 的問題轉給當時開著的 Jarvis session（目前是 `dashboard-2f`）。之後跑 `/wiki-sync-check`。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」：plugin-spec §1 規定，PC 上其實在 `#/dev/plugins`。
- `rrule.js` 只支援常見規則，其他只顯示第一次；Windows 時區名稱當成顯示用的時區（`decisions/0003`「代價」）。
- 外部來源沒有背景計時器，只在請求時更新：nas 不常駐，帳號密碼也只在請求裡。
- 修了程式就要升版號、打新 tag（已上架的版本不能改）。

## 當前假設（未驗證）
- 真的 iCloud：`caldav.icloud.com` 照 `current-user-principal` → `calendar-home-set` 找得到行事曆，`fetch` 跟得過它的轉址（E3.5）。
- iCloud 對 `<C:expand>` 是忽略（送回 RRULE）還是拒絕，兩條路都寫了，但只對假伺服器測過（E3.5）。
- Google 的私人網址回 `ETag` 或 `Last-Modified`；沒有的話每 15 分鐘整份重抓（E3.10）。
- Radicale 的 `getctag` 在 iPhone 改行程後會變；展開的 `REPORT` 帶回的 `getetag` 和用 UID 找到的一樣（E2.3、E2.4、E2.6）。

## 地雷
- `ics_urls` 的值本身就是密碼：不要寫進錯誤訊息、檔名、`settings.json` 或任何回應。`feeds/` 只用網址的 sha256 當檔名。
