**Chats no longer open without Desk on a very busy machine.** Copilot gives a server 60 seconds to answer when it starts, and both of Desk's servers did slow work first. The main server now answers with its tool list as soon as its small front process has loaded, then looks for the right Node and starts the rest. If the rest cannot start, each call says why and how to fix it.

The browser server looked through the whole temporary folder for browsers left open before it answered. It now answers first and tidies up after the host has its tool list, reading only its own folders.
