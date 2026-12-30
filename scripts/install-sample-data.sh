#!/usr/bin/env bash
set -euo pipefail

LANGUAGE="${1:-}"
PACKAGE="${2:-gpt-image-2-skill}"
UPDATE_ONLY=false
if [[ "$PACKAGE" == "--update" && $# == 2 ]]; then
  PACKAGE="gpt-image-2-skill"
  UPDATE_ONLY=true
elif [[ "${3:-}" == "--update" ]]; then
  UPDATE_ONLY=true
fi
if [[ -z "$LANGUAGE" || $# -gt 3 || ( $# == 3 && "$UPDATE_ONLY" != true ) ]]; then
  echo "Usage: $0 <en|zh_hans|zh_hant> [gpt-image-2-skill|awesome-gpt-image-2] [--update]" >&2
  exit 2
fi
case "$LANGUAGE" in
  en|zh_hans|zh_hant) ;;
  *) echo "Unsupported sample language: $LANGUAGE" >&2; exit 2 ;;
esac
case "$PACKAGE" in
  gpt-image-2-skill|awesome-gpt-image-2) ;;
  *) echo "Unsupported sample package: $PACKAGE" >&2; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"
source "$SCRIPT_DIR/load-env.sh"
if [[ -z "${IMAGE_PROMPT_LIBRARY_PATH:-}" && -f "$REPO_ROOT/VERSION" ]]; then
  INSTALL_PREFIX="$(cd "$REPO_ROOT/../../.." && pwd -P)"
  ENV_FILE="$INSTALL_PREFIX/.env"
  image_prompt_library_load_env_file "$ENV_FILE"
fi
LIBRARY_PATH="${IMAGE_PROMPT_LIBRARY_PATH:-$REPO_ROOT/library}"
WORK_DIR="${SAMPLE_DATA_WORK_DIR:-$REPO_ROOT/.local-work/sample-data-installer/$PACKAGE}"
MANIFEST_DIR="$REPO_ROOT/.local-work/sample-data-installer/manifests"
if [[ -n "${SAMPLE_DATA_MANIFEST_DIR:-}" ]]; then
  MANIFEST_DIR="$SAMPLE_DATA_MANIFEST_DIR"
elif [[ -d "$WORK_DIR/manifests" ]]; then
  MANIFEST_DIR="$WORK_DIR/manifests"
elif [[ ! -f "$REPO_ROOT/backend/services/sample_packs.py" ]]; then
  MANIFEST_DIR="$REPO_ROOT/sample-data/manifests"
fi
if [[ -n "${SAMPLE_DATA_MANIFEST:-}" ]]; then
  MANIFEST_PATH="$SAMPLE_DATA_MANIFEST"
elif [[ "$PACKAGE" == "awesome-gpt-image-2" ]]; then
  MANIFEST_PATH="$MANIFEST_DIR/awesome-gpt-image-2/$LANGUAGE.json"
else
  MANIFEST_PATH="$MANIFEST_DIR/$LANGUAGE.json"
fi
ASSET_DIR="${SAMPLE_DATA_IMAGE_DIR:-}"
IMAGE_ZIP="${SAMPLE_DATA_IMAGE_ZIP:-}"
if [[ "$PACKAGE" == "awesome-gpt-image-2" ]]; then
  DEFAULT_RELEASE_TAG="sample-data-awesome-gpt-image-2-v1"
  DEFAULT_RELEASE_ASSET="image-prompt-library-awesome-gpt-image-2-sample-images-v1.zip"
  DEFAULT_SHA256="153714b7611524d7b98b4b0452baa86c8d05053477bb670b731953e8d26a8c9c"
else
  DEFAULT_RELEASE_TAG="sample-data-v1"
  DEFAULT_RELEASE_ASSET="image-prompt-library-sample-images-v1.zip"
  DEFAULT_SHA256="8a458f6c8c96079f40fbc46c689e7de0bd2eb464ee7f800f94f3ca60131d5035"
fi
RELEASE_BASE_URL="${SAMPLE_DATA_RELEASE_BASE_URL:-https://github.com/EddieTYP/image-prompt-library/releases/download/$DEFAULT_RELEASE_TAG}"
RELEASE_ASSET_NAME="${SAMPLE_DATA_RELEASE_ASSET_NAME:-$DEFAULT_RELEASE_ASSET}"
EXPECTED_SHA256="${SAMPLE_DATA_IMAGE_ZIP_SHA256:-$DEFAULT_SHA256}"

PYTHON_BIN="$REPO_ROOT/.venv/bin/python"
if [[ ! -x "$PYTHON_BIN" ]]; then
  PYTHON_BIN="${PYTHON:-python3}"
fi

# Older offline instructions specified both the official ZIP and its digest.
# Treat that as the same managed pack, even when the digest is uppercase.
CUSTOM_SHA="${SAMPLE_DATA_IMAGE_ZIP_SHA256:-}"
if [[ -n "$IMAGE_ZIP" ]] && (shopt -s nocasematch; [[ "$CUSTOM_SHA" == "$DEFAULT_SHA256" ]]); then
  CUSTOM_SHA=""
fi
# The built-in installer reads verified members in place. Retain the legacy
# interface for custom manifest/asset overrides.
if [[ ! -f "$REPO_ROOT/backend/services/sample_packs.py" ]]; then
  # Older rollback targets may use the current launcher with the old backend.
  if [[ "$UPDATE_ONLY" == true || -n "${SAMPLE_DATA_UPDATE_ZIP:-}" ]]; then
    echo "Sample pack updates require a newer application version." >&2
    exit 2
  fi
elif [[ "$UPDATE_ONLY" == true || -n "${SAMPLE_DATA_UPDATE_ZIP:-}" ||
      -z "${SAMPLE_DATA_MANIFEST:-}$ASSET_DIR$CUSTOM_SHA${SAMPLE_DATA_RELEASE_BASE_URL:-}${SAMPLE_DATA_RELEASE_ASSET_NAME:-}" ]]; then
  options=(--language "$LANGUAGE" --package "$PACKAGE" --library "$LIBRARY_PATH" --cache "$WORK_DIR" --source-dir "$PWD")
  if [[ "$UPDATE_ONLY" == true ]]; then options+=(--update); fi
  cd "$REPO_ROOT"
  exec "$PYTHON_BIN" -m backend.services.sample_packs "${options[@]}"
fi

if [[ "$PACKAGE" == "awesome-gpt-image-2" && "$LANGUAGE" != "zh_hant" && -z "${SAMPLE_DATA_MANIFEST:-}" ]]; then
  echo "The standalone v1 archive for awesome-gpt-image-2 requires zh_hant." >&2
  exit 2
fi

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    echo "Neither sha256sum nor shasum is available for checksum verification" >&2
    return 1
  fi
}

verify_zip_checksum() {
  local file="$1"
  local expected="$2"
  if [[ -z "$expected" ]]; then
    return 0
  fi
  local actual
  actual="$(sha256_file "$file")"
  if [[ "$actual" != "$expected" ]]; then
    echo "Sample image ZIP checksum mismatch: $file" >&2
    echo "Expected: $expected" >&2
    echo "Actual:   $actual" >&2
    exit 1
  fi
}

extract_zip() {
  local file="$1"
  local destination="$2"
  "$PYTHON_BIN" - "$file" "$destination" <<'PY'
import sys
import zipfile
from pathlib import Path

zip_path = Path(sys.argv[1])
destination = Path(sys.argv[2]).resolve()
destination.mkdir(parents=True, exist_ok=True)

with zipfile.ZipFile(zip_path) as archive:
    for member in archive.infolist():
        member_path = Path(member.filename)
        if member.filename.startswith(("/", "\\")) or ".." in member_path.parts:
            raise SystemExit(f"Refusing unsafe ZIP member path: {member.filename}")
        target = (destination / member_path).resolve()
        try:
            target.relative_to(destination)
        except ValueError as exc:
            raise SystemExit(f"Refusing unsafe ZIP member path: {member.filename}") from exc
    archive.extractall(destination)
PY
}

if [[ ! -f "$MANIFEST_PATH" ]]; then
  echo "Sample manifest not found: $MANIFEST_PATH. Set SAMPLE_DATA_MANIFEST to the local JSON file." >&2
  exit 1
fi

mkdir -p "$WORK_DIR"
if [[ -z "$ASSET_DIR" ]]; then
  if [[ -n "$IMAGE_ZIP" ]]; then
    if [[ ! -f "$IMAGE_ZIP" ]]; then
      echo "Sample image ZIP not found: $IMAGE_ZIP" >&2
      exit 1
    fi
    if [[ -n "${SAMPLE_DATA_IMAGE_ZIP_SHA256:-}" ]]; then
      verify_zip_checksum "$IMAGE_ZIP" "$EXPECTED_SHA256"
    fi
  else
    IMAGE_ZIP="$WORK_DIR/$RELEASE_ASSET_NAME"
    if [[ -n "${SAMPLE_DATA_MANIFEST:-}${SAMPLE_DATA_MANIFEST_DIR:-}${SAMPLE_DATA_WORK_DIR:-}" &&
          -z "${SAMPLE_DATA_RELEASE_BASE_URL:-}${SAMPLE_DATA_RELEASE_ASSET_NAME:-}" ]]; then
      if [[ ! -f "$IMAGE_ZIP" ]]; then
        echo "Missing local images. Set SAMPLE_DATA_IMAGE_ZIP or SAMPLE_DATA_IMAGE_DIR." >&2
        exit 1
      fi
    else
      echo "Downloading sample images from $RELEASE_BASE_URL/$RELEASE_ASSET_NAME"
      curl -fL "$RELEASE_BASE_URL/$RELEASE_ASSET_NAME" -o "$IMAGE_ZIP"
    fi
    verify_zip_checksum "$IMAGE_ZIP" "$EXPECTED_SHA256"
  fi
  ASSET_DIR="$("$PYTHON_BIN" -c 'import sys,tempfile; print(tempfile.mkdtemp(prefix="images.",dir=sys.argv[1]))' "$WORK_DIR")"
  extract_zip "$IMAGE_ZIP" "$ASSET_DIR"
fi

# Resolve the caller's local inputs before entering the application directory.
caller_path() {
  case "$1" in
    /*|[A-Za-z]:[/\\]*|\\\\*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$PWD" "$1" ;;
  esac
}
MANIFEST_PATH="$(caller_path "$MANIFEST_PATH")"
ASSET_DIR="$(caller_path "$ASSET_DIR")"
RESULT_JSON="$(cd "$REPO_ROOT" && "$PYTHON_BIN" -m backend.services.import_sample_bundle \
  --manifest "$MANIFEST_PATH" \
  --assets "$ASSET_DIR" \
  --library "$LIBRARY_PATH")"

ITEMS="$("$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin)["item_count"])' <<<"$RESULT_JSON")"
IMAGES="$("$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin)["image_count"])' <<<"$RESULT_JSON")"
LOG="$("$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin).get("log", ""))' <<<"$RESULT_JSON")"

echo "Imported $ITEMS items and $IMAGES images into $LIBRARY_PATH"
if [[ -n "$LOG" ]]; then
  echo "$LOG"
fi
