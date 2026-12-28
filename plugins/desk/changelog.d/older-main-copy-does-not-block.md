**A file left holding an older version from `main` no longer keeps a desk from catching up.** If a file wasn't committed on this machine but was exactly a version `main` had since replaced, Desk took it for somebody's edit, and the checkout stayed behind until somebody removed it. Its text was already safe in history. Desk now moves such a file to the current version with everything else.

Desk still keeps the file and names it if anything in it or its mode differs, if it is staged, or if this checkout's own history held that version, because then somebody may be going back to it on purpose.
