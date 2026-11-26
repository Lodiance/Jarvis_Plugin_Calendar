# calendar — nas 驗收手冊（plugin 規格 0.5）

對應 calendar-spec §12 的 v0.3 驗收項目，以及 Jarvis 那三份需求文件（安裝精靈、移除、服務）的驗收步驟。
那三份文件在 Jarvis repo；本手冊沒寫到、或和它們不一致時，以那三份為準，並記進最後的「紀錄」。

每一步寫「做什麼 → 應該看到什麼」。沒看到就在「紀錄」記下實際行為，不要當場改程式。

## 0. 開始前

- [ ] repo 的 `main` 是要驗收的版本（`2749430` 之後），而且已經 push。
- [ ] nas 是乾淨的：`#/dev/plugins` 沒有任何 plugin、`#/dev/services` 沒有服務；Jarvis 的 `plugins/.staging`、`plugins/.removed` 是空的。
- [ ] 記下 jarvis 容器的 StartedAt：`docker inspect -f '{{.State.StartedAt}}' <jarvis 容器>` → 應該是 `2026-11-20T10:59:41Z`。
      之後每一大段做完都再看一次，**安裝和移除都不該讓它變動**。
- [ ] 準備一支 iPhone（E 段用），在 tailnet 上。

## A. 從零安裝，服務選「現在部署」

1. [ ] `#/dev/plugins` → 安裝 → 貼 `https://github.com/Lodiance/Jarvis_Plugin_Calendar`，分支／tag 留空。
2. [ ] 審核：id `calendar`、版本 `0.4.0`、卡片 `upcoming`、8 個工具（`list`／`month`／`event`／`form` 是 `read`，其餘 `internal`）、
       權限是 `network` 加三個祕密，並標示「可以把帳密送到外面」；`setup.notes` 有顯示，裡面的連結不會自動打開。
3. [ ] 建置完成後出現「服務」那一步，`caldav` 有三個選項（用已部署的／現在部署／自己填）。選**現在部署**，帳號名稱填一個（例如 `jordan`）。
4. [ ] 密碼只顯示一次 → **抄下來**（E 段的 iPhone 和 G 段手動填都要用）。
5. [ ] 填祕密那一步：三欄都顯示「已由 Radicale 填入」，網址是 `http://radicale:5232/<帳號>/`，標籤是「Radicale 網址」「帳號」「密碼」。
6. [ ] 按「測試連線」→ **通過**。（這時 calendar 會在帳號底下自動建一本「行事曆」。）
7. [ ] 再按一次「測試連線」→ 一樣通過（不會多建第二本，E 段用 iPhone 確認只有一本）。
8. [ ] 設定那一步：時區填 `Asia/Taipei`，天數留 3，行事曆留空 → 儲存。
9. [ ] 完成：首頁空位出現「行事曆」卡片，寫「接下來 3 天沒有行程」。
10. [ ] 部署完成畫面有說明「整機備份已經包含 Radicale」。
11. [ ] `#/dev/services` 有 Radicale，看得出 calendar 在用它。
12. [ ] StartedAt 沒變。

## B. 在 Jarvis 裡操作

1. [ ] 卡片的「月曆」→ 寬的對話框：左邊月曆格、右邊當天清單、底部圖例；「‹」「›」「今天」都能換。
2. [ ] 「＋ 新增」：今天、一小時後開始、不填結束 → 卡片和月曆都出現，時間是開始後 1 小時，**時間顯示是台灣時間**。
3. [ ] 新增一個跨兩天的全天行程 → 兩天都有，畫成底色，「全天」。
4. [ ] 新增一個和第 2 步時間重疊的行程 → 兩個都是紅色（時間衝突）。
5. [ ] 新增一個從 5 分鐘前到 1 小時後的行程 → 標「進行中」。
6. [ ] 點一個行程 → 細節有時間、地點、行事曆、狀態；「編輯」改標題 → 回到那天的月曆並有提示；「刪除」先跳確認，確認後消失。
7. [ ] 「設定」把天數改成 5 → 卡片顯示 5 天。
8. [ ] （有 AI 對話的話）問「我明天有什麼行程」→ 會呼叫 `calendar.list`，答案對得上。

## C. 服務的帳號和密碼

1. [ ] `#/dev/services` 重設 Radicale 密碼 → 新密碼只顯示一次，**抄下來**。
2. [ ] 不重啟 calendar，直接重新整理首頁 → 卡片照常（祕密已經同步成新密碼）。
3. [ ] `#/dev/plugins` 看 calendar 的祕密：密碼欄是新的值。
4. [ ] 在服務頁嘗試移除 Radicale → 被拒絕（calendar 還在用）。

## D. 錯誤

1. [ ] `#/dev/plugins` 把 calendar 的密碼改成錯的 → 卡片變紅色「Radicale 帳號或密碼錯誤，到 #/dev/plugins 更新」；測試連線失敗，焦點在密碼欄。
2. [ ] 改回正確的新密碼 → 卡片恢復。
      注意：手動改過的祕密，之後重設密碼不會再蓋掉它（plugin-spec §2），所以這段要放在 C 段之後。

## E. iPhone

1. [ ] 照 Jarvis 服務需求 §7 設好 `tailscale serve`（手動，這是剩下要手動做的兩件事之一）。
2. [ ] iPhone 設定 → 行事曆 → 帳號 → 加入帳號 → 其他 → CalDAV：伺服器填 tailscale serve 的網址，帳號和**目前的**密碼。
3. [ ] 看到一本「行事曆」（只有一本），B 段建的行程都在，**時間和 Jarvis 顯示的一樣**（驗證 UTC 寫入，iPhone 顯示當地時間）。
4. [ ] iPhone 新增一個行程 → Jarvis 卡片最多 5 分鐘後出現（或在月曆裡換一下日子馬上看到）。
5. [ ] 在 Jarvis 編輯第 4 步 iPhone 建的行程 → 成功，iPhone 上跟著變（驗證用 `UID` 找行程）。
6. [ ] iPhone 建一個每天重複的行程 → Jarvis 每天都有一筆；點開只顯示「這是重複行程，請在 iPhone 修改」，沒有編輯和刪除。
7. [ ] 衝突：在 Jarvis 打開某個行程的編輯表單先不送出 → iPhone 改同一個行程 → 回 Jarvis 送出 → 提示「行程在別處被改過，已重新載入」，顯示 iPhone 改過的版本。

## F. 移除、還原、徹底刪除

1. [ ] `#/dev/plugins` → calendar →「移除」→ 卡片消失；nas 上 `docker ps -a`、`docker images`、`docker network ls` 都沒有 calendar 的東西；
       程式和 `DATA_DIR` 在 `plugins/.removed/`。
2. [ ] Radicale 還在，iPhone 上的行程都還在。
3. [ ] 「還原」→ 要重新確認權限；祕密沿用（不用重填）；設定還是 5 天、`Asia/Taipei`；卡片回來。
4. [ ] 「徹底刪除」→ `plugins/.removed/` 是空的；`#/dev/plugins` 沒有 calendar 的祕密；Radicale 和行程還在。
5. [ ] StartedAt 沒變。

## G. 舊版安裝、改版、回滾（自己填祕密）

1. [ ] 馬上重裝，分支／tag 填 `v0.3.0`（規格 0.4 的舊版，沒有 `services`）→ 精靈**沒有**服務那一步。
2. [ ] 自己填：網址 `http://radicale:5232/<帳號>/`、帳號、目前的密碼 → 測試連線通過（帳號底下已經有「行事曆」，不會再建）。
3. [ ] 設定改天數 7 → 卡片顯示 7 天，看得到 iPhone 的行程。
4. [ ] 「檢查更新」→ 看到預設分支最新的 commit、版號、權限差異（應該沒有多要的權限）；記下精靈對新的 `services` 怎麼處理。更新。
5. [ ] 更新後 `DATA_DIR` 都在：還是 7 天；卡片正常。
6. [ ] 「回到上一版」→ 回到 `v0.3.0`，卡片正常，還是 7 天。
7. [ ] StartedAt 沒變。

## H. 取消安裝

1. [ ] 徹底刪除 calendar → 重新安裝，走到填祕密那一步時按「取消安裝」→ `plugins/.staging` 是空的，`docker ps -a`、`docker images` 沒有 calendar，`#/dev/plugins` 沒有它。
2. [ ] StartedAt 沒變。

## 收尾

- [ ] 決定要不要留著正式使用。要留的話，用 A 段的流程從 `main` 重裝，服務選「用已部署的」。
- [ ] 把「紀錄」整理好交給 Claude：它會轉給 Jarvis 的 `dashboard-84` session（文件沒寫到的行為，Jarvis 會先補文件再回覆），calendar 自己的問題記進 HANDOFF。

## 紀錄

| 步驟 | 預期 | 實際 | 誰的問題（calendar／Jarvis／文件） |
|---|---|---|---|
| | | | |
