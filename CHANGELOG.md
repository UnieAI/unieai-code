<!--
How to keep this file up to date (UnieAI Code release step)

1. Before tagging, draft the new section from our own commits since the
   last release tag (upstream Codex commits are left out):

       python3 scripts/unieai_changelog_draft.py --version 0.0.38

2. Rewrite the draft for users (not as commit subjects), merge related
   commits into one bullet, drop internal refactors / tests / CI noise,
   and paste it at the top as "## <version> — <YYYY-MM-DD>".
   If the release merges upstream Codex, add one line
   "Merged upstream Codex through <commit> (<date>)" instead of listing
   upstream's commits.
3. Update the "What's new" list in README.md to the new version's highlights.
4. Commit, then push the `npm-v<version>` tag. The npm-release workflow fails
   at its first job if this file has no "## <version>" heading.

Groups, in this order, only the ones a release needs:
New, Improved, Fixed, uac engine, Login & models.
-->

# Changelog

What changed in each release of UnieAI Code (`@unieai/code`, the `unieai`
binary), newest first. Releases are the `npm-v*` tags of this repository.

UnieAI Code is a fork of [openai/codex](https://github.com/openai/codex). This
file lists only UnieAI's own changes; when a release brings in upstream Codex,
it says how far. Upstream's own changes are listed on the
[openai/codex releases page](https://github.com/openai/codex/releases).

"uac" is the UnieAI agent engine (unieai-agent-core, on rabi-harness),
the default since 0.0.28; "codex" is the original engine. Switch with `/engine`.

## Unreleased

### New

- **Move a conversation and its project to the cloud (preview; Rabi has not opened it yet).**
  `/cloud` lists what would be sent, `/cloud send [what to do next]` moves it, and `/cloud pull`
  or `unieai cloud pull` brings the work back as a new branch. Files that usually hold
  credentials stay on your computer. Until Rabi opens it, the commands say so and send nothing.
  A phone paired through Remote Control can start the move too, after showing what would be sent.

### Improved

- **Remote Control is listed as a preview, with its current status.** UnieAI Code's side is
  ready; Rabi (rabi.unieai.com) has not opened its relay yet, and `/remote-control` and
  `unieai remote-control` say so in plain words. A relay you host works today with
  `unieai remote-control start --relay <URL>`.

## 0.0.51 — 2027-01-01

### Improved

- **`/remote-control` 會直接說明服務尚未開放。** 中繼服務還沒開啟時會清楚告知，
  不再一直等待沒有回應的連線。
- **關閉 `session_mesh` 後，TUI 不再開啟對話資料庫**，只由背景服務使用。

### Fixed

- **模型只呼叫工具、一直不說話時，Rabi 會提醒它先交代進度。** DeepSeek 等模型常連續
  執行很多步都沒有文字；原本的提醒在工具結果之後的步驟不會送出，現在會了。模型最後
  也會在回覆裡寫出完整答案，不再只說「在上一則」。
- **用 Tab 排隊的訊息不再退回輸入框。** 回合結束時，排隊中的訊息會照順序送出；模型已經
  回答過的補充訊息，也不會要你再送一次。回答途中先補一句、再排一句時，會先答完補的那句，再送排隊的訊息。
- **使用 UnieAI 時，`/usage` 一律顯示 UnieAI 的用量**，就算這台電腦也登入過 ChatGPT。
- **對話標題與搜尋結果不再漏掉前半段文字**：訊息裡寫到「My request for UnieAI Code:」
  這類標題時，以前只會留下最後一個標題之後的內容。

## 0.0.50 — 2026-12-31

- Merged upstream Codex through
  [`cfbdbdcc4a`](https://github.com/openai/codex/commit/cfbdbdcc4a) (2026-12-28).

### New

- **Windows：Rabi 的 shell 指令改在 WSL 2 的沙盒裡執行。** Windows 上的指令會進 WSL 2，
  用 bubblewrap 隔離，跟 Linux 一樣受目前的權限設定限制。沒裝好 WSL 時
  不會開始對話，並說明怎麼安裝；要改用較弱的 Windows 原生沙盒，請自行設定
  `UNIEAI_WINDOWS_SANDBOX=native`。
- **瀏覽器控制（預設關閉）。** 透過 Chrome 擴充套件，讓工作階段讀取與操作瀏覽器分頁；
  擴充套件上架前要自己開啟。說明見 [docs/unieai/browser.md](docs/unieai/browser.md)。

### Improved

- **還不能用的指令不再出現在選單。** 以前標成「coming soon」，現在直接藏起來；硬打
  指令仍會說明還不支援。上游新增的 `/persistent`（Rabi Harness 下）與 `/dot` 也一併藏起。
- **關掉終端機後，Remote Control 繼續運作。** 開著 Remote Control 時 server 會留著，重新
  啟動後同一個帳號會自動恢復；用
  `unieai remote-control stop` 結束。
- **Rabi Harness 升級到 0.4.0-rc.2。** 既有對話照常接續。Rabi 已移除 `ralph` 與
  `workflow` 工具，長時間工作請改用 `/goal`。對話標題等輔助請求固定使用目前的模型。
- **需要 Node.js 24.22.3 以上（24.x），或 26.13.1 以上。** 版本不符時 `unieai` 會說明
  怎麼升級，並直接停止，不會啟動。Node 22 不再支援。
- **環境沒設定好就不啟動，並說明怎麼設定。** Linux 沒有可用的沙盒（bubblewrap 或
  Landlock）、Windows 沒有可用的 WSL 2，或 Rabi Harness 啟動失敗時，會列出要執行的指令
  後停止。以前會帶著警告繼續，或自動改用 codex 引擎。
- **從 0.0.40 以前的版本升級時，uac 的舊對話不再自動搬過來。** 舊檔案不會被刪；要保留
  舊對話，請先升到 0.0.49 啟動一次，再升到這一版。
- **`unieai exec` 跟 TUI 用同一個引擎。** Rabi 帳號現在可以跑 `unieai exec`；
  `exec review` 仍走 codex。

### Fixed

- **Remote Control 斷線後，瀏覽器會自己接回來。** 以前中斷後畫面可能停在舊狀態，或讓
  沒有回應的請求一直等；重連途中的重複重設訊號也不再弄壞連線。
- **被停止的回合顯示為「已中斷」**，不再顯示成完成。
- **閒置時不再一直重畫終端機。** 以前就算沒有任何變化，每秒也會重畫一次以上。
- **`/config` 的服務清單會列出 UnieAI**，換到別的服務後可以切回來。
- **背景指令比 agent 晚結束時，Rabi 不再整個結束。** 以前之後每一回合都會出現
  「unieai-control is not reachable」。
- **續接時指定的 `-s` / `-a` 會真的套用到正在執行的工作階段**，回報的權限設定也一致，
  重新啟動後仍保留。
- **同時開兩個 uac server 不再互相覆蓋控制連線。**
- **還原對話後畫面更新失敗時，會重新載入該對話**，不再結束程式。
- **回合進行中補送圖片，不再讓整個對話無法繼續。**
- 終端機標題顯示 UnieAI Code。

### Login & models

- **帳號可用的模型變動時，執行中的工作階段會跟著更新**，不必重開。

### Upstream

- 工作進行中也能切換工作階段、開啟設定選單；側欄與對話有上一頁／下一頁。
- 全螢幕對話裡，一組工具呼叫中的每個指令可以分別展開。
- `unieai exec` 與 `review` 支援 `--verbosity`；目標進行中時 `exec` 會等到目標完成。
- Linux 沙盒：多個指令同時執行時共用的掛載點不再互相影響。

## 0.0.49 — 2026-12-04

- Merged upstream Codex through
  [`8e5955ebab`](https://github.com/openai/codex/commit/8e5955ebab) (2026-12-04).

### Fixed

- **`/new` 不再把工作階段切到 openai。** 0.0.48 合併上游後，沒有設定
  `model_provider` 時（一般情況），`/new` 與 command center 開的新工作階段會改用
  `openai` provider；現在跟啟動時一樣用 `unieai`。
- **思考折疊行回來了。** 0.0.48 在預設的全螢幕畫面裡不再顯示「第一句……
  (ctrl+t)」那行思考；現在恢復。在一組工具呼叫中間的思考，折疊行會排在那組之後。
- **Rabi 的批准卡不再把工具名稱當成理由。** 以前卡片標題是 `bash` 之類的工具名，
  現在只顯示要執行的指令。
- `/permissions` 的 Full Access 說明、`unieai doctor` 的提示，以及 `--approve-for-me`
  與 `unieai exec` 新的登入提示不再寫 `codex`。

### Upstream

- `unieai exec --cloud` / `--cloud-env` 可以不互動地跑 Cloud 任務；`exec --json`
  保留 agent 訊息的 phase。
- `--approve-for-me` 只套用在第一個對話（`unieai agents` 除外）。
- `/cd`、權限等 TUI 執行時設定改為各後端分開保存；自訂狀態列在輸入變更時更新、
  讀取失敗會重試；側欄檔案預覽的訊息更清楚。
- 啟動時終端機探測逾時，離開時會清掉殘留的滑鼠回報，不再在 shell 留下亂碼。
- 第一次 WebSocket 重試等待較久時會顯示出來。
- 背景壓縮遵守每個對話的自動壓縮設定；外掛變更時重新整理技能清單；MCP 表單保留
  整數精度。
- 企業政策設定 `allow_local = false` 時，本機工作階段不會啟動。

## 0.0.48 — 2026-12-03

- Merged upstream Codex through
  [`c32c14c4a7`](https://github.com/openai/codex/commit/c32c14c4a7) (2026-12-03).

### Fixed

- **同一台機器每個視窗的思考強度不再各自不同。** config.toml 的
  `model_reasoning_effort` 以前在 uac 新開的工作階段裡被忽略，回合用的是 Rabi
  的預設強度；只有用 `/model` 調過的視窗才照設定跑。現在新工作階段一律用
  config.toml 的強度，續接時指定別的強度也會生效。
- **續接的工作階段顯示它真正的權限與強度。** 以前開啟或續接時回報的是「這個
  視窗」的設定：用 `/permissions` 設成永不詢問的工作階段，在另一個視窗會顯示
  on-request（實際上仍然不問）。不使用 thread store 的續接也會套用 `-s` / `-a`。
- **每個 UnieAI gateway 模型都能調思考強度**，不再只限 deepseek-v4 開頭的
  模型（Qwen3.6、Claude 名稱的路由也支援 none 到 max）。自架伺服器維持原規則。
- **Rabi 問問題時可以複選。** `ask_user_question` 的 `multiSelect` 以前在轉給
  TUI 時被丟掉；現在多選題以 `[ ]`/`[x]` 顯示，空白鍵或數字鍵切換，Enter
  送出全部勾選項，Tab 寫備註。單選題不變。

### uac engine

- **回合進行中開啟工作階段，看得到這一回合到目前為止的內容。** 以前在回合
  中途開啟（Remote Control 的瀏覽器或第二個 TUI）只看到「工作中」，連使用者
  的訊息都沒有，直到回合結束。
- **Remote Control 的瀏覽器可以讀 TUI 旁邊顯示的資訊**：較早的歷史、執行中
  指令的輸出、背景終端機、上下文用量與目標。都是唯讀，寫入（例如終止背景
  終端機）仍被拒絕。
- **模型連續兩步工具呼叫都沒說話時，會被提醒說明在做什麼**（每回合最多 8
  次，只在 CLI）。開啟思考的 DeepSeek-V4.1-Flash 常在前幾步之後就只在思考裡
  說話，畫面上看起來像沒有動靜。
- **同一個編輯來回改就會被擋下。** 一個回合裡同樣的檔案編輯第三次不會再做；被
  擋第五次時，回合會收尾並請模型整理目前狀況，不再原地打轉。apply_patch 也接受
  unified diff 的 hunk 標頭（`@@ -a,b +c,d @@`）。
- **Rabi 的 DeepSeek 元件一律關閉。** 以前環境或專案 `.env` 有
  `DEEPSEEK_API_KEY` 時，引擎一啟動就會帶那把 key 連 api.deepseek.com，遙測也會
  送到 DeepSeek 的收集器。現在不論哪個模式都關掉，升級引擎時若出現新的同類元件，
  測試會擋下。
- **npm 安裝與離線包鎖定每個相依套件的版本。** 以前只鎖 `@unieai/*`，其餘約
  250 個套件會隨時間漂移；現在照 lockfile 的精確版本安裝，離線包偏離 lockfile
  就會建置失敗。

## 0.0.47 — 2026-11-26

- Merged upstream Codex through
  [`3f65e9f131`](https://github.com/openai/codex/commit/3f65e9f131) (2026-11-25).
- Rabi Harness 換到 Rabi 0.2.2-rc.5。

### New

- **思考會出現在畫面上，預設折疊成一行。** 每段思考在歷史紀錄裡顯示第一句（灰色
  斜體，句尾 `(ctrl+t)`），完整內容在 transcript（`Ctrl+T`）。以前思考只放在
  transcript，模型只在思考裡說明自己在做什麼時，畫面上就只剩一串沒有任何說明的
  工具呼叫。
- **`/mcp callback <url>`：瀏覽器在另一台電腦也能完成 MCP 登入。** 登入時一定會印出
  授權網址；瀏覽器跳轉到 `http://localhost:…/callback` 卻連不到這台機器時，把那個
  網址貼回 `/mcp callback`，就會轉交給本機正在等的登入。會先檢查 state、主機、
  連接埠與路徑，對不上就拒絕。
- **MCP 登入等候時間可以調整，callback 頁面也不再亂報成功。**
  `mcp login --timeout-secs` 或設定檔的 `mcp_oauth_login_timeout_secs`（預設 300 秒）；
  state 不符時頁面顯示失敗，不再顯示「Authentication complete」。說明見
  [docs/unieai/login.md](docs/unieai/login.md)。
- **commit 與 PR 會標成 UnieAI Code 協作（Rabi Harness）。** commit 結尾加
  `Co-Authored-By: UnieAI Code <rabi@unieai.com>`，PR 說明預設加
  「🤖 Generated by UnieAI Code」。可以在 `config.toml` 的 `[attribution]`
  用 `commit`／`pr` 改寫或設成空字串關掉。

### Improved

- **resume 快很多。** 125 個回合的大 session 從約 10 秒降到約 4.8 秒（server
  剛啟動）或 0.7 秒（server 已在跑）；中型 session 從約 6 秒降到 2.8／0.45 秒。
  歷史改成分頁載入，只讀畫面要顯示的回合；讀過的歷史有快取；第一個畫面不用再等
  session 開啟與 MCP 連線。
- **TUI 版面跟 codex 一樣。** 常駐的待辦／subagent 面板改成選用
  （`[tui] agent_tree = true` 才開），預設用 codex 的計畫卡與 agent 切換方式。
- **開 session 更快。** 多台 MCP 伺服器同時檢查登入狀態，不再一台等完換下一台；
  Rabi 啟動使用 Node 的編譯快取，每次約省 0.6 秒。

### Fixed

- **OAuth 登入的 MCP 伺服器（例如 UnieAI Space）在 Rabi Harness 下終於用得到。**
  以前 token 沒有傳進引擎，伺服器直接被略過，模型拿不到工具，只好自己去猜 resource、
  甚至自己寫 OAuth。現在用 `/mcp` 登入一次就能在每個 session 使用，token 快到期時
  會自動更新（只由一個地方更新，不會撞到 Space 的 refresh token 輪替）。
  沒登入的伺服器會提示執行 `/mcp login <name>`。
- **resume 後的工具卡顯示輸出了。** 以前每個工具都停在「執行中」、沒有輸出
  （Rabi 0.2.2 改了工具結果的格式）。
- **codex 引擎的 subagent 收得到任務了。** 用 UnieAI 等非 OpenAI 的 provider 時，
  `spawn_agent`／`send_message` 交給 subagent 的文字是加密格式，只有 OpenAI 讀得懂，
  轉換時被整段丟掉，subagent 收到的是空任務。現在非 OpenAI provider 改用明文。
- **核准卡顯示要核准的內容。** 改檔案的核准卡會顯示 diff；執行指令的核准卡顯示
  那行指令，不再是一整串 JSON；MCP 工具顯示工具名稱與參數。

- **等指令跑完時插話，模型會馬上看到。** 以前模型輪詢一個長指令（build、測試）時
  最多等 300 秒，期間你說的話要等它等完才送到；現在一插話就停下來讀，指令照樣在背景跑。
- **peer 工具不再跑錯視窗，也不會再卡住整個 session。** 同一個 session 開在兩個視窗、
  或最早的視窗已經切到別的 session 時，`list_peers`／`send_peer_message` 會在錯的視窗
  執行（清單裡出現自己、聯絡不到別人），甚至沒有回應、中斷也停不下來，之後每次送出都是
  「a prompt is already in flight」。現在由你正在打字的視窗執行，中斷一定會結束它。

### Rabi Harness

- **上下文壓縮不再那麼頻繁。** 128k 視窗以前在約 65k 就壓縮（設定被一個為 1M
  視窗設計的預設值蓋掉），現在照設定在 75% 才壓縮；64k 以下的視窗以前根本不會
  自動壓縮。大型工具輸出改存檔案（spill）的設定也重新生效。
- **MCP 工具很多時改成按需載入。** 工具定義超過上下文 10% 時（Space 的 118 個工具
  約 2.7 萬 token），先藏在 `tool_search` 後面，用到才載入。
  `UNIEAI_TOOL_SEARCH=off|on|auto:<百分比>` 可以調整。
- **更會分派 subagent。** 提示詞說明什麼時候該平行分派（獨立的子任務、大範圍搜尋、
  驗證）、什麼時候自己做，以及怎麼交代任務。
- **做事前會先說一句在做什麼。** 提示詞明確告訴模型使用者看不到它的思考。
- 畫面上的「uac」都改叫 Rabi Harness（`/engine rabi`；舊名 `uac` 仍可用）。

## 0.0.46 — 2026-11-23

### New

- **思考強度（reasoning effort）現在真的調得動。** 選到支援的模型時，`/model`
  會多一層七個等級（`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`），
  也可以在對話中按 `Alt+.`／`Shift+↑` 提高、`Alt+,`／`Shift+↓` 降低，或寫進
  `~/.unieai/config.toml` 的 `model_reasoning_effort`。以前這個旋鈕完全不出現：
  沒有任何一層告訴模型清單「這個模型有哪些等級」，rabi 就不提供這個選項。
  現在 gateway 有宣告就用它宣告的（`reasoning_levels`／`reasoning_efforts`），
  沒宣告時 DeepSeek V4 系列按家族補上；其他模型仍然不顯示，而不是送一個會被
  忽略的參數。選到模型沒有的等級時，engine 只寫一行 log 並保留原本的等級，
  不會讓整個 turn 失敗。說明見 [docs/unieai/reasoning.md](docs/unieai/reasoning.md)。
- **uac 的「Thinking」區塊現在有內容了。** rabi 一直都在送思考文字，但被放進
  reasoning 項目的 `content` 欄位——那是只有 `show_raw_agent_reasoning = true`
  才顯示的原始 CoT 通道（預設關），而畫面上收合的 Thinking 區塊讀的是 `summary`
  與 `item/reasoning/summaryTextDelta`。現在思考文字走 `summary`，模型在回合中間
  的旁白仍照舊即時出現在工具卡上方。
- **找得回以前的對話：跨 session 全文搜尋。** uac 多了六個工具——
  `session_search`（同一個 workspace 裡的歷史對話，每個 session 回一個最相符的事件與標題）、
  `session_event_search`／`session_event_read`／`session_event_trace`（單一
  session 內的事件與血緣）與 `session_trace`。索引是第一次搜尋時才對既有的
  session 檔現建的（`openAt: first-search`），平常不佔記憶體，也不會在你的
  session 目錄留下額外檔案；範圍限於同一個 workspace。問「上次那個
  callback 是怎麼修的」不必再自己翻記錄。
- **`ralph`：可以放著長跑的工作流。** 給它一個不變的目標，它會一輪一輪
  開全新的子代理去做（每輪換一個乾淨的 context，共享的只有 workspace，
  最多 64 輪），直到某個子代理回報完成、回報卡住、或到達上限才停；中途
  每一步都照常出現在對話裡，也能隨時打斷。適合「跑到測試全綠」這類
  沒有固定步驟的收尾工作；同一個 session 內的長跑仍用 goal 系列。
- **`/debug-m-drop` 真的會清掉記憶。** 以前只印一行空殼訊息；現在兩個引擎都
  走 `memory/reset`，成功時回「Reset local memories.」，失敗時把原因說出來。

### uac engine

- **`none` 現在真的等於「不要思考」。** codex 的等級名稱 `none` 會轉成 rabi 的
  `off`，送給 gateway 的值是 `"none"`。在這之前 uac 把 `off` 當成「這個參數不要
  送」，等於用供應商預設值 —— 模型照樣會想。
- **引擎改名為 Rabi Harness。** `/engine` 選單、`/context` 與狀態列一律顯示
  `Rabi Harness (uac)`，說明文字改成 `rabi-harness over ACP`。引擎 id 仍是
  `uac`，`rabi`、`rabi-harness`、`unieai-agent-core` 也都還能打。
- **`ptc` 與 `creator`（cordis）從引擎選單移除。** 這兩個模式要有 rabi web app
  的 cordis 檢視才有意義，走 ACP 時只有一個空殼；手動寫在模式檔裡仍然有效。
  舊設定停留在這兩個模式時會自動回到 `standard`，不會卡住。

### Improved

- MCP 的說明改指向本專案自己的 [docs/unieai/mcp.md](docs/unieai/mcp.md)
  （原本指向上游 codex 的文件，內容對 `~/.unieai/` 不成立）；`unieai mcp list`
  在完全沒有設定 server 時會直接說怎麼加第一個。
- 在 codex 引擎打 `/loop` 不會再被當成一句普通訊息送給模型：它會說明這個
  指令要 rabi 引擎（`/engine` 切換）。uac 上不受影響。
- **401 不再是只有一句 `invalid_api_key`。** 當 gateway 拒絕這台機器的 key
  （`401 invalid_api_key`／`invalid_token`），uac 會先說清楚是哪一個 gateway
  拒絕、這台機器登入的是哪個產品、該跑哪一個指令修好（`unieai login sync`、
  `unieai login`，或把 Studio 的 key 送到 Rabi 端點時要 `unieai login --rabi`），
  再附上 rabi 原本的錯誤字串供回報；它不會被當成用量上限，也不會假裝會重試。

## 0.0.45 — 2026-11-22

### New

- **`unieai mcp login` can finish an MCP server's OAuth sign-in when the
  browser runs on another machine.** Add `--remote` and Code asks Rabi for a
  short-lived rendezvous instead of listening on a localhost port: the terminal
  prints one link, you authorize in any browser you already have open, and the
  waiting command completes by itself — no pasting a callback URL, no SSH port
  forwarding, no tunnel. The PKCE verifier, the state and issuer checks, the
  token exchange and the stored MCP credential all stay in Code; Rabi only
  carries the authorization code, and it never sees your account token or the
  MCP request headers. One sign-in lasts at most 10 minutes, Ctrl-C cancels it,
  and `--remote-url` points the rendezvous at a self-hosted Rabi. Without
  `--remote` nothing changes.
- Needs the matching Rabi build: `/api/mcp/oauth/remote/*`, and an MCP
  authorization server that names `iss` in its authorization response and
  supports dynamic client registration (or a client registered for the public
  callback). Remote mode cannot be combined with
  `--oauth-client-registration cimd`, and it says so instead of trying.

## 0.0.44 — 2026-11-22

### Improved

- **A Rabi plan shows the allowances it actually has: a 5-hour window and a
  rolling week.** `/usage` on a Rabi sign-in draws those two — used and limit
  in model-cost USD, and when each resets — and the status line's 5-hour and
  weekly items fill in from the same numbers. A window that runs out warns once
  in the conversation, like Studio's does. The six per-feature gauges (vision
  pages, agent sessions, agent tokens, chat tokens, MCP calls, tool calls) are
  retired and no longer shown: no plan capped them, and nothing was charged
  against them.
- When the allowance belongs to UnieAI Studio, or the machine has no account,
  `/usage` says who meters it instead of drawing an empty Rabi meter.
- Needs the matching Rabi build: `GET /api/desktop/usage` now answers a
  `windows` block. Until Rabi serves it, `/usage` reports that this Rabi does
  not offer plan usage yet rather than claiming the plan has no limit.

## 0.0.43 — 2026-11-21

### New

- **`unieai kube` — kubectl for UnieAI Studio vClusters.** After `unieai login`
  (Studio), `unieai kube kubeconfig <vCluster>` writes a kubeconfig that holds
  no secret: kubectl runs `unieai kube token`, which exchanges your Studio
  sign-in for a 15-minute token for that vCluster, caches it (owner-only) and
  renews it before it expires. Access follows the roles assigned to you in the
  vCluster's project, and stops within 15 minutes of being revoked. CI uses a
  project machine identity key in `UNIEAI_MACHINE_KEY` instead of a sign-in.
  `unieai kube logout` (or `unieai logout`) clears cached tokens. See `docs/unieai/kube.md`.

## 0.0.42 — 2026-11-20

### Fixed

- **Windows: leaving Full Access.** On Windows, once a uac session was set to
  Full Access, choosing Default again only printed "Windows sandbox setup
  requires local connections and executors" and the permissions stayed on
  Full Access. uac sessions now tell the TUI that the uac engine confines
  commands itself, so `/permissions` switches freely, as on macOS and Linux.

## 0.0.41 — 2026-11-20

### Fixed

- **Rabi sign-ins work again.** Rabi moved to https://rabi.unieai.com. The old
  address redirects there, but the redirect dropped your login, so requests
  failed with 401. UnieAI Code now uses the new address, and a login saved
  against agent.unieai.com is moved to it when it loads; you do not need to
  sign in again. Remote Control uses the new address too.

### uac engine

- **uac runs on Rabi,** UnieAI's build of the agent harness (`@unieai/rabi`,
  rabi-harness 0.2.1-rc.3; same code as before, new names). Your sessions,
  settings and attachments move to `~/.unieai/uac/rabi-home` on first start,
  and older conversations resume as before. If an older UnieAI Code is still open, the move waits until it closes; resuming a
  conversation that is still open there asks you to close the older window
  first. The variables are now `RABI_HOME` and `UNIEAI_RABI_*`.

## 0.0.40 — 2026-11-18

### Fixed

- **uac runs on Windows.** On Windows the uac engine never started, so every
  session fell back to codex; the server log showed
  `listen EACCES: permission denied …\uac\app-server.sock`. Node cannot
  serve a Unix socket on Windows, so there the uac server now listens on a
  loopback port (127.0.0.1) that only accepts clients presenting a random
  token. The token is kept in your own `uac` directory. rabi's control channel
  uses a named pipe there. macOS and Linux keep using Unix sockets.

## 0.0.39 — 2026-10-24

A fix release for 0.0.38, which could not start the uac engine on any
install.

- Merged upstream Codex through
  [`970111f6cb`](https://github.com/openai/codex/commit/970111f6cb) (2026-10-23,
  124 commits). Notable: a model the provider does not have now fails the turn
  instead of being retried, reasoning-effort overrides are on by default,
  a `/` command keeps its prefix in the editable composer text, consecutive
  prompts in the background transcript are grouped, retained reasoning is no
  longer counted twice in token usage, and SQLite databases on NFS use DELETE
  journaling (`unieai migrate-nfs-db` converts existing ones).

### Fixed

- **uac starts again.** The 0.0.38 package left out a module the uac server
  imports, so uac died at launch with `ERR_MODULE_NOT_FOUND` and the session
  fell back to codex. On a Rabi account that showed up as
  `404 Not Found … /api/desktop/v1/responses`, since Rabi serves only chat
  completions. The release build now fails if a shipped module imports a file
  that was left out.
- **Windows reports its real version.** Windows builds always reported
  `0.0.22-dev-uc0.5.0-ac0.4.0`, whatever the release, so updating seemed not
  to work and the update notice kept coming back.
- **The welcome logo stays.** A warning shown at launch (such as uac not
  starting) no longer clears the logo a moment after it appears.

### uac engine

- rabi-harness 0.2.1-rc.3.

## 0.0.38 — 2026-10-22

- Merged upstream Codex twice: through
  [`66d0de9983`](https://github.com/openai/codex/commit/66d0de9983) (2026-10-20,
  106 commits) and through
  [`067249a283`](https://github.com/openai/codex/commit/067249a283) (2026-10-21,
  35 commits). Notable: `$` mentions rank by what you picked recently, async
  question prompts render as Markdown, Up recalls the prompt given on the
  command line, `/permissions` holds queued prompts until its menu is open,
  the model list is kept when a refresh fails, and a thread keeps its model
  settings when resumed. The Rust toolchain is now 1.99.1.

### New

- **`/usage` for UnieAI Studio plans.** Without a ChatGPT login, `/usage`
  shows your Studio plan: the 5-hour and weekly windows (% used and when they
  reset), extra usage with a switch that asks before it bills API credits,
  credit grants and when they expire, and your wallet with its monthly limit,
  plus Manage plan and Top up credits links. Plan usage also feeds `/status`,
  the composer's usage notice and the 5-hour / weekly status-line items, on
  both engines. Studio spends grants first, then the plan windows, then (with
  extra usage on) the wallet.
- **`/tasks`** (also `/ps`) lists subagents and commands left running in the
  background, with status, run time, tokens, model and last action. Open one
  to see its transcript or recent output, or stop it.
- **Remote Control (uac, preview).** `/remote-control` and
  `unieai remote-control [start|stop|devices|revoke]` show a pairing link and
  QR code so a browser can follow a session, send prompts, answer approvals
  and questions, and interrupt. The connection is end-to-end encrypted: the
  relay only passes ciphertext. While it runs, the status line shows
  "Remote: N viewers". UnieAI's hosted relay is not live yet, and
  `/remote-control` says so. Until it is, Remote Control needs a relay you
  run yourself: `unieai remote-control start --relay <URL>`, or set
  `UNIEAI_REMOTE_RELAY_URL`.
- **Artifacts (uac, preview).** The agent can publish a web page to your
  UnieAI Rabi gallery with `publish_artifact`, and update the same page in
  place when it publishes from the same path again. A bundled artifact skill
  tells it how. `unieai artifact list | open | delete | publish | set` does
  the same from the shell. Artifacts need a Rabi sign-in, and depend on
  Rabi's Artifacts service, which is still rolling out.

### Improved

- The agent tree under the composer shows only live work: running
  subagents, ones waiting on you, failed ones you have not seen, and commands
  still running. Finished work moves to `/tasks`, and a dim
  "N done · /tasks" line counts it. `[tui] agent_tree_show_finished = true`
  brings back the old panel.
- In the agent tree, `o`/Enter opens a subagent or background command, `x`
  stops it after asking, and F6 focuses the tree. Rows show each agent's
  model.
- Commands UnieAI Code cannot serve yet now say "coming soon" instead of
  failing or disappearing: `/app`, `/voice` and `/apps` (unless the provider
  is OpenAI's), `/feedback` without a `[feedback] webhook_url`; and on uac
  `/review`, `/side`, `/btw`, `/memories`, `/plan`, `/hooks`, `/plugins` and
  `/approve`. They are marked "(coming soon)" in the `/` popup.
- `/status` shows a Studio wallet as available credits.

### Fixed

- uac no longer fails every turn with "ACP agent closed the connection" on
  Node 23, Node 22 before 22.18 or Node 24 before 24.2. The engine now starts
  on those versions.
- When the uac engine dies at startup, the error now says how (exit code or
  signal). On macOS, a kill at startup comes with the `xattr` command that
  clears the download quarantine.
- Plan-limit and billing refusals from the UnieAI gateway (out of balance,
  wallet monthly limit, plan window used up) now say what to do (top up,
  raise the limit, or turn on extra usage in `/usage`, with the reset time)
  and are no longer retried. This applies on both engines.

### uac engine

- Several clients can watch one thread: every client gets its updates,
  approvals and questions go to all of them with the first answer winning,
  and a second TUI on the same thread no longer takes over the first one's
  approvals and tools.
- Subagents can be stopped. Commands left running are reported as
  background terminals that can be listed, read and stopped. Each subagent
  reports its own token usage.

### Login & models

- The sign-in screen lists **UnieAI Rabi first**, then UnieAI Studio, your
  company's Studio, and **Connect a model API**.
- **Connect a model API** works without a UnieAI account. Pick OpenAI,
  OpenRouter, DeepSeek, Groq, Together, Mistral, Gemini, a local Ollama or
  LM Studio, or a custom URL (vLLM and other OpenAI-compatible servers).
  Enter the key (cloud presets need one), then filter the models the
  server lists and save. `/model` labels them by provider. From the shell:
  `unieai login --api <PRESET|URL>`, `unieai login api list|remove`. These
  models run on uac; the OpenAI preset also runs on codex.

## 0.0.37 — 2026-10-20

### Improved

- The welcome logo now settles on the UnieAI bunny; each click turns it
  through `>_` to the other UnieAI mark.

### uac engine

- `create_worktree` is available on uac (except in minimal mode). Once a
  session moves into a worktree, shell commands, edits, `apply_patch` and
  `describe_image` work in that directory, and rewind snapshots and restores
  every directory a turn worked in.

## 0.0.36 — 2026-10-20

### New

- **Rewind with files (uac).** Pressing Esc Esc to go back to an earlier
  message now shows which files the removed turns changed, and offers
  "Restore code and conversation", "Restore conversation only" or "Never mind".
  Checkpoints cover changes made by shell commands too. They are stored
  outside your repository.
- **`/context` (uac)** shows what is filling the context window: system
  prompt, tool definitions (built-in, MCP, client), AGENTS.md, skills,
  messages, tool results, compaction summary and free space. It also shows
  the point where compaction starts. It works during a turn.
- **`/loop` and scheduled turns (uac).** `/loop [interval] <prompt>` repeats a
  prompt, `/loop` lists loops and `/loop stop` ends them. A scheduled turn
  shows the prompt you typed as its message.
- **Custom subagents (uac).** Markdown agent definitions in
  `.unieai/agents/*.md` or `~/.unieai/agents/*.md` (`.claude/agents` is read
  too) give a name, a description, optional tools and model, and the prompt
  as the body. The subagent tool offers them as `agent`.
- **Auto approval (uac).** "Approve for me" in `/permissions` turns on auto
  mode: a reviewer model answers the session's approval requests and only
  risky ones reach you. `UNIEAI_AUTO_APPROVAL_MODEL` picks a cheaper
  reviewer model.
- **Background commands report their exit (uac).** When a shell session left
  running in the background exits, the model gets its exit code and unread
  output. If a turn would end while its own build is still running, it waits
  for the build and continues with the result.

### Improved

- The welcome and onboarding animation now turns `>_` into the UnieAI mark
  instead of the OpenAI blossom.

### Fixed

- Opening UnieAI Code from a newer release no longer kills turns that an
  older uac server is running in another terminal. The old server hands
  over its socket, keeps serving its clients and exits when the last one
  leaves.
- Two sessions opened at the same time no longer leave one of them without
  its tools, such as the peer tools.
- Reading another session's thread (`wait_threads`, `read_thread`, `/context`,
  the rewind preview) no longer takes over that session's tool calls and
  approvals.
- Rewind no longer fails with "thread history changed" or cuts the wrong
  turn after `/loop`, scheduled turns, `!command` or `/compact`.
- Session mesh: hop count and turn budget now belong to one conversation,
  so a session that answers many peers no longer ends up unable to reply. A
  peer handle keeps working after that session gets a title.

## 0.0.35 — 2026-10-19

- Merged upstream Codex through
  [`ce0323f2f2`](https://github.com/openai/codex/commit/ce0323f2f2) (2026-10-17).

### New

- **`unieai peers mcp`** lets Claude Code, or any MCP client, talk to the
  UnieAI Code sessions on this machine:
  `claude mcp add unieai-peers -- unieai peers mcp`. Its tools are
  `list_peers`, `send_message`, `wait_for_messages` and `read_messages`. The
  session mesh's permission rules apply to it.

### Improved

- Conversations between sessions now go past the first reply:
  - the hop limit is 10, and a message at the limit is queued instead of lost;
  - a peer can start 5 turns in a row;
  - quick follow-ups are paced instead of left waiting;
  - delivery waits up to 30 s for a uac recipient.
- A reply to a question your session asked is no longer held for your
  approval, even when your session has broader permissions than the peer.
- The 👍/👎 feedback picker no longer opens by itself after a turn.
  `/feedback` still opens it.

### uac engine

- Before a turn ends, the model reviews any todo items still open.

### Fixed

- On the codex engine, a session no longer appears several times in the
  peer list after `/new` or a thread switch.

## 0.0.34 — 2026-10-17

### New

- **Offline install bundles.** Each GitHub Release now has one archive per
  platform. It holds the installed package, the uac engine's dependencies
  and Node.js 22, plus `install.sh` / `install.ps1` and a SHA256SUMS file.
  Use it on machines with no network or no Node.

### uac engine

- Moved to rabi-harness 0.2.1-rc.2. Web search and `describe_image` now
  also start where no credentials file exists.
- Edits are no longer refused as "stale" after a shell command read or
  changed the file. `apply_patch` matches against the file as it is now. In a
  test run these refusals were 11 of 13 failed edits.
- A message you send while the agent works now tells the model to weigh it
  against the work in hand and add it to the todo list, instead of dropping
  the step in progress.

## 0.0.33 — 2026-09-21

### Fixed

- Upgrading from an older release no longer drops the session to the codex
  engine with "a uac server from another version is running". The new
  server takes over.
- `wait_agents` no longer holds the session for up to ten minutes on
  subagents that have already finished. Waits now last one minute by default
  and three at most.
- Finished subagents leave the panel under the composer. They are still
  listed in the agents overview.

## 0.0.32 — 2026-09-20

### Improved

- The todo list and agent rows now sit under the composer, so they stay in
  place while the turn's output scrolls.

### Fixed

- A message sent just as a turn ends no longer closes the session. On uac it
  becomes a turn of its own. If a steer fails for any other reason, the text
  stays in the composer.
- On uac, interrupting a turn always ends it. Before, every later message
  could be refused for the rest of the session.

### uac engine

- New working rules for the agent, based on benchmark failure modes. They are
  off by default until scored; `UNIEAI_PERSONA_RIGOR=1` turns them on.

## 0.0.31 — 2026-09-20

### Improved

- Hints name the binary you have (`unieai resume`), and `/status` names the
  engine running the session.
- A finished checklist leaves the panel once every item is ticked. The
  transcript keeps the record.

### Fixed

- Hosted sign-in opens the browser again.
- Messages typed during a turn no longer get stuck under "Messages to be
  submitted after next tool call". Any left over when the turn ends go back
  to the composer.
- On uac, one `/permissions` change no longer blocks switching tasks,
  forking, `/cd` or later permission changes.
- uac reports the engine's real error detail instead of "Internal error".
- Intel Macs: 0.0.30 shipped without its darwin-x64 package. A release now
  fails if any package it published is missing from the registry.

### Login & models

- Signing in to Rabi no longer revokes the UnieAI Agent Desktop app's key,
  and the app no longer revokes ours. The key is now named "UnieAI Code".
- Studio custom models (agents in their own right) no longer appear in the
  model menu.

## 0.0.30 — 2026-09-20

### uac engine

- Peers work on uac. A peer's message is shown once, as a peer message, not
  as your own prompt.
- The agent row shows how full the context is, and automatic compaction
  shows as "Compacting context".
- A message typed during a turn the engine started itself (a goal round, a
  subagent result) is delivered instead of staying pending.
- Messages sent during a turn now carry their images. Image notes name
  their `[Image #N]` placeholder.
- After an update, a uac server left running by the previous release is
  replaced instead of reused.

## 0.0.29 — 2026-09-19

### New

- The update prompt works: it reads the latest release from npm, and after
  "Update now" UnieAI Code restarts on the new version.
- The sign-in screen appears when there are no UnieAI credentials, instead of
  starting a session whose requests all fail.

### uac engine

- `/model`, `/permissions`, `-s` / `-a`, `!command` and `/cd` work on uac
  threads, and token usage is reported in `/status` and the context meter.
- MCP servers from `config.toml` reach the model. So does UnieAI Studio's
  MCP server for your account, with knowledge-base search, SQL connections
  and Studio skills. `UNIEAI_STUDIO_MCP=0` turns Studio's server off.
- Subagents are agent threads you can open with Alt+Left / Alt+Right, as on
  codex. The model's todo list is the plan checklist, and `/goal` works.
  Turns the engine starts on its own are shown.
- The model can ask you questions (`ask_user_question`) in the question UI.
- A message sent during a turn stays pending until the model takes it, as on
  codex.
- Images from `-i` or a paste reach the model. A text-only model reads them
  through `describe_image`.
- `--oss` / `--local-provider` run on the local model server.
- If the default `node` is older than 22, UnieAI Code finds Node 22+ under
  nvm, fnm, volta, asdf, Homebrew or /usr/local. If there is none, it says
  why and what to install.
- The session-mesh task tools (`publish_task`, `claim_task`, `report_task`,
  `list_tasks`) are available on uac.
- This machine's credentials are redacted from what the model reads.
- Commands uac cannot serve (`/review`, `/side`, `/btw`, `/memories`, `/plan`)
  are hidden on uac, and Shift+Tab opens the engine picker there.
- Harness fixes from benchmark failures, such as services that must outlive
  the agent and a half-time reminder to produce a working result.

## 0.0.28 — 2026-09-18

- Merged upstream Codex through
  [`2833985d88`](https://github.com/openai/codex/commit/2833985d88) (2026-09-17).

### New

- uac is the default engine. `/engine` lists one uac entry per mode
  (standard, ptc, cordis, minimal), and `/engine ptc` also works.
- Project config, skills, rules, agents and hooks live in `.unieai/`. A
  project with only `.codex/` keeps working, and a warning appears when both
  exist.
- Session mesh is on by default: sessions on one machine can message each
  other. A message to a session with broader permissions waits for its
  user's approval.

### uac engine

- uac now looks like codex in the TUI: text between tool calls, "Explored"
  groups for reads and searches, and exit codes on command cards. Sessions
  get titles.
- Web search, `describe_image` for text-only models, and `wait_agents`.
- Codex's strengths were ported into the engine as UnieAI plugins:
  `exec_command` / `write_stdin`, fuzzy edit rescue, `apply_patch`, loop
  guards and context-overflow handling. The plugins come from
  UnieAI/uac-plugins.
- Fixed uac crashing at startup after a global install (0.0.27).

### Login & models

- **UnieAI Rabi login:** `unieai login --rabi`, or the third option on the
  sign-in screen. A Rabi account runs on the uac engine.
- Context windows come from Studio's model registry, with a 128k default.
  When the gateway rejects a turn as too long, the session compacts and
  continues, and the limit is remembered.
- Each model's input types and context window come from the gateway, so
  images are not sent to text-only models.

## 0.0.27 — 2026-09-17

- Merged upstream Codex through
  [`b0659c5386`](https://github.com/openai/codex/commit/b0659c5386) (2026-09-17).

### New

- **`/engine [codex|uac]`** switches to the new uac engine, which ships in
  `@unieai/code` and needs Node.js 22.
- `features.token_budget.auto_compact_retain_tokens` sets how much recent
  history compaction keeps verbatim.

### Fixed

- Sandboxed commands no longer fail with "mountinfo path is not absolute" on
  hosts running Docker or snapd.
- The composer placeholder, the archived-session prompt and the default
  provider are UnieAI's again after the upstream merge.
- The agent tree row goes back to idle when a turn ends.

### Login & models

- The model list stays in sync with your Studio account on every launch.
  `unieai login sync` refreshes it on demand.

## 0.0.26 — 2026-08-28

### Fixed

- The session banner is back to the single `>_ UnieAI Code (vX)` line, and
  `--version` no longer says `codex-cli`.

## Earlier

Releases 0.0.16 – 0.0.25 (`npm-v0.0.16` … `npm-v0.0.25`, July – August 2026)
and the earlier `cli-v*` releases are not written up here. See
`git log npm-v0.0.25` or the tags on GitHub.
