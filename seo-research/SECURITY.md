# Security policy

## Sensitive data

Keep API keys, browser cookies, user profiles, raw responses and reports with
personal data out of issues and Git. Store them under ignored local paths and
inspect the staged diff before committing.

## Reporting a vulnerability

Use **Security → Report a vulnerability** in this repository when private
vulnerability reporting is available. If it is unavailable, contact the
maintainer through an existing private channel. Include the affected version,
impact and a minimal reproduction with dummy data. Keep credentials and real
research out of the report and coordinate disclosure with the maintainer.

## Scope

The Yandex Analytics MCP runs as a local stdio process. Supply OAuth and API
credentials through the environment of the OpenCode process. Limit their
permissions and rotate them if exposed. The Webmaster OAuth grant can allow
more than the MCP's own read operations.

## Dependencies

From the project root, run `npm audit --omit=dev --prefix mcp/yandex-analytics`
to check the installed MCP dependency tree against current npm advisories.
