# Deck event ordering (Desktop): design note

Status: proposal. Nothing here is built yet, except the test that proves the duplicate delivery
(`src/main/__tests__/deck-event-double-delivery.test.ts`).

## What happens today

The engine core sends deck events on its one socket, in order:
`event.deckStateChanged {deckId, property, value}` and `event.allDecksStopped {}`. Neither carries an
ordering field. Main receives them in wire order: one socket, one line buffer, and one synchronous listener loop
(`src/audio-engine/engine-client-core.ts`). Everything that goes out of order goes out of order after that point.

1. **Each deck event reaches the window twice.** Two main listeners send `engine:deckStateChanged` for the same
   engine event:
   - the raw forwarder in `src/main/ipc.ts`, with the params as they came;
   - `EngineStateManager.handleDeckStateChanged` (`src/main/services/engine-state-manager.ts`), with an added
     `deck` snapshot.

   Every renderer handler (DeckContext, EngineContext, the plugin host relay) runs twice, and plugins see every
   deck event twice. The test above pins this.
2. **"All decks stopped" never reaches the playback rules.** `engine:allDecksStopped` reaches the renderer only
   through the raw forwarder. `EngineStateManager` clears its cache but does not call
   `PlaybackRuleEngine.syncPlayingState`. The rule engine keeps a deck "playing" until its watchdog polls the
   transport, which takes about 2 s and can take up to the 10 s grace. The same test pins this.
3. **A late reply can overwrite a newer event.** A reply resolves a promise, so its continuation runs in a later
   microtask. An event later in the same socket chunk runs its listeners first. This is how a snapshot read
   before an event gets written after it:
   - `EngineStateManager.refreshState` awaits three reads, then replaces the deck cache;
   - `DeckContext.refreshDeckState` awaits `deck.list` and the transport, then writes `isPlaying`;
   - `DeckContext.playDeck` sets `isPlaying: true` after `await deck.play`, whatever arrived meanwhile.
4. **The engine-state subscription does not survive a reconnect.** `EngineStateManager` subscribes with
   `engine.onEvent` on one `EngineClient` instance. When the shared engine is replaced, it keeps listening to the
   dead instance. After that, only the raw forward reaches the window.

## Proposal: one owner, one stamped stream

1. **One owner of deck play state: `EngineStateManager`.** It already caches decks, syncs the rule engine and
   broadcasts with a `deck` object.
2. **It stamps every deck message with `(instance, rev)`.** `rev` is a monotonic counter taken when main receives
   the message. `instance` changes with every `EngineClient`. The stamp goes on:
   - `engine:deckStateChanged`;
   - a re-emitted `engine:allDecksStopped`;
   - `engine:playbackStalled`;
   - every snapshot it answers: `engine:getState`, `deck:list`, and the `deck:play` / `deck:stop` replies.
3. **The raw forwarder skips `deckStateChanged` and `allDecksStopped`**, as it already skips `trackStateChanged`.
   The muted-only re-announce at project open goes through `EngineStateManager` too.
4. **`allDecksStopped` syncs the rule engine** (`syncPlayingState(deck, false)` for each deck), and the watchdog's
   stop goes through `EngineStateManager`. That way it is stamped and updates the cache.
5. **The renderer applies only newer stamps.** `DeckContext` keeps the last `(instance, rev)` it applied, and drops
   any event or snapshot that is not newer. An RPC reply no longer sets `isPlaying` by itself: it carries the `rev`
   it was answered at.
6. **`EngineStateManager` subscribes through `onSharedEngineEvent`**, which survives instance replacement. Its
   `refreshState` drops a deck snapshot when an event with a higher `rev` arrived while it waited.

The Web shim's deck channels need a real emitter fed by the browser engine. Its internal transport version can
serve as the `rev`.

## Tests that pin the proposal

- `deck-event-double-delivery.test.ts` (in this change) states today's behaviour: two sends per engine deck event,
  and no rule-engine sync on `allDecksStopped`. Step 3 flips the first assertion to one send. Step 4 flips the second
  to a sync.
- To add with step 5, in DeckContext:
  - a delayed old stop (`rev 5`) arriving after a playing snapshot at `rev 7` leaves the deck playing;
  - an engine stop at `rev 3` that lands while Play is confirming wins over the Play reply answered at `rev 2`.
- To add with step 6, in `EngineStateManager`: resolve a deferred `deckList` with "playing" after a stop event,
  and the cache stays stopped.

## Open questions (runtime or core properties, not answerable from the app code)

- Can the core publish a deck event of a previous open after `project.open` replies on the same connection?
- Does Electron keep the order between an `invoke` reply and a `webContents.send` message?
- Does the engine send a deck stop on audio device loss? No deck-side emitter was found; only the arrangement path
  reports `stopped-by-engine`.
