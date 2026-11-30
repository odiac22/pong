"""Renderer startup must survive a snapshot write collision (shared-path-20261130)."""
import json
import multiprocessing
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pong_public_snapshot import persist_public_snapshot  # noqa: E402


def _old_persist(cache_path, payload):
    """The prior implementation: one shared temporary name, errors propagate."""
    temporary = cache_path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    temporary.replace(cache_path)


def _hammer(args):
    folder, use_old, rounds = args
    cache_path = Path(folder) / "inventory-public.json"
    payload = {"ok": True, "items": ["x" * 64] * 400}
    failures = 0
    for _ in range(rounds):
        try:
            if use_old:
                _old_persist(cache_path, payload)
            else:
                persist_public_snapshot(cache_path, payload)
        except OSError:
            failures += 1
    return failures


class PublicSnapshotTests(unittest.TestCase):
    def test_writes_a_complete_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "logs" / "inventory-public.json"
            self.assertTrue(persist_public_snapshot(target, {"ok": True, "n": 3}))
            self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"ok": True, "n": 3})
            self.assertEqual([p.name for p in target.parent.iterdir()], ["inventory-public.json"])

    def test_a_locked_destination_is_reported_not_raised(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "inventory-public.json"
            target.write_text("{}", encoding="utf-8")
            with open(target, "rb"):  # another process reading it (no delete sharing on Windows)
                result = persist_public_snapshot(target, {"ok": True})
            if sys.platform == "win32":
                self.assertFalse(result)
            self.assertEqual([p.name for p in Path(folder).iterdir()], ["inventory-public.json"])

    def test_simultaneous_writers_never_raise(self):
        rounds, writers = 150, 4
        with tempfile.TemporaryDirectory() as folder, multiprocessing.Pool(writers) as pool:
            new_failures = sum(pool.map(_hammer, [(folder, False, rounds)] * writers))
        self.assertEqual(new_failures, 0)
        with tempfile.TemporaryDirectory() as folder, multiprocessing.Pool(writers) as pool:
            old_failures = sum(pool.map(_hammer, [(folder, True, rounds)] * writers))
        # Evidence of the defect being fixed, not a requirement of this build.
        print(f"simultaneous writers: prior implementation raised {old_failures}/{rounds * writers}, new raised {new_failures}/{rounds * writers}")


if __name__ == "__main__":
    unittest.main()
