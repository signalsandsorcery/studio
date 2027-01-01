# Notes for agents and contributors

The `export.json` format that Lab writes beside an arrangement export: the specification, JSON Schemas, fixtures and a TypeScript reader with a command-line validator.

Read [README.md](README.md) first: it says what exists today and what is planned. Do not use or document a planned API.

## Rules

- **The format is versioned.** Readers of an older version must go on working.
- **A change to a schema comes with fixtures,** and with the text of the specification.
- **Consumers are tested.** `export/fixtures/consumers/` holds what other programs read; do not break one silently.
- **A change comes with the test that fails without it.**

## Before you push

```sh
cd export/reader
npm install --no-audit --no-fund
npm run build
npm test
node dist/bin.js validate ../fixtures/examples/*.json ../fixtures/consumers/*/export.json
```

These are the commands of [the CI workflow](.github/workflows/validate.yml), which uses Node 22.
