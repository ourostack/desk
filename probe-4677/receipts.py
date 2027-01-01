"""From this directory: python3 receipts.py. Only read the captured output."""

from collections import Counter
from pathlib import Path
import re


def receipt(filename, version):
    text = Path(filename).read_text()
    assert text.startswith("runtime-deps.tgz: OK\n")
    assert text.count(f"Desk 3.2.{version} | MCP 1.4.0-alpha.6 | Node v26.13.1") == 1
    assert text.endswith("children remaining: 0\nOffline PID namespace exited.\n")
    return text.splitlines()


for v in (1652, 1653, 1655):
    print(f"\nDesk 3.2.{v}")
    archive = receipt(f"archive-{v}.log", v)
    cases = [line for line in archive if line.startswith("archive ")]
    results = [line for line in archive if line.startswith("final=")]
    assert len(cases) == len(results) == 30
    for row, n in Counter((case.split()[1], case.split()[-1], result.split()[0])
                          for case, result in zip(cases, results)).items():
        print(n, *row)
    hold = receipt(f"hold-{v}.log", v)
    holds = [re.sub(" cycle=\\d+", "", line) for line in hold if line.startswith("hold ")]
    assert len(holds) == 9
    for row, n in Counter(holds).items():
        print(n, row)

    for filename, mode, expected in [
        (f"sync-{v}-direct.log", "direct", 39),
        (f"sync-{v}-crew.log", "crew", 48),
        (f"sync-{v}-crew-pr.log", "crew-pr", 39),
        (f"reblocked-{v}.log", "crew-pr", 6),
    ]:
        lines = receipt(filename, v)
        labels = [line[5:] for line in lines if line.startswith("case ")]
        assert len(set(labels)) == len(labels) == expected
        assert all(label.startswith(mode + " ") for label in labels)
        assert set(Counter(label.split(" #")[0] for label in labels).values()) == {3}
        interrupted = [label for label in labels if " count " not in label]
        cuts = [line for line in lines if line.startswith("older stopped=")]
        observed = [line for line in lines if line.startswith("observed ")]
        counts = [line for line in lines if line.startswith("count ")]
        assert len(counts) == (6 if filename.startswith("reblocked") else 3)
        assert len(observed) == len(cuts) == len(interrupted)
        for label, cut, row in zip(interrupted, cuts, observed):
            when = "before" if " before " in label else "after"
            assert f"stopped={when}-record remote=v1" in cut
            assert row.startswith("observed " + label + " remote=")
            assert "local=v2" in row
        for row, n in Counter(re.sub(r" #\d+ ", " ", line) for line in counts + observed).items():
            print(n, row)
