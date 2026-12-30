# Image Prompt Library

[![CI](https://github.com/EddieTYP/image-prompt-library/workflows/CI/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/ci.yml)
[![GitHub Pages demo](https://github.com/EddieTYP/image-prompt-library/workflows/Deploy%20GitHub%20Pages%20demo/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/EddieTYP/image-prompt-library?label=release)](https://github.com/EddieTYP/image-prompt-library/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) · **繁體中文** · [简体中文](README_zh-CN.md)

**記得那張圖，想不起提示詞？** 把圖片、提示詞和來源放在一起。下次搜尋「漁船」，就能從海報找回當時的寫法，複製原文或試做另一個版本。

[瀏覽唯讀示範](https://eddietyp.github.io/image-prompt-library/) · [下載穩定版](https://github.com/EddieTYP/image-prompt-library/releases/latest) · [看新版圖解](docs/GUIDE_zh-TW.md)

[![紙本外觀的精選作品，包括馬德拉漁船海報、杉木書房和藍帽人像](docs/assets/demo/zh-TW/gallery.jpg)](docs/assets/demo/zh-TW/gallery.jpg)

*v0.13.0 的「紙本」外觀。[本機版的「暗房」外觀](docs/assets/guide/zh-TW/library.jpg) · [作品來源](docs/assets/guide/CREDITS.md)*

示範使用現成圖片，不會送出生成請求。要管理私人圖庫、編輯或生成圖片，請安裝本機版。

## 安裝和啟動

`v0.14.0` 是目前穩定版本。[批次選圖](docs/releases/v0.14.0_zh-TW.md) · [圖庫升級修正](docs/releases/v0.13.1_zh-TW.md) · [The Studio Update](docs/releases/v0.13.0_zh-TW.md) · [升級須知](docs/releases/unreleased.md) · [v0.12.0](docs/releases/v0.12.0.md)

**更新卡在備份檢查？** 請保留生成紀錄，按照[復原步驟](docs/INSTALLATION.md#when-a-layout-heading-blocks-an-upgrade)處理。

**已有圖庫？** 先用現有版本[備份並驗證](docs/BACKUP_AND_RESTORE.md#upgrading-to-migration-013)。第一次開啟 v0.13 之前的圖庫時，程式會把資料庫升至 013。若有未完成的匯入，請先停止程式，另外複製整個圖庫，保留 `import-staging`。裝回舊版程式並不會還原資料庫。

請先安裝 **Python 3.10+**。穩定版無須安裝 Node.js。如想查看安裝腳本再執行，請參閱[安裝指南](docs/INSTALLATION.md)。

### Windows

Windows 10 或 11，PowerShell 5.1 或以上

```powershell
irm https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.ps1 | iex
```

安裝後會自動開啟瀏覽器。關閉分頁後程式仍在運行，可用 `image-prompt-library stop` 停止。

### macOS、Linux 與 WSL 2

Bash 和 `curl`

```bash
curl -fsSL https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.sh | bash
image-prompt-library start
```

保持終端機開啟，瀏覽 [127.0.0.1:8000](http://127.0.0.1:8000)。要停止程式，在終端機按 `Ctrl+C`。

## 試存第一張圖

新圖庫是空的。按「新增作品」。加入圖片、標題和提示詞，儲存後試試搜尋提示詞裏的一個詞，例如「漁船」。打開剛新增的作品，選擇語言後按「複製」。

想換個風格再試？[跟着海報範例操作](docs/GUIDE_zh-TW.md)，看看怎樣選擇是否附上原圖，或先[編輯再儲存](docs/GENERATION.md#edit-a-result-before-saving)。

## 加入範例作品

[線上示範](https://eddietyp.github.io/image-prompt-library/)先載入 **22 件精選**，可用繁中、簡中或英文搜尋全部 **735 件作品**。[作品來源與移除申請](docs/releases/v0.13.0-distribution.md#community-gallery)

| 同一段提示詞，兩個結果 | 棋局修改前後 |
| --- | --- |
| [![兩組手繪水獺貼圖](docs/assets/demo/zh-TW/results.jpg)](docs/assets/demo/zh-TW/results.jpg) | [![棋局的原圖和冬夜版本](docs/assets/demo/zh-TW/compare.jpg)](docs/assets/demo/zh-TW/compare.jpg) |
| 同一段提示詞，水獺的表情有甚麼不同？ | 拖動分隔線，看窗外的夏日變成雪夜。 |

兩個範例包可以分開安裝。

```text
image-prompt-library sample-data zh_hant
image-prompt-library sample-data zh_hant awesome-gpt-image-2
```

執行指令才會下載原版範例。可用配對的[本機清單和 ZIP](sample-data/README.md#local-files)，加上 `--update` 分別補入 29 和 173 件新作品，保留現有修改和刪除紀錄。

[作品來源及授權](sample-data/ATTRIBUTION.md) · [wuyoscar/gpt_image_2_skill](https://github.com/wuyoscar/GPT-Image2-Skill)（CC BY 4.0，後期改用 MIT）· [freestylefly/awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2)（MIT）。個別作品另有使用條款。

## 私隱和費用

圖片和 SQLite 資料庫保存在主機。個人使用請保留預設位址 `127.0.0.1`。開放給其他裝置連線時，程式本身沒有登入保護。

使用雲端生成或編輯時，所選服務會收到提示詞和所選圖片。建議標題只會傳送提示詞文字。OpenAI API 與 Codex 訂閱分開計費。可攜式備份不包含服務金鑰。

## 需要幫忙？

[v0.14.0 · 批次選圖](docs/releases/v0.14.0_zh-TW.md) 介紹如何挑選圖片、修改提示詞和找回未完成的工作。

無法啟動時，先執行 `image-prompt-library status` 和 `image-prompt-library doctor`。[故障排解](docs/TROUBLESHOOTING.md) · [安裝及更新](docs/INSTALLATION.md) · [生成及編輯](docs/GENERATION.md) · [備份及還原](docs/BACKUP_AND_RESTORE.md) · [開發](docs/DEVELOPMENT.md) · [參與貢獻](CONTRIBUTING.md) · [開發方向](ROADMAP.md)

程式採用 [MIT 授權](LICENSE)。[第三方聲明](NOTICE) · [範例來源及授權](sample-data/ATTRIBUTION.md)
