"""Bounded, process-local metadata cache; never stores media bytes or user data."""
import asyncio
import copy
import json
import time
from collections import OrderedDict

from app.core.exceptions import BadRequestError


class MetadataCache:
    def __init__(self, *, max_entries=256, max_bytes=16 * 1024 * 1024, max_pending=32, clock=time.monotonic):
        self.entries = OrderedDict()
        self.pending = {}
        self.size = 0
        self.max_entries, self.max_bytes, self.max_pending = max_entries, max_bytes, max_pending
        self.clock = clock

    def drop(self, key):
        entry = self.entries.pop(key, None)
        if entry:
            self.size -= len(entry[1])

    def put(self, key, ttl, value):
        encoded = json.dumps(value, ensure_ascii=False).encode("utf-8")
        if len(encoded) > self.max_bytes:
            return
        self.drop(key)
        while self.entries and (len(self.entries) >= self.max_entries or self.size + len(encoded) > self.max_bytes):
            self.drop(next(iter(self.entries)))
        self.entries[key] = (self.clock() + ttl, encoded)
        self.size += len(encoded)

    def peek(self, key):
        entry = self.entries.get(key)
        if entry is None:
            return None
        if entry[0] <= self.clock():
            self.drop(key)
            return None
        self.entries.move_to_end(key)
        return json.loads(entry[1])

    async def get(self, key, ttl, load, *, refresh=False):
        for expired in [k for k, (until, _) in self.entries.items() if until <= self.clock()]:
            self.drop(expired)
        if refresh:
            self.drop(key)
        if key in self.entries:
            self.entries.move_to_end(key)
            return json.loads(self.entries[key][1])
        task = self.pending.get(key)
        if task is None:
            if len(self.pending) >= self.max_pending:
                raise BadRequestError("Juliang requests are busy", reason="juliang_busy")

            async def run():
                value = await load()
                self.put(key, ttl, value)
                return value

            task = asyncio.create_task(run())
            self.pending[key] = task

            def done(completed):
                if self.pending.get(key) is completed:
                    self.pending.pop(key, None)
                if not completed.cancelled():
                    completed.exception()  # Retrieve failures even when all callers disconnected.

            task.add_done_callback(done)
        # One disconnected caller must not cancel the shared upstream request.
        return copy.deepcopy(await asyncio.shield(task))
