On a busy computer, `desk_recall` and `desk_search` answer in time. Desk read its stored search vectors one row at a time, tens of thousands of lookups for each recall, and answered nothing else meanwhile. It now reads them in one pass. If matching by meaning still takes more than 20 seconds, the answer uses exact words and says so. Other desks are searched at the same time as the current one, and one that is late is named instead of holding up the answer.

A call that arrives while Desk is starting now waits up to 45 seconds for it, instead of 10, and is served if the start ends just as the wait does.

Desk notices by itself when many of its calls get no answer. It counts how every call on the computer ended, and when at least 10 in six hours failed and they are a large part of all calls, it opens one public `desk-problem` issue with the counts. No agent has to report it, and it works when the Desk server can't start. The issue holds only numbers and the names of Desk's tools.
