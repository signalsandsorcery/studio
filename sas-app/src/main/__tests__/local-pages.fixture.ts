/** What a browser adds to a request of a page. A page from elsewhere: a fetch, a form post, a file's page, a plain GET. */
export const FOREIGN_PAGES: Array<Record<string, string>> = [
  { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example' }, { origin: 'http://localhost.evil.example' },
  { origin: 'null' }, { origin: '' }, { 'sec-fetch-site': 'cross-site' },
];
/** A page this computer serves, an address typed into the browser, and a program, which sends neither header. */
export const FROM_HERE: Array<Record<string, string>> = [
  { origin: 'http://localhost:5173', 'sec-fetch-site': 'cross-site' }, { origin: 'http://127.0.0.1:6274' }, { origin: 'http://[::1]:5173' }, { 'sec-fetch-site': 'none' }, {},
];
