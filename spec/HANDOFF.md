# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：v0.5.2 已 tag，等 Jarvis 加進目錄；主程式那邊在做換日子和 read 工具的 `refresh`
0.5.2 做了三件事：換日子不等 iCloud、時區格式器重用、月曆加「更新」按鈕（`calendar.sync`）。tag 已交給 `dashboard-2f` 核對後加進目錄。
nas 的 Jarvis 是 `87ade7e`（StartedAt `2026-11-27T09:42:57Z`）。使用者驗收時提了四件事，主程式的部分 Jarvis 決定都做（calendar-spec §14）。

## 下次第一件事
- `dashboard-2f` 把新欄位寫進 plugin-spec 後：
  - `calendar` 元件打開在瀏覽器裡換日子的開關，`items` 帶 `time`，每天帶「新增」按鈕，保留 `days[].action`。
  - `calendar.sync` 的回應加 `refresh: true`。
  - 照 plugin-spec 的變更升版號再打 tag。
- 使用者照 `spec/nas-acceptance.md` 第 0 段的順序驗收，E3.16–17 是 0.5.2 新加的。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」：plugin-spec §1 規定，PC 上其實在 `#/dev/plugins`。
- `rrule.js` 只支援常見規則，其他只顯示第一次；Windows 時區名稱當成顯示用的時區（`decisions/0003`「代價」）。
- 外部來源沒有背景計時器，只在請求時更新：nas 不常駐，帳號密碼也只在請求裡。
- iCloud 的行事曆清單先用上一次的再背景確認：iPhone 改了 iCloud 的行程，第二次請求才看得到（按「更新」就馬上看得到）。
- 修了程式就要升版號、打新 tag（已上架的版本不能改）。

## 當前假設（未驗證）
- 真的 iCloud：`caldav.icloud.com` 照 `current-user-principal` → `calendar-home-set` 找得到行事曆，`fetch` 跟得過它的轉址（E3.5）。
- iCloud 對 `<C:expand>` 是忽略（送回 RRULE）還是拒絕，兩條路都寫了，但只對假伺服器測過（E3.5）。
- Google 的私人網址回 `ETag` 或 `Last-Modified`；沒有的話每 15 分鐘整份重抓（E3.10）。
- Radicale 的 `getctag` 在 iPhone 改行程後會變（E2.6）；不變的話「更新」按鈕可以補救。
- 換日子的時間：PC 上量過，plugin 裡約 25 ms、主程式加上重畫約 61 ms；nas 加手機沒量過（E3.16）。

## 地雷
- `ics_urls` 的值本身就是密碼：不要寫進錯誤訊息、檔名、`settings.json` 或任何回應。`feeds/` 只用網址的 sha256 當檔名。
