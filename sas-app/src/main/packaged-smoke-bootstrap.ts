// MUST execute before Electron or any module that can initialize storage/logging.
import { guardPackagedSmokeBoot } from './packaged-smoke-guard';
guardPackagedSmokeBoot();
