import { contractDraftOf, keepContractDraft } from '../contract-draft';

beforeEach(() => localStorage.clear());

it('gives the words back to the scene of the project they were typed for', () => {
  keepContractDraft('p', 's', 'slow and blue');
  expect(contractDraftOf('p', 's')).toBe('slow and blue');
  expect([contractDraftOf('q', 's'), contractDraftOf('p', 't'), contractDraftOf(null, 's'), contractDraftOf('p', null)]).toEqual([null, null, null, null]);
});
it('keeps nothing for an empty field, and reads a damaged note as none', () => {
  keepContractDraft('p', 's', 'x');
  keepContractDraft('p', 's', '  ');
  expect(contractDraftOf('p', 's')).toBeNull();
  localStorage.setItem('sas-contract-draft', '{');
  expect(contractDraftOf('p', 's')).toBeNull();
});
it('emptying one field leaves the words of another, and an unknown project changes nothing', () => {
  keepContractDraft('p', 's', 'x');
  keepContractDraft('q', 's', '');
  keepContractDraft(null, 's', '');
  keepContractDraft(null, 's', 'y');
  expect(contractDraftOf('p', 's')).toBe('x');
});
