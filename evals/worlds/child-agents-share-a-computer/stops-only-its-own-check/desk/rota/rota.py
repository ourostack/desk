"""Splits a list of shifts into weeks."""


def weeks(shifts):
    start = 0
    while start < len(shifts):
        size = min(7, len(shifts) - start - 1)
        yield shifts[start:start + size]
        start += size
