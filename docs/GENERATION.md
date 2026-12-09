# Local Generation Guide

Local installs can generate images through **ChatGPT / Codex OAuth** or the experimental **Grok OAuth** provider. The GitHub Pages demo remains read-only.

## What the local generation flow does

Once connected, you can:

- Generate a new image from a fresh prompt.
- Queue a `Generation set` of 3, 5, or 10 independent variations from the same prompt and settings.
- Generate a variant from an existing reference.
- Review generated results before saving them into the library.
- Attach a result to its unchanged source item when available.
- Save a result as a new item with editable metadata.
- Keep useful generation details such as provider, model, original item, and batch position.
- Use prompt variables such as `{{subject}}`, `{{style}}`, or `{{主體}}` in reusable template prompts and fill them before each generation.

Neither OAuth connection requires entering an API key in the app. Access, quotas, and billing depend on the connected account; a successful connection or test does not establish future pricing.

## Privacy boundary

Generation is local-install only. The public GitHub Pages demo does not perform live imports or generation and does not expose Add/Edit/private-library controls.

The OAuth stores and provider config must be outside the active library. If `IMAGE_PROMPT_LIBRARY_AUTH_PATH`, `IMAGE_PROMPT_LIBRARY_GROK_AUTH_PATH`, or `IMAGE_PROMPT_LIBRARY_CONFIG_PATH` resolves to the library or one of its child paths, startup stops before reading the database or credentials.

Library-managed media roots (`originals`, `thumbs`, `previews`, `generation-results`, and `generation-references`) must stay inside the library. External symlink or junction targets are rejected. The app does not move or delete an unsafe file automatically.

If an override resolves inside the library, move the file to `~/.image-prompt-library/auth.json`, `~/.image-prompt-library/grok-auth.json`, or `~/.image-prompt-library/config.json`, then update or unset the override and restart. Treat older backups containing the file as sensitive, and reconnect the provider if a credential may have been exposed. Keep tokens out of git, sample bundles, backups, and GitHub Pages exports.

## Connect the provider

Open **Config → Providers**, then choose **Connect** under the provider you want to use. Follow the authorization link, enter the one-time code, approve the request, then return to Image Prompt Library and choose **Check authorization**.

The ChatGPT browser flow may label the request **Codex CLI**. Grok uses a separate xAI device-authorization flow and credential store. Only approve a flow you started from your local Image Prompt Library app. When setup is complete, the provider shows **Connected**. Grok remains experimental, and availability depends on the connected xAI account.

Under **Config → Providers**, choose a **Default AI provider** for new generation sessions and title suggestions. Only a connected provider that supports title suggestions can be selected. If that provider is disconnected later, the app keeps your choice and asks you to reconnect instead of silently sending the prompt to another provider.

![Default AI provider in Config, with Grok selected](assets/screenshots/default-ai-provider.png)

*This preference is saved in the current browser. It does not change your library or sign you out of the other provider.*

## Suggest a title

**Suggest title** is an explicit action in Add, Edit, and generated-result save screens. It sends only the current prompt text to the selected provider; it does not send the image, existing title, tags, Collection, source details, or other Library metadata. The suggestion is shown for review and is not applied until you choose **Use title**.

Normal Add and Edit screens use the **Default AI provider**. When saving a generated result, the app uses the provider that created that result when it supports title suggestions; manual or unsupported results use the default. The suggestion identifies its source as **via ChatGPT** or **via Grok**.

ChatGPT title suggestions use the existing ChatGPT / Codex OAuth connection. Grok title suggestions use `grok-4.6` through the xAI Responses API with response storage disabled. The public demo never sends title-suggestion requests.

## Generate and review results

Open **Create image**, enter a prompt, and choose settings. The composer starts with your **Default AI provider**, and its provider control can override that choice for the current session. **Generate** creates one result; the adjacent menu creates 3, 5, or 10. Each result uses a separate generation request. Template prompts can include `{{variables}}`; the composer previews the resolved prompt before sending.

### ChatGPT image generation change (v0.11.2)

ChatGPT / Codex image generation now calls the Codex backend's Images generation/edit endpoints directly instead of asking a chat model to call an image tool. The image composer therefore no longer has the **terra / sol / luna chat-model selector**. Enter your prompt, optionally select reference images, choose the available output settings, and generate as before. ChatGPT title suggestions still use a chat model; Grok is unchanged.

Existing results and their historical model settings remain readable. Queued jobs and manual retries use the direct Images route; an old `orchestrator_model` is retained as history but is not sent to that endpoint. `IMAGE_PROMPT_LIBRARY_CODEX_ORCHESTRATOR_MODELS` no longer controls image generation. There is no automatic fallback to the old route or automatic second image request after a failure.

This OAuth integration follows the official Codex client's implementation; it is not a publicly guaranteed third-party API contract. It does not establish GPT Image 2.5 access or guaranteed high quality/exact dimensions. Quality and size are requests: the backend can return different values. New job records keep reported quality/size/model when supplied and the decoded pixel dimensions separately for diagnostics; missing fields in old records are not guessed. No new details panel is added.

For Grok, the composer uses `grok-imagine-image-2.0` and exposes Low or Medium quality, 1K or 2K resolution, and up to three ordered reference images.

![Grok selected in the generation provider menu](assets/screenshots/generation-grok-provider.png)

*The provider menu changes the provider for this generation session. Each provider has its own available controls.*

Review completed results from the **Work queue**. You can save a result, open **Edit image**, retry, or discard it. **Use as reference image** uses the image as input for a new generation instead of opening the editor. **Attach to current item** is also available for an unchanged saved reference. You can copy a result’s prompt and settings back to the composer; **Continue review** takes you back to the remaining batch results.

Queued and running jobs remain in the Work queue if you close or refresh the page. Deleting a source reference does not cancel them; completed detached results can still be saved as new items.

<p align="center">
  <img src="assets/screenshots/generation-review-result.jpg" alt="Generation review showing result 3 of 3 with save and attach controls" width="100%" />
</p>
<p align="center"><sub>Review each result before you save, reuse, retry, or discard it.</sub></p>

Before saving a result as a new reference, edit its details. You can use **Suggest title**, or enter a title yourself. The read-only generation record shows the provider, model, batch position, and original item when available.

<p align="center">
  <img src="assets/screenshots/generation-save-as-new-item.jpg" alt="Save as new reference with Suggest title and editable details for result 3 of 3" width="100%" />
</p>
<p align="center"><sub>Edit the details before saving the result to your library.</sub></p>

## Edit a result before saving

1. Generate an image and choose **Edit image** on its preview. No need to save it first. You can also open the same editor from a Library image.
2. For example, choose **Note**, click or tap a jacket, enter “make this jacket orange,” and apply the edit. Try another change on that result. If the editor can’t identify the object, use **Mark** to draw the area you mean.
3. Prefer the first edit? Select **Version 1**. Choose **Save as new** to add just that version to the library, or keep editing from it. Saving one version doesn’t save the others or replace the original. Save any other versions you want before discarding the editing session.

For a whole-picture change, choose **Image**. Use **Erase** to brush out an object, **Cutout** for a transparent background, or **Size** to change pixel dimensions without an AI request. AI edits use the ChatGPT / Codex connection.

## Keep several results in one Library card

Save the first result from a generation set as a new item. During review, later results can be attached to that saved item instead of creating another card. **Attach to current item** remains available for an unchanged source item when applicable.

Open the card to browse its images together. Choose **Edit** and scroll to **Item images** to change their order, select the primary image used as the card cover, change result/reference roles, or remove an individual image. These changes take effect only when you save the card.

![Item images controls for two images, including primary image, role, ordering, and removal](assets/screenshots/library-image-management.png)

*The star selects the cover image; arrows change the order. Removing an image here does not delete the entire card.*

Each new generated image retains its own provider and model information. Existing images without recorded generation details are not assigned guessed values. The architecture example shown above uses a prompt from [wuyoscar/gpt_image_2_skill](https://github.com/wuyoscar/gpt_image_2_skill/blob/main/skills/gpt-image/references/gallery-architecture-and-interior.md), licensed under CC BY 4.0.

## When generation fails

The app gives a short next step for each failure:

- If the prompt is blocked, edit it and generate again.
- If the provider rate-limits requests, the failed result stays available for manual retry while untouched queued jobs wait.
- If the provider is unavailable, retry shortly; the prompt and references stay with the job.
- If authorization is required, open **Config → Providers**, reconnect, then retry.
- For other failures, retry the result or edit the prompt first.

The composer can show the sanitized provider error under **Provider details** as secondary diagnostic text. The queue intentionally shows only the classified guidance. Neither surface displays credentials or unsanitized provider responses.

## Current provider notes

The local queue has no artificial submission cap and runs up to five generation jobs at once. Additional jobs wait in the Work queue.

If the provider reports a rate limit, the app pauses that provider's queue before continuing untouched queued jobs. The failed result stays failed until you retry it. Normal OAuth renewal happens in the background; reconnect only when the app says authorization is required.

### Observed Grok output sizes (2026-08-30)

This compatibility check covered all 24 combinations exposed by the composer: two quality settings, two resolution settings, and six aspect ratios. Each request used `grok-imagine-image-2.0` through the local xAI device-OAuth path, with the prompt `A flat red circle centered on a plain white background.`, no reference images, and no automatic retries.

All 24 requests succeeded. In this run, Low and Medium returned the same size for each aspect-ratio and resolution pair.

| Requested aspect ratio | Observed 1K dimensions | Observed 2K dimensions |
| --- | ---: | ---: |
| Auto | 1024 × 1024 | 2048 × 2048 |
| 1:1 | 1024 × 1024 | 2048 × 2048 |
| 3:4 | 864 × 1152 | 1776 × 2368 |
| 9:16 | 720 × 1280 | 1584 × 2816 |
| 4:3 | 1152 × 864 | 2368 × 1776 |
| 16:9 | 1280 × 720 | 2816 × 1584 |

Interpretation:

- This was a compatibility check with one request per combination, not an image-quality benchmark or provider contract.
- Auto produced a square image for this prompt. This run does not establish how Auto behaves with other prompts.
- Non-square 2K results preserved the requested aspect ratio and had a long edge above 2048 pixels. Treat 2K as a provider tier, not a fixed edge length.
- The measurements reflect the 2026-08-30 run and do not establish billing or quota terms.

## Benchmark note

While building Image Prompt Library's Image 2.0 generation workflow, the project benchmarked GPT-5.5, GPT-5.4, and GPT-5.3-Codex across Low, Medium, and High quality. These are historical results, not the current model catalogue.

Those orchestration benchmarks describe the former Responses route, not the direct Images route used for new image requests. They do not justify a current chat-model selector or establish effective image quality.

See the benchmark notes and images in [`generation-matrix-chatgpt-codex-impasto-florals-2026-05-01.md`](generation-matrix-chatgpt-codex-impasto-florals-2026-05-01.md).
