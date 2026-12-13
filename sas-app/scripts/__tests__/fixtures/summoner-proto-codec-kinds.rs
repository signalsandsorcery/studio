// The frame-kind module and KINDS table of summoner-proto/src/codec.rs at sas-engine-core cccde029 (#526 parser
// fixture; the rest of the file is omitted).

pub mod kind {
    // Inline.
    /// `hello` (Inline): the opening exchange; the child page rides with it.
    pub const HELLO: u16 = 1;
    /// `ping` (Inline): a liveness check, answered by the child's reader.
    pub const PING: u16 = 2;
    /// `state.generations` (Inline): every slot's generation and editor flag ([`super::Generations`]).
    pub const STATE_GENERATIONS: u16 = 3;
    /// `shutdown` (Inline): the child ends.
    pub const SHUTDOWN: u16 = 4;
    /// Protocol 3.6 (additive): the host application's level word, applied by the
    /// child's reader at once (never behind its message thread), answered [`super::LogSetReply`] or `-32602`.
    pub const LOG_SET: u16 = 5;
    // ReceiptAck.
    /// `chain.load` (ReceiptAck): load a chain into a region; completed by `chain.loaded`.
    pub const CHAIN_LOAD: u16 = 16;
    /// `chain.unload` (ReceiptAck): completed by `chain.unloaded`.
    pub const CHAIN_UNLOAD: u16 = 17;
    /// `chain.prepare` (ReceiptAck): completed by `chain.prepared`.
    pub const CHAIN_PREPARE: u16 = 18;
    /// `chain.park` (ReceiptAck): stop a chain's thread from waiting on the doorbell; completed by `chain.parked`.
    pub const CHAIN_PARK: u16 = 19;
    /// `chain.unpark` (ReceiptAck): completed by `chain.unparked`.
    pub const CHAIN_UNPARK: u16 = 20;
    /// `state.set` (ReceiptAck): the blob is the state; completed by `state.applied`.
    pub const STATE_SET: u16 = 21;
    /// `editor.open` (ReceiptAck).
    pub const EDITOR_OPEN: u16 = 22;
    /// `editor.close` (ReceiptAck): completed by `editor.closed`.
    pub const EDITOR_CLOSE: u16 = 23;
    /// `workgroup.attach` (ReceiptAck): completed by `workgroup.attached`.
    pub const WORKGROUP_ATTACH: u16 = 24;
    /// Protocol 3.8 (additive): a render set's slots released and prepared again
    /// on their kept instances (no unload, no new instance); its completion is
    /// [`CHAIN_PREPARED_FRESH`] (never a second `chain.prepared`, whose `ChainReady` a job must not see again).
    pub const CHAIN_PREPARE_FRESH: u16 = 25;
    // MainThread.
    /// `state.get` (MainThread): answered with the slot's state as the blob.
    pub const STATE_GET: u16 = 32;
    /// `param.list` (MainThread): one page of a slot's parameters.
    pub const PARAM_LIST: u16 = 33;
    /// Protocol 3.2 (additive): enable or disable one slot of a live chain; answered once applied
    /// ([`SlotEnabledReply`](super::SlotEnabledReply)).
    pub const SLOT_SET_ENABLED: u16 = 34;
    /// Protocol 3.7 (additive): set one plugin parameter of a live slot by its
    /// own id, normalized; answered once set on the message thread ([`super::ParamSetReply`], with its read-back).
    pub const PARAM_SET: u16 = 35;
    /// `chain.finalizeRender` (MainThread), answered with the render-pass verdict.
    pub const CHAIN_FINALIZE_RENDER: u16 = 36;
    // Events.
    /// `chain.loaded` (event).
    pub const CHAIN_LOADED: u16 = 48;
    /// `chain.unloaded` (event).
    pub const CHAIN_UNLOADED: u16 = 49;
    /// `chain.prepared` (event).
    pub const CHAIN_PREPARED: u16 = 50;
    /// `chain.parked` (event).
    pub const CHAIN_PARKED: u16 = 51;
    /// `chain.unparked` (event).
    pub const CHAIN_UNPARKED: u16 = 52;
    /// `state.applied` (event).
    pub const STATE_APPLIED: u16 = 53;
    /// `state.verified` (event).
    pub const STATE_VERIFIED: u16 = 54;
    /// `latency.changed` (event, spontaneous).
    pub const LATENCY_CHANGED: u16 = 55;
    /// `editor.closed` (event).
    pub const EDITOR_CLOSED: u16 = 56;
    /// `editor.availability` (event, spontaneous).
    pub const EDITOR_AVAILABILITY: u16 = 57;
    /// `log` (event, spontaneous): one of the child's log lines.
    pub const LOG: u16 = 58;
    /// `workgroup.attached` (event).
    pub const WORKGROUP_ATTACHED: u16 = 59;
    /// Protocol 3.1: a slot's `restartComponent(kLatencyChanged)` cycle ended.
    pub const SLOT_REACTIVATED: u16 = 60;
    /// (protocol 3.8): `chain.prepareFresh`'s completion ([`super::ChainPreparedFresh`]).
    pub const CHAIN_PREPARED_FRESH: u16 = 61;
    // Scan child only.
    /// `scan` (host to scan child): probe one bundle.
    pub const SCAN: u16 = 64;
    /// `scanned` (scan child to host, event): the probe's one answer.
    pub const SCANNED: u16 = 65;
}

pub const KINDS: &[(&str, u16)] = &[
    ("hello", kind::HELLO),
    ("ping", kind::PING),
    ("state.generations", kind::STATE_GENERATIONS),
    ("shutdown", kind::SHUTDOWN),
    ("log.set", kind::LOG_SET),
    ("chain.load", kind::CHAIN_LOAD),
    ("chain.unload", kind::CHAIN_UNLOAD),
    ("chain.prepare", kind::CHAIN_PREPARE),
    ("chain.park", kind::CHAIN_PARK),
    ("chain.unpark", kind::CHAIN_UNPARK),
    ("state.set", kind::STATE_SET),
    ("editor.open", kind::EDITOR_OPEN),
    ("editor.close", kind::EDITOR_CLOSE),
    ("workgroup.attach", kind::WORKGROUP_ATTACH),
    ("state.get", kind::STATE_GET),
    ("param.list", kind::PARAM_LIST),
    ("slot.setEnabled", kind::SLOT_SET_ENABLED),
    ("param.set", kind::PARAM_SET),
    ("chain.finalizeRender", kind::CHAIN_FINALIZE_RENDER),
    ("chain.prepareFresh", kind::CHAIN_PREPARE_FRESH),
    ("chain.preparedFresh", kind::CHAIN_PREPARED_FRESH),
    ("chain.loaded", kind::CHAIN_LOADED),
    ("chain.unloaded", kind::CHAIN_UNLOADED),
    ("chain.prepared", kind::CHAIN_PREPARED),
    ("chain.parked", kind::CHAIN_PARKED),
    ("chain.unparked", kind::CHAIN_UNPARKED),
    ("state.applied", kind::STATE_APPLIED),
    ("state.verified", kind::STATE_VERIFIED),
    ("latency.changed", kind::LATENCY_CHANGED),
    ("editor.closed", kind::EDITOR_CLOSED),
    ("editor.availability", kind::EDITOR_AVAILABILITY),
    ("log", kind::LOG),
    ("workgroup.attached", kind::WORKGROUP_ATTACHED),
    ("slot.reactivated", kind::SLOT_REACTIVATED),
    ("scan", kind::SCAN),
    ("scanned", kind::SCANNED),
];
