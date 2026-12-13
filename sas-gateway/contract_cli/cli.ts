/**
 * Contract engine CLI — stdin JSON → stdout JSON, bundled by build.sh into
 * sas-gateway/vendor/contract.mjs and run by app/services/arranger/
 * contract_bridge.py (the Local Arranger sync API, S-064), the way the brain
 * runs as vendor/generator.mjs. It is a thin shell over the SHARED contract
 * package (sas-arranger/packages/contract): the desktop and the cloud apply
 * and lower arrangement docs with the very same code (plan §1.2, D7).
 *
 * Every reply: {"ok": true, "version", "schema", "result"} or
 *              {"ok": false, "version", "schema", "error"} — the bridge never
 * guesses; a refusal is surfaced, not papered over.
 *
 * Modes:
 *   version                                  → {version, schema}
 *   validate_doc    {doc}                    → {problems}
 *   apply           {doc|null, ops, catalog, contract_opts?}
 *                                            → {doc, applied, inverse, dropped,
 *                                               problems, lowered|null, contract|null}
 *   lower           {doc, catalog, contract_opts?}
 *                                            → {problems, lowered|null, contract|null}
 *
 * contract_opts = toContract's opts ({bpm, sampleRate, bundleHash, stems,
 * stemGainDb?, stemPan?, master?}): when given, the lowering also comes back
 * as a complete arrangement/0 contract built by the PACKAGE's toContract, so
 * the cloud's record is made by the same code as the desktop's.
 *   contract_to_doc {contract, opts}         → {doc, notes} | null
 */
import {
  ARRANGEMENT_SCHEMA,
  applyOps,
  contractToDoc,
  lowerLiteral,
  toContract,
  validateDoc,
} from '../../sas-arranger/packages/contract/src/arrangement/index';
import { CONTRACT_VERSION } from '../../sas-arranger/packages/contract/src/version';

/**
 * The sync protocol's contract_version: the package's CONTRACT_VERSION, which
 * moves only when ops / lowering / geometry semantics change (not the wire
 * contract's 'arrangement/0'). Desktop and cloud must run the same one.
 */
const VERSION: string = CONTRACT_VERSION;

type Input = Record<string, any>;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

function withContract(input: Input, lowered: ReturnType<typeof lowerLiteral> | null) {
  if (!lowered || !input.contract_opts) return null;
  return toContract(lowered, input.catalog, input.contract_opts);
}

function dispatch(input: Input): unknown {
  switch (input.mode) {
    case 'version':
      return { version: VERSION, schema: ARRANGEMENT_SCHEMA };
    case 'validate_doc':
      return { problems: validateDoc(input.doc) };
    case 'apply': {
      const res = applyOps(input.doc ?? null, input.ops ?? [], { catalog: input.catalog });
      const problems = res.doc ? validateDoc(res.doc) : [];
      const lowered =
        res.doc && problems.length === 0 ? lowerLiteral(res.doc, input.catalog) : null;
      return { ...res, problems, lowered, contract: withContract(input, lowered) };
    }
    case 'lower': {
      const problems = validateDoc(input.doc);
      const lowered = problems.length === 0 ? lowerLiteral(input.doc, input.catalog) : null;
      return { problems, lowered, contract: withContract(input, lowered) };
    }
    case 'contract_to_doc':
      return contractToDoc(input.contract, input.opts);
    default:
      throw new Error(`unknown mode: ${String(input.mode)}`);
  }
}

async function main(): Promise<void> {
  let reply: Record<string, unknown>;
  try {
    const input = JSON.parse(await readStdin()) as Input;
    reply = { ok: true, version: VERSION, schema: ARRANGEMENT_SCHEMA, result: dispatch(input) };
  } catch (err) {
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    reply = { ok: false, version: VERSION, schema: ARRANGEMENT_SCHEMA, error: message };
  }
  process.stdout.write(JSON.stringify(reply));
}

void main();
