# v0.1.6
## 12/10/2026

1. [](#new)
    * `upload_page_media` and `upload_site_media` can now upload a file from disk with `file_path`, so an image attached in a chat goes straight onto a page or into site media. grav-mcp reads the file and sends it itself, so the model no longer has to produce the whole file as base64 (impractical beyond a few KB). Works with local and remote sites alike, whenever grav-mcp runs on the machine that has the file. Only images, video, audio and PDFs, and only from the upload folders (`--upload-root` / `GRAV_MCP_UPLOAD_ROOTS`; by default chat attachments, Desktop, Downloads, Pictures and the working directory), never hidden files, so a misled agent can't publish `~/.ssh` keys or a `.env`. Off over the HTTP transport. `content_base64` still works for small files
    * `request_media_upload` gets a short-lived upload link from the site (API plugin 1.1.37+), for chat clients like claude.ai and Claude Desktop where an attached image only reaches the model as a picture. The model shows the link, the user drops or pastes the file there, and the model then finds it with `list_page_media`. The link is tied to one page, runs as the API key's account and scopes, takes media files only and expires after 15 minutes
    * `upload_chat_attachment` uploads a file attached in ChatGPT: the tool marks its `file` argument with `openai/fileParams`, so ChatGPT passes the attachment as a temporary download link, which grav-mcp downloads and adds to the page. Only public https addresses are downloaded, checked again when connecting, with at most three redirects and a 256 MB cap. The ChatGPT Mac app passes a link that needs the user's ChatGPT login, which no server can download, so when a download fails, or `file_path` isn't available, the error tells the model to use `request_media_upload` instead of writing out base64

# v0.1.5
## 11/03/2026

1. [](#bugfix)
    * The HTTP transport (`--transport http`) no longer crashes on the second request. It reused one server for every request, so the next connect threw `Already connected to a transport` and ended the process. Each request now gets its own server, closed when the response ends, and a failure returns a JSON-RPC error instead of stopping the process [#9](https://github.com/getgrav/grav-mcp/pull/9). Thanks @piotrtrz

# v0.1.4
## 10/22/2026

1. [](#bugfix)
    * `update_page` now updates the language given in `lang`. It was sent where the API doesn't read it, so the change went to the default language, or failed on a page that only exists in another language. Thanks @renedebaaij

# v0.1.3
## 10/19/2026

1. [](#new)
    * Core tools can now be turned off by group with `--core-tools` (or `GRAV_MCP_CORE_TOOLS`): `all` (default), `none`, or a list such as `pages,media`. `--core-tools none --plugin-tools kahunacart` gives an assistant only the store tools, so a site with hundreds of plugin tools doesn't fill its context with Grav tools it won't use. `refresh_plugin_tools` always stays

# v0.1.2
## 09/30/2026

1. [](#new)
    * Plugins can now publish their own tools. Any enabled plugin that ships an `mcp.yaml` manifest describing its API routes shows up as tools named `<plugin>_<name>`, with the plugin's own permissions checked before each call, and nothing to configure on this end. `refresh_plugin_tools` re-reads the manifests without a restart, so a plugin you install or enable mid-session becomes usable right away, and `discover_plugins` reports which plugins offer tools. Load only some plugins with `--plugin-tools slug,slug`, or turn the whole thing off with `--plugin-tools none` (or `GRAV_MCP_PLUGIN_TOOLS`). Sites running an older API plugin are unaffected: the server warns on stderr and starts with core tools only
    * A plugin manifest can now mark one argument as the whole request body (`body`, manifest version 2), so plugins whose fields come from site blueprints rather than the manifest, such as a Flex directory's fields, can be driven from a tool [getgrav/grav-plugin-api#32](https://github.com/getgrav/grav-plugin-api/issues/32)

1. [](#bugfix)
    * `upload_site_media` now uploads into the subfolder given in `path` instead of always using the media root [#8](https://github.com/getgrav/grav-mcp/issues/8)
    * A plugin tool whose manifest sets `additionalProperties: true` on its root schema now passes undeclared arguments through instead of silently stripping them, and advertises that it accepts them [#4](https://github.com/getgrav/grav-mcp/issues/4)
    * Error responses are now read even though the API sends them as `application/problem+json`, so a failed call reports the server's own detail (`Product not found`, a conflict message) instead of a bare `HTTP 404: Not Found`
    * A `409` from a plugin route now reports the plugin's own reason (an attribute still in use, a slug already taken) instead of being mistaken for an ETag conflict and told to refetch
    * A `404` whose body is a plugin's own `data` envelope now reports its `message` (`No license matches that key.`) rather than the generic `Resource not found.`

1. [](#improved)
    * `run_scheduler` now describes what it actually does: it runs every job that has missed its scheduled time, not only the ones due in the current minute. Nothing about the call changed, but the old wording had it looking useless, since a job counts as due only during the exact minute its schedule names

# v0.1.1
## 08/25/2026

1. [](#bugfix)
    * Fixed the pre-flight permission checks on `create_backup` and `list_backups`, which refused keys that hold the `api.system.backup` permission the API actually requires [#2](https://github.com/getgrav/grav-mcp/issues/2) (thanks @sandymac)
    * Fixed `create_environment` to check `api.config.write` and `test_webhook` to check `api.webhooks.write`, matching what the API enforces [#2](https://github.com/getgrav/grav-mcp/issues/2)
    * Fixed `get_dashboard_widgets`, `update_dashboard_layout`, `get_blueprint` (user type) and `manage_api_keys` (list) to stop demanding a narrower permission than the API requires
    * Removed the `label` argument from `create_environment`; the API ignores it and always uses the folder name as the label [#3](https://github.com/getgrav/grav-mcp/issues/3) (thanks @sandymac)
    * Documented the `api.system.backup` permission in the README permission tree

# v0.1.0
## 04/12/2026

1. [](#new)
    * Initial release
