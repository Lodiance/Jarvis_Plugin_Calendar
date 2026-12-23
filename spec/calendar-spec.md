# calendar — 主規格

版本：v0.1（2026-11-16 設計定案，來源是 Jarvis 主程式 ADR 0012 和當天的討論）
狀態：v0.6 已實作（0.6.0，2026-12-23），依循主程式的 plugin 規格 0.9；只對假的 Radicale、iCloud 和訂閱網址測過，nas 驗收還沒做。

協定以 plugin-spec 為準（SDK 裡的 `.jarvis-sdk/docs/plugin-spec.md`，和 Jarvis repo 的 `spec/plugin-spec.md` 是同一份）。名稱或行為和 `plugin-spec.md` 不同時，以 `plugin-spec.md` 為準，並回頭修正本文件。

## 1. 目的

- Jarvis 讀得到使用者的行事曆，也能透過 AI 操作（新增、修改、刪除）。
- Dashboard 上一眼看到今天和接下來幾天的行程；需要時展開成月曆，看得出每天有什麼、哪些狀態要注意。
- 行程放在 nas 上自架的 Radicale（CalDAV）。iPhone 內建行事曆也直接同步 Radicale，兩邊看到同一份資料。
- iPhone 上的其他行事曆（iCloud、Google、訂閱的行事曆）也一起顯示，但只能看（v0.5，§2「其他來源」）。

### 非目標

- 不在 plugin 存 Radicale 的行程副本：Radicale 是唯一來源。訂閱網址的整份 feed 例外，存在 `DATA_DIR` 當快取（§2）。
- 不寄邀請、不處理與會者回覆（CalDAV scheduling／iTIP）。
- 不做 OAuth。Google 行事曆用「iCal 格式的私人網址」唯讀讀取（§2「其他來源」）。
- 不寫入其他來源：iCloud 和訂閱的行程只能看，新增的行程一律存進 Radicale。
- 不做提醒或推播：提醒交給 iPhone 的原生提醒。
- 不建立、不刪除行事曆本身（collection），只動行程。唯一的例外：帳號底下一本都沒有時，測試連線會建一本（§3）。
- 重複行程在 v0.x 只讀：要改請在 iPhone 上改（§8）。

## 2. 架構

```text
iPhone 行事曆 ──CalDAV（tailnet）──┐
                                   ├── Radicale（nas，~/app/radicale/，不屬於本 repo）
Jarvis 主程式 ──HTTP──> calendar plugin ──CalDAV──┘
                              │
                              ├──CalDAV（唯讀）──> iCloud（caldav.icloud.com）
                              └──HTTP GET（唯讀）──> 訂閱網址（Google 私人網址、webcal）
```

- Radicale 是 nas 上的獨立服務，部署、備份由 Jarvis repo 的維運文件處理，不在本 repo。
- 本 plugin 是 CalDAV 客戶端，不存 Radicale 的行程。`DATA_DIR` 放 `settings.json`（§4）和訂閱網址的快取 `feeds/`（下方「其他來源」）。
- 零 npm 依賴：Node ≥24 的 `fetch`、`Intl`、`node:test` 就夠。iCalendar 只解析和產生下面列到的欄位；重複規則的展開也自己寫（`rrule.js`）。

### 讀取

1. 用 `caldav_url` 做 `PROPFIND`（Depth 1）列出行事曆：取 `displayname`、`resourcetype` 含 `calendar` 的、`calendar-timezone`，以及版本 `getctag`（沒有就用 `sync-token`）。`caldav_url` 可以是使用者的行事曆根目錄，或直接指向單一行事曆。
2. 每個行事曆做 `REPORT calendar-query`，一次查一整個月（顯示時區的月份），帶 `time-range` 和 `<C:expand>`，連同每筆的 `getetag`，請 Radicale 把重複行程展開成一筆一筆（時間會是 UTC）。plugin 不處理 RRULE。
3. 解析 `VEVENT` 的 `UID`、`RECURRENCE-ID`、`SUMMARY`、`DTSTART`、`DTEND` 或 `DURATION`、`STATUS`、`LOCATION`、`DESCRIPTION`。`DTSTART;VALUE=DATE` 是全天行程。
4. 暫存（0.5.4，`decisions/0004`）：每個 CalDAV 帳號一份記憶體暫存，存行事曆清單和讀過的月份（依「行事曆、時區、月份」，最多 96 個月份，各來源共用）。所有請求都只讀暫存，不連線；只有還沒讀過的帳號或月份（第一次打開、容器重開後）要等。暫存超過 5 分鐘時，請求先用暫存回應，在背景照第 1 步列行事曆，版本變了的行事曆把讀過的月份重讀，讀完才換成新的那份。卡片（主程式每 300 秒抓一次，沒人在等）會等這次同步。在 Jarvis 寫入之後馬上同步 Radicale 一次。`calendar.month` 回應之後在背景先讀前後各一個月，按「‹」「›」不用等。
   月曆的「更新」（`calendar.sync`，0.5.2）：馬上同步所有來源，連版本沒變的月份也重讀（§7）。同步進行中再按就併進同一次；上一次同步（任何一種）完成後 5 秒內再按，直接回暫存，不連線，畫面照常顯示「已重新讀取所有行事曆」。同步失敗時照用舊的暫存並加一行說明，1 分鐘內不再試；帳號密碼錯（`401`）時丟掉暫存。
   處理時間：時區格式器每個時區只建一次（0.5.2）；一個月 300 個行程，打開月曆在 plugin 裡約 20 ms，不連線（PC 上量）。

### 其他來源（v0.5，`decisions/0003`）

| 來源 | 帳號密碼 | 怎麼讀 |
|---|---|---|
| iCloud | `icloud_user`（Apple ID）、`icloud_password`（App 專用密碼），兩個都填才讀 | CalDAV：對 `https://caldav.icloud.com/` 問 `current-user-principal`，再問 `calendar-home-set`，得到行事曆根目錄（記在記憶體裡）；之後照上面第 1–4 步，和 Radicale 一樣有自己的暫存（0.5.4）。App 專用密碼換過就是新的一份。只放提醒事項的清單（`supported-calendar-component-set` 沒有 `VEVENT`）不列 |
| 訂閱網址 | `ics_urls`：清單類型（`setup.secrets` 的 `type: "list"`，0.5.1），頁面上一格一個網址，plugin 收到每行一個的字串。舊的主程式會顯示成單行輸入框，所以換行、空白、逗號都當分隔，黏在一起的從 `https://`、`http://`、`webcal://` 切開 | `GET` 整份 `.ics`（`webcal://` 換成 `https://`）。名稱用 feed 的 `X-WR-CALNAME`，沒有就用主機名稱 |

- 都是唯讀，都是選填：沒填就不讀。清單最多 20 格，每格最多 2000 字，全部加起來最多 4000 字（大約 25 個 Google 私人網址）。
- **重複行程**：伺服器送回來的資料裡還有 `RRULE` 時（訂閱網址一定是，iCloud 可能不支援 `<C:expand>`），由 `rrule.js` 展開。
  支援 `FREQ` 為 `DAILY`／`WEEKLY`／`MONTHLY`／`YEARLY`，`INTERVAL`、`COUNT`、`UNTIL`、`BYDAY`（含序數）、`BYMONTHDAY`、`BYMONTH`、`BYSETPOS`、`WKST`，
  以及 `EXDATE`、`RDATE`、`RECURRENCE-ID` 覆寫。在 `DTSTART` 自己的時區裡算（跨夏令時間時牆上時間不變）。不支援的規則只顯示第一次。
  伺服器拒絕 `<C:expand>`（`400`、`403`、`415`、`501`）時，不帶 `expand` 再查一次。
- **訂閱網址的快取**：整份 feed 存在 `DATA_DIR/feeds/<網址的 sha256>.ics`，旁邊的 `.json` 記 `ETag`、`Last-Modified` 和抓的時間；檔名和內容都不含網址（網址本身就是密碼）。
  重開機後直接用。超過 15 分鐘才重抓，帶 `If-None-Match`／`If-Modified-Since`；有副本時先回副本，在背景重抓；抓失敗後 1 分鐘內不再試，沒有副本的也一樣（測試連線例外）。大小上限見下方「連線的限制」。
  使用者清除網址後，下一個請求就刪掉它在 `feeds/` 和記憶體裡的副本，還在抓的那份抓完也不存（0.6.0）：每個請求都帶著目前全部的網址，清除時主程式也會馬上重抓卡片。
- **時間**：外部來源和 Radicale 同時開始，每個請求最多等 4 秒（主程式的上限是 8 秒），超過就用同一段時間上一次的結果，抓到的留給下一個請求。不另外跑背景計時器。
- **合併**：所有來源的行程一起排、一起判斷衝突（§5）。同一個 `UID`、同一個開始時間出現在兩個地方時只留一筆，Radicale 的優先。
- **讀不到時**：Radicale 的行程照常顯示，卡片和月曆最底下多一行說明（`muted`）：「iCloud 暫時連不到」「iCloud 回應比較慢，先顯示上次的資料」
  「「台灣假日」暫時連不到，顯示的是上次的資料」「第 2 個訂閱的行事曆讀不到：網址失效了，可能被重設過」（第幾個和頁面上的格子一樣，0.6.0）。iCloud 回 `401` 時改成 `callout`（`warn`）
  「iCloud 的 Apple ID 或 App 專用密碼不對，到 Jarvis 市集頁的「已安裝」更新「Apple ID」和「App 專用密碼」」。訊息裡不放網址。`calendar.list` 把這幾行放在 `result.notes`：模型看不到 `notice`。

### 連線的限制（0.6.0，`decisions/0005`）

- **密碼只送到使用者填的地方**：Radicale 只連和 `caldav_url` 同源（主機、埠、協定都一樣）的網址；iCloud 只連 `https` 的 `icloud.com` 和它的子網域。伺服器回的 `href` 和轉址都照這條檢查，不合就不連，回「Radicale 給的網址在別的主機上，為了保護密碼沒有連過去」。轉址由 `dav()` 自己跟，最多 5 次。
- **時間**：主程式等 8 秒，逾時後不會通知 plugin。每個請求 7 秒內一定回應，不要放寬：啟動檢查也會等 `setup` 做完，超過 8 秒會啟動失敗；剩不到 3 秒就不開始寫入。
  - 讀取來不及：回「Radicale 回應太慢，請再試一次」，連線在背景做完，下一次就有。已經有暫存的（卡片、「更新」）最多等 5 秒，之後先用暫存。
  - 寫入還沒開始就來不及：回「這次沒有改動任何行程，請再試一次」。找行程的結果留 1 分鐘，再試時直接用。
  - 寫入送出後沒有回應：回「不確定有沒有存進去」。10 分鐘內再新增同樣的內容會用同一個 `UID`，所以不會變成兩筆；上一次有得到回應的不算，故意建兩個一樣的行程照樣可以。
  - 寫入成功但來不及重讀月曆：回「已新增「…」，月曆稍後會更新」，不附月曆。
- **大小**：容器的記憶體是 256 MB。每個訂閱最多 5 MB（使用者 2026-12-23 同意從 20 MB 降下來），全部訂閱合計 10 MB；一次 CalDAV 回應最多 5 MB。邊收邊算，超過就中斷。大的訂閱（超過 256 KB）一次讀一個。
  超過時說是第幾個、因為太大；之前讀到的副本照用。PC 上量：兩個 4.9 MB 的訂閱（約 28,000 筆）同時讀，heap 需要 48–64 MB，整個程式的尖峰約 210–240 MB（Windows）。
  Jarvis 的 session 在 nas 上用同樣限制的臨時容器跑同樣大小的假訂閱（2026-12-23），尖峰 155–158 MB；沒有經過代理，Radicale 也是空的，真的資料會再多一些。

### 寫入（v0.2）

- 新增：產生一個最小的 `VCALENDAR`/`VEVENT`（新的 `UID`、`DTSTAMP`），`PUT <行事曆>/<uid>.ics`，帶 `If-None-Match: *`。非全天的時間一律寫成 UTC（`...Z`），不必附 `VTIMEZONE`。
- 找行程：用 `REPORT calendar-query` 加上 `UID` 的 `prop-filter`，在每個行事曆裡找；iPhone 建立的行程，檔名不一定是 `<uid>.ics`。
- 修改：先找到原始資料和 ETag，只改有傳的欄位，保留其他屬性，`PUT` 帶 `If-Match`。
- 刪除：`DELETE` 帶 `If-Match`。
- 畫面帶的版本（0.4.2）：編輯表單和行程細節的「刪除」把畫出來時的 ETag 放進 `etag` 參數。送出時如果現在的 ETag 不一樣（使用者看著畫面時，行程在 iPhone 上被改過），不寫入，照下一點處理。AI 呼叫不帶 `etag`，只靠 `If-Match` 防住讀和寫之間的修改。
- 收到 `412`（別處已經改過）：不重試，回 `notice`「行程在別處被改過，已重新載入」，並回傳最新的行程細節。
- 有 `RRULE` 或 `RECURRENCE-ID` 的行程一律不改、不刪（§8）。

### 時區

- 顯示用的時區：`settings.json` 的 `timezone`；沒設定時用第一個行事曆的 `calendar-timezone`；都沒有時用 `Europe/London`。
- 「今天」「進行中」都用這個時區判斷。主程式的表單 `date` 欄位送來的是不帶時區的本地時間（`YYYY-MM-DDTHH:MM`），也照這個時區解讀。

## 3. 權限與帳號密碼

```json
"permissions": { "network": { "hosts": ["*.icloud.com"], "from_secrets": ["caldav_url", "ics_urls"] }, "secrets": ["caldav_url", "caldav_user", "caldav_password", "icloud_user", "icloud_password", "ics_urls"], "wiki": false }
```

- 網域清單（規格 0.9，0.6.0）：只連得到 `*.icloud.com` 和使用者自己填的網址，其他由主程式的代理擋掉。訂閱網址會轉到別的網域時也會被擋，要改填最後的網址。清單擋不住「密碼送到清單內的另一台主機」，所以 plugin 自己也檢查（§2「連線的限制」）。
- 後三個是 v0.5 的選填來源（§2「其他來源」）。主程式沒有「選填」的標記，所以標籤寫「（選填）」，`hint` 寫沒填會怎樣；精靈會把沒填的標成「未設定」，但不擋下一步，能不能過看 `setup`。
  從 v0.4 更新時，新增的名稱算多要權限，要使用者確認；`caldav_*` 已經綁著 Radicale，「服務」那一步會跳過，精靈停在填帳號密碼那一步，可以填也可以直接下一步。

- 帳號密碼由使用者在 Jarvis 填寫：nas 上是安裝精靈和市集頁的「已安裝」，PC 開發時是 `#/dev/plugins`。主程式每次請求都帶 `x-plugin-secrets` 標頭（UTF-8 JSON 再做 base64url），由 `plugin-kit.js`（`KIT_SPEC` 0.7）解析後交給 handler。
- 只會帶已經設定的帳號密碼。缺任何一個時，卡片顯示 `callout`（`tone: warn`）「尚未設定 Radicale 連線，到 Jarvis 市集頁的「已安裝」填寫「Radicale 網址」「帳號」和「密碼」」（plugin-spec §1：叫使用者去改時寫市集頁和 `setup.secrets` 的標籤，不寫 `#/dev/plugins`、不放網址），工具回錯誤。
- 不要把標頭、帳號密碼或完整的請求寫進日誌或錯誤訊息。
- nas 上 `caldav_url` 填 `http://radicale:5232/<user>/`：Radicale 在共用的 `jarvis-services` Docker 網路上，主程式讓連外的 plugin 接得到它（`decisions/0001-shared-services-network.md`）。PC 上直接用 tailnet 網址。
- 服務（規格 0.5）：manifest 宣告 `services.caldav`，三個輸出 `url`、`user`、`password` 對應到三個帳號密碼。安裝精靈的「服務」那一步可以現在部署 Radicale 或選已部署的，精靈把值填進帳號密碼；也可以自己填，plugin 分不出來源（`decisions/0002`）。綁定是一欄一欄算的：使用者自己改過的那一欄就不再跟著服務的重設密碼更新（plugin-spec §2）。
- 給使用者看的文字（`setup.notes`、標籤、提示、錯誤訊息）用白話，不寫 `jarvis-services` 這類技術詞（plugin-spec §2「使用者看得到的文字」）；`setup.notes` 也要寫自己填的方法，因為舊的主程式沒有「服務」那一步。
- 安裝精靈（規格 0.4，v0.3）：manifest 的 `setup` 給三個帳號密碼加上標籤和網址範例，`settings` 指向 `calendar.settings`。`/health` 的 `setup` 由 `setup(secrets)` 回報：缺哪個帳號密碼就指那個欄位；網址格式不對、連不到、Radicale 回非 2xx 都指 `caldav_url`；`401` 指 `caldav_password`。錯誤訊息不帶帳號密碼。
- 測試連線（v0.5）：Radicale、iCloud、訂閱網址同時測，回報第一個失敗的（照欄位順序）。iCloud 只填一個時指另一個欄位；`401` 指 `icloud_password`，說明要用 App 專用密碼；連不到指 `icloud_user`。
  訂閱網址格式不對或讀不到指 `ics_urls`，說是第幾個；15 分鐘內抓過的副本算數，不重抓。沒填的來源不算錯。
- 帳號底下沒有行事曆（剛部署的 Radicale 就是這樣）：`setup` 用 `MKCALENDAR` 在帳號底下建一本叫「行事曆」的事件行事曆，之後 iPhone 加入同一個帳號就看得到。只在一本都沒有時建，所以再測一次不會多建。建不起來（例如網址指到 Radicale 根目錄）才回錯誤並指 `caldav_url`。新建的行事曆沒有 `calendar-timezone`，所以要在精靈的設定那一步填時區，否則照 §2 用 `Europe/London`。

## 4. 設定（`DATA_DIR/settings.json`，v0.2）

| 鍵 | 預設 | 說明 |
|---|---|---|
| `timezone` | 見 §2 時區 | IANA 名稱，例如 `Asia/Taipei`。設定表單是下拉選單，只列常用的 20 個時區（主程式的 `select` 不能搜尋），加上「跟行事曆一樣」；之前存過、不在清單裡的也會列出來。AI 可以設任何 IANA 名稱 |
| `days` | `3` | 卡片顯示今天起幾天（1–14） |
| `calendar` | 第一個行事曆 | 新增行程時預設寫入的行事曆；只列 Radicale 的。存之前檢查有沒有這一本（0.6.0），存名稱，有兩本同名時存代號（§10）。存好後那本不見了，就存進第一本並在 `notice` 說明 |

由 `calendar.settings` 寫入。檔案壞掉或不存在時用預設值，不讓卡片失敗。

## 5. 狀態

卡片和月曆用同一套判斷，每個行程只取一個狀態，順序由上而下：

| 狀態 | 條件 | `tone` | 其他 |
|---|---|---|---|
| 已取消 | `STATUS:CANCELLED` | `muted` | `strike: true` |
| 時間衝突 | 和同一天另一個非全天、未取消的行程時間重疊 | `error` | |
| 未確認 | `STATUS:TENTATIVE` | `warn` | |
| 進行中 | 現在介於開始和結束之間 | `accent` | |
| 已結束 | 結束時間已過 | `muted` | |
| 一般 | 其他 | 不給 | |

全天行程另外標 `allday: true`（畫成底色），狀態照上表判斷，但不參與衝突判斷。

## 6. 卡片 `upcoming`

```json
{ "id": "upcoming", "title": "行事曆", "ttl": 300, "size": { "default": [4, 6], "min": [3, 4] } }
```

外層是 `adaptive`（`min_width: 560`）：

- **`narrow`（平常大小、手機）**：堆疊橫條。
  - 頂端一列：右邊一個 `button`「月曆」→ `calendar.month`（今天的月份）。
  - 從今天起 `days` 天，依日期分組，標題 `text`：「今天 · 11/16（一）」「明天 · 11/17（二）」「11/18（三）」。
  - 每組一個 `agenda`（`bars: true`）：`time` 是「10:00–11:00」或「全天」；`text` 是標題（進行中加「 · 進行中」）；`tone`、`allday`、`strike` 照 §5；`action` → `calendar.event`。
  - 最多 8 條，多的寫一行 `text`（`muted`）「還有 N 個行程，打開月曆查看」。
  - 都沒有行程：「接下來 3 天沒有行程」。
- **`wide`（卡片被拉到 560px 以上）**：和月曆對話框同一個版面（§7），但不顯示對話框的「關閉」相關元素。

主程式還是 0.2 時（沒有 `adaptive`、`bars`），用 `fallback` 畫成一般的 `agenda`。

## 7. 月曆對話框：`calendar.month`

使用者已經確認過 mockup：左邊月曆格、右邊當天清單。

- 回應帶 `dialog: "wide"`。
- **頂列**（`row`，`align: between`）：「‹」→ 上個月、「2026 年 11 月」、「›」→ 下個月、「今天」→ 今天、「設定」→ `calendar.settings`（沒有參數，回傳設定表單）。
- **主體**（0.5.3，規格 0.6）：一個 `calendar`，`month`、`selected`、`list: true`。主程式在月曆旁邊（窄的時候在下方）畫選中那天的清單和日期標題「11 月 16 日（一）」，
  點日子只在瀏覽器裡換，不呼叫工具。`days[]` 列出這個月的每一天：
  - `items[]`：當天全部行程（最多 20），每項帶 `time`（「10:00–11:00」「全天」，跨午夜的寫法同卡片）、`text`、`tone`、`allday`、`strike`，`action` → `calendar.event`。
  - `actions[]`：「＋ 新增」（`primary`）→ `calendar.form { date }`、「更新」→ `calendar.sync { month, date }`，都帶那一天：主程式不會把選中的日子填進按鈕。
    「更新」不用快取重新讀所有來源（0.5.2），回到同一天，頁首 `notice`「已重新讀取所有行事曆」，有來源沒讀到時改說「有些行事曆這次沒讀到，看月曆下方的說明」，並帶 `refresh: true` 讓卡片也重抓。
  - `text`「N 個」、`tone`（格子的框色），`action` → `calendar.month { month, date }`：給規格 0.6 以前的主程式，它們點日子會呼叫工具，也不畫清單。
  - 整棵樹的上限是 64 KB：`days` 超過 56 KB 時，每天的 `items` 依序減成 12、8、5、3 個（一個月要好幾百個行程才會碰到），`text` 照樣寫全部的數量。
- **圖例**（底部 `row`）：`badge` 進行中（`accent`）、未確認（`warn`）、時間衝突（`error`）、已取消（`muted`），再加一句「底色＝全天」。
- 換月份是重新呼叫 `calendar.month`，主程式會換掉同一個對話框的內容。

## 8. 行程細節：`calendar.event`

- `fields`：時間、地點、行事曆、狀態；備註用 `text`（`pre: true`）。
- 按鈕（v0.2）：「編輯」→ `calendar.form { uid }`；「刪除」→ `calendar.delete { uid }`，`style: danger`，`confirm`「刪除「標題」？」；「回到月曆」→ `calendar.month { date }`。
- 重複行程只顯示 `callout`（`muted`）「這是重複行程，請在 iPhone 修改」，沒有編輯和刪除。
- 其他來源的行程（v0.5）：「行事曆」寫成「工作（iCloud）」「台灣假日（訂閱）」；`callout`（`muted`）「這個行程來自 iCloud，請在 iPhone 修改」或「這個行程來自訂閱的行事曆，不能在這裡修改」，沒有編輯和刪除。

## 9. 新增／編輯表單：`calendar.form`（v0.2）

在對話框裡顯示 `form`（打字時卡片重新整理不會影響它）：

| 欄位 | 元件 | 必填 |
|---|---|---|
| `title` | `input` | 是 |
| `allday` | `checkbox` | |
| `start` | `date`（`datetime`；全天時只取日期） | 是 |
| `end` | `date`（`datetime`；沒填就是開始後 1 小時，全天則為同一天） | |
| `location` | `input` | |
| `notes` | `input`（`multiline`） | |
| `calendar` | `select`（只有一個行事曆時不顯示） | |

送出：新增 → `calendar.create`；編輯 → `calendar.update`，`submit.input` 帶 `uid`。成功後回到那天的月曆（回傳 `calendar.month` 的 `view`）並附 `notice`；Radicale 太慢時只有 `notice`（§2「連線的限制」）。

## 10. 工具

時間參數：`YYYY-MM-DDTHH:MM`（本地時間）或 `YYYY-MM-DD`（全天）。全天行程的 `end`，進出都是最後一天（包含）。`description` 給模型看，寫清楚格式。

每個工具都有給使用者看的 `title`（規格 0.9）。模型只看得到 `result` 的前 8000 字，看不到 `notice`，被切掉也不會知道，所以要讓模型知道的事都寫在 `result` 裡。

主程式會把模型寫給 `internal` 工具的簡體字轉成繁體，所以模型填的文字不拿來和原文比對（0.6.0）：
- 找行程只看 `uid`。`calendar.update` 的 `current_title`、`calendar.delete` 的 `title` 是選填，只給使用者在確認框裡看。
- 找不到指定的行事曆時，錯誤訊息列出每一本的名稱和代號（網址的最後一段；整段路徑含帳號，不能寫出來），填代號也可以。

`calendar.create` 以外的工具都要附 `examples`，SDK 的 `check` 會真的呼叫它們。`create` 不附，因為 check 拿到帳號密碼時會真的新增一筆行程。`update`、`delete` 的範例用不存在的 `uid`，只會回「找不到」。

| 工具 | `risk` | `input` | 說明 | 版本 |
|---|---|---|---|---|
| `calendar.list` | `read` | `from`、`to`（`string`） | 給 AI：區間內所有來源的行程，`result` 是 `{events, omitted, notes}`（0.6.0；之前是陣列）。`events` 每筆是 `{uid, start, end, title, calendar, source}`（`source`：`radicale`／`icloud`／`ics`，v0.5），`allday`、`recurring`、`readonly` 為真才寫，`status`、`location` 有才寫；`omitted` 是超過 8000 字而沒列的筆數；`notes` 說哪個來源讀不到。區間最多 62 天 | v0.1 |
| `calendar.timeline` | `read` | `from`、`to`（`string`） | 給首頁的今日摘要（manifest 的 `timeline`，規格 0.8），不給 AI 用：`result` 是陣列 `[{uid, title, start, end, allday, location}]`，最多 50 筆，不含已取消的；沒有標題的寫「（無標題）」 | v0.6 |
| `calendar.month` | `read` | `month`、`date`（`string`，都可省略） | 月曆對話框（§7） | v0.1 |
| `calendar.sync` | `read` | `month`、`date`（`string`，都可省略） | 不用快取重新讀所有來源，回傳月曆對話框（§7「更新」）；`result.synced` 為 `false` 表示有來源沒讀到，`result.notes` 說是哪個；帶 `refresh: true`（規格 0.6，0.5.3） | v0.5.2 |
| `calendar.event` | `read` | `uid`、`start`（`string`；重複行程用 `start` 指定哪一次） | 行程細節（§8） | v0.1 |
| `calendar.form` | `read` | `date`、`uid`（`string`，都可省略） | 新增或編輯表單（§9） | v0.2 |
| `calendar.create` | `internal` | `title`、`start`、`end`、`location`、`notes`、`calendar`（`string`）、`allday`（`boolean`） | 新增行程 | v0.2 |
| `calendar.update` | `internal` | `uid`、選填的 `current_title` 和 `etag`（§2 寫入）加上和 `create` 相同的欄位（`calendar` 除外，不能換行事曆），只改有傳的 | 修改行程；重複行程和其他來源的行程拒絕，錯誤訊息說在哪裡改 | v0.2 |
| `calendar.delete` | `internal` | `uid`、選填的 `title` 和 `etag` | 刪除行程；重複行程和其他來源的行程拒絕 | v0.2 |
| `calendar.settings` | `internal` | `timezone`、`calendar`（`string`）、`days`（`number`） | 改 §4 的設定；沒有參數時回傳設定表單 | v0.2 |

寫入的工具全部是 `internal`：Radicale 不會寄出任何東西。主程式在 `internal` 工具成功後會自動重新抓卡片。

AI：plugin 只負責工具和給模型看的 `description`、`examples`，寫到小模型（例如 nas 上的 Ollama）也看得懂。用哪個模型、允不允許 AI 呼叫本 plugin 的工具，都由主程式決定（plugin 分不出呼叫者是人還是 AI），本 plugin 不做模型設定。

## 11. 錯誤與斷線

- 連不到 Radicale（每次連線逾時 6 秒，整個請求 7 秒，§2「連線的限制」）：卡片回非 2xx 和 `{error}`，主程式會顯示上次的快照加「無法連線」。
- 連不到其他來源（v0.5）：不影響請求，見 §2「其他來源」的「讀不到時」。
- Radicale 回 `401`：卡片顯示 `callout`（`error`）「Radicale 帳號或密碼錯誤，到 Jarvis 市集頁的「已安裝」更新「帳號」和「密碼」」。
- nas 關機時整個 Jarvis 都不在，plugin 不用處理；也不要假設有背景工作會持續跑。

## 12. 版本與驗證

| 版本 | 內容 | 要驗證的事（主程式 ADR 0008） |
|---|---|---|
| v0.1 | 只讀：`upcoming` 卡片、`calendar.list`、`calendar.month`、`calendar.event` | 不改主程式就能裝上；`network`、`secrets` 要使用者確認才會啟動 |
| v0.2 | 寫入工具、表單、設定 | 更新後 `data/` 和卡片排版都在；新增的工具主程式正確處理 |
| 回滾 | 換回 v0.1 的映像檔 | 舊版照常運作（v0.2 新增的 `settings.json` 舊版要能忽略） |
| v0.3 | 配合主程式 0.4 的介面安裝：manifest 加 `setup`、kit 的 `setup(secrets)` 測連線（§3） | nas 上從零只用介面裝好、改版、回滾，`data/` 都在；只用介面移除後不留任何東西，可以馬上重裝（Jarvis repo 的移除需求 §8） |
| v0.4 | 配合規格 0.5：manifest 宣告 `services.caldav`，帳號底下沒有行事曆時 `setup` 自動建一本（§3）；0.4.1 把給使用者看的文字改成白話、改帳號密碼的地方改指市集頁；0.4.2 編輯和刪除比對畫面上的版本（§2 寫入）、月份快取（§2 讀取）、時區下拉選單（§4） | nas 上從零用「服務」那一步部署 Radicale 並裝好；從 v0.3 更新時出現「服務」那一步；回滾到 v0.3 後帳號密碼和綁定都不變（`spec/nas-acceptance.md`） |
| v0.5 | 多來源（`decisions/0003`）：讀取涵蓋 iPhone 上的所有行事曆，寫入只寫 Radicale（使用者 2026-11-26 決定）。iCloud 用 Apple ID 加 App 專用密碼走 CalDAV 唯讀；Google 和第三方用 `ics_urls` 裡的訂閱網址。重複規則在 plugin 裡展開；訂閱網址存在 `DATA_DIR` 當快取；畫面上標來源、唯讀（§2「其他來源」、§8）。0.5.1：`ics_urls` 改成清單類型，一格一個網址。0.5.2：換日子不等 iCloud、時區格式器重用（§2 讀取第 4 步）；月曆加「更新」按鈕（`calendar.sync`）。0.5.3：規格 0.6，換日子由主程式在瀏覽器裡做（§7），「＋ 新增」「更新」放在每天的清單下面，「更新」也讓卡片重抓。0.5.4：同步一次之後都讀暫存，每 5 分鐘或按「更新」才連線，連按 5 秒內只查一次（§2 讀取第 4 步，`decisions/0004`） | 從 v0.4.2 更新時要求確認多出來的三個帳號密碼，精靈在填帳號密碼那一步可以跳過，`caldav_*` 的綁定不變；填了 iCloud 和 Google 私人網址後，卡片和月曆看得到 iPhone 上的行程，標示來源、不能編輯；拔掉 nas 的網路或填錯網址時 Radicale 的行程照常顯示；重開機後訂閱的行程馬上出現；回滾到 v0.4.2 後新的三個帳號密碼被忽略；換日子不呼叫工具、馬上換好，「更新」讀到 iPhone 剛改的行程、卡片也跟著換；打開行程細節和編輯表單不等 Radicale（`spec/nas-acceptance.md` E3.16–18） |
| v0.6 | 0.6.0：配合規格 0.9（網域清單、`timeline`、工具的 `title`、拿掉 `Dockerfile`）；密碼只送到使用者填的主機、每個請求 7 秒內回應、大小上限（§2「連線的限制」，`decisions/0005`）；清除訂閱網址時刪掉副本；`calendar.list` 說明少了幾筆 | 從舊版更新時不用重新確認權限；首頁摘要看得到行程；真的 iCloud、Google 在網域清單和轉址規則下讀得到；記憶體低於 256 MB（`spec/nas-acceptance.md` E4） |

## 13. 開發

- 先決條件：主程式的 plugin 規格 0.3（secrets、`adaptive`、`agenda` 的 `bars`、`calendar` 的 `items`、`grid` 比例、`dialog: "wide"`）。完成前可以先寫 CalDAV 和 iCalendar 的部分和測試。
- nas 正式安裝另外需要：主程式讓 `network: true` 的 plugin 容器接上 `jarvis-services` 網路（`decisions/0001`），以及 Radicale 加入這個網路。
- 規格 0.5（`decisions/0002`，2026-11-20 定案）：Radicale 由 Jarvis 的服務目錄在安裝精靈裡一鍵部署，calendar 的 manifest 宣告 `services.caldav`。
- SDK（0.6.0 起）：放在 `.jarvis-sdk/`，不進版控（還沒公開）。規格讀 `.jarvis-sdk/docs/plugin-spec.md`。
  - 預覽：`node .jarvis-sdk/bin/jarvis-plugin.js dev`；檢查：`node .jarvis-sdk/bin/jarvis-plugin.js check --secrets=<檔案.json>`。測試值檔放在 repo 外面，用假的或測試用的帳號：`check` 會真的執行 `internal` 工具的範例。
- 也可以讀的文件：Jarvis repo 的 `spec/plugin-spec.md`，以及 `npm run dev` 之後的 `http://127.0.0.1:3000/#/dev/components`。Jarvis repo 的其他檔案（ADR、HANDOFF、主 spec、程式碼）不讀；文件不夠用時，把缺什麼寫進本 repo 的 HANDOFF，回 Jarvis repo 處理。
- 測試：`npm test`。CalDAV 用 `node:http` 架一個假伺服器回固定的 XML，不依賴真的 Radicale。至少要涵蓋：全天和跨日行程、重複行程展開後的多筆、§5 每一種狀態、時區換算、`412` 衝突、帳號密碼缺漏。
  v0.5 另外有假的 iCloud（不展開重複行程、有一本提醒事項清單）和假的訂閱網址伺服器（`ETag`／`304`、`404`），以及 `rrule.test.js`。
  v0.6 另外有 `limits.test.js`：很慢、很大、把人引到別台主機的伺服器，時間用十分之一。
- 手動測：PC 上可以直接連 nas 的 Radicale（PC 在 tailnet 上）；用一個測試用的行事曆，不要動真的行程。
- 發佈：推到 GitHub，每一版打同名 tag（`v0.4.1`）；tag 打了就不改，有問題就升版號（plugin-spec §9「版本」）。nas 上在 Jarvis 的市集頁 `#/market` 安裝：官方目錄（Jarvis 那邊加進去的 tag，預設裝最新的那個，使用者只會在新版加進目錄後看到「更新到 v…」），或「自行加入」貼網址（檢查更新一律抓 `main` 最新的 commit）。`scripts/plugin.sh` 留著當救援用。安裝精靈只支援公開 repo（clone 時不帶帳號）；本 repo 已經公開（`https://github.com/Lodiance/Jarvis_Plugin_Calendar`），可以用精靈裝。

## 14. 待決

- 重複行程要不要支援「只改這一次」或「改整個系列」（v0.x 先不支援）。
- 要不要讓使用者隱藏某幾本行事曆（例如 iCloud 的生日）：v0.5 全部顯示。
