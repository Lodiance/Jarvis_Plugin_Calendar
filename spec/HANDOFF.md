# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：進行中（等 nas 驗收）
0.4.1（tag `v0.4.1`）已 push：給使用者看的文字照 plugin-spec 0.5 改成白話，改帳號密碼的地方指市集頁。要請 Jarvis 的 `dashboard-b3` 把 v0.4.1 加進官方目錄，nas 才能照手冊驗收。

## 改到哪
- 程式碼沒有改到一半的東西。
- `spec/nas-acceptance.md` 已改寫成市集頁 `#/market` 的流程，StartedAt 對 `2026-11-26T09:36:34Z`。
- vault 的 spec 副本還沒同步（`/wiki-sync-check`）；Wiki 的 Jarvis 頁還停在 0.3。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑還是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」，PC 開發時其實在 `#/dev/plugins`：plugin-spec §1 規定這樣寫。
- 驗收修了程式就要再升版號、打新 tag（已上架的版本不能改，plugin-spec §9）。
- 自動建的「行事曆」沒有 `calendar-timezone`：靠精靈的設定那一步填。
- 0.3 新元件（`adaptive`、`agenda.bars/allday/strike`、`calendar.items/selected`、`grid` 比例、`dialog: "wide"`）還沒用。
- `calendar.create` 不附 `examples`，不然 check 會真的新增行程。
- 不能把行程搬到別的行事曆；重複行程只能看。

## 當前假設（未驗證）
- 真的 Radicale 收得下我們送的 `MKCALENDAR`（只對假伺服器測過）。
- 畫面沒在主程式驗過；`UID` `prop-filter` 和 iPhone 顯示 UTC 時間只對假伺服器測過。
- nas 上 `network: true` 的容器能經 `jarvis-services` 連到 Radicale。

## 下次第一件事
確認 v0.4.1 已在官方目錄，使用者照 `spec/nas-acceptance.md` 在 nas 從零驗收 A–H，結果填進「紀錄」表。
拿到紀錄後，Jarvis 或文件的問題用 SendMessage 傳給 `dashboard-b3`；calendar 自己的問題記進這裡再修。
