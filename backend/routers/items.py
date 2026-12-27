from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Request, Response
from backend.repositories import ItemRepository, ItemVersionMismatch, ItemWriteConflict, ItemWriteRemoved, item_etag
from backend.schemas import ItemBatchRequest, ItemBatchResult, ItemCreate, ItemDetail, ItemList, ItemUpdate
router = APIRouter()

def repo(request: Request): return ItemRepository(request.app.state.library_path)

def not_found(exc: KeyError):
    raise HTTPException(404, "Item not found") from exc

def versioned(response: Response, item: ItemDetail) -> ItemDetail:
    response.headers["ETag"] = item_etag(item)
    response.headers["Cache-Control"] = "no-store"
    return item

@router.get("/items", response_model=ItemList)
def list_items(request: Request, q: str | None=None, cluster: str | None=None, tag: str | None=None, favorite: bool | None=None, archived: bool | None=False, sort: str="updated_desc", limit: int=100, offset: int=0):
    return repo(request).list_items(q=q, cluster=cluster, tag=tag, favorite=favorite, archived=archived, sort=sort, limit=min(limit,1000), offset=offset)

@router.post("/items", response_model=ItemDetail)
def create_item(request: Request, response: Response, payload: ItemCreate, idempotency_key: UUID | None = Header(None)):
    try: return versioned(response, repo(request).create_item(payload, request_id=idempotency_key))
    except ItemWriteConflict as exc: raise HTTPException(409, str(exc)) from exc
    except ItemWriteRemoved as exc: raise HTTPException(410, str(exc)) from exc
    except ValueError as exc: raise HTTPException(400, str(exc)) from exc

@router.post("/items/batch", response_model=ItemBatchResult)
def batch_items(request: Request, payload: ItemBatchRequest):
    if payload.action == "move_collection":
        payload.cluster_name = payload.cluster_name.strip() if payload.cluster_name else None
        if not (payload.cluster_id or payload.cluster_name):
            raise HTTPException(400, "cluster_id or cluster_name is required")
    try: return repo(request).batch_items(payload)
    except ValueError as exc: raise HTTPException(400, str(exc)) from exc

@router.get("/items/{item_id}", response_model=ItemDetail)
def get_item(request: Request, response: Response, item_id: str):
    try: return versioned(response, repo(request).get_item(item_id))
    except KeyError as exc: not_found(exc)

@router.patch("/items/{item_id}", response_model=ItemDetail)
def update_item(request: Request, response: Response, item_id: str, payload: ItemUpdate):
    try: return versioned(response, repo(request).update_item(item_id, payload, request.headers.get("If-Match")))
    except KeyError as exc: not_found(exc)
    except ItemVersionMismatch as exc: raise HTTPException(412, "Item has changed") from exc
    except ValueError as exc: raise HTTPException(400, str(exc)) from exc

@router.delete("/items/{item_id}", response_model=ItemDetail)
def delete_item(request: Request, item_id: str):
    try: return repo(request).delete_item(item_id, if_match=request.headers.get("If-Match"))
    except KeyError as exc: not_found(exc)
    except ItemVersionMismatch as exc: raise HTTPException(412, "Item has changed") from exc

@router.post("/items/{item_id}/favorite", response_model=ItemDetail)
def favorite_item(request: Request, response: Response, item_id: str):
    try: return versioned(response, repo(request).toggle_favorite(item_id))
    except KeyError as exc: not_found(exc)
