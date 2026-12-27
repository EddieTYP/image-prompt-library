from fastapi import APIRouter, HTTPException, Request

from backend.schemas import CleanupApplyRequest, CleanupApplyResult, CleanupPreview
from backend.services.library_cleanup import LibraryCleanupService

router = APIRouter(prefix="/cleanup", tags=["cleanup"])


def service(request: Request) -> LibraryCleanupService:
    return LibraryCleanupService(request.app.state.library_path)


@router.get("/preview", response_model=CleanupPreview)
def preview_cleanup(request: Request):
    return service(request).preview()


@router.post("/apply", response_model=CleanupApplyResult)
def apply_cleanup(request: Request, payload: CleanupApplyRequest):
    preview = service(request).preview()
    if preview.preview_token != payload.preview_token:
        raise HTTPException(409, "Library media changed. Refresh the library health check.")
    if payload.remove_broken_image_records or payload.remove_unreferenced_files:
        raise HTTPException(410, "Library health checks preserve damaged records and unreferenced media for recovery.")
    return CleanupApplyResult(**preview.model_dump())
