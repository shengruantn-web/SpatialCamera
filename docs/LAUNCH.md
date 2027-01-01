# Spatial Camera launch runbook

This runbook covers sandbox releases from 0.4.0 onward and the transition to a lab pilot or public site. The release reviewer, site operator and pilot lead can be the same person.

| Decision | Required evidence |
| --- | --- |
| Approve the software candidate | Integrated release checks and a review of the exact candidate commit. |
| Accept a sandbox deployment | The software candidate passes review and the sandbox proves its configured flows with project test accounts and permitted test data. |
| Open the site to an invited lab or the public | Complete the production gates for the intended audience. An invited lab also needs a named lead and written agreement on the data and acceptance criteria. |
| Report that a pilot workflow is validated | A lab used the deployed service with permitted inputs, reviewed the resulting scene against its criteria and recorded its outcome. |

## Sandbox acceptance

- [ ] Run the [release review](#1-release-review) against the integrated candidate. Record the exact commit, environment, CI result, dependency audit result and any skipped checks or gaps.
- [ ] For a fully gated Sites sandbox, run `npm run smoke:private -- https://your-site`. Record any missing or stale scheduled heartbeat. A successful processor check alone cannot close this gate. [First rollout](plan/runs/2027-01-01-s29.md)
- [ ] If operator maintenance is enabled, verify its independent credential and read-only backlog check. Exercise the destructive command in disposable storage. Keep scheduled execution as a separate launch check. [Procedure](DEPLOY.md#one-operator-pass-when-scheduled-cleanup-is-missing)
- [ ] If deploying a sandbox, record its origin, deployed revision, test accounts and dedicated storage. Verify migrations, sign-in and owner isolation, worker status and cron, then exercise queuing, viewing, revocation and deletion with permitted test data. Record which flows ran against fixtures and which used a real processor.
- [ ] Record any unverified hosted or hardware checks. A result can describe a software-ready candidate or a verified sandbox using the evidence actually collected. The jobs below can remain deferred while the site is limited to sandbox testing with project test accounts and permitted test inputs.
- [ ] For a Mac deployment offering research exports, check migration 0010, the pinned processor and the [independent import](plan/lab-pilot.md#check-a-downloaded-package). Exercise a failed package and a retry, confirm the ZIP and PLY match, then revoke the share and delete the disposable capture. A connected ordinary processor can leave export jobs queued.
- [ ] For a pilot, rehearse the [offline review](plan/pilot-review.md) on test reports. Check that unfinished scenes and failed first attempts stay visible, unknown costs block a quote and the printout contains no private paths. Keep the actual lab’s evidence separate.

## Offline public launch preflight

```sh
npm run launch:check
npm run --silent launch:check -- --json
npm run launch:check -- --repository-only
```

The checker locally renders `/privacy` and `/terms` using the installed project dependencies. It flags visible owner placeholders, the draft notice, missing pages and a missing or incomplete root repository licence. It reports the evidence needed for the remaining gates. It makes no network requests and reads no deployment credentials.

| Exit | Meaning |
| --- | --- |
| `0` | The checks in `--repository-only` cleared, or `--help` was requested. |
| `1` | A repository check is blocked, or the default launch scope requires review of evidence outside this checkout. |
| `2` | The command line was invalid. |

`--json` reports the selected `scope`, its `status`, the `repository` checks and the required `review` evidence. A clear repository result means the specified draft artefacts have cleared the offline preflight. Use the sandbox acceptance checklist for engineering-only verification. The offline launch result is a public-launch and customer-onboarding advisory.

## 1. Release review

Run this on the integrated candidate with Node and Python versions from [CI](../.github/workflows/ci.yml). The browser job describes the local test setup and Chromium installation. The web and worker jobs list the Python packages needed for the cross-implementation SPZ test and worker suite.

```sh
npm ci
npm audit
npm audit --omit=dev --audit-level=high
npm run typecheck
npm run lint
npm test
npm run build
npm run notices:check
npm run test:browser
python3 -m py_compile gpu-worker/*.py
python3 -m unittest discover -s gpu-worker/tests -v
```

- [ ] The release reviewer confirms the candidate commit and records the date, tool versions and results. The full dependency audit reaches the registry and produces a report. The production audit passes the CI policy, and the reviewer records the disposition of remaining advisories and any skipped checks.
- [ ] The release version agrees across `package.json`, the lockfile, the footer and [CHANGELOG.md](../CHANGELOG.md). The changelog records deploy steps, compatibility and current limitations. The [PRD](PRD.md) distinguishes implemented capabilities from unmeasured targets and features still awaiting hardware validation.
- [ ] A second reviewer signs off on the integrated candidate, and the CI run for its commit is green. The approved commit's branch and outgoing history are verified before publishing it.

## 2. Operator jobs before public launch or customer onboarding

Record the responsible people and dates for D1–D4 in the release record. [ADR-0011](adr/0011-single-operator-lab-deployments.md) records the selected processor model. The [delivery plan](plan/M0-M1-delivery.md) describes the original decisions.

| Decision | Pass condition |
| --- | --- |
| D1. Processor model (S24) | Identify the designated trusted operator and the people with access to stored data and backups. Verify the contributor disclosure and dedicated deployment using the lab-isolation checks in the next section. |
| D2. Repository licence | The copyright holder and licence terms are approved and recorded. The agreed text is committed at the repository root. Third-party licences are covered by the notices check. |
| D3. Contact routes | Privacy, abuse and support contact details are approved and present where users are directed to them. The operator receives and can respond to a test request through each route and can revoke a test share link using the [takedown procedure](DEPLOY.md#takedown-in-production). |
| D4. Privacy and Terms | The operator approves all published facts, including entity, postal address, sign-in and processor operators, data locations and access, backups, retention, minimum age, jurisdiction, fees and effective dates. The final text matches the configured hosting, logs, processor and actual deletion policy. Signed-out visitors can read both pages. |

When finalizing the approved legal copy, remove the public draft notice and update the Node and browser legal checks that currently expect visible owner placeholders. Run the offline preflight again and confirm the deployed copy in a signed-out session.

## 3. Verify the production deployment

Follow [DEPLOY.md](DEPLOY.md) using the approved candidate and intended Sites project. Use project test accounts and inputs that the operator has permission to upload.

- [ ] Confirm the origin, deployed commit and migration state. Record the D1 backup or restore point for a deploy with migrations, and exercise the rollback procedure in a safe environment with the matching configuration. Record the recovered revision and health check outcome.
- [ ] Run the [S24 isolation and scheduling checks](DEPLOY.md#lab-isolation-and-scheduling-s24). Record distinct access lists, databases, buckets and processor credentials per lab without disclosing credentials. Check cross-deployment credential rejection and storage separation, account privacy within one deployment, and fair job starts while two accounts have queued captures.
- [ ] Verify gateway access and identity isolation using the [gateway checks](DEPLOY.md#8-configure-the-gateway-operator-in-the-hosts-settings). The anonymous surface, owner pages and worker service paths have the intended access. Check the signed-in two-account boundary and the rate limiter from separate networks. Confirm the R2 multipart lifecycle rule, Workers plan and configured rate-limit binding or equivalent enforcement.
- [ ] Run `npm run smoke:prod -- https://your-site` with the production settings from [DEPLOY.md](DEPLOY.md#12-run-the-smoke-check-operator-last-step-of-every-deploy). All smoke lines pass for the live origin, including worker service access and a cron run in the previous 10 minutes.
- [ ] Sign in to a test account. Check that the worker can reconnect, a capture reaches `ready`, and the scene opens. Confirm that a share opens signed-out, then revoke it and verify that it stops opening. Delete the test capture and confirm cleanup completes and `stuck_deletions` stays at zero.

## 4. Verify supported hardware

Record the live revision, device and OS, browser and version, GPU backend and relevant tool versions with each check. Run these with permitted test captures.

| Check | Pass condition |
| --- | --- |
| Production reconstruction | On the GPU backend offered to the pilot, `worker.py --check` passes from the actual machine, the worker comes online, and a real photo or video capture reaches `ready` through the production route. Record the input counts, timings, alignment ratio, delivered sizes and a redacted image of the viewer. Exercise each input type promised to the pilot. |
| iOS Safari and Android Chrome, when offered | Physical devices can capture or choose images, upload, open a completed scene, orbit and zoom, and exit fullscreen back to the controls. Run the phone camera mode and relevant photo format on each platform offered to the pilot. Record any device-specific restrictions in the pilot scope. |
| Live performance | Save the production mobile Lighthouse report and test conditions. Verify mobile CLS below 0.1 as specified in S22. Record the live share and Studio views checked, along with any agreed performance limits. |
| CUDA and headset support, when offered | Validate CUDA on a real NVIDIA GPU and immersive viewing on real supported headset hardware. Record the production run and, for headset use, entering, navigating and leaving the scene. Scope the pilot to the validated backend and viewer capabilities. |

The release review can cite the records under [docs/plan/runs](plan/runs/) as prior local evidence. The PRD's M0 exit still requires ten real captures on both backends. Benchmark claims require measurements using the definitions and conditions in [PRD §5](PRD.md#5-success-metrics).

## 5. Lab pilot evidence

Follow the [lab pilot plan](plan/lab-pilot.md) to qualify the workflow and agree the scope. For a pilot that requires registered images and cameras, verify a real export with the agreed importer before accepting that scope.

- [ ] **Before intake.** Record the lab's pilot lead, the research workflow to try, the authorised source data, allowed processor and storage, access and retention expectations, and who can approve any shared scene. Define success with the lab in terms of a capability it will use and record the lab's decision to begin.
- [ ] **After the run.** Record the candidate and live commit, the measured capture outcomes, the resulting scene and any permitted export, and whether the workflow met the lab's agreed criteria. Confirm the lab's feedback and its decision to continue, repeat or stop. Include failed and retried captures in the outcome.

Keep evidence linked to the tested revision and store restricted material where the lab and operator have agreed. Public records can use a redacted summary with the gate, UTC date, reviewer, revision, result and restricted evidence reference. Keep tokens, cookies, private share URLs, identifying capture details and unapproved datasets out of Git and release reports.
