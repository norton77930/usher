<p align="center">
  <img src="docs/logo.svg" width="64" height="64" alt="Usher logo">
</p>

<h1 align="center">Usher</h1>

<h3 align="center">改檔案、跑指令之前，都會先問你的 coding agent。</h3>

<p align="center">
  在終端機用 <code>usher code</code>，或是當 Hallpass 側邊欄裡的瀏覽器 agent。<br>
  用你自己的 provider 金鑰，不回傳任何資料，每個 session 都從 ask 模式開始。
</p>

<p align="center">
  <img src="docs/media/readme-hero.gif" width="100%"
    alt="終端機裡的 usher code：被要求讓 greet() 去掉名字前後空白並跑測試，它讀了 greet.js，把修改顯示成 diff，停在 Allow edit? 選單；選了 Allow once 之後，執行 npm test 前又再問一次">
</p>

<p align="center"><sub>真實的 <code>usher code</code> session，在終端機錄下後重播，等待的段落有加速：修改要等 Allow once，跑測試指令時又再問一次。</sub></p>

<table align="center">
  <tr>
    <td align="center" width="220"><h2>3</h2>種權限模式<br><sub>ask · auto-edit · full-auto，一律從 ask 開始</sub></td>
    <td align="center" width="220"><h2>0</h2>個執行期依賴<br><sub>一個 npm 套件，沒有安裝腳本</sub></td>
    <td align="center" width="220"><h2>0</h2>次回傳<br><sub>不檢查版本、不送安裝 ping、不帶歸屬標頭</sub></td>
  </tr>
</table>

<p align="center">
  <a href="https://github.com/norton77930/usher/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/norton77930/usher/ci.yml?branch=main&style=flat-square&labelColor=16181d&label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@norton77930/usher"><img src="https://img.shields.io/npm/v/@norton77930/usher?style=flat-square&labelColor=16181d" alt="npm 版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-2ea44f?style=flat-square&labelColor=16181d" alt="Apache-2.0 授權"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.19-2ea44f?style=flat-square&labelColor=16181d" alt="Node.js 22.19 以上">
</p>

<p align="center">
  <sub>在 Windows 11 上驗證過。macOS 和 Linux 預期可用，但尚未驗證。Apache-2.0。</sub>
</p>

<p align="center">
  <a href="#安裝"><b>安裝</b></a> · <a href="#改檔案跑指令之前先問">權限怎麼運作</a> · <a href="#hallpass-背後的瀏覽器-agent">瀏覽器 agent</a> · <a href="#跟其他工具的差別">比較</a> · <a href="docs/usage.md">參考文件（英文）</a> · <a href="README.md">English</a>
</p>

## 改檔案、跑指令之前先問

每個 session 都從 **ask** 模式開始，`usher code --continue` 也一樣，而且沒有任何旗標能從別的模式開始。
讀取和搜尋專案可以直接進行；修改檔案或執行 shell 指令會等你回答。

| 模式 | 在專案裡讀取、搜尋、列出 | 在專案裡修改、寫入 | Shell 指令 | MCP 工具 |
| --- | --- | --- | --- | --- |
| **ask**（起始） | 直接執行 | 先問 | 先問 | 先問 |
| **auto-edit** | 直接執行 | 直接執行 | 先問 | 先問 |
| **full-auto** | 直接執行 | 直接執行 | 直接執行 | 直接執行 |

權限請求是一個選單，標題寫著工具和它要做的事：檔案路徑，或完整的指令。你可以選
**Allow once**（允許這一次）、**Reject**（拒絕）或 **Cancel the turn**（取消這一輪）。Shell 指令多一個選項
**Allow this exact command for the rest of this session**（本 session 內允許這條一模一樣的指令）：差一個字元就會再問。
Alt+M 在 ask 和 auto-edit 之間切換；full-auto 只能用 `/mode full-auto` 主動選。

## 專案外面，一律先問

在 ask 和 auto-edit 模式下，**工作目錄以外**的讀取、搜尋、修改、寫入都會先問，即使同樣的動作在目錄內可以直接執行。
專案裡指向外面的連結或 junction 算外面，Usher 自己的資料夾和你的登入檔所在資料夾也算外面。

**被允許的 shell 指令不受這個限制。** 它以你的身分執行，碰得到任何檔案和網路；
所以 shell 指令在 ask 和 auto-edit 都要先問。原因和已知限制見
[ADR 0006](docs/adr/0006-coding-profile-permission-boundary-fixed-at-launch.md)。

## 你的金鑰只屬於你

- **Shell 指令看不到你的 provider 金鑰。** agent 執行的指令，以及你用 `!` 自己打的指令，
  啟動時都不帶存放模型 provider 金鑰的環境變數，所以指令印不出金鑰。
- **只用以 Usher 身分登入的方式。** Usher 只用 provider API 金鑰，或 OpenAI 的 Sign in with ChatGPT。
  它絕不使用 Claude Pro/Max token 或 GitHub Copilot，因為那些請求會冒用別的產品身分。
- **絕不印出。** `usher login` 讀取金鑰時不回顯，也不從命令列參數取得；`usher status --json` 只列 provider id。

## 不回傳任何資料

Usher 不檢查版本、不檢查更新、不刷新模型目錄，也不送安裝遙測。
它會拿掉 Pi 的歸屬標頭（送給 OpenRouter、NVIDIA NIM、OpenCode 的那些）。仍然會送出的東西：
你的提示和 agent 讀到的檔案會送到你選的模型 provider，HTTP 用戶端的 `User-Agent` 會寫著 Pi。

## Hallpass 背後的瀏覽器 agent

不帶參數執行 `usher`，它就在 stdin 和 stdout 上說 [Agent Client Protocol](https://agentclientprotocol.com)，
使用**瀏覽器 profile**：沒有 shell、沒有檔案工具。它僅有的工具來自用戶端開 session 時指定的 MCP server。
[Hallpass](https://github.com/norton77930/hallpass) 就是這樣在 Chrome 側邊欄裡執行它，讓它處理你正在看的頁面，
每個動作都經過你同意。

- 提示裡的圖片和附加的頁面文字都會送到模型；頁面文字會被標示為資料，絕不當作指令。
- 暫時性的 provider 錯誤會在 2、4、8 秒後重試；長 session 在接近 context 上限前會先摘要，
  `session/load` 仍會重播每一則訊息。
- 已用 Hallpass 驗證。其他 ACP 用戶端預期可用，但尚未驗證。

## 跟其他工具的差別

| | **Usher** | Claude Code | Codex CLI | opencode | Gemini CLI | Pi |
| --- | --- | --- | --- | --- | --- | --- |
| 模型 | 多家 provider，用你自己的金鑰或 ChatGPT 登入 | 只有 Claude | 預設 OpenAI；可自訂 provider | 多家 provider | Gemini | 多家 provider |
| 預設下修改檔案 | 先問 | 先問 | 在工作區內直接執行（Auto 預設組） | 直接執行 | 先問 | 直接執行 |
| 預設下執行 shell 指令 | 先問 | 先問，唯讀指令除外 | 在工作區內直接執行；連網要問 | 直接執行 | 先問 | 直接執行 |
| 支援 ACP | 是，`usher` | 透過轉接器 | 透過轉接器 | 是，`opencode acp` | 是，`gemini --acp` | 透過第三方轉接器 |
| 使用數據 | 不送 | 預設開啟 metrics；可關閉 | 預設送匿名使用數據；可關閉 | 文件未說明 | 預設開啟使用統計；可關閉 | 預設送安裝 ping；可關閉 |
| Shell 指令裡的 provider 金鑰 | 移除 | 要自己開啟才移除 | 預設保留 | 文件未說明 | 預設保留，要自己開啟才移除 | 文件未說明 |
| 授權 | Apache-2.0 | 專有 | Apache-2.0 | MIT | Apache-2.0 | MIT |

<sub>依各產品 2026-12-08 的公開文件比較。「預設」指新安裝時的起始模式。Usher 建立在 Pi 之上，並改了它的預設。
如有錯誤，歡迎開 issue 指正。</sub>

30 秒看完整個概念：

https://github.com/user-attachments/assets/49176e57-436c-41f4-b43a-1cd2e63394e3

## 安裝

需要 **Node.js 22.19 以上**（`node -v`）。

```sh
npm install -g @norton77930/usher
usher login anthropic     # 或 openai、google、openrouter……；輸入金鑰時不回顯
usher status --json       # Usher 能用哪些 provider
```

用 `usher login openai-chatgpt` 可以改用 ChatGPT 登入，不用金鑰。這個套件把 Usher、Pi、pi-mcp 和 ACP SDK
以固定版本打包成一個 bundle：安裝時不會再下載其他東西，也不執行安裝腳本。被打包套件的授權條文在 `THIRD-PARTY-NOTICES`。

grep 和 find 工具需要 `PATH` 上有 [ripgrep](https://github.com/BurntSushi/ripgrep) 和
[fd](https://github.com/sharkdp/fd)；Usher 不會自己下載。Windows 上：

```sh
winget install BurntSushi.ripgrep.MSVC sharkdp.fd
```

## 第一次使用

```sh
cd path/to/project
usher code               # 新 session，ask 模式
usher code --continue    # 這個目錄最近的 session
```

提出一個修改需求。Usher 會先讀它需要的檔案，再把修改顯示出來，停在 **Allow edit?** 等你。
在空白行按 Ctrl+D 或輸入 `/quit` 離開。

要用瀏覽器 agent，請安裝 [Hallpass](https://github.com/norton77930/hallpass) 並打開側邊欄（目前限 Windows）；
Hallpass 會在你同意後下載並啟動 Usher。其他 ACP 用戶端則以 `usher` 這個指令啟動它。

## 安全與隱私

- **什麼會離開你的電腦。** 你的提示、agent 讀到的檔案、它執行的指令輸出，會送到你登入的模型 provider。不會送到其他地方。
- **指令檔不能授權任何事。** 專案裡的 `AGENTS.md` 或 `CLAUDE.md` 會給模型看，但不能改模式，也不能回答權限請求。
- **不偵測 prompt injection。** 檔案內容、指令輸出和網頁都可能試圖操控模型。模型被告知這些是資料；
  而在 ask 模式下，每個修改和指令都會等你：允許之前先看清楚請求。
- **Pi 的 `/share` 和 `/bug`。** `/share` 可能把 session 上傳成 secret gist，Usher 不會阻擋。
  `/bug` 的上傳會被拒絕；它的匯出只寫本機檔案。

## 已知限制

- 只在 Windows 上驗證過，`usher code` 和 ACP 路徑都是。macOS 和 Linux 尚未驗證。
- ACP 用戶端只驗證過 Hallpass。
- 終端機介面不啟動任何 MCP server。
- 被允許的 shell 指令擁有你的完整權限；只有檔案工具受到範圍限制。

## 文件

- [使用參考](docs/usage.md)（英文）：登入憑證、`status --json`、重試與壓縮、圖片、附加頁面，以及 `usher code` 的所有細節。
- [設計決策](docs/adr/)和[術語表](GLOSSARY.md)。
- [更新紀錄](CHANGELOG.md)。

## 開發

```sh
npm install
npm run build      # 產生 dist/ 和 bundle/
npm test           # 先 build，再跑離線測試
node dist/bin.js   # 在 stdin/stdout 上提供 ACP
```

測試也會在 Windows 的 CI 上執行。歡迎提 issue 和 pull request。

## 授權

[Apache-2.0](LICENSE)。第三方元件列在 `THIRD-PARTY-NOTICES`。
