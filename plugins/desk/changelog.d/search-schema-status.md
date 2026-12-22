When Desk creates a search index, a background worker now creates its tables and indexes so a slow first write doesn’t hold up `desk_status` and other requests.
