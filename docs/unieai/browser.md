# 瀏覽器控制

UnieAI Code 可以透過 Rabi for Chrome 擴充套件操作你的 Chrome：開網頁、讀內容、點按、
填表、截圖、看 console 與網路請求。用的是你平常那個瀏覽器，所以已登入的網站直接可用。
codex 與 uac 兩個引擎都支援。

協定與內部設計見 [browser-protocol.md](browser-protocol.md)。

## 安裝

> 擴充套件還沒上架，所以這個功能目前要自己開：先執行一次 `unieai browser install`（或設
> `UNIEAI_BROWSER_AUTO_INSTALL=1`），之後的啟動才會自動維護橋接設定。

1. 在瀏覽器裝好 Rabi for Chrome 擴充套件（已經裝了就不用再裝）。
2. 安裝 UnieAI Code（`npm install -g @unieai/code`，需要 Node 24.22.3 以上或 26.13.1 以上）。它每次啟動時
   會自己把瀏覽器橋接設定好：寫好讓 Chrome 找得到本機橋接程式的設定檔。更新 UnieAI
   Code 或 Node 之後，以及新裝了瀏覽器之後（macOS、Linux），下次啟動也會自己更新。
   想馬上設定好，執行 `unieai browser install`。

擴充套件第一次連上之後，UnieAI Code 會在 `~/.unieai/config.toml` 加上 MCP server
`unieai_browser`，之後在終端機開的工作階段就有瀏覽器工具。從 Rabi 側邊欄「這台電腦」
開始的工作階段一定有瀏覽器工具，不看 `config.toml`。沒裝擴充套件的話，工作階段不會
多出這些工具。你自己寫過或刪掉的 `unieai_browser` 設定，它不會改、也不會再加回來。

UnieAI Code 不再附帶自己的擴充套件。之前用「載入未封裝項目」從
`~/.unieai/browser/extension` 載入過的那一個，請到 `chrome://extensions` 移除；那個
資料夾 UnieAI Code 會自己刪掉。

確認狀態：

```bash
unieai browser status
```

看到 `No problems found.` 且列出已連線的瀏覽器就可以用了。

### 關掉自動設定

- `unieai browser uninstall`：移除橋接程式和 MCP server，並記住你關掉了。之後啟動
  UnieAI Code 不會再自動設定，直到你執行 `unieai browser install`。擴充套件本身不受
  影響，Rabi 的雲端功能照常可用。
- 環境變數 `UNIEAI_BROWSER_AUTO_INSTALL=0`：啟動時不自動設定（適合 CI、共用機器）。
  有設定 `CI` 時也不會自動設定；`unieai exec` 只有在終端機裡執行時才會設定。

自動設定做了什麼記在 `~/.unieai/browser/logs/auto-install.log`。

### 疑難排解

- **側邊欄說沒有偵測到 UnieAI Code**：在終端機執行 `unieai browser install`（馬上
  設定好，也會重新打開被 `uninstall` 關掉的自動設定），再按「重新檢查」。
- **版本對不上**：`unieai browser status` 會說是哪一邊的協定版本不同，更新舊的那一邊
  （UnieAI Code 或擴充套件）。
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
以及你交給它的分頁，看不到你其他的分頁。

每次操作後，agent 拿到的不只是「成功」，還有頁面上出現或消失了什麼、新的 console
錯誤、失敗的請求、被遮住或溢出的版面，所以不必每一步都重新讀整頁。

## 網站要你同意

| 情況 | 行為 |
|---|---|
| agent 自己開的分頁 | 直接操作 |
| 你交給它的分頁，網站是 `localhost`、`127.0.0.1` 等本機位址 | 直接允許 |
| 你交給它的分頁，其他網站 | 第一次會問你：這次工作階段允許，或不允許。側邊欄開著時問在側邊欄，沒開時跳出小視窗 |
| Rabi 設定裡「不讀取的網站」 | 永遠不開、不讀，也不會問 |

詢問只接受滑鼠點選，避免你在終端機打字時誤按。

沒有人可以按按鈕的情況（`unieai exec`、CI），在 MCP server 的參數預先允許：

```toml
[mcp_servers.unieai_browser]
command = "unieai"
args = ["browser", "mcp", "--allow-origin", "staging.example.com", "--allow-origin", "*.example.org"]
```

沒寫 scheme 代表 http 與 https 都算；`*.example.org` 包含 `example.org` 本身。
這份清單 agent 自己改不了。

## 側邊欄

Rabi 側邊欄的「在哪裡執行」選「這台電腦」時，對話由這台電腦上的 UnieAI Code 執行，
可以讀寫你選的資料夾、執行指令，也有瀏覽器工具。UnieAI Code 不用先在終端機開著：
送出第一則訊息時，橋接程式會自己把它啟動。在終端機開始的工作階段也看得到，但只能看、
回答它的詢問，指示要在終端機下。

## 你和 agent 互相交接

- **把你正在看的分頁交給它**：agent 要用你眼前的分頁時（`tabs` 的 `use_active`），
  會先問你，你同意後它才拿到。
- **它需要你動手**（登入、驗證碼、付款）：頁面上方會出現橫幅說明要你做什麼，
  做完按「好了，繼續」。
- **指給它看**：在 agent 控制的分頁按 `Alt+Shift+U`，點頁面上的元素並留一句話，
  agent 下一步就會收到。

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
