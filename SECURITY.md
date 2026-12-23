# Security

Orchard runs as a full-access (`trusted-worker`) Orca plugin: its worker runs `git`, `du`, `lsof`,
`docker`, the `orca` CLI and the OS trash command as your user. It makes no network requests and collects
no data.

If you find a way Orchard could delete something it should keep, or any other security issue,
please report it privately through GitHub's **Report a vulnerability** (Security → Advisories) on
this repository rather than a public issue.
