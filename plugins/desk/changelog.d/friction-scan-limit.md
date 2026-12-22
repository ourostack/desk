`friction_rollup` now says when a desk has more friction files than one scan reads (5,000). The summary gives the number it did not read, and the answer carries `truncated: true` and `files_not_read` (it was `scan_truncated`, with no number). `desk_status` carries the same two fields. A desk with too many improvement cards no longer has all but its first folder of friction left out.

When a new factory file's access rules cannot be set, the change now always stops there. With two particular error codes it was tried again without them.
