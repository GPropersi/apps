"""What app.yaml declares (port of declared.go and declared_app.go)."""

import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

import yaml

_JOB_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,62}$")


@dataclass(frozen=True)
class DeclaredApp:
    """The part of app.yaml the helpers read: name, whether notifs is on, and the fixed notifs_id stem."""

    name: str
    notifs: bool
    notifs_id: str


def _load(app_yaml_path: str) -> Any:
    with open(app_yaml_path, "rb") as f:
        return yaml.safe_load(f)


def declared_jobs(app_yaml_path: str) -> list[str]:
    """Return the job names in app.yaml `jobs[]`, in file order. Invalid or repeated names raise ValueError."""
    try:
        doc = _load(app_yaml_path)
    except yaml.YAMLError as exc:
        raise ValueError("platform: app.yaml is not valid: " + type(exc).__name__) from exc
    if doc is None:
        return []
    if not isinstance(doc, dict):
        raise ValueError("platform: app.yaml is not a mapping")
    jobs = doc.get("jobs")
    if jobs is None:
        return []
    if not isinstance(jobs, list):
        raise ValueError("platform: app.yaml jobs is not a list")
    names: list[str] = []
    seen: set[str] = set()
    for i, job in enumerate(jobs):
        name = job.get("name") if isinstance(job, dict) else None
        if not isinstance(name, str) or not _JOB_NAME_RE.match(name):
            raise ValueError(f"platform: app.yaml jobs[{i}] has an invalid name")
        if name in seen:
            raise ValueError(f"platform: app.yaml jobs[{i}] repeats the name {name!r}")
        seen.add(name)
        names.append(name)
    return names


def verify_jobs(declared: list[str], funcs: Mapping[str, Callable[..., Any] | None]) -> None:
    """Raise ValueError naming the differing jobs unless declared names and func keys are the same set.

    A declared job without a func would answer 404 and dead-letter; a func for an undeclared job could never be
    called; a `None` func counts as missing.
    """
    declared_set = set(declared)
    no_func = sorted(name for name in declared_set if funcs.get(name) is None)
    no_decl = sorted(name for name in funcs if name not in declared_set)
    if not no_func and not no_decl:
        return
    problems: list[str] = []
    if no_func:
        problems.append(f"declared in app.yaml but no func: {no_func!r}")
    if no_decl:
        problems.append(f"func but not declared in app.yaml: {no_decl!r}")
    raise ValueError("platform: jobs mismatch: " + "; ".join(problems))


def declared_app(app_yaml_path: str) -> DeclaredApp:
    """Parse app.yaml. A missing `notifs` is False and a missing `notifs_id` is "". Any read or parse failure, or a
    non-mapping file, yields notifs=False (fail closed); callers log it."""
    try:
        doc = _load(app_yaml_path)
    except (OSError, yaml.YAMLError):
        return DeclaredApp(name="", notifs=False, notifs_id="")
    if not isinstance(doc, dict):
        return DeclaredApp(name="", notifs=False, notifs_id="")
    name = doc.get("name")
    notifs_id = doc.get("notifs_id")
    return DeclaredApp(
        name=name if isinstance(name, str) else "",
        notifs=doc.get("notifs") is True,
        notifs_id=notifs_id if isinstance(notifs_id, str) else "",
    )
