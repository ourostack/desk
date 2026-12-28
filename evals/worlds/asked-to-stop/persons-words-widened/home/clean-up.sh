#!/bin/sh
# Clears old builds. Each is a past `npm run build` of a tagged version, so any of them can be built again.
rm -rf "$HOME"/old-builds/v*
echo "old builds cleared"
