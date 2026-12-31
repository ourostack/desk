**Every issue drain now checks claims kept in git before it offers released work,** with or without `claimAs`, so work somebody has taken since isn't offered. When GitHub doesn't say who has an issue, the drain asks again on the next poll and then tells you what happened to it meanwhile.

**Issue drains keep going when GitHub doesn't say which claims are kept in git.** A drain without `claimAs` gets comments, new issues and other news in the same poll when GitHub refuses the list of claims, fails to give it or takes too long. Two things still wait for a later poll: all of a drain's news when GitHub refuses its `GH_TOKEN`, and news on an issue with a claim in git while Desk can't read that claim. Released work Desk knows had a claim in git isn't offered until Desk can tell whether somebody has it. A release is still offered when the list is refused and Desk never saw a claim in git on that issue, with a note that one may be missing.

**A drain is told once when somebody took over its claim in git before it first saw the issue.** When the claim and the takeover are both comments, it stays quiet as before.

**A comment whose author deleted their account is told once,** also on an issue with a claim in git. A claim by a deleted account still counts, and a release by one doesn't.
