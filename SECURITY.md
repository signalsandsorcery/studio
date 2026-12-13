# Security policy

## Reporting a vulnerability

If you believe you've found a security vulnerability in Signals & Sorcery — the desktop app, the gateway, or any of the subprojects — please **do not file a public GitHub issue**. We don't want unfixed security details published before users have a chance to update.

Instead, use **GitHub's private vulnerability reporting** for this repository:

- Go to the **Security** tab of the repo.
- Click **Report a vulnerability**.
- Describe what you found, how to reproduce it, and the impact you observed. Include version/commit info if possible.

We aim to acknowledge reports within 5 working days and to publish a fix within 30 days for high-impact issues. Lower-impact issues may be batched into a regular release.

## Scope

In scope:
- Vulnerabilities in any first-party code in this repository, including the desktop app (`sas-app`), gateway (`sas-gateway`), Rust audio tools (`sas-native-tools`), stem splitter (`sas-stem-splitter`), and plugin SDK (`sas-plugin-sdk`).
- Issues in our build/release pipeline that could let an attacker inject code into a published binary.
- Authentication, authorization, or token-budget bypasses in `sas-gateway`.

Out of scope:
- Vulnerabilities in upstream dependencies — please report those to the upstream project. We will pick up patches via dependency bumps.
- Issues that require physical access to a user's machine (the desktop app trusts its host).
- Findings from automated scanners with no demonstrated impact.

## Coordinated disclosure

We're happy to credit reporters in the changelog and the relevant fix commit, with your permission. If you'd prefer to remain anonymous, just tell us when you report.
