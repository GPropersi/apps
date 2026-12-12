"""Dev entrypoint: the real app on port 8080 with one fixed identity and no Cloudflare Access.

It reads ACCESS_DEV_EMAIL for that identity and the usual DB_* / REDIS_* / JOBS_SECRET_FILE environment for a real
Postgres and Redis (ACCESS_TEAM_DOMAIN and ACCESS_AUD are validated like production but never used to verify tokens).
It is never copied into the image (`.dockerignore` and the explicit COPY of `app/` and `appplatform/`), and `app/` and
`appplatform/` never read ACCESS_DEV_EMAIL.
"""

import logging
import os
import sys

from app.main import shutdown
from app.run import Boot, assemble

DEV_PORT = 8080


class FixedIdentity:
    """Stands in for the Access verifier: every request is the same person."""

    def __init__(self, email: str):
        self._email = email.strip().lower()

    def verify(self, token: str) -> str:
        return self._email


def main() -> int:
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    email = os.environ.get("ACCESS_DEV_EMAIL", "").strip()
    if not email:
        logging.getLogger("devserver").error("ACCESS_DEV_EMAIL is required")
        return 1
    app = assemble(Boot(make_verifier=lambda _cfg: FixedIdentity(email)))
    try:
        app.run(host="127.0.0.1", port=DEV_PORT, threaded=True, use_reloader=False, debug=False)
    finally:
        shutdown(app)
    return 0


if __name__ == "__main__":
    sys.exit(main())
