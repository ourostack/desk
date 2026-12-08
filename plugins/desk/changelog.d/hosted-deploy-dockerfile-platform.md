### Hosted Desk deploys build again

The hosted image's install stage no longer pins `--platform=$BUILDPLATFORM`. Azure's registry build could not read that line, so every Hosted Desk deploy since the Cloudflare port stopped before building. The image is the same: the install stage is pure JavaScript.
