# Install and verify

[Русская инструкция](INSTALL.md)

Use Git, Node.js 22.13 or newer with its bundled npm, and OpenCode **2.4.3**. CI
uses the latest available patch of Node 22. Install Node and OpenCode from their
official distribution channels. Verify that both are on PATH.
[Node.js downloads](https://nodejs.org/en/download) · [OpenCode installation](https://opencode.ai/docs/)

Open a clean checkout and run commands from the SEO Research project directory
(`seo-research/` inside the AI tools collection).
Dependency installation and npm audit reach the npm registry. The test suite
and offline cycle use fixtures and need no Yandex credentials or API access.

## Windows PowerShell 5.1

```powershell
node --version
npm.cmd --version
opencode.cmd --version
npm.cmd run setup
npm.cmd run check
npm.cmd test
npm.cmd run offline
npm.cmd audit --omit=dev --prefix mcp/yandex-analytics
```

These examples use the `npm.cmd` and `opencode.cmd` shims from npm. If
OpenCode was installed as a standalone binary, use `opencode.exe` instead.
Check `$LASTEXITCODE` after each command when scripting this sequence.

## Linux (Bash)

```bash
node --version
npm --version
opencode --version
npm run setup
npm run check
npm test
npm run offline
npm audit --omit=dev --prefix mcp/yandex-analytics
```

## Configure OpenCode v2

The workspace config is `opencode.json` or `opencode.jsonc`; both are ignored
by Git. Use the template below to create `opencode.json` on a clean checkout.
If you already use a workspace config, merge just the generated
`mcp.servers.yandex-analytics` entry. The generator refuses to replace an
existing `opencode.json`. Check for `opencode.jsonc` before using it.

In Bash, run this command. It resolves the absolute Node
and server paths and escapes them for JSON, including spaces and Windows path
separators.

```sh
node -e 'const fs=require("node:fs"), p=require("node:path"); const config=JSON.parse(fs.readFileSync("config/opencode.mcp.example.jsonc","utf8")); const server=config.mcp.servers["yandex-analytics"]; server.command=[process.execPath,p.resolve("mcp/yandex-analytics/server.mjs")]; server.cwd=p.resolve("mcp/yandex-analytics"); fs.writeFileSync("opencode.json",JSON.stringify(config,null,2),{flag:"wx"});'
```

On Windows PowerShell 5.1, use this equivalent (the stop-parsing token preserves
the literal quotes in the Node expression):

```powershell
node --% -e "const fs=require('node:fs'), p=require('node:path'); const config=JSON.parse(fs.readFileSync('config/opencode.mcp.example.jsonc','utf8')); const server=config.mcp.servers['yandex-analytics']; server.command=[process.execPath,p.resolve('mcp/yandex-analytics/server.mjs')]; server.cwd=p.resolve('mcp/yandex-analytics'); fs.writeFileSync('opencode.json',JSON.stringify(config,null,2),{flag:'wx'});"
```

OpenCode inherits the terminal environment and passes it to the local server.
Set these values in that terminal before starting or restarting OpenCode.

```powershell
$env:WORDSTAT_ALLOW_PAID = 'false'
$env:WORDSTAT_MAX_PAID_REQUESTS = '0'
$env:SEARCH_API_ALLOW_PAID = 'false'
$env:SEARCH_API_MAX_PAID_REQUESTS = '0'
```

```bash
export WORDSTAT_ALLOW_PAID=false WORDSTAT_MAX_PAID_REQUESTS=0
export SEARCH_API_ALLOW_PAID=false SEARCH_API_MAX_PAID_REQUESTS=0
```

### Verify the local connection and Skill

Use two terminals in the workspace. Set the same temporary local server
password in `OPENCODE_PASSWORD` in both terminals before running the commands
below. This password is for the local OpenCode server. In PowerShell, use
`$env:OPENCODE_PASSWORD` to set it. In Bash, export the variable. Use the
terminal where you closed both paid gates to start the server.

```bash
# Terminal 1
opencode serve --hostname 127.0.0.1 --port 4096

# Terminal 2
opencode mcp list --server http://127.0.0.1:4096
opencode api --server http://127.0.0.1:4096 skill.list
```

In PowerShell 5.1, use `opencode.cmd` in these commands. On first startup,
repeat the MCP list command if the server is still loading. Look for
`yandex-analytics` with status `connected` and `seo-research` in the
Skill API's `data` array, with its path under the workspace's
`.opencode/skills/`. Stop the temporary server with Ctrl+C. Both checks
work without model or Yandex credentials.
[OpenCode local MCP](https://opencode.ai/docs/mcp-servers/) · [Skill discovery](https://opencode.ai/docs/skills/) · [Skill API](https://opencode.ai/docs/api/#skill)

## Configure optional Yandex access

Follow [Yandex API setup (Russian)](YANDEX_API_SETUP.md) for the Cloud service
account, scoped API key, folder ID, Webmaster OAuth application and verified
site. Get the exact Webmaster `host_id` from the provider's [host-list endpoint](https://yandex.ru/dev/webmaster/doc/en/reference/hosts)
after looking up the [user ID](https://yandex.ru/dev/webmaster/doc/en/reference/user).
The scope `webmaster:verify` allows site-management operations at Yandex.
This MCP uses read operations and one explicitly configured verified host per
process. Treat the token according to the permissions granted by Yandex.

Windows users can run the PowerShell scripts in the linked guide. For a shared
Cloud credential in Bash, enter it without putting the secret in command
history. Use separate values if the two APIs use different keys or folders.

```bash
read -rsp 'Cloud API key: ' WORDSTAT_API_KEY; printf '\n'
read -rp 'Cloud folder ID: ' WORDSTAT_FOLDER_ID
export WORDSTAT_API_KEY WORDSTAT_FOLDER_ID
export SEARCH_API_KEY="$WORDSTAT_API_KEY" SEARCH_FOLDER_ID="$WORDSTAT_FOLDER_ID"
read -rsp 'Webmaster OAuth token: ' WEBMASTER_OAUTH_TOKEN; printf '\n'
read -rp 'Verified Webmaster host_id: ' WEBMASTER_HOST_ID
export WEBMASTER_OAUTH_TOKEN WEBMASTER_HOST_ID
```

Launch OpenCode from that terminal. Restart it after editing credentials.
Keep credentials in process environment or a local secret manager.
