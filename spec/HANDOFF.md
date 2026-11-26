# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：進行中（等 nas 驗收）
規格 0.5 的部分已完成並 push（`2749430`）：manifest 加了 `services.caldav`，kit 0.5，帳號底下沒有行事曆時 `setup` 會自動建一本。測試 32 個全過。
Jarvis（`dashboard-84` session）說 0.5 已定案，nas 已升級、清乾淨，等我們從零安裝驗收。

## 改到哪
- 程式碼沒有進行到一半的改動，工作區乾淨。
- vault 的 spec 副本還沒同步（`/wiki-sync-check`，使用者手動複製）；Wiki 的 Jarvis 頁面也還停在 0.3。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑還是搬家前的舊路徑：使用者說 vault 先不管，等他給新位置再改。
- 版號 0.4.0（tag `v0.4.0`）是規格 0.5 的第一版；nas 驗收還沒做，驗收發現問題要改程式的話，修完要再升版號、打新 tag（已上架的版本不能改內容，plugin-spec §9）。
- 自動建的「行事曆」沒有 `calendar-timezone`：時區靠精靈設定那一步填，沒填就是 `Europe/London`（spec §2）。
- 0.3 新元件（`adaptive`、`agenda.bars/allday/strike`、`calendar.items/selected`、`grid` 比例、`dialog: "wide"`）還沒用。
- `calendar.create` 不附 `examples`（spec §10），否則 check 會真的新增行程。
- 不能把行程搬到別的行事曆；重複行程只讀。

## 當前假設（未驗證）
- 真的 Radicale 接受我們送的 `MKCALENDAR`（只對假伺服器測過）。
- 畫面沒在主程式驗證過；Radicale 的 `UID` `prop-filter`、iPhone 對 UTC 時間的顯示只對假伺服器測過。
- nas 上 `network: true` 的容器能透過 `jarvis-services` 連到 Radicale。

## 下次第一件事
使用者照 `spec/nas-acceptance.md` 在 nas 從零驗收（A–H 段，結果填在最後的「紀錄」表）。比對的 jarvis StartedAt 是 `2026-11-20T10:59:41Z`。
拿到紀錄後：Jarvis 或文件的問題用 SendMessage 告訴 `dashboard-84`（他們先補文件再回覆），驗收結果也回報給它；calendar 自己的問題記進這裡再修。
