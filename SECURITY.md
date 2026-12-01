# Security policy

## Supported versions

Only the latest release on [npm](https://www.npmjs.com/package/deepseek-agent-acp) receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting instead:
[report a vulnerability](https://github.com/dongitran/deepseek-agent-acp/security/advisories/new).

Say what you found, how to reproduce it and which version is affected. The maintainer aims to answer within a week. A
confirmed vulnerability is fixed in a new release and published as a GitHub security advisory, crediting you unless you
prefer otherwise.

## What is in scope

This package holds a DeepSeek API key and runs MCP tools on behalf of a model, so these matter most:

- the API key or another secret reaching a log, a trace, a tool's environment or a model prompt;
- a tool call running when it should not (a cancelled turn, a refused call, an injected instruction);
- the published package and its release pipeline (the CI workflows, npm provenance).

## How releases are protected

Releases are published from GitHub Actions through npm trusted publishing (no long-lived npm token), with provenance, so a
published version can be traced to the commit and workflow run that built it. Workflow actions are pinned to commit SHAs
and dependencies are watched by Dependabot, dependency review and CodeQL.
