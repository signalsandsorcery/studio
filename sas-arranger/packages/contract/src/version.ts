/**
 * The version of THIS package's semantics: what ops, lowering and geometry do
 * to a document. Equal to package.json's version (a test pins it). Sync peers
 * record it per op and refuse to apply ops made under another one (plan §5.2
 * rule 7: "update required"), so bump the package version whenever an op,
 * `lowerLiteral` or `planGeometry` would treat the same input differently.
 *
 * Not the wire format's `ArrangementContract.contract_version`
 * ('arrangement/0'), which names the contract JSON shape.
 */
export const CONTRACT_VERSION = '0.14.0';
