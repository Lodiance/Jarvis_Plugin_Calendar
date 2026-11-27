# 0003 — v0.5 多來源：iCloud 和訂閱網址唯讀，寫入只寫 Radicale

日期：2026-11-27　狀態：採用（0.5.0）。`network` 改成網域清單之後怎麼辦，Jarvis 還沒定（下方「和 Jarvis 確認過的事」第 4 點）

## 問題

iPhone 的行事曆 app 同時顯示好幾個帳號：Radicale（我們的）、iCloud、Google、訂閱的行事曆（假日、球賽）。
Jarvis 只看得到 Radicale，所以卡片上「今天沒有行程」常常是錯的，衝突也抓不到。
nas 讀不到 iPhone 上有哪些帳號，每個來源都要使用者設定一次。

## 決定

**來源**

| 來源 | 怎麼讀 | 帳號密碼 | 可寫 |
|---|---|---|---|
| Radicale | 照舊（CalDAV） | `caldav_url`、`caldav_user`、`caldav_password`（必填） | 是 |
| iCloud | CalDAV，從 `https://caldav.icloud.com/` 找到行事曆根目錄（`current-user-principal` → `calendar-home-set`） | `icloud_user`（Apple ID）、`icloud_password`（App 專用密碼），選填 | 否 |
| 訂閱網址 | HTTP `GET` 一整份 `.ics`（Google 的「iCal 格式私人網址」、`webcal://` 訂閱） | `ics_urls`：清單類型，一格一個網址（0.5.1；0.5.0 是一欄用空白隔開），選填 | 否 |

- Google 不另外做：Google 每本行事曆都有私人 iCal 網址，放進 `ics_urls` 就好，不做 OAuth（§1 非目標不變）。
- 私人網址本身就是密碼（拿到網址就看得到行程），所以放帳號密碼，不放 `settings.json`：設定工具的參數和結果會進紀錄和模型 context。
- 訂閱的行事曆名稱用 feed 裡的 `X-WR-CALNAME`，沒有就用網址的主機名稱。不另外讓使用者取名。

**重複行程在 plugin 裡展開**

- 訂閱網址沒有伺服器幫忙展開，iCloud 不一定支援 `<C:expand>`。所以加一個 RRULE 展開器（`rrule.js`），
  只在拿到的資料裡還有 `RRULE` 時才用；Radicale 照樣請伺服器展開。
- 支援：`FREQ` 為 `DAILY`／`WEEKLY`／`MONTHLY`／`YEARLY`，`INTERVAL`、`COUNT`、`UNTIL`、`BYDAY`（含序數）、`BYMONTHDAY`、`BYMONTH`、
  `BYSETPOS`、`WKST`、`EXDATE`、`RDATE`、`RECURRENCE-ID` 覆寫。在行程自己的時區裡算，跨夏令時間時牆上時間不變。
- 不支援的規則（`BYWEEKNO`、`BYYEARDAY`、`BYHOUR` 這類，或 `HOURLY` 以下的頻率）只顯示第一次，不猜。

**快取和時間**

- iCloud 走和 Radicale 一樣的月份快取（ctag）。找行事曆根目錄的結果記在記憶體裡。
- 訂閱網址：整份 feed 存在 `DATA_DIR/feeds/<網址的 sha256>.ics`（檔名不含網址），重開機後也有東西可看。
  超過 15 分鐘才重抓，帶 `If-None-Match`／`If-Modified-Since`；有舊的就先用舊的，在背景重抓。
- 主程式每個請求 8 秒：外部來源每個請求最多等 4 秒，超過就用上一次的結果，抓到的留給下一個請求。
  沒有背景計時器：nas 會關機，plugin 也不知道沒有請求時的帳號密碼。卡片的 `ttl` 300 秒就是實際的更新頻率。

**畫面和工具**

- 不同來源的行程一起排、一起判斷衝突（iCloud 的會議撞到 Radicale 的行程，就是衝突）。
- 同一個行程出現在兩個來源（同 `UID`、同開始時間）只留一筆，可寫的優先。
- 行程細節的「行事曆」寫成「工作（iCloud）」，加一句 `callout`（`muted`）「這個行程來自 iCloud，請在 iPhone 修改」；沒有編輯和刪除。
- `calendar.list` 每筆多 `source`（`radicale`／`icloud`／`ics`）和 `readonly`。`calendar.update`、`calendar.delete` 遇到外部來源的 `uid` 回錯誤，說明在哪裡改。
- 新增行程、設定的「預設寫入」只列 Radicale 的行事曆。
- 外部來源連不到時，卡片和月曆照常顯示 Radicale 的行程，底下多一行 `muted` 說明（「iCloud 暫時連不到，顯示的是上次的資料」）。
  iCloud 回 `401` 時是 `warn`，叫使用者去更新「Apple ID」「App 專用密碼」。
- 測試連線（`setup`）：Radicale 照舊必須通過；有填的外部來源也測，失敗時指到那一欄。沒填的不算錯。

## 不採用

- **每個外部來源一組固定名稱的帳號密碼**（`ics_url_1`…`ics_url_5`）：數量猜不準，manifest 也很醜；之後要多一個還要再確認一次權限。
- **網址放 `settings.json`，只有密碼放帳號密碼**：Google 的私人網址本身就是密碼。
- **在 iPhone 上把其他帳號的行程複製進 Radicale**：要靠捷徑或第三方 app，兩邊會不同步，還會在 iPhone 上看到兩份。
- **plugin 自己背景定時同步**：nas 不常駐，而且帳號密碼只在請求裡，沒有請求就拿不到。
- **把 RRULE 展開交給 Radicale**（把外部 feed 匯入一本隱藏的 Radicale 行事曆）：等於在 Radicale 存副本，違反「Radicale 是唯一來源」，iPhone 也會看到。

## 代價

- 多三個帳號密碼名稱：更新到 v0.5 時主程式會要求重新確認權限（plugin-spec §1）。
- 自己維護一個 RRULE 展開器（零依賴的原則）。只做常見的部分，不支援的只顯示第一次。
- `network` 之後如果改成宣告網域清單（plugin-spec §9 規劃中），訂閱網址的網域是使用者決定的，plugin 列不出來。
- Windows 時區名稱（Outlook 匯出的 `TZID`）照舊當成顯示用的時區，不讀 feed 裡的 `VTIMEZONE`。

## 和 Jarvis 確認過的事（2026-11-27，`dashboard-2f` 回覆；plugin-spec §1「帳號密碼」補了說明）

1. **一欄放好幾個網址**：輸入框是單行，從多行文字貼上時換行可能被拿掉，兩個網址會黏在一起。所以請使用者用空白隔開，
   解析時除了空白、換行、逗號，也從 `https://`、`http://`、`webcal://` 切開（`feeds.js` 的 `feedUrls`）。每個值最多 2000 字，
   大約 10 個 Google 私人網址，寫在 `hint` 裡。`x-plugin-secrets` 沒有另外的上限，收的那端是 Node 預設的 16 KB 標頭，離得很遠。
2. **選填**：沒有 `optional` 標記（`setup.secrets` 裡不認識的鍵會被忽略）。精靈和市集頁把沒填的標成「未設定」，但不擋下一步；
   能不能過看 `setup(secrets)`。所以標籤寫「（選填）」，`hint` 寫沒填會怎樣。
3. **從 0.4.2 更新**：新增的三個名稱算多要權限，確認那一步會標出來。`caldav_*` 已經綁著 Radicale，「服務」那一步跳過；
   新的三個沒填，所以精靈停在填帳號密碼那一步，可以填也可以直接下一步。`caldav_*` 的值和綁定都不變。
4. **網域清單**：還沒設計，Jarvis 會把「網域由使用者填的網址決定」交給使用者決定。在那之前 `network` 仍然是開關，0.5 照現在的 `network: true`。
5. **清單類型（0.5.1）**：使用者希望一個網址一格，Jarvis 在 plugin-spec 0.5 加了 `setup.secrets` 的 `type: "list"`（Dashboard `87ade7e`）。
   頁面上一格一個，plugin 收到的仍然是一個字串、每行一個；最多 20 個、每個 2000 字、合計 4000 字。舊的主程式會當成 `text`，所以第 1 點的解析照舊。
