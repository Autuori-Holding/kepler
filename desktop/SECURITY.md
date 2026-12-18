# Security policy

Kepler is provided as is under the [Apache License 2.0](LICENSE).

Choose **Report a vulnerability** in [GitHub Security Advisories](https://github.com/StudioCentOS/kepler/security/advisories/new). Include the affected version, reproduction steps and impact. Keep credentials, private project files and customer data out of the report.

Security fixes target the latest supported release and the default branch. The current desktop release targets Linux x86_64 on Arch and Omarchy. See [the release roadmap](docs/kepler-release-plan.md) for release status.

Kepler can launch local tools, read project repositories and run configured workflows. Treat the ability to manage connectors or approve a workflow as privileged. For release verification and rollback, see [Releasing Kepler](docs/releasing.md).
