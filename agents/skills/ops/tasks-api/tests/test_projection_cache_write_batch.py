"""Batched cache writes for the shared Tasks API client (task d141bdf5).

The write path re-serialises the WHOLE cache envelope for a single entry
update, so a hydration pass that conditionally reads N tasks writes N whole
cache files. These tests pin the property that fixes it: inside a batch the
updates are staged and each cache file is written ONCE, and the byte cost
falls from "N whole-file writes" to "one whole-file write".

Run: python3 -m unittest discover -s agents/skills/ops/tasks-api/tests -p 'test_projection_cache_write_batch.py'
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import tempfile
import unittest

CLIENT_PATH = pathlib.Path(__file__).resolve().parents[1] / "tasks_api_client.py"
_spec = importlib.util.spec_from_file_location("tasks_api_client_batch", CLIENT_PATH)
client = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(client)


class _StoreCounter:
    """Record every whole-file cache write and the bytes it serialises."""

    def __init__(self) -> None:
        self.calls = 0
        self.bytes_written = 0
        self._original = None

    def __enter__(self):
        self._original = client._store_cache
        counter = self

        def _counting_store(path, cache):
            counter.calls += 1
            counter.bytes_written += len(json.dumps(cache).encode("utf-8"))
            return counter._original(path, cache)

        client._store_cache = _counting_store
        return self

    def __exit__(self, *exc):
        client._store_cache = self._original
        return False


def _entry(index: int) -> dict:
    return {"etag": f'W/"{index}"', "body": {"data": {"id": f"task-{index}"}}}


class CacheWriteBatchTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self._tmp.name) / "projection-responses-v1.json"
        self.origin = "https://tasks-api.sindustries.co.nz/api/v1"
        self.scope = "scope-1"
        self.count = 40

    def tearDown(self):
        self._tmp.cleanup()

    def _stage(self, index: int) -> None:
        client.list_cache_store(
            self.path, self.origin, self.scope, f"/tasks/t{index}", _entry(index)
        )

    def test_batched_pass_writes_the_file_once(self):
        with _StoreCounter() as counter:
            with client.cache_write_batch():
                for index in range(self.count):
                    self._stage(index)
        self.assertEqual(counter.calls, 1, "a batched pass must write the cache file once")

        stored = json.loads(self.path.read_text(encoding="utf-8"))
        entries = stored["origins"][self.origin][self.scope]
        self.assertEqual(len(entries), self.count, "every staged entry must be persisted")

    def test_unbatched_pass_rewrites_the_file_per_entry(self):
        with _StoreCounter() as counter:
            for index in range(self.count):
                self._stage(index)
        self.assertEqual(
            counter.calls,
            self.count,
            "the unbatched path still rewrites the whole file per entry (the behaviour being fixed)",
        )

    def test_batch_cuts_serialised_bytes(self):
        with _StoreCounter() as unbatched:
            for index in range(self.count):
                self._stage(index)
        with _StoreCounter() as batched:
            with client.cache_write_batch():
                for index in range(self.count):
                    self._stage(index)
        self.assertLess(batched.bytes_written, unbatched.bytes_written)
        self.assertLess(batched.calls, unbatched.calls)

    def test_production_shaped_cache_write_amplification(self):
        """The measured production shape: ~1.9 MB file, 296 entries, 200 updates.

        The real per-agent projection cache measured on this host was
        1,964,893 bytes across 296 entries (average 6,569 bytes/entry). A QA
        audit run walks ~200 candidates, so the unbatched path rewrites that
        whole file ~200 times.
        """
        seed_entries = 296
        body = {"data": {"description": "x" * 6300}}
        for index in range(seed_entries):
            client.list_cache_store(
                self.path,
                self.origin,
                self.scope,
                f"/tasks/seed-{index}",
                {"etag": f'W/"{index}"', "body": body},
            )
        seeded_bytes = self.path.stat().st_size

        with _StoreCounter() as unbatched:
            for index in range(200):
                client.list_cache_store(
                    self.path,
                    self.origin,
                    self.scope,
                    f"/tasks/live-{index}",
                    {"etag": f'W/"{index}"', "body": body},
                )
        with _StoreCounter() as batched:
            with client.cache_write_batch():
                for index in range(200):
                    client.list_cache_store(
                        self.path,
                        self.origin,
                        self.scope,
                        f"/tasks/live-{index}",
                        {"etag": f'W/"{index}"', "body": body},
                    )
        self.assertEqual(unbatched.calls, 200)
        self.assertEqual(batched.calls, 1)
        self.assertLess(
            batched.bytes_written * 100,
            unbatched.bytes_written,
            "the batched pass must be orders of magnitude cheaper than 200 whole-file writes",
        )
        self.assertGreater(seeded_bytes, 1_500_000, "the seeded cache must be production shaped")

    def test_read_inside_a_batch_sees_its_own_staged_entry(self):
        with client.cache_write_batch():
            self._stage(1)
            hit = client.list_cache_lookup(self.path, self.origin, self.scope, "/tasks/t1")
            self.assertIsNotNone(hit, "a staged entry must be readable inside the batch")
            self.assertEqual(hit["etag"], _entry(1)["etag"])
            miss = client.list_cache_lookup(self.path, self.origin, self.scope, "/tasks/nope")
            self.assertIsNone(miss)

    def test_eviction_inside_a_batch_is_visible_immediately(self):
        self._stage(2)
        with client.cache_write_batch():
            client.list_cache_store(self.path, self.origin, self.scope, "/tasks/t2", None)
            self.assertIsNone(
                client.list_cache_lookup(self.path, self.origin, self.scope, "/tasks/t2"),
                "an entry evicted inside a batch must not be replayed",
            )
        stored = json.loads(self.path.read_text(encoding="utf-8"))
        entries = stored["origins"].get(self.origin, {}).get(self.scope, {})
        self.assertNotIn("/tasks/t2", entries, "the eviction must be persisted")

    def test_batch_flushes_even_when_the_pass_raises(self):
        with self.assertRaises(RuntimeError):
            with client.cache_write_batch():
                self._stage(3)
                raise RuntimeError("pass failed")
        stored = json.loads(self.path.read_text(encoding="utf-8"))
        entries = stored["origins"][self.origin][self.scope]
        self.assertIn("/tasks/t3", entries, "a failed pass must still persist its staged entries")


if __name__ == "__main__":
    unittest.main()
