// MUST execute before Electron or any module that can initialize storage/logging.
import { refuseSmokeInOrdinaryEntry } from './packaged-smoke-guard';
refuseSmokeInOrdinaryEntry();
