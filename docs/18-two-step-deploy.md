# Two-step web deploy

## What each step does

- Step 1 keeps the live app and creates the Durable Object for the AI counter. Web requests leave it idle. Step 1 can save memoirs made by step 2 without losing their dates.
- Step 2 ships the diary update and starts using the counter. Step 1 is the rollback target.

## Before you start

Close all old Memoir tabs before each deploy or rollback. Run each command block from the root of the named branch's checkout in Windows PowerShell.

## Step 1 commands

Run this on `deploy/step-1`. The branch must be on GitHub first; the script stops if your copy differs from it.

```powershell
npm run deploy:web
```

## How to check step 1

Write down the `Current Version ID` that Wrangler prints. In Cloudflare, check that this version is active and the Worker has the `AI_BUDGET` binding. In a fresh tab, generate, edit and save a test memoir. Reload and check that the edit is still there.

## Step 2 commands

Run this on `master` after you check that step 1 is active.

```powershell
& { $branch = git branch --show-current 2>$null; if ($LASTEXITCODE -ne 0 -or $branch -cne 'master') { Write-Host 'Switch to branch master.'; return }; $changes = git status --porcelain --untracked-files=all 2>$null; if ($LASTEXITCODE -ne 0) { Write-Host 'Could not check Git status.'; return }; foreach ($change in $changes) { if ($change -cnotin @(' M mobile/ios/App/CapApp-SPM/Package.swift', ' M mobile/scripts/run-android-emulator-smoke.sh')) { Write-Host 'The working tree has changes.'; return }; git diff --ignore-cr-at-eol --quiet -- ($change.Substring(3)) 2>$null; if ($LASTEXITCODE -ne 0) { Write-Host "Could not confirm line-ending-only changes in $($change.Substring(3))."; return } }; git fetch origin 2>$null | Out-Null; if ($LASTEXITCODE -ne 0) { Write-Host 'Could not fetch origin.'; return }; $head = git rev-parse HEAD 2>$null; if ($LASTEXITCODE -ne 0) { Write-Host 'Could not resolve HEAD.'; return }; $remote = git rev-parse origin/master 2>$null; if ($LASTEXITCODE -ne 0 -or $head -cne $remote) { Write-Host 'HEAD must match origin/master.'; return }; npm run deploy:web }
```

## How to check step 2

Check that the step 2 version is active in Cloudflare. Open the live site in a fresh tab. Check that the step 1 memoir opens. Generate and save a new dated memoir, check that the daily counter goes down, then reload and check the saved date.

## How to undo step 2

Use the step 1 version ID you wrote down. `npx wrangler@4.170.0 deployments list` shows past versions. A plain `npx wrangler@4.170.0 rollback` goes back one version.

From either release checkout, enter the step 1 version ID and confirm the rollback.

```powershell
& { if ((git branch --show-current) -notin @('deploy/step-1', 'master')) { Write-Host 'Open a Memoir release checkout.'; return }; $step1Version = Read-Host 'Step 1 version ID'; if ([string]::IsNullOrWhiteSpace($step1Version)) { Write-Host 'Enter the step 1 version ID.'; return }; npx wrangler@4.170.0 rollback $step1Version }
```

Cloudflare's docs do not spell out every rollback case. The real proof is Cloudflare accepting this rollback. Check that the step 1 version is active, then open the live site again and check that the step 2 memoir opens. [Cloudflare rollback docs](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## What cannot be undone

Step 1 itself creates the Durable Object class. Cloudflare blocks rollback to a version from before that migration.

## What a rollback does not change

Memoirs stay in the browser. The counter keeps its stored data.
