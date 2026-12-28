# Turn access

The host reads `turn-access.json` in the server data directory at the start of each turn.
A missing file means empty bot and routine tables. Invalid JSON or invalid selectors
raise a configuration error. The host never rewrites bot profiles from this file.
Previously configured browser profiles, accounts and service credentials stay in place.
Granting a selector does not install a service or connect a missing account.

Example with synthetic IDs and addresses

```json
{
  "excluded_targets": ["excluded-device"],
  "owner_email": "owner@example.test",
  "bot_id": {
    "lead": {"allow":["mcp:qq-notify:send_qq_message","mcp:qq-notify:qq_message_status","mcp:email:EMAIL_SEND_MESSAGE"]}
  },
  "routine_id": {
    "monitor": {"allow":["mcp:agents:trigger_info","mcp:agents:trigger","mcp:agents:attach_file"]},
    "maintenance": {"allow":["mcp:vps:run_command"],"targets":["demo"]}
  }
}
```

Use real catalog tool names in each installation. The only unrestricted turn is the
Chief's main private user request. It keeps its access across owner voice input,
card replies, recovery and a return from delegated work. A local single-user
installation can resume a user request before its first device is paired.
Internal reports receive the configured account tools. External visitors get no
business tools. Use the account ID, not the main thread ID, in the bot table.
A Chief routine uses only its own entry, so reminders do not inherit report tools.
Other routines add their entry to the worker account's permanent tools.
The Chief can use any registered target and explicitly grant it by alias or ID.
Legacy excluded_targets never override an explicit grant. Other turns still
need the matching service and target.
The Chief's own child threads start without the Chief's account tools.
A scoped email send requires exactly the configured owner address, with no CC,
BCC or reply UID.

The Chief can call `set_bot_access` with `action` equal to `get`, `set` or `clear` and
exactly one `bot_id` or `routine_id`. A set replaces that entry with `access`, an
object containing `allow` and optional `targets` and `directories`. Changes apply on
the next turn. The file-level exclusions and owner address are deployment settings.

For one new work assignment use `coordinate_bots` with `thread: "new"` and
`reply: "resume"`. On `start_thread` a grant selects the report-back path.
Both accept the same `temporary_tool_grant` object. After a worker finishes, the
requesting thread may send `rework: true` with the prior thread ID or `"new"`.
An existing thread must be idle. Its new grant may change the tool subset and
duration within the current parent's remaining scope and time.

```json
{
  "allow":["agents:coordinate_bots","mcp:vps:host_info","shared_computer","browser","native:read"],
  "targets":["demo","desktop-id"],
  "directories":[{"alias":"demo","root":"/srv/project"}],
  "ttl_minutes":120
}
```

The assignment receives the current catalog for `mcp:<service>:*` or a named
operation. A VPS wildcard includes managed file and host operations when the
service provides run_command. A temporary custom service replaces the permanent selection for that
service. The same selectors work in both permanent and temporary lists.
The host mounts `mcp:agents:<tool>`, `mcp:email:<tool>`, `mcp:data:<tool>` and
`browser` directly. Email and data support `*`. Name each agents tool separately.
Chief-only management tools remain private. Use `agents:coordinate_bots` to
include the teammate list when delegating.

VPS tools declaring `alias` and emulator tools declaring `instance` require
`targets` and an explicit matching value. Store numeric instances as strings
in `targets`. A document or topology operation without a target field uses its
own schema. A mixed wildcard catalog still needs targets for its targeted tools.
Shared computers require an allowed ID, name or alias. The optional top-level
`computer_aliases` maps registered computer IDs to deployment aliases. An alias covers its registered ID.
For managed VPS file tools, omit the directory for whole-device access and
use absolute file paths. A directory grant uses paths relative to its root.
A whole-device grant can narrow to a directory. A directory grant must pass
the same root or a subdirectory. A child grant, including rework, must stay
inside its parent's capabilities, targets, directory subtrees and deadline. The
default is 120 minutes or the remaining parent lifetime, whichever ends first.
An explicit duration must be 1–480 minutes and fit the parent lifetime. Revocation
ends descendants. A restart invalidates temporary grants.

Native selectors describe the requested engine operations. `native:read` enables
file reads where available, `native:workspace` enables working-directory edits,
`native:command` enables arbitrary local commands, `native:web` enables native web
access, and `native:image` enables native image generation on supporting engines.
Codex without writes or commands has no execution environment, including for
read-only requests. A tool with arbitrary command execution can itself access
files and the network. Directory grants scope managed file operations only.
A target alias selects where a remote command runs. It cannot restrict the
contents of an arbitrary command. Neither engine tool selection nor a workspace
boundary provides OS-level confinement.
