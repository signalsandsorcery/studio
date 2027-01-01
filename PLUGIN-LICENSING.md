# Plugin Licensing

Short version: **Studio is GPL-3.0-only, the plugin SDK and first-party plugins
are MIT, and third-party plugins should use a GPL-compatible license.**

## The layers

| Layer | License | Why |
|---|---|---|
| Signals & Sorcery Studio (`sas-app`) | GPL-3.0-only | See the [Studio licence](LICENSE). Engine components and separate tools retain their own licences. |
| `@signalsandsorcery/plugin-sdk` | MIT | We own the SDK copyright outright, and MIT lets plugin authors build on it without inheriting GPL obligations for their own code |
| `sas-ableton-extension` | MIT | A separate program that runs inside Ableton Live. Ableton's SDK is not in this repository and keeps its own licence |
| First-party plugins (drums, instruments, synths, loops, stems, recorder, chat) | MIT | Same reasoning — they double as reference implementations |

MIT is GPL-compatible, so MIT plugins can be combined with and distributed
alongside the GPL application without conflict.

## Writing a third-party plugin

- Use any **GPL-compatible** license for your plugin (MIT, Apache-2.0,
  BSD, GPL, LGPL, MPL-2.0, …).
- Plugins run **in-process** with the application through the
  `PluginHost` API. Under the FSF's interpretation, a plugin distributed
  *together with* the app forms a combined work — which is why we ask for
  GPL-compatible licensing rather than proprietary terms.
- A plugin installed separately by an end user into their own copy of the
  app is the classic gray area; we don't attempt to police it, but we do
  not grant a linking exception. Third-party code retains its own terms.

## What this means in practice

- ✅ Publish your plugin under MIT and sell support, hosting, or services.
- ✅ Fork a first-party plugin as your starting point (they're MIT).
- ❌ Distribute a proprietary plugin bundled with the application.
- ❓ If you need terms beyond this (e.g. closed-source distribution),
  open a discussion — that conversation involves lawyers, not config files.
