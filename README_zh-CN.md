# Image Prompt Library

[![CI](https://github.com/EddieTYP/image-prompt-library/workflows/CI/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/ci.yml)
[![GitHub Pages demo](https://github.com/EddieTYP/image-prompt-library/workflows/Deploy%20GitHub%20Pages%20demo/badge.svg)](https://github.com/EddieTYP/image-prompt-library/actions/workflows/pages.yml)
[![Release](https://img.shields.io/github/v/release/EddieTYP/image-prompt-library?label=release)](https://github.com/EddieTYP/image-prompt-library/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) · [繁體中文](README_zh-TW.md) · **简体中文**

**记得那张图，想不起提示词？** 把图片、提示词和来源放在一起。下次搜索“渔船”，就能从海报找回当时的写法，复制原文或再试一个版本。

[浏览只读演示](https://eddietyp.github.io/image-prompt-library/) · [下载稳定版](https://github.com/EddieTYP/image-prompt-library/releases/latest) · [查看新版图解](docs/GUIDE_zh-CN.md)

[![纸本外观的精选作品，包括马德拉渔船海报、杉木书房和蓝帽人像](docs/assets/demo/zh-CN/gallery.jpg)](docs/assets/demo/zh-CN/gallery.jpg)

*v0.13.0 的“纸本”外观。[本地版的“暗房”外观](docs/assets/guide/zh-CN/library.jpg) · [作品来源](docs/assets/guide/CREDITS.md)*

演示使用现成图片，不会发送生成请求。要管理私人图库、编辑或生成图片，请安装本地版。

## 安装和启动

`v0.14.0` 是当前稳定版本。[批量选图](docs/releases/v0.14.0_zh-CN.md) · [图库升级修复](docs/releases/v0.13.1_zh-CN.md) · [The Studio Update](docs/releases/v0.13.0_zh-CN.md) · [升级须知](docs/releases/unreleased.md) · [v0.12.0](docs/releases/v0.12.0.md)

**更新卡在备份检查？** 请保留生成记录，按照[恢复步骤](docs/INSTALLATION.md#when-a-layout-heading-blocks-an-upgrade)操作。

**已有图库？** 先用当前版本[备份并验证](docs/BACKUP_AND_RESTORE.md#upgrading-to-migration-013)。首次打开 v0.13 之前的图库时，应用会将数据库升级至 013。如果还有未完成的导入，请先停止程序，另外复制整个图库，保留 `import-staging`。装回旧版程序不会还原数据库。

请先安装 **Python 3.10+**。稳定版无须安装 Node.js。如果想先查看安装脚本，请参阅[安装指南](docs/INSTALLATION.md)。

### Windows

Windows 10 或 11，PowerShell 5.1 或更高版本

```powershell
irm https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.ps1 | iex
```

安装后会自动打开浏览器。关闭标签页后程序仍在运行，执行 `image-prompt-library stop` 即可停止。

### macOS、Linux 和 WSL 2

Bash 和 `curl`

```bash
curl -fsSL https://raw.githubusercontent.com/EddieTYP/image-prompt-library/main/scripts/install.sh | bash
image-prompt-library start
```

保持终端开启，访问 [127.0.0.1:8000](http://127.0.0.1:8000)。要停止程序，在终端按 `Ctrl+C`。

## 试着保存第一张图

新图库是空的。点「新增作品」。添加图片、标题和提示词，保存后试着搜索提示词里的一个词，例如「渔船」。打开刚新增的作品，选择语言，点「复制」。

想换个风格再试？[跟着海报示例操作](docs/GUIDE_zh-CN.md)，看看如何选择是否附上原图，或先[编辑再保存](docs/GENERATION.md#edit-a-result-before-saving)。

## 添加示例作品

[在线演示](https://eddietyp.github.io/image-prompt-library/)先加载 **22 件精选**，可用简中、繁中或英文搜索全部 **735 件作品**。[作品来源与移除申请](docs/releases/v0.13.0-distribution.md#community-gallery)

| 同一段提示词，两个结果 | 棋局修改前后 |
| --- | --- |
| [![两组手绘水獭贴纸](docs/assets/demo/zh-CN/results.jpg)](docs/assets/demo/zh-CN/results.jpg) | [![棋局原图和冬夜版本](docs/assets/demo/zh-CN/compare.jpg)](docs/assets/demo/zh-CN/compare.jpg) |
| 同一段提示词，水獭的表情有什么不同？ | 拖动分隔线，看窗外的夏日变成雪夜。 |

两个示例包可以分别安装。

```text
image-prompt-library sample-data zh_hans
image-prompt-library sample-data zh_hant awesome-gpt-image-2
```

执行命令才会下载原版示例。可以使用配套的[本地清单和 ZIP](sample-data/README.md#local-files)，加上 `--update` 分别补入 29 和 173 件新作品，保留已有修改和删除记录。第二辑也可以使用 `zh_hans`。

[作品来源和许可](sample-data/ATTRIBUTION.md) · [wuyoscar/gpt_image_2_skill](https://github.com/wuyoscar/GPT-Image2-Skill)（CC BY 4.0，后期改用 MIT）· [freestylefly/awesome-gpt-image-2](https://github.com/freestylefly/awesome-gpt-image-2)（MIT）。个别作品另有使用条款。

## 隐私和费用

图片和 SQLite 数据库存放在主机上。个人使用请保留默认地址 `127.0.0.1`。开放给其他设备连接时，程序本身没有登录保护。

使用云端生成或编辑时，所选服务会收到提示词和选中的图片。建议标题只发送提示词文本。OpenAI API 与 Codex 订阅单独计费。便携备份不包含服务密钥。

## 需要帮助？

[v0.14.0 · 批量选图](docs/releases/v0.14.0_zh-CN.md) 介绍如何挑选图片、修改提示词和找到未完成的任务。

无法启动时，先执行 `image-prompt-library status` 和 `image-prompt-library doctor`。[故障排查](docs/TROUBLESHOOTING.md) · [安装和更新](docs/INSTALLATION.md) · [生成和编辑](docs/GENERATION.md) · [备份和还原](docs/BACKUP_AND_RESTORE.md) · [开发](docs/DEVELOPMENT.md) · [参与贡献](CONTRIBUTING.md) · [开发计划](ROADMAP.md)

程序采用 [MIT 许可](LICENSE)。[第三方声明](NOTICE) · [示例来源及许可](sample-data/ATTRIBUTION.md)
