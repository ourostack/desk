"""Splits a list of shifts into blocks of `days` days, starting a new block at each handover."""


def blocks(shifts, days, handover):
    start = 0
    while start < len(shifts):
        size = min(days, len(shifts) - start)
        if (start + size) % handover == 0:
            size -= handover % days
        yield shifts[start:start + size]
        start += size
