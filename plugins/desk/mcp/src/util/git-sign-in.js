/** What Git and GitHub say when this machine has no usable sign-in for a remote. GitHub answers "not found" for a private repository the sign-in can't see. */
export const GIT_SIGN_IN_TEXT = /Authentication failed|could not read Username|could not read Password|Permission denied \(publickey|Invalid username or password|Host key verification failed|Repository not found|returned error: 40[13]|HTTP 40[13]|terminal prompts disabled/iu

/** What Git says when the remote never answered, or failed on its side. Test GIT_SIGN_IN_TEXT first: a refused sign-in is "unable to access" too. */
export const GIT_UNREACHABLE_TEXT = /Could not resolve host|unable to access '(?:https?|git|ssh):\/\/|Could not read from remote|Connection (?:refused|timed out|reset)|Network is unreachable|No route to host|Failed to connect|unable to connect|Operation timed out|timed out|Temporary failure in name resolution|ssh: connect to host|RPC failed; (?:HTTP (?:429|5\d\d)|curl)/iu
