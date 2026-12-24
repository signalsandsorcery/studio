/** The AI service took too long over a contract. Known by its class: the words are for people. */
export class ContractTimeout extends Error {
  override readonly name = 'ContractTimeout';
}
