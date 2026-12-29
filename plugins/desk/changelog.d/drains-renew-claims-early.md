An issue drain can now keep its claim on work that takes longer than two hours. Before, it could renew a claim only after the claim had lapsed, so for a while another worker could take an issue that was still being built. When a wake brings back a claim whose worker is still going, it now says to run `gh ouro-pr claim <issue link> --as <the claim's name> --renew`, which gives the claim a fresh two hours once it is in its last hour. This needs the current `gh ouro-pr`.

A drain's own renewal no longer wakes it as if somebody else had written on the issue.
