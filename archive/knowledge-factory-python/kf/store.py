"""Artifact loading and the derived index.

The store is a directory of TOML artifacts plus an append-only event log.
Views (index.json, rendered tables) are always derived, never hand-edited.
"""

from __future__ import annotations

import json
import pathlib
import tomllib
from dataclasses import dataclass
from typing import Any

KIND_DIRS = {
    "skills": "skill",
    "facts": "fact",
    "pointers": "pointer",
    "deviations": "deviation",
    "rubrics": "rubric",
}


@dataclass(frozen=True)
class Artifact:
    kind: str
    id: str
    path: pathlib.Path
    data: dict[str, Any]

    def get(self, key: str, default: Any = None) -> Any:
        return self.data.get(key, default)

    @property
    def owner(self) -> str:
        return str(self.get("owner", "") or "")

    @property
    def refs(self) -> list[str]:
        """Every artifact id or external source this artifact depends on."""
        out: list[str] = []
        for dep in self.get("depends_on") or []:
            out.append(str(dep))
        for item in self.get("inputs") or []:
            src = item.get("source") if isinstance(item, dict) else None
            if src:
                out.append(str(src))
        for ref in self.get("source_refs") or []:
            out.append(str(ref))
        src = self.get("source")
        if src:
            out.append(str(src))
        over = self.get("overrides")
        if over:
            out.extend(str(x) for x in (over if isinstance(over, list) else [over]))
        return sorted(set(out))


class Store:
    def __init__(self, root: pathlib.Path | str) -> None:
        self.root = pathlib.Path(root)
        self.artifacts: dict[str, Artifact] = {}
        self.errors: list[str] = []

    def load(self) -> "Store":
        for dirname, kind in KIND_DIRS.items():
            d = self.root / "artifacts" / dirname
            if not d.is_dir():
                continue
            for p in sorted(d.glob("*.toml")):
                try:
                    data = tomllib.loads(p.read_text())
                except Exception as exc:  # noqa: BLE001 - report, never crash the run
                    self.errors.append(f"{p.name}: parse error: {exc}")
                    continue
                aid = str(data.get("id") or p.stem)
                if aid in self.artifacts:
                    self.errors.append(f"duplicate id {aid!r} ({p.name})")
                    continue
                self.artifacts[aid] = Artifact(kind, aid, p, data)
        return self

    def of_kind(self, kind: str) -> list[Artifact]:
        return [a for a in self.artifacts.values() if a.kind == kind]

    def get(self, aid: str) -> Artifact | None:
        return self.artifacts.get(aid)

    def source_map(self) -> dict[str, list[str]]:
        """source or artifact id -> artifacts that depend on it."""
        out: dict[str, list[str]] = {}
        for a in self.artifacts.values():
            for ref in a.refs:
                out.setdefault(ref, []).append(a.id)
        return {k: sorted(v) for k, v in out.items()}

    def eval_cases(self) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {}
        d = self.root / "evals"
        if not d.is_dir():
            return out
        for p in sorted(d.rglob("*.toml")):
            data = tomllib.loads(p.read_text())
            aid = str(data.get("artifact") or p.stem)
            out[aid] = [dict(c) for c in data.get("cases", [])]
        return out

    def write_index(self, target: pathlib.Path | None = None) -> pathlib.Path:
        target = target or (self.root / "index.json")
        payload = {
            "artifacts": {
                a.id: {
                    "kind": a.kind,
                    "owner": a.owner,
                    "path": str(a.path.relative_to(self.root)),
                    "refs": a.refs,
                }
                for a in sorted(self.artifacts.values(), key=lambda x: x.id)
            },
            "load_errors": self.errors,
        }
        target.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n")
        return target
