"""Reply helpers shared by `app.main` and `app.api` (kept apart so neither imports the other)."""

from starlette.responses import JSONResponse


def json_error(status: int, code: str, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status, headers=headers)


def is_api_path(path: str) -> bool:
    return path == "/api" or path.startswith("/api/")
