"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
/**
 * The CLI reads the discovery files where the app writes them: `data/runtime-paths.json` is held byte for byte by
 * sas-app (`src/shared/__tests__/data/runtime-paths.json`, checked there against shared/paths `runtimeDirUnder`), and
 * both sides pin its SHA-256, so an edit on one side alone fails that side's tests.
 */
const crypto = __importStar(require("crypto"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const config_1 = require("../config");
const FILE = path.join(__dirname, 'data', 'runtime-paths.json');
const PINNED_SHA256 = '45edeeb841bfd8ae5836a2c07395b681689b53dcf5a410e4f45dccfa42a4f85b';
describe('the discovery folder, as the app writes it', () => {
    const bytes = fs.readFileSync(FILE);
    const doc = JSON.parse(bytes.toString('utf8'));
    it('holds the vectors the app holds (pinned on both sides)', () => {
        expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(PINNED_SHA256);
        expect(doc.schema).toBe('sas-runtime-paths/2');
    });
    it.each(doc.cases.map(c => [`${c.os} ${JSON.stringify(c.env)}`, c]))('%s', (_name, c) => {
        expect((0, config_1.runtimeDirsUnder)(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
        expect((0, config_1.runtimeDirUnder)(c.home, c.os, c.env)).toBe(c.runtimeDirs[0]);
    });
});
//# sourceMappingURL=runtime-paths.test.js.map