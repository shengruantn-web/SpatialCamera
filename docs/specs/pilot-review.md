# Offline pilot review contract

S28 implements the evidence workflow for [PRD R6.4](../PRD.md#j6-evaluate-a-capture-in-a-research-lab). The [operator guide](../plan/pilot-review.md) shows the commands. The reviewer runs on Node 22.13 or later with no network calls or credentials. It reads named files and writes to standard output.

## Inputs

1. `--template` emits a cohort with a hardware description, backend and exactly ten distinct codes. Codes begin with an uppercase ASCII letter and use up to 20 uppercase letters, digits, underscores or hyphens. Use aliases with no personal information.
2. `--outcomes cohort.json` emits one outcome row for each code and a SHA-256 digest of the UTF-8 JSON serialization of `{backend,hardware,scenes}` in that key order, with no whitespace between tokens. The digest detects accidental changes to the declaration. It supplies no proof of when the declaration was made or who approved it.
3. An empty attempt list means unstarted. `--attempt` emits a pending entry. `--attempt FILE.json` fills the ID and basename from a saved [v1 owner report](capture-pipeline.md#719-owner-capture-report-s26). An unfinished entry may have an unknown ID. A finished entry needs a matching ID, status, source, measurements and known artifact paths. Missing measurements stay null. A failed report has no published artifacts.
4. Keep every outcome row exactly once and in each row list at most twenty attempts in submission order. A further attempt requires a failure or a rejected ready delivery. Reusing an ID is valid only for a direct retry of that failed capture, with the same source and declared photo count. A different ID indicates a reshoot. An unfinished follow-up without an ID stays unidentified. Only the last entry can be unfinished.
5. Known stage times must be nondecreasing. Multiple saved reports for one scene require distinct, increasing submission times, with each later submission at or after the previous last known stage. A legacy report with missing times can stand alone. A report filename can appear only once, including case variations.
6. Record one of true, false or null for each ready delivery’s acceptance. A rejection requires a reason of up to 128 characters. Other attempts leave the reason null. Use nonnegative numbers for known measurements and rates, capped at one billion each. An attempt’s occupied worker minutes cannot exceed its elapsed minutes. Currency is a three-letter uppercase code with no conversion.

Cohort and outcome files are bounded to 128 KiB each. Referenced reports are regular files beside the outcome sheet, with safe ASCII basenames ending in `.json` and at most 16 KiB each. The reader rejects duplicate JSON fields, symbolic links as input files, invalid UTF-8, malformed reports and missing or extra template fields. It checks the structure of known artifacts and ignores unknown artifact names. It does not load artifact URLs. To check actual file bytes or camera geometry, use the [package reader](../plan/lab-pilot.md#check-a-downloaded-package).

## Calculations

| Measure | Rule |
|---|---|
| First-attempt readiness | Count ready first attempts over all ten declared scenes. Report first failures, unfinished and unstarted scenes separately. |
| Registration | Median of measured first-attempt ratios, including 0 and measured failures. For an even count use the mean of the two middle fractions. Report the measured count and ten minus that count. With zero measured, median and threshold decision are null. |
| Provisional aims | At least eight first attempts ready and a median of at least 90% are separate indicators. Neither supplies a customer decision. |
| Outcome | Count distinct scenes by their latest delivery. Accepted, rejected and pending are separate. Count all failures and all attempts, including retries, regardless of later success. |
| Paired time | Sum both hands-on times for completed scenes marked as using identical inputs and with both measurements. The difference is pilot minus baseline, in minutes. The count is zero and the time fields are null if there are no pairs. |
| Cost | Include every attempt. Sum each component separately. Any unknown measurement makes that component unknown. Compute and labor cost equal occupied worker and support hours multiplied by their respective rates. Add allocated storage charges once. |
| Cost per accepted scene | Divide total cost by the number of distinct accepted scenes. Return null and reasons for zero accepted scenes, unfinished or unstarted work, undecided ready deliveries, or unknown currency, rates or costs. Wall minutes are reported separately. |
| Commercial evidence | Record batch acceptance, payment and reorder independently. No code path infers one decision from another. |

## Output and limits

Reviewing two files prints a human summary by default. `--json` adds structured measurements including the history of statuses, ratios and decisions. `--html` emits a self-contained printable summary with no scripts, remote assets or active links. All three omit file paths, capture IDs, hardware descriptions and free-text reasons. Each includes anonymous scene codes, so the operator must keep their mapping private. The attempt and worksheet creation commands produce **working inputs** with identifiers, separate from the review summaries.

Exit 0 means the inputs could be reviewed, including a partial or unquotable cohort. Exit 1 indicates an input or usage error. A valid score cannot establish permission to capture a scene, report authenticity, complete logging, physical device performance or buyer demand.
