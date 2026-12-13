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
 * S-335: src/output.ts carries a MANUAL copy of sas-app's tool-result unions
 * (sas-app/src/shared/types/tool-result.ts). The copy fell ten failure
 * categories behind (render_in_progress, freeze_in_progress,
 * clarification_needed, …) and seven prerequisite ids, without anything
 * noticing. This pins the copy to the app's unions when the two repos sit
 * side by side in the monorepo; standalone (no sibling sas-app), it skips.
 */
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const APP_TYPES = path.join(__dirname, '..', '..', '..', 'sas-app', 'src', 'shared', 'types', 'tool-result.ts');
const CLI_TYPES = path.join(__dirname, '..', 'output.ts');
/** The string literals of `export type <name> = 'a' | 'b' | …;` in a source file. */
function unionLiterals(source, name) {
    const match = new RegExp(`export type ${name} =([^;]*);`).exec(source);
    if (!match)
        throw new Error(`export type ${name} not found`);
    return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}
const describeWithApp = fs.existsSync(APP_TYPES) ? describe : describe.skip;
describeWithApp('output.ts mirrors sas-app tool-result unions', () => {
    const app = fs.existsSync(APP_TYPES) ? fs.readFileSync(APP_TYPES, 'utf-8') : '';
    const cli = fs.readFileSync(CLI_TYPES, 'utf-8');
    it.each(['RemediationCategory', 'PrereqId', 'PrereqStatus'])('%s matches the app, member for member', (name) => {
        expect(unionLiterals(cli, name)).toEqual(unionLiterals(app, name));
    });
});
const APP_REGISTRY_TYPES = path.join(path.dirname(APP_TYPES), 'tool-registry.types.ts');
const testWithRegistry = fs.existsSync(APP_REGISTRY_TYPES) ? it : it.skip;
testWithRegistry('CLI keeps the optional errorDetails field from OperationResult', () => {
    const app = fs.readFileSync(APP_REGISTRY_TYPES, 'utf8');
    const cli = fs.readFileSync(CLI_TYPES, 'utf8');
    const declaration = /\berrorDetails\?\s*:\s*Record<string,\s*unknown>\s*;/;
    expect(app).toMatch(declaration);
    expect(cli).toMatch(declaration);
});
//# sourceMappingURL=tool-result-mirror-parity.test.js.map