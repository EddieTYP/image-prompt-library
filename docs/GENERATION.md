# Generate and edit images

[Illustrated guide](GUIDE.md) · [繁體中文](GUIDE_zh-TW.md) · [简体中文](GUIDE_zh-CN.md) · [v0.12.0 controls](https://github.com/EddieTYP/image-prompt-library/blob/0214bec69efda71a0669d6190ea524565e9cd351/docs/GENERATION.md)

This guide covers **v0.13.0**. The public demo is read-only. Install the app locally to edit and keep your own pictures. Resizing and local cutouts work without a provider.

[Choose a connection](#connect-an-oauth-provider) · [OpenAI API](#use-an-openai-api-project) · [Quality](#read-the-quality-and-size) · [Editing](#edit-a-result-before-saving) · [Cutouts](#remove-a-background) · [Recover a job](#when-generation-fails)

## Connect an OAuth provider

In **Config → Generation → Providers**, choose **Connect** for **ChatGPT / Codex OAuth** or **Grok OAuth** ([experimental since v0.11.0](releases/v0.11.0.md)). Follow the link, enter the one-time code and approve the request you started. Return to the app and choose **Check authorization** if prompted. ChatGPT may identify the app as **Codex CLI**.

**Default AI provider** sets the starting choice for this browser. Choose ChatGPT or Grok there. You can switch providers in the generator for a single session. Access and limits depend on the connected account.

## Use an OpenAI API project

**API billing is separate from Codex.** Check the project’s [credit grants](https://platform.openai.com/settings/organization/billing/credit-grants) and billing settings. Charges can continue after credits run out.

1. On the host computer, open the app at its loopback address, usually [127.0.0.1:8000](http://127.0.0.1:8000). The server must also listen on loopback. The API connection is unavailable over a LAN, through a proxy or with a server bound to all interfaces.
2. In **Config → Generation → Providers**, choose **Set up OpenAI API**. Enter a [project key](https://platform.openai.com/api-keys) with image access. Setup checks the format locally. Only a request can establish access.
3. Choose **Use in this tab**, or check **Save on this host** and choose **Save and use**. The host is the computer running the app.
4. Choose **OpenAI API** in the generator or editor. Review the model, quality and maximum number of requests before choosing **Confirm and send**. A set of five can use five requests. A Note may need two.

<img src="assets/guide/en/host.jpg" width="440" alt="The Save on this host option below the empty API key field" />

### Manage a saved API key

| Task | What happens |
| --- | --- |
| **Use saved key** | Opens a connection for this tab for up to an hour. The browser does not receive the stored key. Reconnect after reloading or when the session expires. |
| **Use another key for this tab** | Leaves the saved key in place. Check the key source before sending. |
| **Disconnect** | Ends this tab’s connection. |
| **Remove key → Confirm removal** | Removes the saved key and disconnects tabs using it. A request already sent may still be billed. To revoke the key at OpenAI, use [API Keys](https://platform.openai.com/api-keys). |

The host uses Windows Credential Manager, macOS Keychain or Linux Secret Service. Linux needs an active session bus and an unlocked credential service. If storage is unavailable, a temporary connection may still work.

Keys are scoped to the host account, configuration path and library path. Backups exclude credentials. Remove the key before moving the library or uninstalling. Use separate operating system accounts on a shared computer.

## Generate and review results

Press **G** for a new prompt. To reuse a picture, open its card and choose **Generate from prompt** for text alone or **Use as reference** to attach the selected image. Check the reference tray. You can put `{{variables}}` such as `{{subject}}` in a prompt and fill them before sending.

**Generate** submits one image. **Multiple** offers sets of 3, 5 or 10. Each image takes a separate request. The app can run up to five generation jobs at a time. Leave the host running and open **Work queue** to review completed results.

### Review a batch

Select a thumbnail to jump to that image. The order stays the same even when later requests finish first.

| Goal | Steps |
| --- | --- |
| Keep a result | Choose **Save to library**, check the title and choose **Save and continue** if another result is ready. You can also [edit the result first](#edit-a-result-before-saving). |
| Change the prompt | On image 5, choose **Edit prompt**. Use **Back to image 5** to check the picture again. Copy unsent text before reloading or closing the tab. |
| Decide as you go | **Mark to discard** moves on when another result is available. **Undo mark** returns to the previous choice. Open **Review selection** to check your marks. |
| Select several at once | Choose **Select images**, pick the thumbnails, then **Review selection**. Use **Change selection** to revise the list. |

Marking or selecting images leaves the files in place. **Confirming the discard permanently removes the selected images.** Saved images and results in use stay protected. If a result changed in another tab, check the remaining selection before trying again.

In **Work queue**, **Hide finished** keeps the whole batch visible while any image still needs attention. Use **Show finished** to see the full history again. For OpenAI API batches, **Cancel queued** leaves requests already sent to the provider running. Check [usage](https://platform.openai.com/usage) before sending a replacement.

### Read the quality and size

| Connection | Available controls |
| --- | --- |
| ChatGPT / Codex | Up to four references. **Quality preference** starts at Auto unless you saved a different generator preference. The editor has its own preference. Codex can return a different size or quality. |
| OpenAI API | Sunburst or Flare. Starts at Medium. Auto can select Extra high. Up to four PNG, JPEG or WebP references, 30 MB combined. Check [usage](https://platform.openai.com/usage) for charges. |
| Grok (experimental) | `grok-imagine-image-2.0`, Low or Medium, 1K or 2K, up to three ordered references. |

**High → Low** means you requested High and the provider reported Low. **No report** means the applied level is unknown. The pixel dimensions come from the saved file. A quality mismatch never triggers another request. For a two-request edit, quality refers to the main image.

ChatGPT image requests use the direct Images route introduced in [v0.11.2](releases/v0.11.2.md). Older chat-model choices remain in history. For earlier size measurements, see the [Grok results](https://github.com/EddieTYP/image-prompt-library/blob/0214bec69efda71a0669d6190ea524565e9cd351/docs/GENERATION.md#observed-grok-output-sizes-2026-08-30) and [historical orchestration benchmark](generation-matrix-chatgpt-codex-impasto-florals-2026-05-01.md).

## Edit a result before saving

Choose **Edit image** on the result or a library image. Try **Size → Custom dimensions** on a 1024 × 1536 poster. Keep proportions on. Apply a width of 800 for **Version 1**, then 640 for **Version 2**. Both resizes run locally.

![Select Version 1 to save the 800 × 1200 image, even after a second resize](assets/guide/en/versions.jpg)

Select **Version 1** again. Choose **Save as new** to create an 800 × 1200 card. For an eligible library source, **Add to original** puts the selected result on the same card. Both choices preserve the source. Save each version you want before discarding the session.

<img src="assets/guide/en/phone.jpg" width="390" alt="On a phone, save actions sit below the version buttons" />

### Choose an editing tool

For cloud edits choose ChatGPT or OpenAI API. The provider receives the input image, instructions and any editing guides.

| Intended change | Tool |
| --- | --- |
| One of several similar objects | **Mark** the area. Leave room for the replacement. Changes stay inside the selection, including its brush edge. Brush size affects the next mark. |
| One distinct object | Place a **Note** on the surface. Move its pin or choose **Draw instead** to keep the instruction. The editor normally requests the edit and a separate object boundary. If the boundary is unclear, it keeps the previous image. |
| An object and its shadow | **Erase** both. Use **Subtract from selection** to protect nearby detail. |
| Lighting, style or scene | **Image** affects the whole frame. **Protect areas** restores the original pixels inside a rectangle or brush selection. Hidden protection still applies until you clear it. |

![A mark around a paper lamp and a note asking for a pale blue shade with a warm glow](assets/guide/en/mark.jpg)

<details>
<summary>Zoom, keyboard controls and undo</summary>

Pinch or press **+** and **−** to zoom. Turn on **Pan image** to move around, then turn it off to draw. Select the zoom value to fit. Undo and redo apply to the current tool and image. Notes and Marks share history.

With the canvas focused, arrows move one source pixel. Shift speeds up movement. Space places a pin, brush dab or outline vertex. Use Space at opposite corners for a rectangle. Enter finishes an outline and Esc cancels it. Ctrl+Enter or Cmd+Enter finishes a note.

</details>

### Remove a background

Choose **Cutout**. The local methods run on the host and never switch to a paid service automatically.

| Method | When to choose it |
| --- | --- |
| **Subject** | A person or product stands out. Requires the [optional model](#optional-local-subject-model). |
| **Solid background** | A logo sits on a uniform color. Matching colors inside letters or the subject can also disappear. |
| **Manual cutout** | Trace the subject with **Keep inside**, or brush with **Remove** and **Restore**. |
| **Cloud AI → Original colors** | Use a mask to keep the original colors. A simple background can be handled locally. |
| **Cloud AI → Direct** | Request a transparent PNG from ChatGPT or OpenAI API. This uses one image request, including on plain backgrounds. Check lettering, faces and wispy edges. |

Direct sends one oriented frame, removes EXIF and clears fully transparent pixels. Above 30 MiB it scales down the outgoing PNG. The original stays at full resolution. A usable result is fitted to the source dimensions. An opaque, empty or incompatible result leaves the current version in place.

**Overlay original** creates a local version with the original interior and Direct transparency. It requires a matching source snapshot and enough solid interior. Check for shifts with **Compare**. **View Direct** switches back. You can revisit the overlay in the same session without a new request.

### Compare and refine a cutout

1. Drag the **Compare** divider or use the arrow keys. An overlay is compared with its Direct result. Check the edges against light and dark backgrounds.
2. Choose **Refine edges** when the source snapshot is available. Use **Show original** to check the same detail at your current zoom.
3. Trace **Keep inside** to clear everything outside. Brush with **Remove** or **Restore** to correct edges. Touch-ups run locally.
4. Choose **Create version**. Select the result, save it or choose **Download PNG**.

Brush sizes use source pixels. Zoom up to 8× for fine work. Use `[` and `]` for brush size, `0` to fit, and Ctrl+Z or Cmd+Z to undo. Add Shift to redo.

Direct and overlay working snapshots stay with the job and are excluded from the saved work’s references. The editor’s PNG download clears hidden color in fully transparent pixels. Other files may retain it. Use a dedicated redaction process for sensitive content.

### Optional local subject model

<details>
<summary>Install IS-Net on the host</summary>

Install this once per host environment if you want **Subject**. The standard installation includes **Solid background** and **Manual cutout**. The app does not download weights or accept model paths from a browser.

1. In the Python environment that runs the backend, install the CPU packages with `python -m pip install onnxruntime numpy`. If an upgrade creates a fresh environment, install them there as well.
2. Obtain [isnet-general-use.onnx from the rembg project](https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx). Review the [IS-Net project and usage terms](https://github.com/xuebinqin/DIS) before use. Store the file outside the library and the versioned installation directory.
3. Set the host process environment variable `IMAGE_PROMPT_LIBRARY_CUTOUT_MODEL` to the absolute path of the file and restart the backend. For a managed installation, set it for the account or service that runs the app.
4. Open **Edit image → Cutout** and try **Subject**. The app checks for the runtime and the expected file size before offering the tool. At execution it verifies the exact model bytes. If the model cannot load, check the path, packages and file integrity, or choose **Manual cutout**.

The supported file is 178,648,008 bytes. Its SHA-256 is `60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a`. To disable the optional tool, remove the environment variable and restart. Existing results and local brush tools remain available.

</details>

## Keep several results in one Library card

Save the first result as a new item. Attach later results in the set to that card, or choose **Attach to current item** for an unchanged source card when offered. Open **Edit → Item images** to reorder images and choose the main one. Existing images keep any recorded generation details.

## Suggest a title

**Suggest title** sends only prompt text. Review the suggestion before choosing **Use title**. Look for **via ChatGPT** or **via Grok**. A supported generated result uses its own provider. Normal forms and OpenAI API results use the separately connected default provider. If that connection is unavailable, reconnect or type a title yourself. The app never switches providers automatically.

## When generation fails

- **Missing API reply** — Check the queue and [project usage](https://platform.openai.com/usage). With unchanged inputs in the same tab, **Check previous submission** looks up the local receipt without sending a new request. Changed inputs, a new tab or a restored library can leave that receipt unavailable. A fresh submission may cost more.
- **Interrupted API job** — Restarting does not resubmit it. Only queued API requests can be cancelled. Wait for active requests to finish before stopping the host, updating or switching libraries.
- **Failed edit** — Choose **Reopen edit** in the queue to inspect saved marks and instructions. If the snapshot is missing or changed, choose an intact source again. A new API submission requires confirmation.
- **Rate limit or sign-in** — The affected provider’s pending jobs wait. Reconnect under **Config → Generation → Providers** if prompted. Review **Provider details** in the generator before retrying. Revise blocked prompts before resubmitting.

## Privacy boundary

Keep `IMAGE_PROMPT_LIBRARY_AUTH_PATH`, `IMAGE_PROMPT_LIBRARY_GROK_AUTH_PATH` and `IMAGE_PROMPT_LIBRARY_CONFIG_PATH` outside the library. Startup rejects paths inside it. Restore the default files under `~/.image-prompt-library/` (`auth.json`, `grok-auth.json` and `config.json`) or change the overrides. Treat earlier backups containing credentials as sensitive.

Library media must stay inside the library. A symlink or junction pointing outside can prevent access. Keep a [verified backup](BACKUP_AND_RESTORE.md) before moving files.

[Artwork credits](assets/guide/CREDITS.md) · [Troubleshooting](TROUBLESHOOTING.md)
