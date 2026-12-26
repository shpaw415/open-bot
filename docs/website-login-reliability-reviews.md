# Private Chrome sign-in plan review

Three subagents independently reviewed the [implementation plan](website-login-reliability-plan.md) against the current flow and the requested experience. Each reviewer scored the first draft, identified gaps and then read the revised plan. A score of 10 means the reviewer found no remaining material gap in the proposed implementation. Live compatibility, security and ease of use still require the release checks in the plan.

| Review area | First draft | Revised plan |
| --- | ---: | ---: |
| Usability, autofill and accessibility | 9/10 | 10/10 |
| Private VNC, session isolation and account handback | 9/10 | 10/10 |
| Provider routing, failure evidence and attempt counting | 8.5/10 | 10/10 |

## What changed after review

- **Website credentials.** The first draft depended on knowing which browser and password manager a person used. The revision moves guided entry into a separate offline context in disposable Chrome. The dashboard displays only the protected view. The plan covers touch keyboards, paste, screen readers, real-device checks and a clear explanation of when saving is available.
- **Private control.** A delayed keystroke could reach the wrong field if a page changed. Input now requires an acknowledgement of the displayed target and focus. Manual sign-in must also detect locks and denials, stop pending input and keep the browser on an isolated network. A lost viewer can reconnect. A dead browser ends the request.
- **Site selection and failure handling.** An owner can choose a reviewed provider in the same request before credentials become available. Competing choices cannot create a second attempt budget. Google Account access and third-party Google OAuth have separate eligibility checks. Both require proof of actual support.

## Baseline verification

The checks below ran against an isolated export of [main at 157fff22](https://github.com/shpaw415/open-bot/tree/157fff22121912583246e342eec50811888a94d0) with Bun 1.5.0. They exercise the existing application. No user accounts or live provider logins were used.

| Check | Result |
| --- | --- |
| Selected control discovery, first-login and vault tests | 3 passed |
| Protected website card render test | 1 passed |
| Chrome driver, including Docker TLS and MFA fixtures | 3 passed |
| Isolated provider integration through CLI, control, private Chrome and dashboard in English and French | 4 passed |
| CLI ask, CLI Chrome and desktop seed suites | 7, 4 and 9 passed |
| Standalone Playwright wizard | Passed at 360px and 1120px |

All 31 distinct Bun tests passed. The existing silent-form test confirms the current misclassification. The new design calls for an uncertain result in that case. Neither a desktop viewport simulation nor a synthetic provider establishes real phone, password-manager or live-site behavior.

## Reviewed revisions

- First draft SHA-256 `f850f01f5dbb241a2550497e9082ed6fb9cf07b032404cabee31188bbf84fcd3`
- Revised plan SHA-256 `15c2548583a8d55c1dd5c7fb0eb91b5c52a5efb5572af50c616de68d17ead0d1`

Verify the reviewed plan with `sha256sum docs/website-login-reliability-plan.md` from the repository root.
