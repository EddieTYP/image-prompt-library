# 用一張海報試新版

[返回首頁](../README_zh-TW.md) · [English](GUIDE.md) · [简体中文](GUIDE_zh-CN.md)

「加入原作品」和 OpenAI API 設定是[開發版](DEVELOPMENT.md#source-setup)的功能。[穩定版 v0.12.0](releases/v0.12.0.md) 可把編輯結果另存新圖。想先試一遍而不使用生成額度，可以直接跳到[改尺寸](#把第一版留下來)。

<details>
<summary>圖庫還是空的？加入示範用的海報和室內相</summary>

下載[馬德拉海報](../frontend/showcase/media/harbour.webp)和[杉木書房](../frontend/showcase/media/cedar.webp)，按「新增作品」，把兩張圖分開儲存。海報的提示詞可以先寫「馬德拉港口的紅漁船」。截圖用的是[完整版示範提示詞](../frontend/showcase/catalog.json)。

想用入門範例？在空白圖庫執行以下其中一行。

- 已安裝的版本用 `image-prompt-library sample-data zh_hant`。
- 從原始碼啟動，請在專案根目錄用 Bash 執行 `./scripts/install-sample-data.sh zh_hant`。如果自訂了圖庫，請先在同一個終端設定與啟動時相同的 `IMAGE_PROMPT_LIBRARY_PATH`。

入門範例的相片和圖解不同。搜尋 *Vintage Amalfi Coast travel poster* 和 *Japanese Minimalist Living Room*。如果安裝時有提供[本機翻譯](../sample-data/README.md#local-files)，請搜尋「阿馬爾菲海岸復古旅遊海報」和「日式極簡客廳」。

</details>

## 找回提示詞

在作品庫按 `/`，輸入「漁船」。打開海報，選「繁中」再按「複製」。想把同一張海報改成夜景，先看看右下角的兩個選項。

在手機上，點放大鏡搜尋。點左箭嘴可保留搜尋結果並返回導覽列，點「×」則會清除搜尋。

![紙本外觀的海報詳情。右側可切換提示詞語言、複製文字或再次生成](assets/guide/zh-TW/detail.jpg)

| 想重新構圖 | 想沿用海岸線和漁船的位置 |
| --- | --- |
| 選 **用提示詞生成**。只帶入文字。 | 選 **連參考圖生成**。會多帶一張圖。 |
| ![參考圖為空，顯示 0 / 4](assets/guide/zh-TW/without-image.jpg) | ![參考圖有一張海報，顯示 1 / 4](assets/guide/zh-TW/with-image.jpg) |

兩個按鈕都只會開啟草稿。送出前看一眼「參考圖」，按縮圖旁的 × 就能移除。要連接服務，請看下方的[供應商設定](#選擇生成服務)。

<details>
<summary>一次整理多張海報</summary>

- 「探索」可按分類瀏覽。「作品庫」則可逐件檢視或編輯。
- 在搜尋欄輸入 `tag:design-typography sort:title`，找出入門包的設計作品，按標題排序。
- 按「選取」，點選幾張圖，再用「加標籤」或「移動」整理。若另一個分頁剛改過某件作品，先檢查被略過的作品，再重新選取。
- 同一件作品也可以放多張圖。用「編輯 → 作品圖片」調整次序和主圖。

</details>

## 只改書桌上的燈色

打開杉木書房，按上方的 **編輯圖片**。選 **標註**，沿桌上的紙燈畫一圈，寫下「把紙燈改成淺藍色，保留暖黃燈光。」按 **完成** 收起留言，檢查範圍後才按 **套用**。

![標註沿着紙燈邊緣，右側是尚未送出的修改指示](assets/guide/zh-TW/mark.jpg)

- **留言** 適合容易辨認的物件。點錯位置可以移動編號，或按「改用標註」保留原句再圈選。辨認邊界可能多用一次圖片請求。
- **擦除** 時把陰影一起塗上。要保留附近細節，可從選區減去多畫的部分。
- **整圖** 適合改光線或風格。想保留招牌文字，先用「保護範圍」框住。
- **去背** 可在主機手動處理。選「雲端 AI → Direct」會送出圖片，面部和文字可能改變。完成後可用「疊回原圖」在本機還原主體細節，無須再次生成。

## 把第一版留下來

回到海報，選 **編輯圖片 → 尺寸 → 自訂尺寸**。勾選「保持比例」，把闊度改為 800，按「套用」。再改為 640，套用第二次。

![第一版已選取，第二版仍然保留。下方標示 800 × 1200 像素](assets/guide/zh-TW/versions.jpg)

按 **版本 1**，確認下方是 **800 × 1200**。選 **加入原作品** 會把它和原圖放在同一張卡片。選 **另存新作品** 會建立另一張卡片。兩種做法都保留原圖。

<details>
<summary>手機上如何儲存？</summary>

儲存按鈕在版本列下一行。先選版本，再點要儲存的位置。

<img src="assets/guide/zh-TW/phone.jpg" width="390" alt="窄螢幕的版本列下方有加入原作品和另存新作品" />

</details>

## 離開編輯器之後

按右下角工具列最左邊的 **工作佇列**，就能找到待檢視的結果。圖中的「2」代表有兩個結果未儲存。等候時可以繼續逛作品庫，請讓主機程式保持運行。

<img src="assets/guide/zh-TW/dock.jpg" width="382" alt="右下工具列左端的工作佇列有數字 2" />

<img src="assets/guide/zh-TW/queue-head.jpg" width="418" alt="工作佇列顯示兩個已生成但未儲存的結果" />

圖中兩個結果來自本機改尺寸。要保留生成的圖片，打開結果，選「另存新作品」，核對標題後按「儲存」。

尚未送出的草稿只留在這個分頁。重新整理或關閉前，請先複製要保留的文字。

## 選擇生成服務

打開 **設定 → 生成 → 供應商**。使用 ChatGPT 或 Grok（實驗功能）可選「連接」。使用 OpenAI API 則按「設定 OpenAI API」，在運行程式的主機上經 `127.0.0.1` 開啟。伺服器亦要只監聽本機位址，經區域網絡或代理伺服器連線時無法使用 API。API 與 Codex 訂閱分開計費，送出前可先[查看額度](https://platform.openai.com/settings/organization/billing/credit-grants)。

<img src="assets/guide/zh-TW/host.jpg" width="440" alt="未填入金鑰的設定窗，已勾選儲存到這部主機" />

勾選 **儲存到這部主機**，系統憑證庫便會為目前帳戶和圖庫保管金鑰。要刪除，回到同一頁按「移除金鑰 → 確認移除」。只想臨時使用可選「在此分頁使用」。

送出前查看模型、品質和請求上限。若等不到回覆，先看工作佇列和[實際用量](https://platform.openai.com/usage)，再決定是否重試。

<details>
<summary>切換紙本、暗房和日光</summary>

往頁頂捲一點，齒輪就會重新出現。選「**設定 → 外觀**」，或在瀏覽時按 `T`，就能用眼前的作品試看三款[配色](COLORS.md)。「**作品庫顯示**」可調整排列、密度和圖說。「探索」會保留自己的排版。

目前的瀏覽器會即時記住每次選擇。按「**完成**」、輕觸面板外或按 `Esc`，就能從原處繼續瀏覽。

<img src="assets/guide/zh-TW/display.jpg" width="390" alt="紙本、暗房和日光的預覽，下方是作品庫的排列、密度和圖說設定" />

</details>

[備份及還原](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) · [進階操作](GENERATION.md) · [範例圖片來源](assets/guide/CREDITS.md)
