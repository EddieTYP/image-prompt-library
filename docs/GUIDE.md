# Try the new controls with a travel poster

[Home](../README.md) · [繁體中文](GUIDE_zh-TW.md) · [简体中文](GUIDE_zh-CN.md)

[v0.13.0](releases/v0.13.0.md) adds **Add to original** and OpenAI API setup. With [v0.12.0](releases/v0.12.0.md), choose **Save as new**. To try an edit without spending credits, [resize a poster](#keep-the-first-version).

<details>
<summary>Starting with an empty library? Add the two examples</summary>

Download the [Madeira poster](../frontend/showcase/media/harbour.webp) and the [cedar room](../frontend/showcase/media/cedar.webp). In **New reference**, save each picture on its own card. For the poster, try the prompt *A red fishing boat in Madeira*. The screenshots use the longer [demo prompts](../frontend/showcase/catalog.json).

Prefer to use the optional starter pack? Run one of these commands in an empty library.

- Installed app — `image-prompt-library sample-data en`
- Source checkout — run `./scripts/install-sample-data.sh en` in Bash from the project root. For a custom library, export the same `IMAGE_PROMPT_LIBRARY_PATH` you used to start the app.

The starter pack has different pictures. Try *Vintage Amalfi Coast travel poster* and *Japanese Minimalist Living Room* and choose a detail from those pictures instead.

</details>

## Find the words behind a picture

Press `/` in **Library** and search for *fishing boat*. Open the poster, pick a language and choose **Copy**. Want to see this coast at night? The two buttons at the bottom start different drafts.

On your phone, tap the magnifying glass to search. The back arrow keeps your results and brings back the navigation buttons. Tap **×** to clear the search.

![Paper view with the poster, language tabs, Copy and two ways to start a draft](assets/guide/en/detail.jpg)

| Start with a different composition | Keep the coastline and boat as a guide |
| --- | --- |
| **Generate from prompt** brings in the text. | **Use as reference** brings in the picture too. |
| ![No attachments. The counter reads 0 / 4](assets/guide/en/without-image.jpg) | ![The poster is attached. The counter reads 1 / 4](assets/guide/en/with-image.jpg) |

Check **Reference images** before sending. The × beside a thumbnail removes it. You can [choose a provider](#choose-a-provider) when you’re ready.

<details>
<summary>Organize several posters at once</summary>

- Open **Explore** to browse by collection, or **Library** to manage individual works.
- Try `tag:design-typography sort:title` to find the starter pack’s design examples and sort them by title. You can also filter by collection, for example `collection:architecture`.
- Choose **Select**, pick some posters, then choose **Tag** or **Move**. If another tab edited a work after you selected it, review the skipped work and select it again.
- To keep multiple images in one card, open **Edit → Item images**. Choose the cover image and change the order there.

</details>

## Change the lamp’s color

Open the cedar room and choose **Edit image**. Select **Mark** and draw around the lamp on the desk. Type “Make the paper lamp pale blue. Keep its warm glow.” Choose **Done** to close the note. Check the outline before you press **Apply**.

![The outline follows the lamp on the desk. The instruction is still a draft](assets/guide/en/mark.jpg)

- **Note** lets you tap an object. Move the pin if you missed, or choose **Draw instead** to keep the instruction and mark the boundary yourself. Finding the boundary can cost a second image request.
- **Erase** works best when you brush over the object and its shadow. Subtract any parts you want to keep.
- **Image** changes the whole scene. Use **Protect areas** to keep lettering intact.
- **Cutout** includes local tools. **Cloud AI → Direct** sends the image to the provider and may change details. **Overlay original** restores detail inside the subject locally, with no extra image request.

## Keep the first version

On the poster, choose **Edit image → Size → Custom dimensions**. Leave **Keep proportions** on. Set the width to 800 and choose **Apply**. Set it to 640 and apply again.

![Version 1 is selected. Version 2 remains available, and the selected dimensions read 800 × 1200](assets/guide/en/versions.jpg)

Select **Version 1** again. Check for **800 × 1200**. **Add to original** puts that version on the same card. **Save as new** creates a separate card. Both keep the original picture.

<details>
<summary>Where are the save buttons on my phone?</summary>

Choose a version first. The two save options sit on the next row.

<img src="assets/guide/en/phone.jpg" width="390" alt="The mobile toolbar shows the two save options directly below the version list" />

</details>

## Come back to a result

Open **Work queue** at the left end of the floating toolbar. The badge here counts results ready for review. When none are ready, it can show active or failed jobs. You can browse while a job runs. Leave the host app running.

<img src="assets/guide/en/dock.jpg" width="405" alt="The queue button has a count, next to Select, New reference and Generate" />

<img src="assets/guide/en/queue-head.jpg" width="418" alt="The work queue lists generated results that have not yet been saved" />

These examples come from local resizes. To keep a generated image, open its result, choose **Save to library**, review the title and choose **Save**.

### Review a batch

Choose **Multiple → Generate ×10** to try ten variations. Each image uses a separate request. Keep the host running while you browse.

| To… | Choose… |
| --- | --- |
| Compare a draft with image 5 | **Edit prompt** → change the text → **Back to image 5** |
| Set one image aside | **Mark to discard**. **Undo mark** takes you back to it. |
| Discard several images | **Select images** → pick thumbnails → **Review selection**. Check the count before confirming. |
| Tidy the queue without deleting anything | **Hide finished**. Use **Show finished** to see the history again. |

**Discarding is permanent.** Marking an image leaves the file in place. Your unsent draft stays in this tab. Copy any text you need before reloading or closing it.

## Choose a provider

Open **Config → Generation → Providers**. Choose **Connect** for ChatGPT or Grok (experimental). For an OpenAI API project, open the app on the host computer at `127.0.0.1` and choose **Set up OpenAI API**. The server must listen on loopback. LAN and proxy access do not support this connection. API usage is billed separately from Codex. [Check credits](https://platform.openai.com/settings/organization/billing/credit-grants) before sending.

<img src="assets/guide/en/host.jpg" width="440" alt="An empty project key field with Save on this host checked" />

**Save on this host** keeps the key in the operating system’s credential store for this account and library. To delete it later, choose **Remove key → Confirm removal** here. For a temporary connection, choose **Use in this tab**.

Check the model, quality and maximum request count before sending. If the reply gets lost, check the queue and [project usage](https://platform.openai.com/usage) before trying again.

<details>
<summary>Switch between Paper, Darkroom and Daylight</summary>

Scroll up a little to bring back the gear. Open **Config → Display**, or press `T` while browsing. Try a [color scheme](COLORS.md) on the pictures in front of you. **Library view** changes the layout, density and captions in Library. Explore keeps its own layout.

This browser saves each choice immediately. Select **Done**, tap outside the panel or press `Esc` to pick up where you left off.

<img src="assets/guide/en/display.jpg" width="390" alt="Paper, Darkroom and Daylight previews above the Library view controls" />

</details>

[Backup and restore](BACKUP_AND_RESTORE.md#upgrading-to-migration-013) · [Advanced controls](GENERATION.md) · [Artwork credits](assets/guide/CREDITS.md)
