// The page's own sound files. The server names no time for them, so a browser may keep an old one for a while after a publish:
// each address carries the start of its file's sha256 (a test holds them together), and a new file has a new address.
export const BUS_SHAPE_WORKLET = './bus-shape/worklet.js?v=fae9e81a';
export const LOAD_WATCH_WORKLET = './load-watch/worklet.js?v=a28bfcd5';
export const RECORDER_WORKLET = './recorder/worklet.js?v=3c3f9153';
export const TRACK_RENDER = './track-render/render.js?v=4739d171';
