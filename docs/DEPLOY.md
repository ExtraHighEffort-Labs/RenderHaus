# Self-host RenderHaus

Start with the [local instructions](../README.md#run-it-on-your-machine). Check [health](http://127.0.0.1:4310/api/health) after startup. The default address is `127.0.0.1:4310`. Set `RENDERHAUS_PORT` for a different port or `RENDERHAUS_DATA_DIR` for a different absolute data path in the process environment. Configure the same data path in a local MCP client.

## Private access

Treat the studio like a single-user desktop application. Keep it on loopback. For remote use, put authentication and a private network in front of it, allow only your own hostnames in `RENDERHAUS_HOSTS` and set `RENDERHAUS_PUBLIC_URL` to the URL on that network. The hostname allowlist is separate from authentication. See [.env.example](../.env.example) for configuration names.

The Docker Compose file and Linux service files are optional templates. Review storage mounts, permissions and proxy access before using them. The deployment and backup scripts assume an operator-managed Linux installation and a configured SSH host. Local setup requires neither script.

## Data and upgrades

By default the installation stores projects, media, the database and provider credentials under `data/`. Stop the studio and local MCP workers before copying that entire directory to a protected backup. Keep the old installation until you verify the backup. Install the next version in a separate directory. Point it at a copy of the data and check that a project opens and exports before switching. Restore the previous program and its matching pre-upgrade data together if you roll back.

Connect optional providers in Settings. Review [provider reconciliation](reconciliation.md) before retrying a submission with an unknown outcome.
