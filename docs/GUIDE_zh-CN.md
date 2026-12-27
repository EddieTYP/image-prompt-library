# 用一张海报试试新版

[返回首页](../README_zh-CN.md) · [English](GUIDE.md) · [繁體中文](GUIDE_zh-TW.md)

「加入原作品」和 OpenAI API 设置是[开发版](DEVELOPMENT.md#source-setup)的功能。[稳定版 v0.12.0](releases/v0.12.0.md) 可将编辑结果另存为新图。想先试一遍，又不消耗生成额度，可以直接跳到[改尺寸](#留下第一版)。

<details>
<summary>图库还是空的？添加示例海报和室内照片</summary>

下载[马德拉海报](../frontend/showcase/media/harbour.webp)和[杉木书房](../frontend/showcase/media/cedar.webp)，点「新增作品」，把两张图片分别保存。海报的提示词可以先写「马德拉港口的红渔船」。截图用的是[完整示例提示词](../frontend/showcase/catalog.json)。

想用入门示例？在空白图库执行以下其中一行。

- 已安装的版本用 `image-prompt-library sample-data zh_hans`。
- 从源码启动，请在项目根目录用 Bash 运行 `./scripts/install-sample-data.sh zh_hans`。如果自定义了图库，请先在同一终端设置与启动时相同的 `IMAGE_PROMPT_LIBRARY_PATH`。

入门示例的图片和图解不同。搜索 *Vintage Amalfi Coast travel poster* 和 *Japanese Minimalist Living Room*。如果安装时提供了[本地翻译](../sample-data/README.md#local-files)，请搜索“阿马尔菲海岸复古旅游海报”和“日式极简客厅”。

</details>

## 找回提示词

在作品库按 `/`，输入「渔船」。打开海报，选「简中」再点「复制」。想把这张海报改成夜景，先看看右下角的两个选项。

在手机上，点放大镜搜索。点左箭头可以保留搜索结果并返回导航栏，点「×」就会清除搜索。

![纸本外观的海报详情。右侧可以切换提示词语言、复制文字或再次生成](assets/guide/zh-CN/detail.jpg)

| 想重新构图 | 想沿用海岸线和渔船的位置 |
| --- | --- |
| 选 **用提示词生成**。只带入文字。 | 选 **带参考图生成**。会多带一张图。 |
| ![参考图为空，显示 0 / 4](assets/guide/zh-CN/without-image.jpg) | ![参考图有一张海报，显示 1 / 4](assets/guide/zh-CN/with-image.jpg) |

两个按钮都只会打开草稿。发送前看一眼「参考图」，点缩略图旁的 × 就能移除。需要连接服务时，请看下方的[供应商设置](#选择生成服务)。

<details>
<summary>一次整理多张海报</summary>

- 用「探索」按分类浏览。进入「作品库」可逐件查看或编辑。
- 在搜索栏输入 `tag:design-typography sort:title`，查找入门包里的设计作品，按标题排序。
- 点「选择」，选中几张图，再用「添加标签」或「移动」整理。如果另一个标签页刚改过某件作品，请先检查跳过的作品，再重新选择。
- 同一件作品也能放多张图。用「编辑 → 作品图片」调整顺序和主图。

</details>

## 只改书桌上的灯色

打开杉木书房，点上方的 **编辑图片**。选 **标注**，沿桌上的纸灯画一圈，写下「把纸灯改成浅蓝色，保留暖黄灯光。」点 **完成** 收起留言，检查范围后再点 **应用**。

![标注沿着纸灯边缘，右侧是尚未发送的修改要求](assets/guide/zh-CN/mark.jpg)

- **留言** 适合容易识别的物体。点错位置可以移动编号，或点「改用标注」保留原句再圈选。识别边界可能多用一次图片请求。
- **擦除** 时把阴影一起涂上。想保留附近细节，可以从选区减去多画的部分。
- **整图** 适合改光线或风格。想保留招牌上的字，先用「保护范围」框住。
- **去背** 可以在主机上手动处理。选「云端 AI → Direct」会发送图片，面部和文字可能改变。完成后可用「叠回原图」在本地还原主体细节，无需再次生成。

## 留下第一版

回到海报，选 **编辑图片 → 尺寸 → 自定义尺寸**。勾选「保持比例」，把宽度改为 800，点「应用」。再改为 640，应用第二次。

![第一版已选中，第二版仍然保留。下方标明 800 × 1200 像素](assets/guide/zh-CN/versions.jpg)

点 **版本 1**，确认下方是 **800 × 1200**。选 **加入原作品** 会把它和原图放在同一张卡片里。选 **另存新作品** 会创建一张新卡片。两种做法都保留原图。

<details>
<summary>手机上怎么保存？</summary>

保存按钮在版本列表的下一行。先选版本，再点要保存的位置。

<img src="assets/guide/zh-CN/phone.jpg" width="390" alt="窄屏下的版本列表下方有加入原作品和另存新作品" />

</details>

## 离开编辑器之后

点右下角工具栏最左边的 **工作队列**，就能找到待查看的结果。图中的「2」代表有两个结果未保存。等待时可以继续浏览作品库，请让主机程序保持运行。

<img src="assets/guide/zh-CN/dock.jpg" width="382" alt="工具栏左端的工作队列有数字 2" />

<img src="assets/guide/zh-CN/queue-head.jpg" width="418" alt="工作队列显示两个已生成但未保存的结果" />

图中两个结果来自本地调整尺寸。要保留生成的图片，打开结果，选「另存为新作品」，核对标题后点「保存」。

尚未发送的草稿只留在这个标签页。刷新或关闭前，请先复制要保留的文字。

## 选择生成服务

打开 **设置 → 生成 → 供应商**。使用 ChatGPT 或 Grok（实验功能）可以点「连接」。使用 OpenAI API 则点「设置 OpenAI API」，在运行程序的主机上通过 `127.0.0.1` 打开。服务器也要只监听本机地址，通过局域网或代理连接时无法使用 API。API 与 Codex 订阅单独计费，发送前可以先[查看额度](https://platform.openai.com/settings/organization/billing/credit-grants)。

<img src="assets/guide/zh-CN/host.jpg" width="440" alt="未填写密钥的设置窗口中已勾选保存到这台主机" />

勾选 **保存到这台主机**，系统凭据库就会为当前账户和图库保管密钥。要删除，回到同一页点「移除密钥 → 确认移除」。临时使用可以选「在此标签页使用」。

发送前查看模型、质量和请求上限。如果没收到回复，先看工作队列和[实际用量](https://platform.openai.com/usage)，再决定是否重试。

<details>
<summary>切换纸本、暗房和日光</summary>

向上滚动一点，齿轮就会重新出现。选择“**设置 → 外观**”，或在浏览时按 `T`，就能用眼前的作品预览三种[配色](COLORS.md)。“**作品库显示**”可以调整排列、密度和图注。“探索”会保留自己的布局。

当前浏览器会立即保存每次选择。点“**完成**”、轻触面板外或按 `Esc`，就能从原处继续浏览。

<img src="assets/guide/zh-CN/display.jpg" width="390" alt="纸本、暗房和日光的预览，下方是作品库的排列、密度和图注设置" />

</details>

[备份和还原](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) · [进阶操作](GENERATION.md) · [示例图片来源](assets/guide/CREDITS.md)
