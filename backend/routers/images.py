from hashlib import sha256
from uuid import UUID

from fastapi import APIRouter, File, Form, Header, HTTPException, Request, UploadFile
from PIL import UnidentifiedImageError
from starlette.concurrency import run_in_threadpool
from backend.repositories import ItemRepository, ItemVersionMismatch, ItemWriteConflict, ItemWriteRemoved, StoredImageInput, WriteReceipt
from backend.schemas import ItemDetail, ItemImagesUpdate
from backend.services.image_store import media_write_lock, store_image
router = APIRouter()

MAX_UPLOAD_BYTES = 30 * 1024 * 1024


@router.get("/images/local-cutout")
def local_cutout_options():
    from backend.services.local_cutout import subject_configured
    return {"subject": subject_configured()}


@router.post("/items/{item_id}/images")
async def upload_image(
    request: Request, item_id: str, file: UploadFile = File(...), role: str = Form("result_image"),
    idempotency_key: UUID | None = Header(None),
):
    if role not in {"result_image", "reference_image"}:
        raise HTTPException(400, "Invalid image role")
    repository = ItemRepository(request.app.state.library_path)
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, "Image upload too large")
    return await run_in_threadpool(_upload_image, repository, item_id, data, file.filename or "image.png", role, idempotency_key)


def _upload_image(
    repository: ItemRepository, item_id: str, data: bytes, filename: str, role: str, request_id: UUID | None = None
):
    receipt = WriteReceipt.for_request(request_id, "upload", item_id, role, sha256(data).hexdigest()) if request_id else None
    try:
        with media_write_lock(repository.library_path):
            repository.get_item(item_id)
            # Check before storing files, then attach and record the result atomically.
            if receipt:
                previous = repository.previous_upload(receipt)
                if previous:
                    return previous
            stored = store_image(repository.library_path, data, filename)
            image = StoredImageInput(
                stored.original_path, stored.thumb_path, stored.preview_path,
                width=stored.width, height=stored.height, file_sha256=stored.file_sha256, role=role,
            )
            if receipt:
                return repository.add_image(item_id, image, receipt=receipt)
            return repository.add_image(item_id, image)
    except ItemWriteConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except ItemWriteRemoved as exc:
        raise HTTPException(410, str(exc)) from exc
    except KeyError as exc:
        raise HTTPException(404, "Item not found") from exc
    except (ValueError, UnidentifiedImageError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.put("/items/{item_id}/images", response_model=ItemDetail)
def update_images(request: Request, item_id: str, payload: ItemImagesUpdate):
    repository = ItemRepository(request.app.state.library_path)
    try:
        return repository.update_images(item_id, payload, request.headers.get("if-match"))
    except ItemVersionMismatch as exc:
        raise HTTPException(412, "Item has changed") from exc
    except KeyError as exc:
        raise HTTPException(404, "Item not found") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
