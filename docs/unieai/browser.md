# 瀏覽器控制

UnieAI Code 可以透過瀏覽器擴充套件操作你的 Chrome：開網頁、讀內容、點按、填表、
截圖、看 console 與網路請求。用的是你平常那個瀏覽器，所以已登入的網站直接可用。
codex 與 uac 兩個引擎都支援。

協定與內部設計見 [browser-protocol.md](browser-protocol.md)。

## 安裝

1. 安裝 UnieAI Code（`npm install -g @unieai/code`，需要 Node 22 以上）。它每次啟動時
   會自己把瀏覽器橋接設定好：把擴充套件複製到 `~/.unieai/browser/extension`，並寫好
   讓 Chrome 找得到本機橋接程式的設定檔。更新 UnieAI Code 或 Node 之後，以及新裝了
   瀏覽器之後（macOS、Linux），下次啟動也會自己更新。不用另外執行指令。
2. 安裝擴充套件：開 `chrome://extensions`，在頁面右上角打開「開發人員模式」，按「載入
   未封裝項目」，選 `~/.unieai/browser/extension`（UnieAI Code 啟動過一次後才有）。
   macOS 的選檔視窗不會顯示 `.unieai` 這種隱藏資料夾：按 `⌘⇧G` 貼上路徑，或按 `⌘⇧.`
   顯示隱藏資料夾。

擴充套件第一次連上之後，UnieAI Code 會在 `~/.unieai/config.toml` 加上 MCP server
`unieai_browser`，之後在終端機開的工作階段就有瀏覽器工具。從側邊欄開始的工作階段
一定有瀏覽器工具，不看 `config.toml`，也不用更新 UnieAI Code。沒裝擴充套件
的話，工作階段不會多出這些工具。你自己寫過或刪掉的 `unieai_browser` 設定，它不會改、
也不會再加回來。

確認狀態：

```bash
unieai browser status
```

看到 `No problems found.` 且列出已連線的瀏覽器就可以用了。

### 關掉自動設定

- `unieai browser uninstall`：移除橋接程式和 MCP server，並記住你關掉了。之後啟動
  UnieAI Code 不會再自動設定，直到你執行 `unieai browser install`。擴充套件要另外到
  `chrome://extensions` 移除。
- 環境變數 `UNIEAI_BROWSER_AUTO_INSTALL=0`：啟動時不自動設定（適合 CI、共用機器）。
  有設定 `CI` 時也不會自動設定；`unieai exec` 只有在終端機裡執行時才會設定。

自動設定做了什麼記在 `~/.unieai/browser/logs/auto-install.log`。

### 疑難排解

- **側邊欄顯示「還沒連上 UnieAI Code」**：在終端機執行 `unieai browser install`
  （馬上設定好，也會重新打開被 `uninstall` 關掉的自動設定），再按「重試」。
  `unieai browser install --open` 會順便開啟 `chrome://extensions` 和擴充套件資料夾。
- **更新後側邊欄或工具行為怪怪的**：UnieAI Code 已經換了擴充套件資料夾裡的檔案，到
  `chrome://extensions` 按 UnieAI Code 的重新載入按鈕。
- **Windows**：Chrome 只從登錄檔找本機橋接程式。設定檔放在
  `%USERPROFILE%\.unieai\browser\`，並在
  `HKCU\Software\<瀏覽器>\NativeMessagingHosts\com.unieai.code_browser` 寫入它的路徑。
  Chrome 一定會寫；Edge、Brave、Chromium 只在這個 Windows 使用者開過它們時才寫，之後
  才裝的話執行 `unieai browser install`。`uninstall` 會移除這些值，以及當初為它們新建的
  空機碼。

## 使用

直接用講的：

```
打開 localhost:3000，登入頁送出空表單，看有沒有錯誤訊息和 console 錯誤
把首頁切成手機寬度，看版面有沒有跑掉，截圖存成 mobile.png
```

agent 開的分頁會放在一個標示「UnieAI」的分頁群組，它只能操作這個群組裡的分頁，
看不到你其他的分頁。

每次操作後，agent 拿到的不只是「成功」，還有頁面上出現或消失了什麼、新的 console
錯誤、失敗的請求、被遮住或溢出的版面，所以不必每一步都重新讀整頁。

## 網站要你同意

| 網站 | 行為 |
|---|---|
| `localhost`、`127.0.0.1` 等本機位址 | 直接允許 |
| 其他網站 | 第一次會問你：這次允許、一律允許、不允許。側邊欄開著時問在側邊欄，沒開時跳出小視窗 |
| 封鎖清單裡的網站 | 永遠不開，也不會問 |

詢問只接受滑鼠點選，避免你在終端機打字時誤按。一律允許的網站和封鎖清單在
擴充套件的設定頁管理。

沒有人可以按按鈕的情況（`unieai exec`、CI），在 MCP server 的參數預先允許：

```toml
[mcp_servers.unieai_browser]
command = "unieai"
args = ["browser", "mcp", "--allow-origin", "staging.example.com", "--allow-origin", "*.example.org"]
```

沒寫 scheme 代表 http 與 https 都算；`*.example.org` 包含 `example.org` 本身。
這份清單 agent 自己改不了。

## 側邊欄

按工具列的 UnieAI Code 圖示會打開側邊欄。在這裡可以：

- 直接打字交代工作，看它一步步做了什麼，進行中也能補充指示或停止。關掉側邊欄，
  它也會繼續做。只是開網頁、檢查畫面的話不用選資料夾；要它讀、改某個專案，就在
  資料夾選單選最近用過的資料夾，或按「瀏覽…」用系統的選資料夾視窗挑一個（Linux
  需要有 zenity 或 kdialog），也可以直接輸入路徑。上次選的會記住。對話開始後就不能
  換資料夾，要換請開新對話。
- 它知道你在看哪個分頁：問「這畫面是啥」，它會先用卡片問你要不要把分頁交給它，
  你按「交出這個分頁」後它就會讀那一頁。它只拿到分頁標題和網址（不含 `?` 後面的
  參數），頁面內容要你交出分頁後才讀得到。
- UnieAI Code 不用先在終端機開著：送出第一則訊息時，側邊欄會自己把它啟動。沒安裝、
  版本太舊或還沒登入，一打開側邊欄就會說，並附上要執行的指令，這時不能送出；在終端機
  登入後，側邊欄會自己發現，不用按重試。其他啟動不了的情況（例如啟動逾時）會在訊息
  下面說原因。登入過期時，那則工作下面會說「登入已過期」，重新登入後按「重試」。
- 要你同意才能執行的指令或修改，在你回答前會顯示「等你同意執行」，不會計時。
- 在「工作階段」看所有工作階段，包含在終端機開始的。終端機開始的只能看、回答它的
  詢問，指示要在終端機下。
- 回答它的詢問：網站許可、要執行的指令、它問你的問題，都會以卡片出現在側邊欄。

## 你和 agent 互相交接

- **把你正在看的分頁交給它**：在側邊欄的「工作階段」，「這個分頁」那一列選工作
  階段，按「交給」；按「收回」拿回來。agent 關掉它時分頁會還給你，不會真的關閉。
- **它需要你動手**（登入、驗證碼、付款）：頁面上方會出現橫幅說明要你做什麼，
  做完按「好了，繼續」。
- **指給它看**：在側邊欄按「指給它看」，或在 agent 控制的分頁按 `Alt+Shift+U`
  （Mac 是 `⌥⇧U`），點頁面上的元素並留一句話，agent 下一步就會收到。新對話的第一則
  訊息前也能指，指的東西會跟著第一則訊息送出。瀏覽器自己的頁面、Chrome 線上應用程式
  商店、封鎖清單上的網站不能指，滑過按鈕或按下去會說原因。
- **叫它停**：側邊欄「工作階段」裡每個使用瀏覽器的工作階段都有「停止」，停了之後
  按「恢復」。

## 工具

| 工具 | 用途 |
|---|---|
| `tabs`、`navigate` | 分頁與換頁 |
| `snapshot`、`get_text`、`screenshot` | 讀頁面結構、內文、畫面 |
| `click`、`fill`、`keyboard`、`scroll`、`wait_for` | 操作 |
| `handle_dialog` | 回應 confirm／prompt |
| `inspect` | 某個元素的版面、樣式，以及是哪條 CSS 規則設的（檔案與行號） |
| `set_viewport` | 模擬手機／平板寬度 |
| `console_messages`、`network_requests`、`evaluate` | 除錯 |
| `ask_user` | 在頁面上問你、等你動手或讓你指一個元素 |

元素可以用 `snapshot` 給的 `ref` 指定，也可以直接用看得到的文字。

## 限制

- 只支援 Chrome 系瀏覽器（Chrome、Edge、Brave、Chromium）。
- `chrome://`、Chrome 線上應用程式商店、`file://` 不能操作。
- 跨來源 iframe 的內容讀得到一行摘要，不能操作裡面的元素。
- 操作期間分頁上方會有 Chrome 的「正在對這個瀏覽器進行偵錯」提示，這是瀏覽器
  本身的保護，關不掉。
