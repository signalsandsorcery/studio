# Startup failure diagnostics: source proposal, no execution approval

Failed fixture `6967684b80c8416d0560689c114b7727` and all prior evidence remain untouched. Its app signal was not reported: supervisor SIGKILL is cleanup only. No syscall attribution. No native launch/control, copy, signing, cleanup or MacB inquiry performed in this source task.

## Private protocol v1 (must re-review/re-pin before any future launch)

All messages: exact keys schema=1,kind,nonce64hex,pid=supervisorPID; unknown fields, versions, identity mismatch, out-of-order or repeated messages poison the receiver.
- ready adds pgid=sid=supervisorPID, executable absolute string.
- started adds appPid integer>1 distinct from supervisor.
- app-exit adds SAME appPid, returnCode, exitCode, signalNumber. returnCode0..255 => exitCode=returnCode/signalNumber=null; returnCode-1..-127 => exitCode=null/signalNumber=-returnCode. Exactly once, only after started.

Supervisor obtains status from its actual Popen.poll(), not guessed from a missing PID. Poll before each select and just before STOP/EOF; keep group anchor after reporting. All app descendants lack fd3. The final group kill cannot reliably emit an app status afterwards: missing remains null, never infer SIGKILL. No paths/argv/stdout/preferences/environment added to protocol. No secret nonce/key logging in persisted appExit; only appPid+status. SIGKILL evidence alone never identifies a denied syscall or policy clause.

Fixture runner waits for app-exit0 AND operation-returned witness, existing identity checks, then verified cleanup. Exit0 with no witness fails. Nonzero/signal fails promptly; no exit event plus no witness remains20s timeout. Private app-exit observation is persisted separately from supervisor exit. Candidate adapter consumes same strict protocol, refuses identity assertion after app exit; does not gain readiness or auto-retry. No candidate policy change.

## Diagnostic matrix proposal (execution held)

`release-smoke-diagnostic-policy.js` is a pure, unreferenced-by-launcher generator, not a new CLI flag. Only:

| variant | protected file read/write | cfprefsd.agent + daemon lookup | all other policy |
|---|---|---|---|
| baseline | DENY + SIGKILL | DENY + SIGKILL | unchanged |
| protected-file-eperm | DENY ordinary errno | DENY + SIGKILL | unchanged |
| mach-eperm | DENY + SIGKILL | DENY ordinary errno | unchanged |

Never an allow-HOME/broker variant; no combined variant, no new paths/device exemptions, no broader Mach services, no network changes. Generic outside-runtime write deny remains ordinary denial as v4. Both path aliases remain. Candidate production policy is byte-unchanged. Removing response leaves DENY; actual errno and behavior still need controls. The pure test verifies generated differences remove only the single response token.

## Required owned negative and positive controls BEFORE any diagnostic Electron trial

Future control source and exact native commands need separate review; none authorized by this document. Reuse owned fixture roots/sentinels, never access real HOME or installed plugins deliberately.

1. Protected-file response control: render identical policy using an OWNED sentinel root as protected-home parameter (including Data alias); no protected production path probes. Same fixed helper first emits a private before-operation marker, then opens/reads or creates/writes exactly the owned sentinel. Baseline must SIGKILL after marker. EPERM variant must explicitly report operation name + errno EPERM/EACCES from that particular operation, exit1; no arbitrary nonzero acceptance. File contents/hash unchanged, absent write target remains absent. Confined positive runs same helper on an allowed owned-runtime sentinel and must succeed/read exact seeded bytes. Probe read and write separately; missing marker/unchanged sentinel alone is not enough. No broad real-home profile reduction for actual Electron runs.
2. Mach response control: identical reviewed fixed Python bootstrap_look_up code, own prelookup marker, exact cfprefsd.agent/daemon service names only; never preference domain values or CFPreferences API. Confined-positive absent owned service lookup with same code must reach marker and report its actual expected not-found result. Baseline targeted lookup requires SIGKILL AFTER marker. Ordinary-denial variant requires the exact sandbox-denial return classified by a reviewed platform constant/helper; NOT arbitrary nonzero (not-found is not denial proof). Need source-review pin for this classifier before native rerun. No positive lookup of a real broker, no allow-broker variation. Prior file/Mach v4 raw evidence remains scoped to its own controls.
3. Only if both paired controls are valid may parent consider one fresh own-domain Electron paths/stop case per separately approved variant.20s operation/5s cleanup and512MiB cap/12GiB floor. Same witnesses before import/configuration/ready/operation-returned; app-exit0 required, then independent group cleanup. A changed startup outcome identifies a response-associated behavioral difference, NOT a syscall cause or proof of daemon containment.

Unchanged protected HOME deny remains on every actual Electron profile. Diagnostic file controls substitute only owned test roots, never touch protected state. No preference mode, renderer/storage extras, hardware/plugins, or candidate launch in this proposal. Independent escaped-process/global scoped_dir leak and inherited Mach-right assurances remain outside these controls.

## Review boundary

App-exit instrumentation and pure policy generator are source-ready with mocks; native negative-control errno/Mach classification source is a subsequent explicitly reviewed step, not claimed complete. Frozen failed copy still contains OLD supervisor protocol. Never overwrite its control files or reuse its witnesses. Next launch needs fresh fixture, updated whole-source pins including new protocol module, and parent approval. MacB isolated-smoke capability inquiry remains deferred.
