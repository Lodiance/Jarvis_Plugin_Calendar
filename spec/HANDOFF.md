# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：0.5.3 已 commit，還沒打 tag，等 Jarvis 把 plugin-spec 0.6 push 上去
- 0.5.3 改成規格 0.6：月曆用 `list: true`，換日子由主程式在瀏覽器裡做；每天帶「＋ 新增」「更新」；`calendar.sync` 帶 `refresh: true`。
- 欄位照 `dashboard-2f` 給的定案寫。PC 上的 Jarvis `plugin:check`：0 個錯誤，4 個警告和之前一樣。
- 0.5.2 已 tag。目錄的新項目 `dashboard-2f` 準備好了，等使用者同意 push。

## 下次第一件事
1. `dashboard-2f` 說 plugin-spec 0.6 已 push 後，讀一次 `plugin-spec.md` 的 `calendar` 和 §6。
2. 欄位和 calendar-spec §7 一致的話，打 `v0.5.3`、push，請 `dashboard-2f` 核對後加進目錄。
3. nas 要先升級 Jarvis 再更新 calendar。拿到新的 StartedAt 後填進 `spec/nas-acceptance.md` 第 0 段。
4. 使用者照手冊驗收，0.5.2、0.5.3 新加的是 E3.16–17。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」：plugin-spec §1 規定，PC 上其實在 `#/dev/plugins`。
- `rrule.js` 只支援常見規則，其他只顯示第一次；Windows 時區名稱當成顯示用的時區（`decisions/0003`「代價」）。
- 外部來源沒有背景計時器，只在請求時更新：nas 不常駐，帳號密碼也只在請求裡。
- 換日子不再重新讀：iPhone 剛改的要按「更新」或重新打開月曆。iCloud 的清單先用上一次的，所以不按「更新」要打開兩次。
- 規格 0.6 以前的主程式照樣裝得起來，但月曆旁邊沒有當天的清單（`dashboard-2f` 決定的做法 a）。
- 修了程式就要升版號、打新 tag（已上架的版本不能改）。

## 當前假設（未驗證）
- 真的 iCloud：`caldav.icloud.com` 照 `current-user-principal` → `calendar-home-set` 找得到行事曆，`fetch` 跟得過它的轉址（E3.5）。
- iCloud 對 `<C:expand>` 是忽略（送回 RRULE）還是拒絕，兩條路都寫了，但只對假伺服器測過（E3.5）。
- Google 的私人網址回 `ETag` 或 `Last-Modified`；沒有的話每 15 分鐘整份重抓（E3.10）。
- Radicale 的 `getctag` 在 iPhone 改行程後會變（E2.6）；不變的話「更新」按鈕可以補救。

## 地雷
- `ics_urls` 的值本身就是密碼：不要寫進錯誤訊息、檔名、`settings.json` 或任何回應。`feeds/` 只用網址的 sha256 當檔名。
