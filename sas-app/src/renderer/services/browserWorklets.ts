/** Where the page and its files live on the server. Never relative: the page also opens without its last slash. */
export const PAGE_HOME = process.env.STUDIO_HOME || '/lab/';

// The page's own sound files. The server names no time for them, so a browser may keep an old one for a while after a publish:
// each address carries the start of its file's sha256 (a test holds them together), and a new file has a new address.
export const BUS_SHAPE_WORKLET = `${PAGE_HOME}bus-shape/worklet.js?v=7754fb9f`;
export const FX_RACK_WORKLET = `${PAGE_HOME}fx-rack/worklet.js?v=f33d5dd5`;
export const LOAD_WATCH_WORKLET = `${PAGE_HOME}load-watch/worklet.js?v=a28bfcd5`;
export const RECORDER_WORKLET = `${PAGE_HOME}recorder/worklet.js?v=c8b292ce`;
export const SURGE_ENGINE_WORKLET = `${PAGE_HOME}surge/plugins/surge_headless.worklet.mjs`;
export const SURGE_WORKLET = `${PAGE_HOME}surge/worklet.js?v=813cf233`;
export const TRACK_RENDER = `${PAGE_HOME}track-render/render.js?v=4739d171`;
export const WASM_INSTRUMENT_WORKLET = `${PAGE_HOME}instruments/worklet.js?v=c9f24cb0`;
