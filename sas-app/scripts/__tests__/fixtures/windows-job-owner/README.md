# Windows launcher acceptance

Use a Windows lab shell with the normal lab environment, the installed CPython and the Studio test dependencies. Run these commands from `sas-app`. Supply the lab-owned scratch root and the retained native stop fixture path.

```powershell
python -I scripts/__tests__/fixtures/windows-job-owner/tree-proof.py controller $env:SAS_LAB_ROOT\home
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath scripts/__tests__/run-core-tests-isolated.win32.test.js scripts/__tests__/isolated-engine-test-env-lab-root.s509.test.ts
$env:SAS_CORE_TEST_NATIVE_STOP_FIXTURE = '1'
node scripts/run-core-tests-isolated.js --core-bin $fixture --port 12586 --timeout-s 25 --runTestsByPath src/__tests__/integration/core/windows-engine-stop.native-pair.test.ts
Remove-Item Env:SAS_CORE_TEST_NATIVE_STOP_FIXTURE
```

The paired test checks the retained fixture digest before spawn. The fixture is a generated Windows process-ownership test input. The test substitutes readiness and connection because the fixture has no service protocol. The actual Studio client opens descriptor 3 and observes the real Rust decoder, exit and close.

The Python test starts its own private Job owner, helper and leaf. It records ordinary drain, abrupt termination of the exact Job owner, and refusal before the suspended helper can execute. Its receipts stay below the supplied lab root. The production Studio launcher-to-broker identity handoff and linked engine startup are separate gates.
