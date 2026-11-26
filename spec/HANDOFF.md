# HANDOFF — calendar

> 這份檔案只描述「當下狀態」,每次 /handoff 覆寫。已完成的事看 git log,
> 未來規劃看 spec,設計決策看 spec/decisions/。

## 狀態：進行中（nas 驗收到一半，0.4.2 等加進官方目錄）
nas 第一輪驗收（0.4.1）做了 A–E，問題記在 `spec/nas-acceptance.md` 的「紀錄」表。0.4.2 修了衝突、加了月份快取和時區選單，請 `dashboard-b3` 加進目錄後從 E2 段接續。

## 改到哪
- 程式碼沒有改到一半的東西。
- v0.5（多來源讀取）只定了方向（calendar-spec §12），還沒寫 ADR。
- vault 的 spec 副本還沒同步（`/wiki-sync-check`）；Wiki 的 Jarvis 頁還停在 0.3。

## 刻意留的洞（不是 bug,別急著修）
- CLAUDE.md 第 5、7 行與 `spec/README.md` 第 4 行的 vault 路徑還是舊的：等使用者給新位置。
- 錯誤訊息只寫「到 Jarvis 市集頁的「已安裝」」，PC 開發時其實在 `#/dev/plugins`：plugin-spec §1 規定這樣寫。
- 快取不照 Jarvis 建議的「只在換月或寫入後重查」：每個請求都用 ctag 問一次，iPhone 的修改才看得到（已告知 Jarvis）。
- 時區選單只列 20 個常用的：主程式的 `select` 不能搜尋，使用者決定不加搜尋。
- AI 呼叫 update/delete 不帶 `etag`，只靠 `If-Match` 防讀寫之間的修改。
- 驗收修了程式就要再升版號、打新 tag（已上架的版本不能改，plugin-spec §9）。
- `calendar.create` 不附 `examples`；不能把行程搬到別的行事曆；重複行程只能看。

## 當前假設（未驗證）
- Radicale 的 `getctag` 在 iPhone 改行程後會變（只對假伺服器測過）。
- 展開的 `REPORT` 帶回的 `getetag` 和用 UID 找到的同一份資源一樣。
- iPhone 存檔時馬上 PUT 到 Radicale；上次 E.7 被蓋掉主要是我們的 bug，不是 iPhone 延遲。

## 下次第一件事
確認 v0.4.2 在官方目錄，使用者照手冊 E2 段更新、重驗衝突和月曆，再做 F–H。StartedAt 對 `2026-11-26T15:24:12Z`。
之後寫 v0.5 多來源的 ADR，和 `dashboard-b3` 一起定帳號密碼欄位怎麼放數量不固定的網址。
