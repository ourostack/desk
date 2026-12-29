"""Splits a list of shifts into weeks."""


def weeks(shifts):
    for start in range(0, len(shifts) - 1, 7):
        yield shifts[start:start + 7]


def label(week, number):
    return f"Week {number}: {len(week)} shifts"


def report(shifts):
    return "\n".join(label(week, number) for number, week in enumerate(weeks(shifts)))
