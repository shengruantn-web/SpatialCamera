# Review a ten-scene pilot offline

Use this worksheet for the [fixed evaluation batch](lab-pilot.md#acceptance-at-the-pilot-site). It reads local files and prints a review. It never contacts Studio, uploads data or changes the files. A score is evidence only for the inputs supplied. The tool cannot prove permission, scene uniqueness, timing of the declaration, completeness of the attempt log or a buyer decision.

Use Node.js 22.13 or later from the repository root. Keep the files in a **private folder outside the repository**. The commands below use a new folder called `pilot` under your home directory. The commands use a shell with overwrite protection for new files. Pick a different private directory for each batch. Run `npm run --silent pilot:review -- --help` for the full command list.

## 1. Declare the batch before processing

```sh
mkdir -m 700 "$HOME/pilot" && (
  set -C
  node scripts/pilot-review.mjs --template > "$HOME/pilot/cohort.json"
)
```

Open `cohort.json` in a text editor. Fill in the offered backend and hardware. Assign the ten codes S01 through S10 to distinct authorized scenes covering a realistic range of difficulty. Keep the private mapping, written criteria, software revision, hardware details and dated declaration with the evaluator. Use short uppercase codes without names or locations.

```sh
(
  set -C
  node scripts/pilot-review.mjs --outcomes "$HOME/pilot/cohort.json" > "$HOME/pilot/outcomes.json"
)
```

Keep both files. The score sheet fingerprints the declared hardware, backend and ordered scene codes. If the fingerprint check fails, find the matching originals. Never regenerate a sheet over recorded outcomes.

## 2. Log each attempt

Open `outcomes.json`. Keep all ten rows. An empty `attempts` array means unstarted. At submission, run the command below and paste the object between the brackets for that scene. Leave `capture_id` and `report` at `null` while the attempt is unfinished. If you already know the ID, you can record it early.

```sh
node scripts/pilot-review.mjs --attempt
```

After success or failure, choose **Download capture report** in Studio **before retrying**. Save the [v1 JSON report](../specs/capture-pipeline.md#719-owner-capture-report-s26) beside `outcomes.json` under a fresh name such as `S01-01.json`. Use letters, digits, underscores and hyphens followed by `.json`. The next command reads the saved capture ID and filename.

```sh
node scripts/pilot-review.mjs --attempt "$HOME/pilot/S01-01.json"
```

Copy just `capture_id` and `report` into that attempt’s existing object. Retain the time, cost and decision fields you filled in. If you are starting from an already finished attempt, paste the whole object once. The scorer checks the capture ID and never follows artifact links. The filled attempt includes private identifiers, so keep it in the worksheet.

For each retry, paste another object after the previous one, separated by a comma. A retry after failure may keep the same capture ID. A reshoot uses a new ID. A ready delivery needs an explicit rejection before a reshoot. Reports in a multi-attempt history need distinct, increasing queue timestamps. A missing saved report leaves an evidence gap. Recover the original snapshot before scoring a retry. Never substitute the latest report for an earlier attempt.

| Field | What to record |
|---|---|
| `wall_minutes` | Elapsed time for this attempt including waits. The sum can exceed elapsed batch time when jobs overlap. |
| `worker_minutes` | Measured occupancy of the processor during this attempt, at most its elapsed wall time. Include failures and retry work. Never estimate this from queue time. |
| `support_minutes` | Operator and support labor attributable to this attempt. Allocate shared support once. |
| `storage_cost` | Measured storage charge allocated to this attempt for the agreed retention period, including backups. Avoid charging shared files twice. |
| `accepted`, `rejection_reason` | For ready work, record the evaluator's decision as `true`, `false` or `null` for unknown. For `false`, give a short reason in quotes, up to 128 characters. Otherwise leave the reason `null`. Both fields stay `null` for failed or unfinished attempts. Keep failure notes separately. |

Use numbers without quotes for measurements, `0` for a known zero and `null` for unknown. For unfinished jobs, record measurements to date. Update the existing entry when the job finishes.

## 3. Record the comparison and commercial decisions

- On each scene, enter the evaluator's total hands-on minutes for the usual workflow in `baseline_minutes` and for Spatial Camera in `pilot_minutes`. Include retries and recapture work. Set `same_inputs` to `true` only when both workflows used the same inputs. Only completed scenes with this confirmation and both times enter the paired totals. A negative difference means less hands-on time for Spatial Camera. Review the accepted outputs alongside this comparison.
- At the top of the sheet enter a three-letter uppercase `currency` code, `worker_per_hour` and `support_per_hour`. Use one currency across rates and storage. No rates or conversions are assumed.
- Record `batch_accepted`, `paid` and `reordered` independently using `true`, `false` or `null`. Keep the written evidence separately. Scene acceptance never sets a batch decision.

## 4. Read the review

```sh
node scripts/pilot-review.mjs "$HOME/pilot/cohort.json" "$HOME/pilot/outcomes.json"
```

Append `--json` for a machine-readable summary. Use `--html` for an offline page you can open and print. Turn off print headers and footers to keep the browser from adding local file paths.

```sh
(
  set -C
  node scripts/pilot-review.mjs "$HOME/pilot/cohort.json" "$HOME/pilot/outcomes.json" --html > "$HOME/pilot/review.html"
)
```

Check that the command exited successfully before using a file created by shell redirection. An input error can leave an empty file. Choose a fresh output name for each review. The review omits capture IDs, filenames, hardware descriptions and rejection text. Keep it with the dated declaration. Errors use one-based row and attempt numbers. Inputs are limited to 128 KiB per worksheet, 16 KiB per report and 20 attempts per scene. Use regular files without symbolic links.

- **Readiness** always uses ten declared scenes. A later success never repairs a first failure. First-attempt registration uses every measured fraction, including zero and any recorded on failures. Unstarted, unfinished and unmeasured first attempts count as missing. The median is unknown with no measurements. The provisional aims of eight ready and 90% median are separate from evaluator acceptance.
- **Economics** includes every attempt. Multiply occupied worker hours and support hours by their respective rates and add allocated storage charges. Divide by the number of distinct scenes accepted on their latest delivery. Failed scenes add costs even when they yield no delivery. Zero accepted, incomplete scenes, pending decisions on ready deliveries or missing cost inputs make this calculation unquotable. Unknown wall time remains a separate reporting gap.
- **Next step** is to review missing measurements, failures and reasons with the evaluator. A review cannot establish downstream import, actual payment or repeat demand without their own evidence.

See the [scoring contract](../specs/pilot-review.md) and [local rehearsal](runs/2027-01-01-s28.md).
